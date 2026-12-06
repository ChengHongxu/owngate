#!/usr/bin/env node
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { compilePluginBundle } from '../packages/connector-runtime/dist/plugin-bundle.js';
import { PLUGIN_PACKAGE_LIMITS } from '../packages/connector-runtime/dist/plugin-package.js';
import { pluginTrustSchema } from '../packages/connector-runtime/dist/plugin-trust.js';

async function main() {
  const [path, ...args] = process.argv.slice(2);
  const usage = 'Usage: node scripts/validate-plugin.mjs <plugin.ogp> [--trust-file <trust.json>] [--allow-unsigned]';
  if (!path || path.startsWith('--')) throw new Error(usage);
  let trustFile, allowUnsigned = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--allow-unsigned' && !allowUnsigned) allowUnsigned = true;
    else if (args[i] === '--trust-file' && !trustFile && args[i + 1] && !args[i + 1].startsWith('--')) trustFile = args[++i];
    else throw new Error(usage);
  }
  let trustedKeys = {};
  if (trustFile) {
    const parsed = pluginTrustSchema.safeParse(JSON.parse(await readFile(trustFile, 'utf8')));
    if (!parsed.success) throw new Error('Trust file must map publisher namespaces to nonempty PEM key arrays');
    trustedKeys = parsed.data;
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let archive;
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > PLUGIN_PACKAGE_LIMITS.archiveBytes) throw new Error('Package must be a regular file within the archive size limit');
    archive = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < archive.length) {
      const { bytesRead } = await handle.read(archive, offset, archive.length - offset, offset);
      if (!bytesRead) throw new Error('Package changed during validation');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Package changed during validation');
  } finally { await handle.close(); }
  const bundle = compilePluginBundle(archive, { trustedKeys, allowUnsigned });
  process.stdout.write(JSON.stringify({ id: bundle.id, version: bundle.version, digest: bundle.digest, signed: bundle.signed,
    ...(bundle.engines ? { engines: bundle.engines } : {}),
    connectors: bundle.connectors.map(connector => ({ id: connector.id, runtime: connector.runtime.name, capabilities: Object.keys(connector.compiled.capabilities) })) }, null, 2) + '\n');
}
main().catch(error => { process.stderr.write(`Validation failed: ${error.message}\n`); process.exitCode = 1; });
