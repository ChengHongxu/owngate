import { BlockList, isIP } from 'node:net'
import { domainToASCII } from 'node:url'

// Special-purpose and translation prefixes are blocked as whole ranges.
const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [
  ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001::', 32], ['2001:2::', 48], ['2001:10::', 28],
  ['2001:20::', 28], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
  ['5f00::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(address, prefix, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

// RFC 2544 range commonly used by transparent TUN proxies (Clash/Mihomo/Sing-box) in Fake-IP mode.
// Blocked by default; only permitted when an operator explicitly opts in via EGRESS_ALLOW_FAKE_IP
// and only for resolved multi-label public domain names (never IP literals or internal suffixes).
const fakeIpRange = new BlockList()
fakeIpRange.addSubnet('198.18.0.0', 15, 'ipv4')

const INTERNAL_TLDS = new Set([
  'localhost',
  'local',
  'internal',
  'localdomain',
  'lan',
  'arpa',
  'corp',
  'home',
  'intranet',
  'private',
])

/** Accept only bare IP literals; transport adapters unwrap URL brackets. */
export function publicAddress(address) {
  if (typeof address !== 'string') return false
  const family = isIP(address)
  if (family === 4) return !blocked.check(address, 'ipv4')
  if (family !== 6 || address.includes('%')) return false
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/i.exec(canonical)
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16)
    return publicAddress(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`)
  }
  return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

/** Match bare IPv4 addresses in the RFC 2544 Fake-IP pool (198.18.0.0/15). */
export function fakeIpAddress(address) {
  return typeof address === 'string' && isIP(address) === 4 && fakeIpRange.check(address, 'ipv4')
}

/**
 * Only multi-label public-looking domain names may resolve to a Fake-IP when opt-in mode is enabled.
 * Rejects IP literals, single-label hosts, and reserved/internal suffixes (e.g. .internal, .local).
 */
export function fakeIpHostnameEligible(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0 || hostname.length > 253) return false
  if (/[\s%*[\]]/.test(hostname)) return false
  const trimmed = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  if (!trimmed) return false
  const ascii = domainToASCII(trimmed.toLowerCase())
  if (!ascii || ascii.length > 253 || isIP(ascii)) return false
  const labels = ascii.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false
  }
  const tld = labels[labels.length - 1]
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return false
  return !INTERNAL_TLDS.has(tld)
}

/** Opt-in flag parser for transparent TUN Fake-IP compatibility (default false). */
export function fakeIpEnabled(env = process.env) {
  const raw = env?.['EGRESS_ALLOW_FAKE_IP']
  return typeof raw === 'string' && /^(?:1|true)$/i.test(raw.trim())
}

/** Validate every answer before selecting the address a transport will pin. */
export function checkedAddress(answers, options = false) {
  const allowPrivate = typeof options === 'boolean' ? options : options?.allowPrivate === true
  const allowFakeIp = typeof options === 'object' && options !== null && options.allowFakeIp === true
  if (!Array.isArray(answers) || !answers.length) throw new Error('Network egress denied')
  for (const answer of answers) {
    if (!answer || typeof answer.address !== 'string' || answer.address.includes('%') ||
        !isIP(answer.address) || isIP(answer.address) !== answer.family) {
      throw new Error('Network egress denied')
    }
    const allowed = allowPrivate || publicAddress(answer.address) || (allowFakeIp && fakeIpAddress(answer.address))
    if (!allowed) throw new Error('Network egress denied')
  }
  return { address: answers[0].address, family: answers[0].family }
}

/** An absent family is acceptable; resolver failures must not hide behind it. */
export function dnsFamilyAnswers(result, family) {
  if (result.status === 'rejected') {
    if (result.reason?.code === 'ENODATA' || result.reason?.code === 'ENOTFOUND') return []
    throw new Error('DNS resolution failed')
  }
  if (!Array.isArray(result.value)) throw new Error('DNS resolution failed')
  return result.value.map(address => ({ address, family }))
}
