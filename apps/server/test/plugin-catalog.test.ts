import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PLUGIN_CATALOG_DOMAIN, readRemoteCatalog, verifyCatalogIndex } from '../src/plugins/catalog.js';

const keys = generateKeyPairSync('ed25519');
const now = Date.parse('2026-11-13T00:00:00Z');
function signed(value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { bytes, signature: sign(null, Buffer.concat([Buffer.from(PLUGIN_CATALOG_DOMAIN), bytes]), keys.privateKey) };
}
const base = { apiVersion: 'owngate.catalog/v1', expires_at: '2026-11-14T00:00:00Z', releases: [] };

describe('signed remote plugin catalog', () => {
  it('verifies exact bytes, trust and expiration before accepting an index', () => {
    const { bytes, signature } = signed(base);
    expect(verifyCatalogIndex(bytes, signature, [keys.publicKey], now)).toEqual(base);
    expect(() => verifyCatalogIndex(Buffer.concat([bytes, Buffer.from(' ')]), signature, [keys.publicKey], now)).toThrow('signature');
    expect(() => verifyCatalogIndex(bytes, signature, [generateKeyPairSync('ed25519').publicKey], now)).toThrow('signature');
    expect(() => verifyCatalogIndex(bytes, signature, [keys.publicKey], now + 86_400_000)).toThrow('expired');
  });
  it.each(['http://example.com/pkg.ogp', 'https://user@example.com/pkg.ogp', 'https://example.com/pkg.ogp#x'])('rejects unsafe signed release URLs: %s', url => {
    const { bytes, signature } = signed({ ...base, releases: [{ id: 'example/library', version: '1.0.0', url, sha256: 'a'.repeat(64) }] });
    expect(() => verifyCatalogIndex(bytes, signature, [keys.publicKey], now)).toThrow('HTTPS');
  });
  it('checks package bytes and preserves query parameters on the detached signature URL', async () => {
    const archive = Buffer.from('verified by the release loader');
    const release = { id: 'example/library', version: '1.0.0', url: 'https://example.com/pkg.ogp', sha256: createHash('sha256').update(archive).digest('hex') };
    const { bytes, signature } = signed({ ...base, releases: [release] });
    const calls: string[] = [];
    let tamper = false;
    const download = async (url: string) => {
      calls.push(url);
      if (url.includes('index.json.sig')) return signature;
      if (url.includes('index.json')) return bytes;
      return tamper ? Buffer.from('tampered') : archive;
    };
    const source = { url: 'https://example.com/index.json?channel=stable', trustedKeys: [keys.publicKey] };
    expect(await readRemoteCatalog(source, now, download)).toEqual([{ release, bytes: archive }]);
    expect(calls).toContain('https://example.com/index.json.sig?channel=stable');
    tamper = true;
    await expect(readRemoteCatalog(source, now, download)).rejects.toThrow('digest');
  });
  it('does not download packages from an untrusted index', async () => {
    let calls = 0;
    const { bytes, signature } = signed(base);
    await expect(readRemoteCatalog({ url: 'https://example.com/index.json', trustedKeys: [] }, now, async () => ++calls === 1 ? bytes : signature)).rejects.toThrow('signature');
    expect(calls).toBe(2);
  });
});
