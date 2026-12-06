import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  clearPluginExecutorCache,
  executePlugin,
  PluginError,
  PluginModuleError,
  pluginRuntimeAvailable,
  type PluginExecutorHttpMethod,
} from '@owngate/connector-runtime';
import { HttpRuntimeHost } from './host.js';
import { RuntimeAuth } from './auth.js';
import type { CodePluginJob, CodePluginResponse, HttpJob } from './types.js';

const MAX_HTTP_JOB_BYTES = 256 * 1024;
const MAX_CODE_PLUGIN_JOB_BYTES = 10 * 1024 * 1024;
const DEFAULT_PLUGIN_IPC_BYTES = 256 * 1024;
const ALLOWED_HTTP_METHODS = new Set<string>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_WRITE_JOB_METHODS = new Set<string>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'ADAPTER']);
const READ_JOB_METHODS = new Set<string>(['GET', 'HEAD', 'ADAPTER']);

class PayloadTooLargeError extends Error {}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new PayloadTooLargeError();
    buffers.push(buffer);
  }
  return Buffer.concat(buffers).toString('utf8');
}

async function readLimitedResponse(response: Response, maxBytes: number): Promise<string> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel();
    throw new Error('Broker response exceeds plugin limit');
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('Broker response exceeds plugin limit');
      }
      chunks.push(chunk.value);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function assertBrokerCallback(rawUrl: unknown, brokerOrigin: string): string {
  if (typeof rawUrl !== 'string') throw new Error('Invalid callback');
  const callback = new URL(rawUrl);
  if (callback.origin !== brokerOrigin || callback.username || callback.password
    || !/^\/internal\/http-runtime\/[a-f0-9]{64}$/.test(callback.pathname)
    || callback.search || callback.hash) {
    throw new Error('Invalid callback');
  }
  return callback.href;
}

function decodePluginFiles(rawFiles: unknown): Map<string, Buffer> {
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) throw new Error('Invalid plugin files');
  const entries = Object.entries(rawFiles as Record<string, unknown>);
  if (!entries.length || entries.length > 2000) throw new Error('Invalid plugin file count');
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  for (const [path, encoded] of entries) {
    if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(MAX_CODE_PLUGIN_JOB_BYTES / 3)) {
      throw new Error('Invalid plugin file encoding');
    }
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.toString('base64') !== encoded) throw new Error('Invalid plugin file base64');
    totalBytes += decoded.byteLength;
    if (totalBytes > MAX_CODE_PLUGIN_JOB_BYTES) throw new Error('Plugin files exceed 10 MiB limit');
    files.set(path, decoded);
  }
  return files;
}

export interface HttpRuntimeServerOptions {
  secret: string;
  brokerOrigin: string;
  dropPrivileges?: boolean;
  host?: HttpRuntimeHost;
  checkCodePlugins?: () => Promise<boolean>;
}

export function createHttpRuntimeServer(options: HttpRuntimeServerOptions): { server: Server; host: HttpRuntimeHost; close: () => Promise<void> } {
  if (options.secret.length < 32) throw new Error('HTTP runtime requires an independent control secret');
  const brokerOrigin = new URL(options.brokerOrigin).origin;
  const auth = new RuntimeAuth(options.secret);
  const dropPrivileges = options.dropPrivileges ?? false;
  const host = options.host ?? new HttpRuntimeHost({ dropPrivileges });
  const checkCodePlugins = options.checkCodePlugins ?? (() => pluginRuntimeAvailable({ dropPrivileges }));

  const server = createServer(async (request, response) => {
    const pathname = request.url ?? '';
    if (request.method === 'GET' && pathname === '/health') {
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
      return;
    }

    if (request.method === 'GET' && pathname === '/v1/runtime-status') {
      if (!auth.verify(request.headers, 'GET', '/v1/runtime-status', '')) {
        response.writeHead(401);
        response.end();
        return;
      }
      const codePlugins = await checkCodePlugins().catch(() => false);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ ok: true, code_plugins: codePlugins }));
      return;
    }

    if (request.method === 'POST' && pathname === '/v1/execute') {
      let body: string;
      try { body = await readBody(request, MAX_HTTP_JOB_BYTES); }
      catch (error) {
        response.writeHead(error instanceof PayloadTooLargeError ? 413 : 400);
        response.end();
        return;
      }
      if (!auth.verify(request.headers, 'POST', '/v1/execute', body)) { response.writeHead(401); response.end(); return; }
      let job: HttpJob;
      try {
        job = JSON.parse(body) as HttpJob;
        assertBrokerCallback(job.broker_url, brokerOrigin);
        if (!job.connection?.connector_id || JSON.stringify(job.definition?.http?.headers ?? {}) !== '{}') {
          throw new Error('Invalid job headers or connection');
        }
        const method = job.definition?.request?.method;
        const isReadQuery = job.capability?.kind === 'query' && job.capability?.effect === 'read';
        if (job.allow_writes === true) {
          if (isReadQuery) {
            if (!READ_JOB_METHODS.has(method)) throw new Error('Invalid read job method');
          } else if (job.capability?.kind !== 'action' || !ALLOWED_WRITE_JOB_METHODS.has(method)) {
            throw new Error('Invalid write job');
          }
        } else if (!READ_JOB_METHODS.has(method) || !isReadQuery) {
          throw new Error('Invalid read job');
        }
      } catch { response.writeHead(400); response.end(); return; }
      response.setHeader('content-type', 'application/json');
      const abort = new AbortController();
      const disconnected = () => { if (!response.writableFinished) abort.abort(); };
      response.once('close', disconnected);
      try {
        if (response.destroyed) abort.abort();
        const result = await host.execute(job, abort.signal);
        if (!response.destroyed) response.end(JSON.stringify(result));
      } catch (error) {
        if (!response.destroyed) {
          response.writeHead(502);
          response.end(JSON.stringify({ code: error instanceof Error && error.message === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'CONNECTOR_CRASHED' }));
        }
      } finally { response.removeListener('close', disconnected); }
      return;
    }

    if (request.method === 'POST' && pathname === '/v1/execute-plugin') {
      let body: string;
      try { body = await readBody(request, MAX_CODE_PLUGIN_JOB_BYTES); }
      catch (error) {
        response.writeHead(error instanceof PayloadTooLargeError ? 413 : 400);
        response.end();
        return;
      }
      if (!auth.verify(request.headers, 'POST', '/v1/execute-plugin', body)) { response.writeHead(401); response.end(); return; }
      let job: CodePluginJob;
      let files: Map<string, Buffer>;
      let brokerUrl: string | undefined;
      try {
        job = JSON.parse(body) as CodePluginJob;
        if (!job || typeof job !== 'object' || Array.isArray(job)) throw new Error('Invalid plugin job');
        if (typeof job.entrypoint !== 'string' || !job.entrypoint || job.entrypoint.length > 512) throw new Error('Invalid entrypoint');
        if (typeof job.capability_id !== 'string' || !job.capability_id || job.capability_id.length > 256) throw new Error('Invalid capability_id');
        if (job.release_digest !== undefined && (typeof job.release_digest !== 'string' || !/^[a-f0-9]{64}$/.test(job.release_digest))) {
          throw new Error('Invalid release_digest');
        }
        if (typeof job.timeout_ms !== 'number' || !Number.isSafeInteger(job.timeout_ms) || job.timeout_ms < 100 || job.timeout_ms > 60_000) {
          throw new Error('Invalid timeout_ms');
        }
        if (job.broker_url !== undefined) brokerUrl = assertBrokerCallback(job.broker_url, brokerOrigin);
        if (job.requires !== undefined && (!Array.isArray(job.requires) || job.requires.length > 1 || job.requires.some(r => r !== 'http'))) {
          throw new Error('Invalid requires');
        }
        if (job.requires?.includes('http') && !brokerUrl) throw new Error('Missing broker_url');
        if (job.http_targets !== undefined) {
          if (!Array.isArray(job.http_targets) || job.http_targets.length > 11) throw new Error('Invalid http_targets');
          for (const target of job.http_targets) {
            if (!target || typeof target !== 'object' || Array.isArray(target) || !ALLOWED_HTTP_METHODS.has(target.method) || typeof target.url !== 'string') {
              throw new Error('Invalid http_target');
            }
          }
        }
        files = decodePluginFiles(job.files);
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }

      response.setHeader('content-type', 'application/json');
      const abort = new AbortController();
      const disconnected = () => { if (!response.writableFinished) abort.abort(); };
      response.once('close', disconnected);
      let brokerError: string | undefined;
      const maxInputBytes = job.max_input_bytes ?? DEFAULT_PLUGIN_IPC_BYTES;
      const maxOutputBytes = job.max_output_bytes ?? DEFAULT_PLUGIN_IPC_BYTES;
      const maxBrokerRequests = job.max_broker_requests ?? 32;
      try {
        if (response.destroyed) abort.abort();
        const result = await executePlugin({
          package: { files },
          entrypoint: job.entrypoint,
          capabilityId: job.capability_id,
          input: job.input,
          ...(job.release_digest ? { cacheKey: job.release_digest } : {}),
          ...(job.execution ? { execution: job.execution } : {}),
          ...(job.config !== undefined ? { config: job.config } : {}),
          ...(job.requires ? { requires: job.requires } : {}),
          ...(job.http_targets ? { httpTargets: job.http_targets as Array<{ method: PluginExecutorHttpMethod; url: string }> } : {}),
          timeoutMs: job.timeout_ms,
          maxInputBytes,
          maxOutputBytes,
          maxBrokerRequests,
          ...(dropPrivileges ? { dropPrivileges: true } : {}),
          signal: abort.signal,
          ...(brokerUrl ? {
            httpRequest: async (pluginReq: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              if (!pluginReq || typeof pluginReq !== 'object' || Array.isArray(pluginReq)
                || Object.keys(pluginReq).some(key => key !== 'method' && key !== 'url' && key !== 'body')) {
                brokerError = 'CAPABILITY_DISABLED';
                throw new Error('Invalid plugin HTTP request');
              }
              const record = pluginReq as Record<string, unknown>;
              if (typeof record['method'] !== 'string' || !ALLOWED_HTTP_METHODS.has(record['method']) || typeof record['url'] !== 'string') {
                brokerError = 'CAPABILITY_DISABLED';
                throw new Error('Invalid plugin HTTP request');
              }
              if (Object.hasOwn(record, 'body') && record['body'] !== undefined && ['GET', 'HEAD'].includes(record['method'])) {
                brokerError = 'CAPABILITY_DISABLED';
                throw new Error('GET/HEAD requests do not accept a body');
              }
              const forwardPayload: Record<string, unknown> = { method: record['method'], url: record['url'] };
              if (Object.hasOwn(record, 'body') && record['body'] !== undefined) forwardPayload['body'] = record['body'];
              const serialized = JSON.stringify(forwardPayload);
              if (serialized === undefined || Buffer.byteLength(serialized) > maxInputBytes) {
                brokerError = 'CAPABILITY_DISABLED';
                throw new Error('HTTP broker request exceeds limit');
              }
              const brokerResponse = await fetch(brokerUrl!, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: serialized,
                signal: AbortSignal.any([reqSignal, abort.signal, AbortSignal.timeout(Math.min(job.timeout_ms, 30_000))]),
              });
              const text = await readLimitedResponse(brokerResponse, maxInputBytes);
              const payload = JSON.parse(text) as { error?: { code?: string } };
              if (!brokerResponse.ok) {
                const code = payload.error?.code;
                if (reqSignal.aborted && (code === 'GRANT_REVOKED' || code === 'UPSTREAM_TIMEOUT' || code === 'UPSTREAM_ERROR')) {
                  reqSignal.throwIfAborted();
                }
                if (!brokerError || brokerError === 'UPSTREAM_TIMEOUT' || brokerError === 'UPSTREAM_ERROR') {
                  brokerError = code === 'AUTH_MISSING' || code === 'GRANT_REVOKED' || code === 'UPSTREAM_TIMEOUT' || code === 'UPSTREAM_ERROR'
                    ? code : 'CAPABILITY_DISABLED';
                }
                throw new Error('HTTP broker rejected request');
              }
              reqSignal.throwIfAborted();
              return payload;
            },
          } : {}),
        });
        const responsePayload: CodePluginResponse = brokerError && brokerError !== 'UPSTREAM_ERROR' && brokerError !== 'UPSTREAM_TIMEOUT'
          ? { outcome: 'error', code: brokerError }
          : { outcome: 'ok', value: result.value };
        if (!response.destroyed) response.end(JSON.stringify(responsePayload));
      } catch (error) {
        if (!response.destroyed) {
          const authError = brokerError && brokerError !== 'UPSTREAM_ERROR' && brokerError !== 'UPSTREAM_TIMEOUT' ? brokerError : undefined;
          let responsePayload: CodePluginResponse;
          if (authError) {
            responsePayload = { outcome: 'error', code: authError };
          } else if (error instanceof PluginError) {
            responsePayload = { outcome: 'plugin_error', code: error.code };
          } else if (error instanceof PluginModuleError) {
            responsePayload = { outcome: 'module_error', code: error.code };
          } else if (error instanceof Error && (error.message === 'Plugin execution timed out' || error.message === 'UPSTREAM_TIMEOUT' || error.name === 'TimeoutError')) {
            responsePayload = { outcome: 'error', code: 'UPSTREAM_TIMEOUT' };
          } else {
            responsePayload = { outcome: 'error', code: brokerError ?? 'CONNECTOR_CRASHED' };
          }
          response.end(JSON.stringify(responsePayload));
        }
      } finally { response.removeListener('close', disconnected); }
      return;
    }

    response.writeHead(404);
    response.end();
  });

  server.headersTimeout = 5000;
  server.requestTimeout = 65_000;

  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>(resolveClose => {
    server.closeAllConnections();
    server.close(() => {
      void Promise.all([host.close(), clearPluginExecutorCache()]).then(() => resolveClose());
    });
  });

  return { server, host, close };
}

const entryArg = process.argv[1];
const isMain = entryArg !== undefined && import.meta.url === pathToFileURL(resolve(entryArg)).href;

if (isMain) {
  const secretFile = process.env['HTTP_RUNTIME_SECRET_FILE'];
  const secret = process.env['HTTP_RUNTIME_SECRET'] ?? (secretFile ? readFileSync(secretFile, 'utf8').trim() : '');
  if (secretFile) {
    const stat = statSync(secretFile);
    if ((stat.mode & 0o077) !== 0 || stat.uid === 65534) {
      throw new Error('Runtime control secret must be private and unreadable by adapter uid 65534');
    }
  }
  const brokerOrigin = process.env['HTTP_BROKER_ORIGIN'] ?? 'http://server:3000';
  const runtime = createHttpRuntimeServer({ secret, brokerOrigin, dropPrivileges: true });
  runtime.server.listen(Number(process.env['HTTP_RUNTIME_PORT'] ?? 5000), '0.0.0.0');
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void runtime.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
