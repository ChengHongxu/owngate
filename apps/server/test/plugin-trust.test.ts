import { afterEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildServer } from '../src/main.js';
import { tempDbPath } from './helpers/admin.js';

afterEach(() => vi.unstubAllEnvs());

it('rejects malformed publisher trust at startup and releases the database for corrected configuration', async () => {
  const temp = tempDbPath('owngate-plugin-trust-');
  const trustFile = join(dirname(temp.path), 'trust.json');
  vi.stubEnv('OWNGATE_PLUGIN_TRUST_FILE', trustFile);
  try {
    for (const trust of [null, [], { Example: ['key'] }, { 'example/name': ['key'] },
      { example: [] }, { example: [' \n\t'] }, { example: [1] }]) {
      writeFileSync(trustFile, JSON.stringify(trust));
      await expect(buildServer({ dbPath: temp.path, allowUnsignedPluginPackages: true }))
        .rejects.toThrow('Invalid plugin publisher trust file');
    }
    writeFileSync(trustFile, '{}');
    const server = await buildServer({ dbPath: temp.path, allowUnsignedPluginPackages: true });
    try {
      const response = await server.app.inject({ method: 'GET', url: '/admin/plugins' });
      expect(response.statusCode).toBe(401);
    } finally {
      await server.app.close();
    }
  } finally {
    temp.cleanup();
  }
});
