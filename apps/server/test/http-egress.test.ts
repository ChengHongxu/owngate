import { createServer } from 'node:http';
import { fetch as fetchHttp } from 'undici';
import { describe, expect, it } from 'vitest';
import { httpDispatcher, privateHttpOrigins, publicHttpAddress } from '../src/http-egress.js';

describe('HTTP address policy', () => {
  it('rejects special ranges and translation addresses in both IP families', () => {
    for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '::', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '::ffff:0:127.0.0.1', '64:ff9b::7f00:1', '2001::1', '2001:db8::1', '2002:7f00:1::', '3fff::1', 'fc00::1', 'fe80::1', 'ff02::1', 'not-an-ip']) {
      expect(publicHttpAddress(address), address).toBe(false);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect(publicHttpAddress(address), address).toBe(true);
  });
  it('rejects empty, mixed and malformed DNS answers', async () => {
    const url = new URL('https://fixture.invalid');
    for (const answers of [[], [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }], [{ address: '127.0.0.1', family: 6 }]]) {
      await expect(httpDispatcher(url, false, async () => answers)).rejects.toThrow('egress denied');
    }
    await expect(httpDispatcher(new URL('http://[::1]'))).rejects.toThrow('egress denied');
  });
  it('cancels pending DNS resolution and rejects already cancelled requests', async () => {
    const url = new URL('https://fixture.invalid');
    const controller = new AbortController();
    let finish!: (answers: { address: string; family: number }[]) => void;
    const pending = httpDispatcher(url, false, () => new Promise(resolve => { finish = resolve; }), controller.signal);
    const rejected = expect(pending).rejects.toThrow('cancelled');
    controller.abort(new Error('cancelled'));
    await rejected;
    finish([{ address: '8.8.8.8', family: 4 }]);
    let resolutions = 0;
    await expect(httpDispatcher(url, false, async () => {
      resolutions++;
      return [];
    }, controller.signal)).rejects.toThrow('cancelled');
    expect(resolutions).toBe(0);
    await expect(httpDispatcher(url, false, () => new Promise(() => {}), AbortSignal.timeout(10))).rejects.toMatchObject({ name: 'TimeoutError' });
  });
  it('connects only to the checked answer and preserves the HTTP host', async () => {
    let host = '', resolutions = 0;
    const server = createServer((request, response) => { host = request.headers.host ?? ''; response.end('checked'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const url = new URL(`http://fixture.invalid:${port}/`);
    const dispatcher = await httpDispatcher(url, true, async () => {
      resolutions++;
      return [{ address: resolutions === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }];
    });
    try {
      const response = await fetchHttp(url, { dispatcher });
      expect(await response.text()).toBe('checked');
      expect(host).toBe(`fixture.invalid:${port}`); expect(resolutions).toBe(1);
    } finally {
      await dispatcher.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it('accepts only explicit administrator-owned origins', () => {
    expect([...privateHttpOrigins('http://localhost:8080, https://internal.example/')]).toEqual(['http://localhost:8080', 'https://internal.example']);
    for (const value of ['*', 'https://example.com/path', 'https://user@example.com', 'https://example.com?x=1', 'file:///tmp']) expect(() => privateHttpOrigins(value)).toThrow();
  });
  it('blocks Fake-IP 198.18.0.0/15 by default and allows only eligible resolved domains when opted in', async () => {
    const fakeIpResolver = async () => [{ address: '198.18.0.130', family: 4 }];
    await expect(httpDispatcher(new URL('https://api.example.com/v1'), false, fakeIpResolver, undefined, false)).rejects.toThrow('egress denied');
    const dispatcher = await httpDispatcher(new URL('https://api.example.com/v1'), false, fakeIpResolver, undefined, true);
    await dispatcher.destroy();
    // Raw IP literals, internal domains, and mixed private answers stay blocked even with allowFakeIp.
    await expect(httpDispatcher(new URL('https://198.18.0.130/v1'), false, fakeIpResolver, undefined, true)).rejects.toThrow('egress denied');
    await expect(httpDispatcher(new URL('https://metadata.google.internal/'), false, fakeIpResolver, undefined, true)).rejects.toThrow('egress denied');
    await expect(httpDispatcher(new URL('https://nas.local/'), false, fakeIpResolver, undefined, true)).rejects.toThrow('egress denied');
    await expect(httpDispatcher(new URL('https://api.example.com/v1'), false, async () => [
      { address: '198.18.0.130', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ], undefined, true)).rejects.toThrow('egress denied');
  });
});
