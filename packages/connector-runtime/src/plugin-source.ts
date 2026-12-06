import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PLUGIN_PACKAGE_LIMITS } from './plugin-package.js';

/** Snapshot bounded regular source files without importing package code. */
export async function readPluginSource(source: string): Promise<Map<string, Buffer>> {
  const directory = resolve(source);
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('Plugin root must not be a symlink');
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error('Plugin root must be a directory');
  const files = new Map<string, Buffer>(); let expanded = 0; let archiveBytes = 1024;
  const visit = async (directory: string, prefix = ''): Promise<void> => {
    if ((await realpath(directory)) !== directory) throw new Error('Symlink directory is forbidden');
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name, full = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Symlink is forbidden: ${path}`);
      if (entry.isDirectory()) {
        if (path.split('/').length > 32) throw new Error('Plugin directory nesting limit exceeded');
        await visit(full, path + '/'); continue;
      }
      if (!entry.isFile()) throw new Error(`Only regular files are allowed: ${path}`);
      if (path === 'release.json' || path === 'release.sig') throw new Error('Source directory must exclude generated release metadata');
      const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Links and nonregular files are forbidden: ${path}`);
        expanded += stat.size; archiveBytes += 512 + Math.ceil(stat.size / 512) * 512;
        if (files.size >= PLUGIN_PACKAGE_LIMITS.files - 2 || expanded > PLUGIN_PACKAGE_LIMITS.expandedBytes || archiveBytes > PLUGIN_PACKAGE_LIMITS.archiveBytes) throw new Error('Plugin package limit exceeded');
        // Allocate from checked size, never read an unbounded concurrently growing file.
        const bytes = Buffer.alloc(stat.size); let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw new Error(`Source changed while packaging: ${path}`);
          offset += bytesRead;
        }
        const after = await handle.stat();
        if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || (await realpath(full)) !== full) throw new Error(`Source changed while packaging: ${path}`);
        files.set(path, bytes);
      } finally { await handle.close(); }
    }
  };
  await visit(root);
  return files;
}
