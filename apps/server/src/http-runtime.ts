import { randomBytes } from 'node:crypto';
import { fetch as fetchHttp } from 'undici';
import { httpDispatcher } from './http-egress.js';
import type { FastifyInstance } from 'fastify';
import { err, fail, isResultEnvelope, type Connection, type Capability, type ResultEnvelope, type ExecutionEvent, type ErrorCode } from '@owngate/core';
import { compileHttpDefinition, defaultInput, renderTemplate, resolveHttpBase, executePlugin, pluginRuntimeAvailable, selectPluginConfig, PluginError, PluginModuleError, PLUGIN_ERROR_CODES, type PluginExecutorHttpMethod } from '@owngate/connector-runtime';
import { projectPluginResult } from './plugin-result.js';
import { HttpRuntimeHost, signRuntime, authorizedHttpTargets, type HttpJob, type HttpDefinition, type CodePluginJob, type CodePluginResponse } from '@owngate/runtime-http';
import type { ConnectorRegistry, ManifestEntry } from './registry.js';
import { executionRecorder } from './execution-trace.js';

interface Handle { manifest: ManifestEntry; registration: string; connection: Connection; revision: string; capability: Capability; input: unknown; definition: HttpDefinition; expiresAt: number; origin: string; reads: Set<string>; allowWrites: boolean; uses: number; abort: AbortController; authFailure?: ErrorCode; diagnostics?: (event: ExecutionEvent) => void }
const MAX_READS = 12;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PLUGIN_BYTES = 256 * 1024;

async function readResponse(response: Response, maxBytes: number): Promise<string> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) { await response.body?.cancel(); throw new Error('Response exceeds limit'); }
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
  if (reader) while (true) {
    const chunk = await reader.read(); if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > maxBytes) { await reader.cancel(); throw new Error('Response exceeds limit'); }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export class IsolatedHttpRuntime {
  private handles = new Map<string, Handle>();
  private active = new Set<AbortController>();
  private completions = new Set<Promise<void>>();
  private closing = false;
  private async drain(): Promise<void> {
    this.closing = true;
    for (const abort of this.active) abort.abort();
    await Promise.all([this.local.close(), Promise.allSettled([...this.completions])]);
    this.handles.clear();
  }
  private local = new HttpRuntimeHost();
  private brokerOrigin: string | undefined;
  private app: FastifyInstance | undefined;
  constructor(private readonly options: { registry: ConnectorRegistry; getConnection: (id: string) => Connection | undefined; runtimeUrl?: string; secret?: string; brokerOrigin?: string; privateOrigins?: ReadonlySet<string>; sanitize: (data: unknown) => unknown }) {}
  async runtimeStatus(): Promise<{ code_plugins: boolean }> {
    if (!this.options.runtimeUrl) {
      return { code_plugins: await pluginRuntimeAvailable().catch(() => false) };
    }
    if (!this.options.secret) return { code_plugins: false };
    try {
      const url = new URL('/v1/runtime-status', this.options.runtimeUrl);
      const response = await fetch(url, {
        method: 'GET',
        headers: signRuntime(this.options.secret, 'GET', url.pathname, ''),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return { code_plugins: false };
      const payload = JSON.parse(await readResponse(response, 16_384)) as { code_plugins?: unknown };
      return { code_plugins: payload?.code_plugins === true };
    } catch {
      return { code_plugins: false };
    }
  }
  async init(app: FastifyInstance) {
    this.app = app;
    // Opaque short-lived handles are credentials: never log route URLs or
    // request bodies, and never expose this endpoint through the LAN reverse proxy.
    app.post<{ Params: { handle: string }; Body: { url: string; method: string; body?: unknown } }>('/internal/http-runtime/:handle', { logLevel: 'silent', bodyLimit: PLUGIN_BYTES, schema: { body: { type: 'object', additionalProperties: false, required: ['url', 'method'], properties: { url: { type: 'string', maxLength: 8000 }, method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] }, body: {} } } } }, async (request, reply) => {
      const handle = this.handles.get(request.params.handle), current = handle && this.options.getConnection(handle.connection.id);
      if (!handle || !this.options.registry.permitsCapability(handle.connection.connector_id, handle.capability.id) || this.options.registry.getManifest(handle.connection.connector_id) !== handle.manifest || this.options.registry.capabilityVersion(handle.connection.connector_id) !== handle.registration || handle.abort.signal.aborted || handle.expiresAt <= Date.now() || !current || current.connector_id !== handle.connection.connector_id || current.paused || current.updated_at !== handle.revision || ++handle.uses > MAX_READS) return reply.status(403).send({ error: { code: 'GRANT_REVOKED', message: 'Request handle is unavailable' } });
      let url: URL;
      try { url = new URL(request.body.url); if (url.origin !== handle.origin || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid origin'); }
      catch { handle.authFailure ??= 'CAPABILITY_DISABLED'; return reply.status(403).send({ error: { code: 'CAPABILITY_DISABLED', message: 'Request handle does not permit this URL' } }); }
      if (!handle.reads.has(`${request.body.method} ${url.href}`)) {
        handle.authFailure ??= 'CAPABILITY_DISABLED';
        return reply.status(403).send({ error: { code: 'CAPABILITY_DISABLED', message: 'Request handle does not permit this URL' } });
      }
      const hasBody = Object.hasOwn(request.body, 'body') && request.body.body !== undefined;
      if (hasBody && ['GET', 'HEAD'].includes(request.body.method)) {
        handle.authFailure ??= 'CAPABILITY_DISABLED';
        return reply.status(400).send({ error: { code: 'CAPABILITY_DISABLED', message: 'GET/HEAD requests do not accept a body' } });
      }
      let serializedBody: string | undefined;
      if (hasBody) {
        serializedBody = JSON.stringify(request.body.body);
        if (serializedBody === undefined || Buffer.byteLength(serializedBody) > PLUGIN_BYTES) {
          handle.authFailure ??= 'CAPABILITY_DISABLED';
          return reply.status(400).send({ error: { code: 'CAPABILITY_DISABLED', message: 'Request body is invalid or exceeds limit' } });
        }
      }
      const credential = this.options.registry.getCredentials(current.id) ?? {}, context = { config: current.config, secret: credential, input: defaultInput(handle.input, handle.capability.input) };
      const headers: Record<string, string> = {};
      for (const [name, template] of Object.entries(handle.definition.http.headers ?? {})) {
        const rendered = renderTemplate(template, context);
        if (rendered.warnings.length) { handle.authFailure ??= 'AUTH_MISSING'; return reply.status(403).send({ error: { code: 'AUTH_MISSING', message: 'Required credential is missing' } }); }
        headers[name] = rendered.value;
      }
      if (serializedBody !== undefined && !Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
      const started = performance.now(), stepId = `http.request_${handle.uses}`;
      handle.diagnostics?.({ type: 'start', id: stepId, label: '读取站点接口响应' });
      let dispatcher: Awaited<ReturnType<typeof httpDispatcher>> | undefined;
      const signal = AbortSignal.any([handle.abort.signal, AbortSignal.timeout(Math.min(30_000, Math.max(1, handle.expiresAt - Date.now()), handle.definition.http.timeout_ms ?? 10_000))]);
      try {
        dispatcher = await httpDispatcher(url, this.options.privateOrigins?.has(url.origin) === true, undefined, signal);
        signal.throwIfAborted();
        const latest = this.options.getConnection(handle.connection.id);
        if (!latest || latest.paused || latest.updated_at !== handle.revision || latest.connector_id !== handle.connection.connector_id || this.options.registry.getManifest(latest.connector_id) !== handle.manifest || this.options.registry.capabilityVersion(latest.connector_id) !== handle.registration || !this.options.registry.permitsCapability(latest.connector_id, handle.capability.id)) return reply.status(403).send({ error: { code: 'GRANT_REVOKED', message: 'Request handle is unavailable' } });
        const response = await fetchHttp(url, { method: request.body.method, headers, ...(serializedBody !== undefined ? { body: serializedBody } : {}), redirect: 'error', dispatcher, signal });
        const text = await readResponse(response as unknown as Response, MAX_RESPONSE_BYTES); let body: unknown = text;
        const completed = this.options.getConnection(handle.connection.id);
        if (!completed || completed.paused || completed.updated_at !== handle.revision || completed.connector_id !== handle.connection.connector_id || this.options.registry.getManifest(completed.connector_id) !== handle.manifest || this.options.registry.capabilityVersion(completed.connector_id) !== handle.registration || !this.options.registry.permitsCapability(completed.connector_id, handle.capability.id)) return reply.status(403).send({ error: { code: 'GRANT_REVOKED', message: 'Request handle is unavailable' } });
        try { body = JSON.parse(text); } catch { /* Some APIs legitimately return text. */ }
        handle.diagnostics?.({ type: 'finish', id: stepId, label: '读取站点接口响应', status: response.ok ? 'success' : 'error',
          duration_ms: Math.max(0, performance.now() - started), detail: `${request.body.method} · HTTP ${response.status}`,
          ...(!response.ok ? { code: `HTTP_${response.status}` } : {}) });
        return { status: response.status, body: this.options.sanitize(body) };
      } catch (error) {
        const code = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR';
        handle.diagnostics?.({ type: 'finish', id: stepId, label: '读取站点接口响应', status: 'error',
          duration_ms: Math.max(0, performance.now() - started), detail: '站点请求未完成或响应超过读取限制', code });
        return reply.status(502).send({ error: { code, message: 'Upstream HTTP request failed' } });
      } finally { if (dispatcher) await dispatcher.destroy(); }
    });
    // Abort invocations before Fastify waits for its listener's active requests.
    // onClose runs after that wait and cannot release an invocation blocking it.
    app.addHook('preClose', async () => { await this.drain(); });
    // inject() tests have no listening port; use the same broker route through
    // app.inject while the child communicates over a private loopback listener.
    if (!this.options.runtimeUrl) {
      const { createServer } = await import('node:http');
      const broker = createServer(async (request, response) => {
        try {
          const match = /^\/internal\/http-runtime\/([a-f0-9]{64})$/.exec(request.url ?? '');
          if (request.method !== 'POST' || !match) { response.writeHead(404); response.end(); return; }
          const maxBodyBytes = this.handles.get(match[1]!)?.allowWrites ? PLUGIN_BYTES : 16_384;
          const chunks: Buffer[] = []; let size = 0;
          for await (const raw of request) { const chunk = Buffer.from(raw); size += chunk.length; if (size > maxBodyBytes) { response.writeHead(413); response.end(); return; } chunks.push(chunk); }
          const result = await app.inject({ method: 'POST', url: request.url ?? '/', headers: { 'content-type': 'application/json' }, payload: Buffer.concat(chunks).toString('utf8') });
          response.writeHead(result.statusCode, { 'content-type': 'application/json' }); response.end(result.body);
        } catch {
          // A disconnected child can abort body iteration. Close without exposing
          // the credential-bearing URL, body or error through a log or response.
          response.destroy();
        }
      });
      broker.requestTimeout = 35_000; broker.headersTimeout = 5000;
      await new Promise<void>((resolve) => broker.listen(0, '127.0.0.1', resolve));
      this.brokerOrigin = `http://127.0.0.1:${(broker.address() as { port: number }).port}`;
      app.addHook('onClose', async () => { await this.drain(); await this.local.close(); broker.closeAllConnections(); await new Promise<void>((resolve) => broker.close(() => resolve())); });
    } else {
      if (!this.options.secret || this.options.secret.length < 32 || !this.options.brokerOrigin) throw new Error('Production HTTP runtime requires a secret and explicit broker origin');
      const broker = new URL(this.options.brokerOrigin), runtime = new URL(this.options.runtimeUrl);
      if (![broker, runtime].every(url => ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash)) throw new Error('HTTP runtime and broker must use explicit HTTP origins');
      this.brokerOrigin = broker.origin;
      app.addHook('onClose', async () => { await this.drain(); });
    }
  }
  async dispatch(connection: Connection, capability: Capability, input: unknown, signal?: AbortSignal): Promise<ResultEnvelope> {
    const source = { connection_id: connection.id, connection_label: connection.label, capability_id: capability.id, support: connection.capability_states[capability.id] ?? capability.support };
    const cancelled = () => fail(err('CAPABILITY_DISABLED', 'Execution was cancelled locally; the upstream may still be running'), source);
    if (signal?.aborted || this.closing) return cancelled();
    const manifest = this.options.registry.getManifest(connection.connector_id), capDef = manifest?.compiled.capabilityDefs?.[capability.id];
    if (!this.options.registry.permitsCapability(connection.connector_id, capability.id)) return fail(err('CAPABILITY_DISABLED', 'Capability is not approved by the host'), source);
    const binding = this.options.registry.getExecutionBinding(connection.connector_id, capability.id);
    if (!binding || binding.kind !== 'http' && binding.kind !== 'code') return fail(err('CAPABILITY_UNSUPPORTED', 'Capability is not bound to an HTTP or code executor'), source);
    const plugin = binding.kind === 'code' ? this.options.registry.getBoundPluginRuntime(connection.connector_id, capability.id) : undefined;
    if (binding.kind === 'code' && !plugin) return fail(err('CAPABILITY_UNSUPPORTED', 'The bound code package is unavailable'), source);
    const registration = this.options.registry.capabilityVersion(connection.connector_id);
    if (!manifest || !capDef?.request || (!manifest.compiled.http && (!plugin || plugin.requires?.includes('http')))) return fail(err('CAPABILITY_UNSUPPORTED', 'This connector has no required HTTP implementation'), source);
    if (binding.kind === 'http' && (binding.implementation === 'host-adapter'
      ? binding.connector_id !== connection.connector_id || capDef.request.method !== 'ADAPTER'
      : capDef.request.method === 'ADAPTER')) return fail(err('CAPABILITY_UNSUPPORTED', 'HTTP declaration no longer matches its execution binding'), source);
    const allowWrites = manifest.plugin !== undefined;
    const isReadQuery = capability.kind === 'query' && capability.effect === 'read';
    const requestMethod = capDef.request.method;
    if (isReadQuery) {
      if (!['GET', 'HEAD', 'ADAPTER'].includes(requestMethod)) return fail(err('CAPABILITY_DISABLED', 'Only read-only HTTP requests are available'), source);
    } else if (!allowWrites || capability.kind !== 'action' || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'ADAPTER'].includes(requestMethod)) {
      return fail(err('CAPABILITY_DISABLED', 'Only read-only HTTP requests are available'), source);
    }
    const http = manifest.compiled.http;
    let broker: { origin: string; definition: HttpDefinition; reads: Set<string> } | undefined;
    if (http) {
      if (!this.brokerOrigin) return fail(err('CAPABILITY_UNSUPPORTED', 'HTTP broker is unavailable'), source);
      let origin: string;
      try { origin = resolveHttpBase(http.base, connection.config).origin; }
      catch { return fail(err('INVALID_PARAMS', 'Invalid HTTP site origin'), source); }
      const definition = compileHttpDefinition(http, capDef);
      try { broker = { origin, definition, reads: authorizedHttpTargets(connection, capability, input, definition, { allowWrites }) }; }
      catch { return fail(err('INVALID_PARAMS', 'Invalid declared HTTP request path'), source); }
    }
    const timeout = Math.min(60_000, Math.max(1000, (http?.timeout_ms ?? 10_000) * 2 + 3000)), id = randomBytes(32).toString('hex');
    if (this.active.size >= 256) return fail(err('RATE_LIMITED', 'Too many connector queries are running; retry later'), source);
    const revision = connection.updated_at, connectorId = connection.connector_id;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const diagnostics = executionRecorder();
    this.active.add(abort);
    let complete!: () => void;
    const completion = new Promise<void>(resolve => { complete = resolve; });
    this.completions.add(completion);
    if (broker) this.handles.set(id, { manifest, registration, connection, capability, input, ...broker, allowWrites: allowWrites && !isReadQuery, revision: connection.updated_at, expiresAt: Date.now() + timeout, uses: 0, abort,
      ...(diagnostics ? { diagnostics } : {}) });
    let brokerError: ErrorCode | undefined;
    try {
      if (plugin) {
        // Pass only selected nonsecret settings, caller input and resolved targets.
        // Header templates, credentials and the broker handle remain host-owned.
        const current = (): boolean => {
          const latest = this.options.getConnection(connection.id);
          return !abort.signal.aborted && !!latest && !latest.paused && latest.updated_at === revision && latest.connector_id === connectorId
            && this.options.registry.getBoundPluginRuntime(connectorId, capability.id) === plugin && this.options.registry.capabilityVersion(connectorId) === registration && this.options.registry.getManifest(connectorId) === manifest
            && this.options.registry.permitsCapability(connectorId, capability.id);
        };
        if (!current()) return fail(err('GRANT_REVOKED', 'Connection or plugin is unavailable'), source);
        const httpTargets = [...(broker?.reads ?? [])].map(read => {
          const separator = read.indexOf(' ');
          return { method: read.slice(0, separator) as PluginExecutorHttpMethod, url: read.slice(separator + 1) };
        });
        let config: Record<string, string | number | boolean> | undefined;
        try { if (plugin.config) config = selectPluginConfig(plugin.config, manifest.compiled, connection.config); }
        catch { return fail(err('INVALID_PARAMS', 'Invalid declared plugin configuration'), source); }
        if (this.options.runtimeUrl) {
          if (broker && !this.brokerOrigin) return fail(err('CAPABILITY_UNSUPPORTED', 'HTTP broker is unavailable'), source);
          const files: Record<string, string> = {};
          for (const [path, bytes] of plugin.package.files) files[path] = Buffer.from(bytes).toString('base64');
          const job: CodePluginJob = {
            ...(plugin.release_digest ? { release_digest: plugin.release_digest } : {}),
            entrypoint: plugin.entrypoint,
            capability_id: capability.id,
            input,
            ...(config === undefined ? {} : { config }),
            ...(plugin.requires ? { requires: [...plugin.requires] } : {}),
            http_targets: httpTargets,
            files,
            ...(broker ? { broker_url: `${this.brokerOrigin!.replace(/\/$/, '')}/internal/http-runtime/${id}` } : {}),
            timeout_ms: timeout,
            max_input_bytes: PLUGIN_BYTES,
            max_output_bytes: PLUGIN_BYTES,
            max_broker_requests: MAX_READS,
          };
          const url = new URL('/v1/execute-plugin', this.options.runtimeUrl);
          const body = JSON.stringify(job);
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...signRuntime(this.options.secret!, 'POST', url.pathname, body) },
            body,
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeout + 2000)]),
          });
          if (!response.ok) throw new Error('CONNECTOR_CRASHED');
          const parsed = JSON.parse(await readResponse(response, MAX_RESPONSE_BYTES)) as CodePluginResponse;
          if (!parsed || typeof parsed !== 'object' || !('outcome' in parsed)) throw new Error('CONNECTOR_CRASHED');
          if (signal?.aborted) return cancelled();
          if (!current()) return fail(err('GRANT_REVOKED', 'Connection or plugin changed during execution'), source);
          const handleFailure = this.handles.get(id)?.authFailure;
          if (handleFailure) return fail(err(handleFailure, 'HTTP request could not be authorized or completed'), source);
          if (parsed.outcome === 'ok') return projectPluginResult(parsed.value, capability, source, this.options.sanitize);
          if (parsed.outcome === 'plugin_error') {
            if (!PLUGIN_ERROR_CODES.includes(parsed.code)) throw new Error('CONNECTOR_CRASHED');
            throw new PluginError(parsed.code);
          }
          if (parsed.outcome === 'module_error') {
            if (parsed.code !== 'MODULE_RESULT_INVALID' && parsed.code !== 'MODULE_RECONCILE_UNSUPPORTED') throw new Error('CONNECTOR_CRASHED');
            throw new PluginModuleError(parsed.code);
          }
          if (parsed.outcome === 'error') {
            if (parsed.code === 'UPSTREAM_TIMEOUT') throw new Error('UPSTREAM_TIMEOUT');
            if (parsed.code === 'AUTH_MISSING' || parsed.code === 'GRANT_REVOKED' || parsed.code === 'CAPABILITY_DISABLED' || parsed.code === 'UPSTREAM_ERROR') {
              brokerError = parsed.code;
            }
            throw new Error(parsed.code || 'CONNECTOR_CRASHED');
          }
          throw new Error('CONNECTOR_CRASHED');
        }
        const { config: selectedKeys, ...executable } = plugin;
        const data = await executePlugin({ ...executable, ...(plugin.release_digest ? { cacheKey: plugin.release_digest } : {}), ...(config === undefined ? {} : { config }), capabilityId: capability.id, input, httpTargets,
          signal: abort.signal, timeoutMs: timeout, maxInputBytes: PLUGIN_BYTES, maxOutputBytes: PLUGIN_BYTES, maxBrokerRequests: MAX_READS,
          ...(broker ? { httpRequest: async (request: unknown, signal: AbortSignal) => {
            const revoke = () => abort.abort();
            signal.addEventListener('abort', revoke, { once: true });
            try {
              signal.throwIfAborted();
              if (!current()) { brokerError = 'GRANT_REVOKED'; throw new Error('Request revoked'); }
              if (!request || typeof request !== 'object' || Array.isArray(request)
                || Object.keys(request).some(key => key !== 'method' && key !== 'url' && key !== 'body')) {
                brokerError = 'CAPABILITY_DISABLED'; throw new Error('Invalid plugin HTTP request');
              }
              const record = request as Record<string, unknown>;
              if (typeof record['method'] !== 'string' || typeof record['url'] !== 'string') {
                brokerError = 'CAPABILITY_DISABLED'; throw new Error('Invalid plugin HTTP request');
              }
              if (Object.hasOwn(record, 'body') && record['body'] !== undefined && ['GET', 'HEAD'].includes(record['method'])) {
                brokerError = 'CAPABILITY_DISABLED'; throw new Error('GET/HEAD requests do not accept a body');
              }
              const payloadString = JSON.stringify(request);
              if (payloadString === undefined || Buffer.byteLength(payloadString) > PLUGIN_BYTES) {
                brokerError = 'CAPABILITY_DISABLED'; throw new Error('HTTP broker request exceeds limit');
              }
              // app.inject exercises the exact same schema and authorization route as
              // HTTP workers, without exposing the handle or another network listener.
              const response = await this.app!.inject({ method: 'POST', url: `/internal/http-runtime/${id}`, headers: { 'content-type': 'application/json' }, payload: payloadString });
              if (Buffer.byteLength(response.body) > PLUGIN_BYTES) throw new Error('Broker response exceeds plugin limit');
              const payload = response.json() as { error?: { code?: string } };
              if (response.statusCode !== 200) {
                const code = payload.error?.code;
                // Cancellation itself invalidates the handle. The catch path checks
                // actual connection and grant changes independently of this signal.
                if (signal.aborted && (code === 'GRANT_REVOKED' || code === 'UPSTREAM_TIMEOUT' || code === 'UPSTREAM_ERROR')) signal.throwIfAborted();
                if (!brokerError || brokerError === 'UPSTREAM_TIMEOUT' || brokerError === 'UPSTREAM_ERROR')
                  brokerError = code === 'AUTH_MISSING' || code === 'GRANT_REVOKED' || code === 'UPSTREAM_TIMEOUT' || code === 'UPSTREAM_ERROR' ? code : 'CAPABILITY_DISABLED';
                throw new Error('HTTP broker rejected request');
              }
              signal.throwIfAborted();
              if (!current()) { brokerError = 'GRANT_REVOKED'; throw new Error('Request revoked'); }
              return payload;
            } finally { signal.removeEventListener('abort', revoke); }
          } } : {}),
        });
        if (signal?.aborted) return cancelled();
        if (!current()) return fail(err('GRANT_REVOKED', 'Connection or plugin changed during execution'), source);
        // Adapters may recover from optional upstream reads, but cannot suppress authorization failures.
        if (brokerError && brokerError !== 'UPSTREAM_ERROR' && brokerError !== 'UPSTREAM_TIMEOUT') return fail(err(brokerError, 'HTTP read could not be authorized or completed'), source);
        return projectPluginResult(data.value, capability, source, this.options.sanitize);
      }
      const current = (): boolean => {
        const latest = this.options.getConnection(connection.id);
        return !abort.signal.aborted && !!latest && !latest.paused && latest.updated_at === revision
          && latest.connector_id === connectorId && this.options.registry.capabilityVersion(connectorId) === registration && this.options.registry.getManifest(connection.connector_id) === manifest
          && this.options.registry.permitsCapability(connectorId, capability.id);
      };
      if (!current()) return fail(err('GRANT_REVOKED', 'Connection or plugin is unavailable'), source);
      if (!broker || !this.brokerOrigin) return fail(err('CAPABILITY_UNSUPPORTED', 'HTTP broker is unavailable'), source);
      const { definition } = broker;
      const job: HttpJob = { connection: structuredClone(connection), capability, input, definition: { ...definition, http: { ...definition.http, headers: {} } }, broker_url: `${this.brokerOrigin.replace(/\/$/, '')}/internal/http-runtime/${id}`, timeout_ms: timeout, ...(allowWrites && !isReadQuery ? { allow_writes: true } : {}) };
      if (!this.options.runtimeUrl) {
        const result = await this.local.execute(job, abort.signal);
        if (signal?.aborted) return cancelled();
        return current() ? { ...result, source } : fail(err('GRANT_REVOKED', 'Connection or plugin changed during execution'), source);
      }
      const url = new URL('/v1/execute', this.options.runtimeUrl), body = JSON.stringify(job);
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...signRuntime(this.options.secret!, 'POST', url.pathname, body) }, body, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeout + 1000)]) });
      if (!response.ok) { const error = await response.json().catch(() => null) as { code?: string } | null; throw new Error(error?.code ?? 'CONNECTOR_CRASHED'); }
      const result: unknown = JSON.parse(await readResponse(response, MAX_RESPONSE_BYTES * 2));
      if (!isResultEnvelope(result)) throw new Error('CONNECTOR_CRASHED');
      if (signal?.aborted) return cancelled();
      return current() ? { ...result, source } : fail(err('GRANT_REVOKED', 'Connection or plugin changed during execution'), source);
    } catch (error) {
      if (signal?.aborted) return cancelled();
      const latest = this.options.getConnection(connection.id);
      if (!latest || latest.paused || latest.updated_at !== revision || latest.connector_id !== connectorId || (plugin && this.options.registry.getBoundPluginRuntime(connectorId, capability.id) !== plugin) || this.options.registry.capabilityVersion(connectorId) !== registration || this.options.registry.getManifest(connectorId) !== manifest || !this.options.registry.permitsCapability(connectorId, capability.id)) return fail(err('GRANT_REVOKED', 'Connection or plugin changed during execution'), source);
      const authorizationError = brokerError && brokerError !== 'UPSTREAM_TIMEOUT' && brokerError !== 'UPSTREAM_ERROR' ? brokerError : undefined;
      const code = authorizationError ?? (error instanceof PluginError ? error.code : error instanceof PluginModuleError && error.code === 'MODULE_RESULT_INVALID' ? 'PARSE_FAILED' : error instanceof Error && (error.message === 'UPSTREAM_TIMEOUT' || error.message === 'Plugin execution timed out' || error.name === 'TimeoutError') ? 'UPSTREAM_TIMEOUT' : brokerError ?? 'CONNECTOR_CRASHED');
      return fail(err(code, 'HTTP connector did not complete; check this connection or retry later'), source);
    }
    finally { signal?.removeEventListener('abort', cancel); abort.abort(); this.active.delete(abort); this.handles.delete(id); this.completions.delete(completion); complete(); }
  }
}
