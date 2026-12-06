#!/usr/bin/env node
import { readPluginSource } from '../packages/connector-runtime/dist/plugin-source.js';
import { createPublicKey } from 'node:crypto';
import { compilePluginBundle } from '../packages/connector-runtime/dist/plugin-bundle.js';
import { open, realpath, lstat, readFile } from 'node:fs/promises';
import { resolve, join, dirname, basename, relative, isAbsolute } from 'node:path';
import { createPluginPackage } from '../packages/connector-runtime/dist/plugin-package.js';

async function main() {
  const args = process.argv.slice(2);
  if ((args.length !== 2 && args.length !== 4) || (args.length === 4 && args[2] !== '--signing-key')) throw new Error('Usage: node scripts/package-plugin.mjs <plugin-directory> <output.ogp> [--signing-key <private-key.pem>]');
  const source = resolve(args[0]);
  if ((await lstat(source)).isSymbolicLink()) throw new Error('Plugin root must not be a symlink');
  const root = await realpath(source);
  if (!(await lstat(root)).isDirectory()) throw new Error('Plugin root must be a directory');
  const output = resolve(args[1]);
  if (!output.endsWith('.ogp')) throw new Error('Output must end in .ogp');
  // Existing parents are resolved so aliases cannot place the output inside the package.
  const parent = await realpath(dirname(output));
  const actualOutput = join(parent, basename(output));
  const inside = path => { const rel = relative(root, path); return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')); };
  if (inside(actualOutput)) throw new Error('Output must be outside the plugin directory');
  let signingKey;
  if (args[3]) {
    const keyPath = await realpath(resolve(args[3]));
    if (inside(keyPath)) throw new Error('Signing key must be outside the plugin directory');
    signingKey = await readFile(keyPath);
  }
  const files = await readPluginSource(root);
  // Compile before writing; validation never imports packaged entrypoints.
  const draft = compilePluginBundle(createPluginPackage(files), { allowUnsigned: true });
  const archive = signingKey ? createPluginPackage(files, { signingKey }) : createPluginPackage(files);
  if (signingKey) compilePluginBundle(archive, { trustedKeys: { [draft.publisher]: [createPublicKey(signingKey)] } });
  const destination = await open(actualOutput, 'wx', 0o600);
  try { await destination.writeFile(archive); } finally { await destination.close(); }
  process.stdout.write(`Created ${actualOutput} (${archive.length} bytes)\n`);
}
main().catch(error => { process.stderr.write(`Package failed: ${error.message}\n`); process.exitCode = 1; });
