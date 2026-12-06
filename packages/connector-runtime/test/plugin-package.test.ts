import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { Ajv } from 'ajv';
import { createPluginPackage, verifyPluginPackage, PLUGIN_PACKAGE_LIMITS, PLUGIN_RELEASE_DOMAIN, pluginReleaseSchema, pluginReleaseJsonSchema } from '../src/plugin-package.js';

const identity = { apiVersion: 'owngate.plugin/v1', id: 'example/library', version: '1.2.3', publisher: 'example', connectors: [] };
const keys = generateKeyPairSync('ed25519');
const trust = { example: [keys.publicKey] };
function payload(yaml = false): Map<string, Buffer> {
  return new Map([[yaml ? 'plugin.yaml' : 'plugin.json', Buffer.from(yaml ? stringify(identity) : JSON.stringify(identity))], ['assets/info.txt', Buffer.from('hello')]]);
}
function packageBytes(): Buffer { return createPluginPackage(payload()); }
// Construct tar records independently so malformed inputs do not rely on writer acceptance.
function record(path: string, content: Buffer, type = '0', declaredSize = content.length): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0, 100);
  header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
  header.write(declaredSize.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136); header.write(type, 156); header.write('ustar\0', 257); header.write('00', 263);
  checksum(header);
  return Buffer.concat([header, content, Buffer.alloc((512 - content.length % 512) % 512)]);
}
function checksum(header: Buffer): void {
  header.fill(32, 148, 156);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
}
function tar(files: ReadonlyMap<string, Buffer>): Buffer {
  return Buffer.concat([...files].map(([path, bytes]) => record(path, bytes)).concat(Buffer.alloc(1024)));
}
function unpack(): Map<string, Buffer> { return verifyPluginPackage(packageBytes(), { allowUnsigned: true }).files; }
function releaseEdit(files: Map<string, Buffer>, update: (release: Record<string, unknown>) => void): void {
  const release = JSON.parse(files.get('release.json')!.toString()) as Record<string, unknown>;
  update(release); files.set('release.json', Buffer.from(JSON.stringify(release)));
}
const unsigned = { allowUnsigned: true };

describe('secure .ogp packages', () => {
  it('roundtrips JSON and YAML, binary data, UTF-8 and ustar prefixes deterministically', () => {
    for (const yaml of [false, true]) {
      const input = payload(yaml); const path = 'assets/' + 'a'.repeat(98) + '/é.bin';
      input.set(path, Buffer.from([0, 255, 128]));
      const archive = createPluginPackage(input, { signingKey: keys.privateKey });
      expect(createPluginPackage(new Map([...input].reverse()), { signingKey: keys.privateKey })).toEqual(archive);
      const result = verifyPluginPackage(archive, { trustedKeys: trust });
      expect(result.manifest).toEqual(identity); expect(result.signed).toBe(true); expect(result.publisher).toBe('example');
      for (const [name, bytes] of input) expect(result.files.get(name)).toEqual(bytes);
      expect(result.release.files.map(file => file.path)).toEqual([...input.keys()].sort());
      expect(result.digest).toBe(createHash('sha256').update(result.files.get('release.json')!).digest('hex'));
      archive.fill(0); expect(result.files.get(path)).toEqual(Buffer.from([0, 255, 128]));
    }
  });
  it('rejects invalid manifest versions before release checks in independently constructed archives', () => {
    for (const yaml of [false, true]) {
      for (const version of ['01.2.3', '1.2.3-01', '^1.2.3', `1.2.3+${'a'.repeat(195)}`, null, 123]) {
        const manifest = { ...identity, version };
        const files = new Map([[yaml ? 'plugin.yaml' : 'plugin.json', Buffer.from(yaml ? stringify(manifest) : JSON.stringify(manifest))]]);
        expect(() => verifyPluginPackage(tar(files), unsigned)).toThrow('Invalid plugin manifest identity or version');
      }
    }
  });
  it('aligns release structure validation across Zod, JSON Schema and package verification', () => {
    const validate = new Ajv({ strict: true }).compile(pluginReleaseJsonSchema);
    expect(pluginReleaseJsonSchema['$id']).toBe('owngate.release/v1');
    const release = verifyPluginPackage(packageBytes(), unsigned).release;
    expect(validate(release)).toBe(true);
    expect(pluginReleaseSchema.parse(release)).toEqual(release);
    const invalid: unknown[] = [null, [], {}, { ...release, extra: true }];
    for (const field of ['apiVersion', 'id', 'version', 'publisher', 'files']) {
      const missing = { ...release } as Record<string, unknown>; delete missing[field]; invalid.push(missing);
      for (const value of [null, true, 1, {}, field === 'files' ? 'files' : []]) invalid.push({ ...release, [field]: value });
    }
    invalid.push({ ...release, apiVersion: 'owngate.release/v2' });
    const file = release.files[0]!;
    for (const entry of [null, [], {}, { ...file, extra: true },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '5', null].map(size => ({ ...file, size })),
      ...['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), null].map(sha256 => ({ ...file, sha256 })),
      { ...file, path: 1 }, ...['path', 'size', 'sha256'].map(field => {
        const missing = { ...file } as Record<string, unknown>; delete missing[field]; return missing;
      }),
    ]) invalid.push({ ...release, files: [entry] });
    for (const raw of invalid) {
      expect(validate(raw), JSON.stringify(raw)).toBe(false);
      expect(pluginReleaseSchema.safeParse(raw).success).toBe(false);
      const files = unpack(); files.set('release.json', Buffer.from(JSON.stringify(raw)));
      expect(() => verifyPluginPackage(tar(files), unsigned)).toThrow();
    }
    for (const size of [0, Number.MAX_SAFE_INTEGER]) {
      const raw = { ...release, files: [{ ...file, size }] };
      expect(validate(raw)).toBe(true);
      expect(pluginReleaseSchema.safeParse(raw).success).toBe(true);
    }
  });
  it('keeps package semantics separate from the public release structure schema', () => {
    const validate = new Ajv({ strict: true }).compile(pluginReleaseJsonSchema);
    for (const change of [
      (release: Record<string, unknown>) => { release['id'] = 'other/library'; },
      (release: Record<string, unknown>) => { (release['files'] as unknown[]).reverse(); },
      (release: Record<string, unknown>) => { (release['files'] as { path: string }[])[0]!.path = '../x'; },
      (release: Record<string, unknown>) => { (release['files'] as { sha256: string }[])[0]!.sha256 = '0'.repeat(64); },
    ]) {
      const files = unpack(); releaseEdit(files, release => { change(release); expect(validate(release)).toBe(true); });
      expect(() => verifyPluginPackage(tar(files), unsigned)).toThrow(/identity|sorted|path|integrity/);
    }
  });
  it('requires explicit unsigned opt-in and never falls back from an untrusted signature', () => {
    expect(() => verifyPluginPackage(packageBytes())).toThrow(/allowUnsigned/);
    expect(verifyPluginPackage(packageBytes(), unsigned).signed).toBe(false);
    const archive = createPluginPackage(payload(), { signingKey: keys.privateKey });
    for (const options of [{}, unsigned, { trustedKeys: { other: [keys.publicKey] } }, { trustedKeys: { example: [generateKeyPairSync('ed25519').publicKey] } }]) expect(() => verifyPluginPackage(archive, options)).toThrow(/not trusted/);
    expect(verifyPluginPackage(archive, { trustedKeys: { example: [generateKeyPairSync('ed25519').publicKey, keys.publicKey] } }).signed).toBe(true);
    const files = unpack(); files.set('release.sig', Buffer.alloc(63));
    expect(() => verifyPluginPackage(tar(files), { ...unsigned, trustedKeys: trust })).toThrow(/signature length/);
    expect(() => createPluginPackage(payload(), { signingKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey })).toThrow(/Ed25519/);
  });
  it('signs exact release bytes with the domain prefix and rejects byte or domain changes', () => {
    const files = unpack(); const original = files.get('release.json')!;
    files.set('release.json', Buffer.from(JSON.stringify(JSON.parse(original.toString()), null, 2)));
    files.set('release.sig', sign(null, Buffer.concat([Buffer.from(PLUGIN_RELEASE_DOMAIN), files.get('release.json')!]), keys.privateKey));
    expect(verifyPluginPackage(tar(files), { trustedKeys: trust }).signed).toBe(true);
    files.set('release.json', original);
    expect(() => verifyPluginPackage(tar(files), { trustedKeys: trust })).toThrow(/not trusted/);
    files.set('release.sig', sign(null, original, keys.privateKey));
    expect(() => verifyPluginPackage(tar(files), { trustedKeys: trust })).toThrow(/not trusted/);
  });
  it('rejects changed, absent and unlisted payloads and inconsistent sizes', () => {
    for (const change of [(files: Map<string, Buffer>) => files.set('assets/info.txt', Buffer.from('jello')), (files: Map<string, Buffer>) => files.delete('assets/info.txt'), (files: Map<string, Buffer>) => files.set('extra', Buffer.alloc(0)), (files: Map<string, Buffer>) => releaseEdit(files, raw => { (raw['files'] as { size: number }[])[0]!.size++; })]) {
      const files = unpack(); change(files); expect(() => verifyPluginPackage(tar(files), unsigned)).toThrow(/integrity|coverage/);
    }
  });
  it('requires sorted exact coverage excluding release metadata', () => {
    for (const change of [(entries: unknown[]) => entries.reverse(), (entries: unknown[]) => entries.push(entries[0]), (entries: unknown[]) => entries.push({ path: 'release.sig', size: 0, sha256: '0'.repeat(64) })]) {
      const files = unpack(); releaseEdit(files, release => change(release['files'] as unknown[]));
      expect(() => verifyPluginPackage(tar(files), unsigned)).toThrow(/sorted|unique|exclude/);
    }
  });
  it('binds manifest id, version and publisher to release identity', () => {
    for (const patch of [{ id: 'other/library' }, { version: '9.0.0' }, { publisher: 'other' }]) {
      const files = unpack(); releaseEdit(files, release => Object.assign(release, patch));
      expect(() => verifyPluginPackage(tar(files), unsigned)).toThrow(/identity/);
    }
    for (const patch of [{ id: '../bad' }, { version: '01.0.0' }, { publisher: 'other' }, { apiVersion: 'unknown' }]) {
      const files = payload(); files.set('plugin.json', Buffer.from(JSON.stringify({ ...identity, ...patch })));
      expect(() => createPluginPackage(files)).toThrow(/identity|publisher/);
    }
  });
  it('requires one root manifest and rejects duplicate keys, aliases and malformed JSON', () => {
    const files = payload(); files.set('plugin.yaml', Buffer.from(stringify(identity)));
    expect(() => createPluginPackage(files)).toThrow(/exactly one/);
    files.delete('plugin.json'); files.delete('plugin.yaml'); expect(() => createPluginPackage(files)).toThrow(/exactly one/);
    for (const [name, text] of [['plugin.json', '{"id":"example/library","id":"other/library"}'], ['plugin.json', stringify(identity)], ['plugin.yaml', stringify(identity) + 'extra: &a { value: x }\nalias: *a\n']]) {
      expect(() => createPluginPackage(new Map([[name!, Buffer.from(text!)]]))).toThrow();
    }
    const duplicate = unpack(); duplicate.set('release.json', Buffer.from('{"id":1,"id":2}'));
    expect(() => verifyPluginPackage(tar(duplicate), unsigned)).toThrow(/duplicate/);
  });
  it('rejects traversal, absolute, alternate and noncanonical paths on both read and write', () => {
    for (const path of ['../x', '/x', 'a/../../x', './x', 'a//x', 'a/./x', 'a/', 'C:/x', 'a\\x', 'a\nx', 'e\u0301.txt']) {
      const files = payload(); files.set(path, Buffer.alloc(0));
      expect(() => createPluginPackage(files), path).toThrow(/path/);
      expect(() => verifyPluginPackage(Buffer.concat([record(path, Buffer.alloc(0)), Buffer.alloc(1024)]), unsigned), path).toThrow(/path/);
    }
    expect(() => verifyPluginPackage(Buffer.concat([record('same', Buffer.alloc(0)), record('same', Buffer.alloc(0)), Buffer.alloc(1024)]), unsigned)).toThrow(/Duplicate/);
    for (const path of ['release.json', 'release.sig']) { const files = payload(); files.set(path, Buffer.alloc(0)); expect(() => createPluginPackage(files)).toThrow(/exclude/); }
  });
  it('rejects links, directories, devices and extended tar headers', () => {
    for (const type of ['1', '2', '3', '4', '5', '6', '7', 'x', 'g', 'L', 'K', 'S']) expect(() => verifyPluginPackage(Buffer.concat([record('bad', Buffer.alloc(0), type), Buffer.alloc(1024)]), unsigned)).toThrow(/regular/);
    const archive = Buffer.concat([record('bad', Buffer.alloc(0)), Buffer.alloc(1024)]);
    archive.write('target', 157); checksum(archive.subarray(0, 512));
    expect(() => verifyPluginPackage(archive, unsigned)).toThrow(/link targets/);
  });
  it('rejects bad checksums, sizes, UTF-8, magic, truncation, padding and trailing archives', () => {
    const badChecksum = packageBytes(); badChecksum[0] = badChecksum[0]! ^ 1;
    expect(() => verifyPluginPackage(badChecksum, unsigned)).toThrow(/checksum/);
    for (const mutate of [(bytes: Buffer) => { bytes.fill(0xff, 0, 2); }, (bytes: Buffer) => { bytes[124] = 0x80; }, (bytes: Buffer) => { bytes.write('999', 124); }, (bytes: Buffer) => { bytes[125] = bytes[125]! | 0x80; }, (bytes: Buffer) => { bytes[257] = bytes[257]! | 0x80; }, (bytes: Buffer) => { bytes.write('oldtar', 257); }]) {
      const bytes = packageBytes(); mutate(bytes); checksum(bytes.subarray(0, 512)); expect(() => verifyPluginPackage(bytes, unsigned)).toThrow();
    }
    const archive = packageBytes();
    expect(() => verifyPluginPackage(archive.subarray(0, archive.length - 1), unsigned)).toThrow(/Truncated/);
    expect(() => verifyPluginPackage(archive.subarray(0, archive.length - 1024), unsigned)).toThrow(/terminator/);
    expect(() => verifyPluginPackage(Buffer.concat([archive, archive]), unsigned)).toThrow(/trailing/);
    const padded = packageBytes(); padded[517] = 1; expect(() => verifyPluginPackage(padded, unsigned)).toThrow(/padding/);
    expect(() => verifyPluginPackage(Buffer.concat([record('huge', Buffer.alloc(0), '0', 4096), Buffer.alloc(1024)]), unsigned)).toThrow(/Truncated/);
  });
  it('enforces archive, expanded-byte and file-count limits on read and write', () => {
    for (const limits of [{ archiveBytes: 1024 }, { expandedBytes: 4 }, { files: 1 }]) {
      expect(() => createPluginPackage(payload(), { limits })).toThrow(/limit/);
      expect(() => verifyPluginPackage(packageBytes(), { ...unsigned, limits })).toThrow(/limit/);
    }
    expect(() => verifyPluginPackage(Buffer.alloc(PLUGIN_PACKAGE_LIMITS.archiveBytes + 1), unsigned)).toThrow(/archive size/);
    expect(() => verifyPluginPackage(Buffer.concat([record('huge', Buffer.alloc(0), '0', PLUGIN_PACKAGE_LIMITS.expandedBytes + 1), Buffer.alloc(1024)]), unsigned)).toThrow(/expanded size/);
    const tooMany = Buffer.concat([...Array.from({ length: 2001 }, (_, i) => record(`file-${i}`, Buffer.alloc(0))), Buffer.alloc(1024)]);
    expect(() => verifyPluginPackage(tooMany, unsigned)).toThrow(/file count/);
    expect(() => createPluginPackage(payload(), { limits: { files: 2001 } })).toThrow(/Invalid package limit/);
    expect(() => createPluginPackage(payload(), { limits: { files: NaN } })).toThrow(/Invalid package limit/);
  });
});
