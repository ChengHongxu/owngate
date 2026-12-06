#!/usr/bin/env node
import { constants } from 'node:fs';
import { open, readFile, unlink } from 'node:fs/promises';
import { createPrivateKey, sign } from 'node:crypto';

const domain = 'owngate.catalog.v1\n';
async function main() {
  const [input, output, ...args] = process.argv.slice(2);
  if (!input || !output || input.startsWith('--') || output.startsWith('--') || args.length !== 2 || args[0] !== '--signing-key' || !args[1]) {
    throw new Error('Usage: node scripts/sign-plugin-catalog.mjs <index.json> <signed-index.json> --signing-key <private.pem>');
  }
  const handle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 1024 * 1024) throw new Error('Catalog must be a regular file within 1 MiB');
    bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw new Error('Catalog changed during signing');
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Catalog changed during signing');
  } finally { await handle.close(); }
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || Array.isArray(value) || Object.keys(value).some(key => !['apiVersion', 'expires_at', 'releases'].includes(key))
      || value.apiVersion !== 'owngate.catalog/v1' || typeof value.expires_at !== 'string'
      || !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at) <= Date.now()
      || !Array.isArray(value.releases) || value.releases.length > 100) throw new Error('Invalid or expired catalog');
  const identities = new Set();
  for (const release of value.releases) {
    if (!release || Array.isArray(release) || Object.keys(release).some(key => !['id', 'version', 'url', 'sha256'].includes(key))
        || typeof release.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/.test(release.id)
        || typeof release.version !== 'string' || !release.version || release.version.length > 200
        || typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(release.sha256) || typeof release.url !== 'string') throw new Error('Invalid catalog release');
    const url = new URL(release.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Release URL requires credential-free HTTPS');
    const identity = `${release.id}@${release.version}`;
    if (identities.has(identity)) throw new Error('Duplicate catalog release');
    identities.add(identity);
  }
  const key = createPrivateKey(await readFile(args[1]));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Catalog signing requires an Ed25519 key');
  const signature = sign(null, Buffer.concat([Buffer.from(domain), bytes]), key);
  // Reserve both outputs before writing, and remove only files created by this invocation on failure.
  let indexHandle, signatureHandle;
  try {
    indexHandle = await open(output, 'wx', 0o644);
    signatureHandle = await open(`${output}.sig`, 'wx', 0o644);
    await indexHandle.writeFile(bytes);
    await signatureHandle.writeFile(signature);
  } catch (error) {
    if (indexHandle) await unlink(output);
    if (signatureHandle) await unlink(`${output}.sig`);
    throw error;
  } finally {
    await indexHandle?.close();
    await signatureHandle?.close();
  }
  process.stdout.write(`Signed catalog: ${output}\nDetached signature: ${output}.sig\n`);
}
main().catch(error => { process.stderr.write(`Catalog signing failed: ${error.message}\n`); process.exitCode = 1; });
