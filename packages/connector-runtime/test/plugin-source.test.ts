import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, link, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPluginSource } from '../src/plugin-source.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'owngate-plugin-source-')); directories.push(directory);
  const source = join(directory, 'source'); await mkdir(source);
  await writeFile(join(source, 'plugin.json'), '{}');
  return { directory, source };
}

describe('plugin source snapshot', () => {
  it('reads nested package bytes without importing entrypoints and snapshots subsequent edits', async () => {
    const { source } = await fixture(); await mkdir(join(source, 'dist'));
    const entrypoint = join(source, 'dist/adapter.mjs');
    const code = 'throw Error("must not execute");'; await writeFile(entrypoint, code);
    const files = await readPluginSource(source); await writeFile(entrypoint, 'changed');
    expect([...files.keys()].sort()).toEqual(['dist/adapter.mjs', 'plugin.json']);
    expect(files.get('dist/adapter.mjs')!.toString()).toBe(code);
  });
  it('rejects root, directory and file symlinks and multiply linked files', async () => {
    for (const kind of ['root', 'directory', 'file', 'hardlink']) {
      const { directory, source } = await fixture();
      if (kind === 'root') {
        const alias = join(directory, 'alias'); await symlink(source, alias);
        await expect(readPluginSource(alias)).rejects.toThrow(/symlink/i); continue;
      }
      if (kind === 'directory') await symlink(directory, join(source, 'alias'));
      else if (kind === 'file') await symlink(join(source, 'plugin.json'), join(source, 'alias'));
      else await link(join(source, 'plugin.json'), join(source, 'alias'));
      await expect(readPluginSource(source)).rejects.toThrow(/link/i);
    }
  });
  it('rejects generated release metadata and oversized files before reading bytes', async () => {
    for (const name of ['release.json', 'release.sig', 'oversized']) {
      const { source } = await fixture(); const path = join(source, name); await writeFile(path, '');
      if (name === 'oversized') await truncate(path, 21 * 1024 * 1024);
      await expect(readPluginSource(source)).rejects.toThrow(/metadata|limit/);
    }
  });
});
