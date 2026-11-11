import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as fetchHttp } from 'undici';
import type { Connection } from '@owngate/core';
import { DomainError } from './contract.js';
/** Connection configuration is administrator-owned. Resource config cannot expand egress. */
function publicAddress(address: string): boolean {
  if (isIP(address) === 6)
    return (
      !/^(::|fe[89ab]|f[cd]|2001:db8)/i.test(address) &&
      !address.includes('.') &&
      !address.toLowerCase().includes('ffff')
    );
  const p = address.split('.').map(Number);
  return (
    p.length === 4 &&
    p.every(Number.isFinite) &&
    ![0, 10, 127].includes(p[0]!) &&
    !(p[0] === 169 && p[1] === 254) &&
    !(p[0] === 172 && p[1]! >= 16 && p[1]! <= 31) &&
    !(p[0] === 192 && p[1] === 168) &&
    p[0]! < 224 &&
    !(p[0] === 100 && p[1]! >= 64 && p[1]! <= 127)
  );
}
function retryDelay(value: string | null) {
  const seconds = Number(value ?? '1'),
    ms = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(value ?? '') - Date.now();
  return Math.min(86400000, Math.max(1000, Number.isFinite(ms) ? ms : 1000));
}
function allowedPath(pattern: string, path: string) {
  const p = pattern.split('/'),
    v = path.split('/');
  return (
    p.length === v.length &&
    p.every((part, i) =>
      part === '*' ? /^[a-zA-Z0-9_-]+$/.test(v[i] ?? '') : part === v[i],
    )
  );
}
export class DomainHttpRuntime {
  constructor(
    private connection: (id: string) => Connection | undefined,
    private credential: (
      connection: string,
      connector: string,
    ) => string | undefined = () => undefined,
  ) {}
  async request(
    connectionId: string,
    _connector: string,
    value: string,
    init: RequestInit,
  ): Promise<Response> {
    const connection = this.connection(connectionId);
    if (!connection || connection.paused)
      throw new DomainError('CONNECTION_UNAVAILABLE', 403);
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new DomainError('EGRESS_DENIED', 403);
    const endpoints = [
      connection.config['endpoint'],
      ...(Array.isArray(connection.config['allowed_endpoints'])
        ? connection.config['allowed_endpoints']
        : []),
    ].filter((v) => typeof v === 'string');
    if (
      !Array.isArray(endpoints) ||
      !endpoints.some(
        (e) =>
          typeof e === 'string' &&
          new URL(e).origin === url.origin &&
          allowedPath(new URL(e).pathname, url.pathname),
      )
    )
      throw new DomainError('EGRESS_DENIED', 403);
    const addresses = await lookup(url.hostname, { all: true });
    if (
      !addresses.length ||
      (!connection.config['allow_private'] &&
        addresses.some((a) => !publicAddress(a.address)))
    )
      throw new DomainError('EGRESS_DENIED', 403);
    if (init.method && !['GET', 'HEAD', 'POST'].includes(init.method))
      throw new DomainError('METHOD_DENIED', 403);
    const headers = new Headers(init.headers);
    for (const name of [
      'authorization',
      'cookie',
      'host',
      'proxy-authorization',
    ])
      headers.delete(name);
    const credential = this.credential(connectionId, _connector);
    if (typeof credential === 'string' && credential)
      headers.set('authorization', 'Bearer ' + credential);
    const address = addresses[0]!;
    const dispatcher = new Agent({
      connect: {
        lookup: (_host, _opts, callback) =>
          callback(null, address.address, address.family),
      },
    });
    try {
      const result = await fetchHttp(url, {
        method: init.method ?? 'GET',
        ...(init.body ? { body: init.body as string } : {}),
        headers: Object.fromEntries(headers),
        redirect: 'manual',
        dispatcher,
        signal: AbortSignal.any([
          ...(init.signal ? [init.signal] : []),
          AbortSignal.timeout(120000),
        ]),
      });
      if (result.status === 401 || result.status === 403) {
        await result.body?.cancel();
        throw new DomainError('AUTH_REQUIRED', 401);
      }
      if (result.status === 429) {
        await result.body?.cancel();
        throw new DomainError(
          'RATE_LIMITED',
          429,
          retryDelay(result.headers.get('retry-after')),
        );
      }
      if (result.status === 304 || result.status === 204) {
        await result.body?.cancel();
        void dispatcher.close();
        return new Response(null, {
          status: result.status,
          headers: new Headers(result.headers),
        });
      }
      if (!result.ok) {
        await result.body?.cancel();
        throw new DomainError('UPSTREAM_HTTP_' + result.status, 502);
      }
      const reader = result.body?.getReader();
      let bytes = 0;
      const max = 8 * 1024 * 1024;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const part = await reader?.read();
            if (!part || part.done) {
              controller.close();
              void dispatcher.close();
              return;
            }
            bytes += part.value.length;
            if (bytes > max) {
              await reader?.cancel();
              throw new DomainError('RESPONSE_LIMIT');
            }
            controller.enqueue(part.value);
          } catch (e) {
            controller.error(e);
            void dispatcher.destroy();
          }
        },
        async cancel() {
          await reader?.cancel();
          void dispatcher.destroy();
        },
      });
      return new Response(body, {
        status: result.status,
        headers: new Headers(result.headers),
      });
    } catch (error) {
      void dispatcher.destroy();
      throw error;
    }
  }
}
