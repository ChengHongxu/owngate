import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtemp, mkdir, readdir, writeFile, readFile, rm, access, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createPluginPackage } from '../packages/connector-runtime/dist/plugin-package.js';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const tool = (name, args) => exec(process.execPath, [join(root, 'scripts', name), ...args], { cwd: root });
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'owngate-plugin-tools-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source'); await mkdir(source);
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/tool', name: 'Tool', version: '1.0.0', connectors: [
    { id: 'sample', manifest: 'connector.json', runtime: { name: 'http' } },
  ] };
  const definition = { connector: 'sample', title: 'Sample', version: '1.0.0', access: 'official_api', http: { base: 'https://example.invalid' }, capabilities: [
    { id: 'items.read', title: 'Read', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
  ] };
  await writeFile(join(source, 'plugin.json'), JSON.stringify(manifest));
  await writeFile(join(source, 'connector.json'), JSON.stringify(definition));
  return { directory, source, manifest, definition, output: join(directory, 'sample.ogp') };
}

test('packaging compiles manifests; validation requires explicit unsigned consent and never overwrites output', async t => {
  const f = await fixture(t);
  await tool('package-plugin.mjs', [f.source, f.output]);
  await assert.rejects(tool('validate-plugin.mjs', [f.output]), /unsigned|Unsigned/);
  const result = JSON.parse((await tool('validate-plugin.mjs', [f.output, '--allow-unsigned'])).stdout);
  assert.equal(result.id, 'example/tool'); assert.equal(result.signed, false);
  assert.deepEqual(result.connectors[0].capabilities, ['items.read']);
  const bytes = await readFile(f.output);
  await assert.rejects(tool('package-plugin.mjs', [f.source, f.output]), /EEXIST/);
  assert.deepEqual(await readFile(f.output), bytes);
});

test('signed package validation uses publisher trust and rejects tampering even with unsigned consent', async t => {
  const f = await fixture(t), keys = generateKeyPairSync('ed25519');
  const privatePath = join(f.directory, 'private.pem'), trustPath = join(f.directory, 'trust.json');
  await writeFile(privatePath, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await writeFile(trustPath, JSON.stringify({ example: [keys.publicKey.export({ type: 'spki', format: 'pem' })] }));
  await tool('package-plugin.mjs', [f.source, f.output, '--signing-key', privatePath]);
  assert.equal(JSON.parse((await tool('validate-plugin.mjs', [f.output, '--trust-file', trustPath])).stdout).signed, true);
  await assert.rejects(tool('validate-plugin.mjs', [f.output, '--allow-unsigned']), /not trusted/);
  const bytes = await readFile(f.output), index = bytes.indexOf(Buffer.from('https://example.invalid'));
  assert(index >= 0); bytes[index] ^= 1; await writeFile(f.output, bytes);
  await assert.rejects(tool('validate-plugin.mjs', [f.output, '--trust-file', trustPath, '--allow-unsigned']), /mismatch|digest/i);
});

test('validation rejects malformed publisher trust even with unsigned consent', async t => {
  const f = await fixture(t), trustPath = join(f.directory, 'trust.json');
  await tool('package-plugin.mjs', [f.source, f.output]);
  const bytes = await readFile(f.output);
  for (const trust of [null, [], { Example: ['key'] }, { 'example/name': ['key'] },
    { example: [] }, { example: [' \n\t'] }, { example: [1] }]) {
    await writeFile(trustPath, JSON.stringify(trust));
    await assert.rejects(tool('validate-plugin.mjs', [f.output, '--trust-file', trustPath, '--allow-unsigned']),
      /Trust file must map publisher namespaces/);
  }
  await writeFile(trustPath, '{}');
  assert.equal(JSON.parse((await tool('validate-plugin.mjs', [f.output, '--trust-file', trustPath, '--allow-unsigned'])).stdout).signed, false);
  assert.deepEqual(await readFile(f.output), bytes);
});

test('invalid connector contracts fail before output and are also rejected by standalone validation', async t => {
  const f = await fixture(t); f.definition.connector = 'wrong';
  await writeFile(join(f.source, 'connector.json'), JSON.stringify(f.definition));
  await assert.rejects(tool('package-plugin.mjs', [f.source, f.output]), /identity\/version/);
  await assert.rejects(access(f.output));
  await writeFile(f.output, createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify(f.manifest))], ['connector.json', Buffer.from(JSON.stringify(f.definition))],
  ])));
  await assert.rejects(tool('validate-plugin.mjs', [f.output, '--allow-unsigned']), /identity\/version/);
});

for (const [field, value] of Object.entries({ execution: { mode: 'durable' }, idempotency: 'native', retry: { max_attempts: 2 }, cancel: 'remote', reconcile: 'items.read', verify: null })) {
  test(`packaging and standalone validation reject unsupported ${field} declarations`, async t => {
    const f = await fixture(t);
    f.definition.capabilities[0][field] = value;
    await writeFile(join(f.source, 'connector.json'), JSON.stringify(f.definition));
    const rejected = new RegExp(`unsupported execution policy field "${field}"`);
    await assert.rejects(tool('package-plugin.mjs', [f.source, f.output]), rejected);
    await assert.rejects(access(f.output), { code: 'ENOENT' });
    await writeFile(f.output, createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(f.manifest))], ['connector.json', Buffer.from(JSON.stringify(f.definition))],
    ])));
    const bytes = await readFile(f.output);
    await assert.rejects(tool('validate-plugin.mjs', [f.output, '--allow-unsigned']), rejected);
    assert.deepEqual(await readFile(f.output), bytes, 'Validation must not rewrite a rejected archive');
  });
}

test('packaging preserves host requirements without requiring the packaging host to satisfy them', async t => {
  const f = await fixture(t);
  f.manifest.engines = { owngate: '>=999.0.0', sdk: '>=999.0.0' };
  await writeFile(join(f.source, 'plugin.json'), JSON.stringify(f.manifest));
  await tool('package-plugin.mjs', [f.source, f.output]);
  const bytes = await readFile(f.output);
  const result = JSON.parse((await tool('validate-plugin.mjs', [f.output, '--allow-unsigned'])).stdout);
  assert.deepEqual(result.engines, f.manifest.engines);
  assert.deepEqual(await readFile(f.output), bytes);
});

for (const engine of ['owngate', 'sdk']) {
  test(`invalid ${engine} ranges fail before packaging output and during standalone validation`, async t => {
    const f = await fixture(t);
    f.manifest.engines = { owngate: '*', [engine]: 'invalid' };
    await writeFile(join(f.source, 'plugin.json'), JSON.stringify(f.manifest));
    await assert.rejects(tool('package-plugin.mjs', [f.source, f.output]), /Invalid plugin engines/);
    await assert.rejects(access(f.output), { code: 'ENOENT' });
    await writeFile(f.output, createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(f.manifest))], ['connector.json', Buffer.from(JSON.stringify(f.definition))],
    ])));
    const bytes = await readFile(f.output);
    await assert.rejects(tool('validate-plugin.mjs', [f.output, '--allow-unsigned']), /Invalid plugin engines/);
    assert.deepEqual(await readFile(f.output), bytes);
  });
}

test('validation checks code entrypoint references without executing package code', async t => {
  const f = await fixture(t);
  f.manifest.connectors[0].runtime = { name: 'code', entrypoint: 'dist/adapter.mjs' };
  await writeFile(join(f.source, 'plugin.json'), JSON.stringify(f.manifest));
  await assert.rejects(tool('package-plugin.mjs', [f.source, f.output]), /Entrypoint/);
  await mkdir(join(f.source, 'dist'));
  await writeFile(join(f.source, 'dist/adapter.mjs'), 'throw new Error("PACKAGED CODE EXECUTED");');
  await tool('package-plugin.mjs', [f.source, f.output]);
  const result = JSON.parse((await tool('validate-plugin.mjs', [f.output, '--allow-unsigned'])).stdout);
  assert.equal(result.connectors[0].runtime, 'code');
});

test('catalog signing preserves exact bytes, verifies independently and refuses existing outputs', async t => {
  const f = await fixture(t), keys = generateKeyPairSync('ed25519');
  const input = join(f.directory, 'index-source.json'), output = join(f.directory, 'index.json');
  const key = join(f.directory, 'catalog.pem');
  await writeFile(key, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const bytes = Buffer.from(JSON.stringify({ apiVersion: 'owngate.catalog/v1', expires_at: '2099-01-01T00:00:00Z', releases: [
    { id: 'example/tool', version: '1.0.0', url: 'https://example.com/tool.ogp', sha256: 'a'.repeat(64) },
  ] }, null, 2) + '\n');
  await writeFile(input, bytes);
  await tool('sign-plugin-catalog.mjs', [input, output, '--signing-key', key]);
  assert.deepEqual(await readFile(output), bytes);
  const signature = await readFile(`${output}.sig`);
  assert.equal(signature.length, 64);
  assert(verify(null, Buffer.concat([Buffer.from('owngate.catalog.v1\n'), bytes]), keys.publicKey, signature));
  await assert.rejects(tool('sign-plugin-catalog.mjs', [input, output, '--signing-key', key]), /EEXIST/);
  assert.deepEqual(await readFile(output), bytes);
  const collision = join(f.directory, 'collision.json');
  await writeFile(`${collision}.sig`, 'existing');
  await assert.rejects(tool('sign-plugin-catalog.mjs', [input, collision, '--signing-key', key]), /EEXIST/);
  await assert.rejects(access(collision));
  assert.equal(await readFile(`${collision}.sig`, 'utf8'), 'existing');
  await writeFile(input, JSON.stringify({ apiVersion: 'owngate.catalog/v1', expires_at: '2000-01-01', releases: [] }));
  await assert.rejects(tool('sign-plugin-catalog.mjs', [input, join(f.directory, 'expired.json'), '--signing-key', key]), /expired/);
});

test('packaging rejects source links and standalone validation rejects archive symlinks', async t => {
  const f = await fixture(t);
  await symlink(join(f.source, 'connector.json'), join(f.source, 'alias.json'));
  await assert.rejects(tool('package-plugin.mjs', [f.source, f.output]), /Symlink/);
  await rm(join(f.source, 'alias.json'));
  await tool('package-plugin.mjs', [f.source, f.output]);
  const alias = join(f.directory, 'alias.ogp'); await symlink(f.output, alias);
  await assert.rejects(tool('validate-plugin.mjs', [alias, '--allow-unsigned']), /ELOOP/);
});

test('build-official-catalog packs and signs all 6 official plugins plus catalog index and signature', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'owngate-official-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outDir = join(dir, 'releases');
  const publisherKeys = generateKeyPairSync('ed25519');
  const catalogKeys = generateKeyPairSync('ed25519');
  const publisherKeyPath = join(dir, 'publisher.pem');
  const catalogKeyPath = join(dir, 'catalog.pem');
  const trustPath = join(dir, 'trust.json');
  await writeFile(publisherKeyPath, publisherKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await writeFile(catalogKeyPath, catalogKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await writeFile(trustPath, JSON.stringify({ owngate: [publisherKeys.publicKey.export({ type: 'spki', format: 'pem' })] }));

  const { stdout } = await tool('build-official-catalog.mjs', [
    '--out-dir', outDir,
    '--publisher-key', publisherKeyPath,
    '--catalog-key', catalogKeyPath,
    '--base-url', 'https://catalog.example.test/releases',
    '--expires-days', '30',
  ]);
  const summary = JSON.parse(stdout);
  assert.equal(summary.mode, 'remote');
  assert.equal(summary.signed_packages, true);
  assert.equal(summary.signed_catalog, true);
  assert.equal(summary.plugins.length, 6);
  assert.deepEqual(
    summary.plugins.map(p => p.id),
    ['owngate/newapi', 'owngate/bilibili', 'owngate/zhihu', 'owngate/xiaohongshu', 'owngate/x', 'owngate/chatgpt'],
  );

  for (const plugin of summary.plugins) {
    assert.equal(plugin.signed, true);
    const archivePath = join(outDir, plugin.file);
    const bytes = await readFile(archivePath);
    assert.equal(bytes.length, plugin.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), plugin.sha256);
    const validated = JSON.parse((await tool('validate-plugin.mjs', [archivePath, '--trust-file', trustPath])).stdout);
    assert.equal(validated.id, plugin.id);
    assert.equal(validated.version, plugin.version);
    assert.equal(validated.signed, true);
    assert.equal(validated.connectors[0].runtime, plugin.runtime);
    assert.deepEqual(validated.connectors[0].capabilities, plugin.capabilities);
  }

  const indexBytes = await readFile(join(outDir, 'index.json'));
  const signature = await readFile(join(outDir, 'index.json.sig'));
  assert.equal(signature.length, 64);
  assert(verify(null, Buffer.concat([Buffer.from('owngate.catalog.v1\n'), indexBytes]), catalogKeys.publicKey, signature));
  const index = JSON.parse(indexBytes.toString('utf8'));
  assert.equal(index.apiVersion, 'owngate.catalog/v1');
  assert.equal(index.releases.length, 6);
  assert(Date.parse(index.expires_at) > Date.now());
  for (const plugin of summary.plugins) {
    const release = index.releases.find(r => r.id === plugin.id);
    assert(release);
    assert.equal(release.version, plugin.version);
    assert.equal(release.url, `https://catalog.example.test/releases/${plugin.file}`);
    assert.equal(release.sha256, plugin.sha256);
  }
});

test('build-official-catalog local directory mode writes loadable .ogp directory without JSON noise', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'owngate-local-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outDir = join(dir, 'local-catalog');
  const { stdout } = await tool('build-official-catalog.mjs', ['--out-dir', outDir, '--ephemeral-keys']);
  const summary = JSON.parse(stdout);
  assert.equal(summary.mode, 'local');
  assert.equal(summary.signed_packages, true);
  assert.equal(summary.signed_catalog, false);
  assert(typeof summary.ephemeral_public_keys?.publisher === 'string');

  const entries = (await readdir(outDir)).sort();
  assert(!entries.some(name => name.endsWith('.json')), 'local catalog directory must not contain .json files');
  assert(entries.includes('CATALOG.txt'));
  assert.equal(entries.filter(name => name.endsWith('.ogp')).length, 6);

  const trustPath = join(dir, 'ephemeral-trust.json');
  await writeFile(trustPath, JSON.stringify({ owngate: [summary.ephemeral_public_keys.publisher] }));
  for (const plugin of summary.plugins) {
    const validated = JSON.parse((await tool('validate-plugin.mjs', [join(outDir, plugin.file), '--trust-file', trustPath])).stdout);
    assert.equal(validated.id, plugin.id);
    assert.equal(validated.signed, true);
  }

  await assert.rejects(
    tool('build-official-catalog.mjs', ['--out-dir', join(dir, 'bad'), '--base-url', 'http://insecure.example']),
    /HTTPS/,
  );
});
