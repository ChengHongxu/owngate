// Egress proxy — design doc §4.4.6
// Allows browser containers to reach the public internet while blocking
// private, loopback, link-local, multicast and other special-purpose addresses
// (IANA registries) to prevent SSRF.
//
// Each browser connection authenticates with username=connection_id,
// password=per-connection-secret. The proxy identifies the source connection
// and applies per-connection domain allow lists when strict mode is on.
//
// This is a standard HTTP CONNECT proxy (for HTTPS) + HTTP proxy (for HTTP).
// Browser sets it via --proxy-server=http://egress:3128 at launch.

import http from 'node:http'
import net from 'node:net'
import dns from 'node:dns/promises'
import {
  publicAddress,
  fakeIpAddress,
  fakeIpHostnameEligible,
  fakeIpEnabled,
  checkedAddress,
  dnsFamilyAnswers,
} from '@owngate/network-policy'
import { Buffer } from 'node:buffer'
import { realpathSync, readFileSync } from 'node:fs'
import { PolicyRegistry, makeControlVerifier } from './policy.js'
import { pathToFileURL } from 'node:url'

const LISTEN_PORT = parseInt(process.env['EGRESS_PROXY_PORT'] ?? '3128', 10)
export function isBlockedAddress(ip) {
  return !publicAddress(ip)
}

function log(level, msg, extra = {}) {
  if ((process.env['LOG_LEVEL'] ?? 'info') === 'error' && level !== 'error') return
  const line = JSON.stringify({ level, time: Date.now(), msg, ...extra })
  if (level === 'error') process.stderr.write(line + '\n')
  else process.stdout.write(line + '\n')
}

// ── Proxy auth ─────────────────────────────────────────────────────────────

function parseProxyAuth(req) {
  const auth = req.headers['proxy-authorization']
  if (!auth) return null
  const [scheme, encoded] = auth.split(' ')
  if (scheme?.toLowerCase() !== 'basic' || !encoded) return null
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const sep = decoded.indexOf(':')
  if (sep < 0) return null
  return { username: decoded.slice(0, sep), password: decoded.slice(sep + 1) }
}

/** Only credentials registered by the HMAC control plane may reach the network. */
export function checkProxyAuth(req, registry) {
  const creds = parseProxyAuth(req)
  return creds && registry ? registry.authenticate(creds.username, creds.password) : null
}

function denyProxy(res, code = 407) {
  res.writeHead(code, {
    'Proxy-Authenticate': 'Basic realm="owngate-egress"',
    'Content-Length': '0',
  })
  res.end()
}

// ── DNS + SSRF check ──────────────────────────────────────────────────────

const defaultResolver = {
  resolve4: (host) => dns.resolve4(host),
  resolve6: (host) => dns.resolve6(host),
}

/**
 * Resolve a hostname and decide whether the proxy may connect to it.
 * Returns { allowed, ip, reason? }. When allowed, callers must connect to
 * `ip` (the address that was checked) and never re-resolve the name, or a
 * DNS rebinding answer could slip in between the check and the connect.
 *
 * `resolver` defaults to node:dns/promises; tests inject a fake with the
 * same resolve4 / resolve6 shape.
 */
export async function resolveAndCheck(hostname, resolver = defaultResolver, { allowFakeIp = fakeIpEnabled() } = {}) {
  let host = hostname ?? ''
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host) return { allowed: false, ip: null, reason: 'missing host' }
  // Numeric IPs are checked directly — never exempt raw IP literals under Fake-IP mode.
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) return { allowed: false, ip: host, reason: 'blocked IP' }
    return { allowed: true, ip: host }
  }
  // Resolve A and AAAA and check every returned address (DNS rebinding /
  // mixed-answer protection): one blocked address rejects the whole host.
  const [v4, v6] = await Promise.allSettled([
    (async () => resolver.resolve4(host))(),
    (async () => resolver.resolve6(host))(),
  ])
  try {
    const answers = [...dnsFamilyAnswers(v4, 4), ...dnsFamilyAnswers(v6, 6)]
    const fakeIpOk = allowFakeIp && fakeIpHostnameEligible(host)
    const blocked = answers.find(answer => !publicAddress(answer.address) && !(fakeIpOk && fakeIpAddress(answer.address)))
    if (blocked) {
      const hint = !allowFakeIp && fakeIpAddress(blocked.address)
        ? ' (RFC 2544 Fake-IP range; set EGRESS_ALLOW_FAKE_IP=true if host uses transparent TUN Fake-IP proxy)'
        : ''
      return { allowed: false, ip: blocked.address, reason: `resolved to blocked IP ${blocked.address}${hint}` }
    }
    const selected = checkedAddress(answers, { allowFakeIp: fakeIpOk })
    return { allowed: true, ip: selected.address }
  } catch {
    return { allowed: false, ip: null, reason: 'DNS resolution failed' }
  }
}

// ── Header sanitizing (RFC 9110 §7.6.1) ───────────────────────────────────

// Hop-by-hop fields, plus the proxy's own credentials. Proxy-Authorization is
// meant for this proxy only; forwarding it would leak the connection secret
// to the target site.
const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'proxy-authorization',
])

// Message framing is handled by Node on each side; these are never removed
// just because a client lists them in Connection (that would desync the body).
const FRAMING = new Set(['host', 'content-length', 'transfer-encoding'])

/**
 * Copy a parsed header object without hop-by-hop fields, Proxy-Authorization,
 * or any field named in Connection / Proxy-Connection.
 *
 * Transfer-Encoding is kept so Node re-frames the body: Node's parser has
 * already removed the incoming chunked framing, and an outgoing message with
 * a "chunked" Transfer-Encoding header is chunk-encoded again by Node.
 * Repeated "chunked" tokens are collapsed to one at the end so the next hop
 * decodes the body exactly once.
 */
export function sanitizeHeaders(headers) {
  const drop = new Set(HOP_BY_HOP)
  for (const field of ['connection', 'proxy-connection']) {
    const value = headers[field]
    const list = Array.isArray(value) ? value.join(',') : value ?? ''
    for (const token of list.split(',')) {
      const name = token.trim().toLowerCase()
      if (name && !FRAMING.has(name)) drop.add(name)
    }
  }
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || drop.has(name.toLowerCase())) continue
    out[name] = value
  }
  const te = out['transfer-encoding']
  if (te !== undefined) {
    const codings = (Array.isArray(te) ? te.join(',') : te)
      .split(',')
      .map((c) => c.trim())
      .filter((c) => c && c.toLowerCase() !== 'chunked')
    out['transfer-encoding'] = [...codings, 'chunked'].join(', ')
    // Node's parser rejects TE + Content-Length; drop it anyway so the body
    // length can never be stated two ways.
    delete out['content-length']
  }
  return out
}

/** Split a CONNECT authority ("host:port" or "[v6]:port") into hostname and port. */
function parseAuthority(authority) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority)
  if (m) return { hostname: m[1], port: parseInt(m[2] ?? '443', 10) }
  const sep = authority.lastIndexOf(':')
  if (sep < 0) return { hostname: authority, port: 443 }
  return { hostname: authority.slice(0, sep), port: parseInt(authority.slice(sep + 1), 10) }
}

// ── CONNECT handler (HTTPS tunneling) ─────────────────────────────────────

async function handleConnect(opts, req, clientSocket, head) {
  const creds = checkProxyAuth(req, opts.registry)
  if (!creds) {
    clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="owngate-egress"\r\n\r\n')
    clientSocket.destroy()
    return
  }

  const { hostname, port } = parseAuthority(req.url ?? '')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
    clientSocket.destroy()
    return
  }

  if (!opts.registry.allows(creds, hostname)) {
    log('warn', 'CONNECT denied by allowlist', { hostname, connection_id: creds.username })
    clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  const check = await opts.check(hostname)
  if (!opts.registry.allows(creds, hostname)) {
    log('warn', 'CONNECT denied by allowlist', { hostname, connection_id: creds.username })
    clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  if (!check.allowed) {
    log('warn', 'CONNECT blocked', { hostname, reason: check.reason, connection_id: creds.username })
    clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    clientSocket.destroy()
    return
  }

  log('info', 'CONNECT', { hostname, port, connection_id: creds.username })

  // Connect to the checked address only; never re-resolve the hostname.
  const serverSocket = net.connect(port, check.ip, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    serverSocket.write(head)
    serverSocket.pipe(clientSocket)
    clientSocket.pipe(serverSocket)
  })

  opts.registry.track(creds, clientSocket)
  opts.registry.track(creds, serverSocket)
  clientSocket.on('close', () => serverSocket.destroy())
  serverSocket.on('close', () => clientSocket.destroy())
  serverSocket.setTimeout(120_000, () => serverSocket.destroy())

  serverSocket.on('error', (err) => {
    log('error', 'upstream socket error', { err: err.message })
    clientSocket.destroy()
  })
  clientSocket.on('error', () => serverSocket.destroy())
}

// ── HTTP proxy handler ─────────────────────────────────────────────────────

async function handleRequest(opts, clientReq, clientRes) {
  const creds = checkProxyAuth(clientReq, opts.registry)
  if (!creds) return denyProxy(clientRes)

  let parsed
  try {
    parsed = new URL(clientReq.url ?? '')
  } catch {
    clientRes.writeHead(400)
    clientRes.end()
    return
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password) { clientRes.writeHead(400); clientRes.end(); return }
  const hostname = parsed.hostname
  const port = parseInt(parsed.port || '80', 10)

  if (!opts.registry.allows(creds, hostname)) { clientRes.writeHead(403); clientRes.end(); return }
  const check = await opts.check(hostname)
  if (!opts.registry.allows(creds, hostname)) { clientRes.writeHead(403); clientRes.end(); return }
  if (!check.allowed) {
    log('warn', 'HTTP blocked', { hostname, reason: check.reason, connection_id: creds.username })
    clientRes.writeHead(403)
    clientRes.end()
    return
  }

  log('info', 'HTTP', { hostname, port, connection_id: creds.username })

  const options = {
    // Connect to the checked address only; never re-resolve the hostname.
    hostname: check.ip,
    port,
    path: parsed.pathname + parsed.search,
    method: clientReq.method,
    // parsed.host keeps a non-default port, as Host requires (RFC 9112 §3.2).
    headers: { ...sanitizeHeaders(clientReq.headers), host: parsed.host },
  }

  const proxyReq = http.request(options, (proxyRes) => {
    clientRes.writeHead(proxyRes.statusCode ?? 200, sanitizeHeaders(proxyRes.headers))
    proxyRes.pipe(clientRes)
  })

  opts.registry.track(creds, proxyReq)
  proxyReq.setTimeout(120_000, () => proxyReq.destroy())
  proxyReq.on('close', () => { if (!clientRes.writableFinished) clientRes.destroy() })

  proxyReq.on('error', (err) => {
    log('error', 'proxy request error', { err: err.message })
    // After the response has started, a second writeHead would throw and
    // take the process down; cut the client connection instead.
    if (clientRes.headersSent) {
      clientRes.destroy()
      return
    }
    clientRes.writeHead(502)
    clientRes.end()
  })
  clientRes.on('close', () => {
    if (!clientRes.writableFinished) proxyReq.destroy()
  })

  clientReq.pipe(proxyReq)
}

// ── Server ─────────────────────────────────────────────────────────────────

/** Log and drop a handler failure instead of letting the rejection kill the process. */
function guard(handler, onError) {
  return (...args) => {
    handler(...args).catch((err) => {
      log('error', 'handler failed', { err: err instanceof Error ? err.message : String(err) })
      onError(...args)
    })
  }
}

/**
 * Build the proxy server without listening.
 * `check` defaults to resolveAndCheck; tests inject one to reach a local
 * target, which the default check always blocks.
 */
export function createProxyServer({ check = resolveAndCheck, registry = new PolicyRegistry(), controlSecret } = {}) {
  const verify = makeControlVerifier(controlSecret)
  const opts = { check, registry }
  const server = http.createServer(guard(
    async (req, res) => {
      if (req.url === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return
      }
      if (req.url?.startsWith('/v1/policies/')) {
        const chunks = []; let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 32_768) { res.writeHead(413); res.end(); return }
          chunks.push(chunk)
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        if (req.method !== 'POST' || !verify(req, raw)) { res.writeHead(401); res.end(); return }
        let result
        try {
          const body = JSON.parse(raw)
          if (req.url === '/v1/policies/register') result = registry.register(body)
          else if (req.url === '/v1/policies/revoke' && /^[A-Za-z0-9_-]{1,64}$/.test(body.connection_id)) {
            registry.revoke(body.connection_id); result = { ok: true }
          } else { res.writeHead(400); res.end(); return }
        } catch { res.writeHead(400); res.end(); return }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); return
      }
      await handleRequest(opts, req, res)
    },
    (_req, res) => {
      if (res.headersSent) res.destroy()
      else { res.writeHead(500); res.end() }
    },
  ))
  server.on('connect', guard(
    (req, socket, head) => handleConnect(opts, req, socket, head),
    (_req, socket) => socket.destroy(),
  ))
  server.once('close', () => registry.close())
  return server
}

export function startServer(port = LISTEN_PORT) {
  const secretFile = process.env['EGRESS_CONTROL_SECRET_FILE']
  const controlSecret = secretFile ? readFileSync(secretFile, 'utf8').trim() : process.env['EGRESS_CONTROL_SECRET']
  const server = createProxyServer({ controlSecret })
  server.listen(port, '0.0.0.0', () => {
    log('info', `egress-proxy listening on port ${port}`)
    if (fakeIpEnabled()) {
      log('warn', 'egress-proxy Fake-IP compatibility enabled (198.18.0.0/15 for resolved public domains only; numeric IPs and internal domains stay blocked)')
    }
  })
  process.on('SIGTERM', () => { server.closeAllConnections(); server.close(() => process.exit(0)) })
  return server
}

// Only listen when run directly (node src/main.js), not when imported by tests.
function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (isMainModule()) startServer()
