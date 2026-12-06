import { expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadManifest, selectPluginConfig } from '@owngate/connector-runtime';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';

it('enforces v1 configuration bounds on create and update before changing stored state', async () => {
  const temp = tempDbPath('owngate-config-bounds-');
  const connectorsDir = join(dirname(temp.path), 'connectors');
  mkdirSync(connectorsDir);
  const server = await buildServer({ dbPath: temp.path, connectorsDir });
  try {
    const admin = await adminWithStepUp(server.app);
    const compiled = loadManifest(JSON.stringify({ connector: 'bounded-fixture', version: '1.0.0', title: 'Bounded fixture', access: 'official_api',
      config: {
        count: { type: 'integer', minimum: 1, maximum: 3, default: 2 },
        ratio: { type: 'number', minimum: 0.5, maximum: 1.5 },
        large_count: { type: 'integer' },
        label: { type: 'string', required: true, minLength: 2, maxLength: 4 },
        short_url: { type: 'string', format: 'uri', maxLength: 12 },
        long_url: { type: 'string', format: 'uri', minLength: 15, maxLength: 18 },
      },
      http: { base: 'https://fixture.invalid' },
      capabilities: [{ id: 'entries.read', title: 'Entries', kind: 'query', effect: 'read', request: { method: 'GET', path: '/entries' } }],
    }));
    server.connectorRegistry.register(compiled.id, compiled);
    const create = (config: Record<string, unknown>) => server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
      payload: { connector_id: compiled.id, label: 'Bounded connection', config } });
    const created = await create({ label: '  😀😀  ' });
    expect(created.statusCode, created.body).toBe(201);
    const connection = created.json();
    expect(connection.config).toEqual({ count: 2, label: '😀😀' });
    const update = (config: Record<string, unknown>) => server.app.inject({ method: 'PATCH', url: `/admin/connections/${connection.id}`, headers: admin.headers,
      payload: { config, label: 'Changed connection' } });
    for (const config of [
      { count: 4, label: 'good' }, { count: '4', label: 'good' }, { count: 0, label: 'good' },
      { ratio: '1.6', label: 'good' }, { ratio: 0.4, label: 'good' },
      { label: ' x ' }, { label: '😀' }, { label: 'abcde' }, { label: '😀😀😀😀😀' },
      { label: 'good', short_url: 'https://é.fr' },
      { label: 'good', long_url: 'https://a.fr/././' },
    ]) {
      const rejectedCreate = await create(config);
      expect(rejectedCreate.statusCode, JSON.stringify(config)).toBe(400);
      expect(rejectedCreate.json().code).toBe('INVALID_PARAMS');
      const rejectedUpdate = await update(config);
      expect(rejectedUpdate.statusCode, JSON.stringify(config)).toBe(400);
      expect(rejectedUpdate.json().code).toBe('INVALID_PARAMS');
      expect(server.services.connections.get(connection.id)?.config).toEqual(connection.config);
      expect(await server.db.getConnection(connection.id)).toMatchObject({ config: connection.config, label: 'Bounded connection' });
    }
    expect(await server.db.listConnections()).toHaveLength(1);
    const uriConfig = { count: 2, label: 'good', short_url: 'https://a.fr', long_url: 'https://xn--9ca.fr' };
    const uriResponses = [await create({ label: 'good', short_url: ' https://a.fr/ ', long_url: 'https://é.fr' }),
      await update({ label: 'good', short_url: ' https://a.fr/ ', long_url: 'https://é.fr' })];
    for (const [index, response] of uriResponses.entries()) {
      expect(response.statusCode, response.body).toBe(index === 0 ? 201 : 200);
      expect(response.json().config).toEqual(uriConfig);
      expect(await server.db.getConnection(response.json().id)).toMatchObject({ config: uriConfig });
    }
    for (const large_count of [-(2 ** 53), 2 ** 53]) {
      const config = { label: 'good', large_count };
      const responses = [await create(config), await update(config)];
      for (const [index, response] of responses.entries()) {
        expect(response.statusCode, response.body).toBe(index === 0 ? 201 : 200);
        const stored = (await server.db.listConnections()).find(row => row.id === response.json().id);
        expect(stored?.config).toMatchObject({ large_count });
        expect(selectPluginConfig(['large_count'], compiled, stored!.config as Record<string, unknown>)).toEqual({ large_count });
      }
    }
    for (const config of [
      { count: '1', ratio: '0.5', label: '  ab  ' },
      { count: '3', ratio: '1.5', label: '😀😀😀😀' },
    ]) {
      const accepted = await update(config);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const expected = { count: Number(config.count), ratio: Number(config.ratio), label: config.label.trim() };
      expect(accepted.json().config).toEqual(expected);
      expect(await server.db.getConnection(connection.id)).toMatchObject({ config: expected });
      const acceptedCreate = await create(config);
      expect(acceptedCreate.statusCode, acceptedCreate.body).toBe(201);
      expect(acceptedCreate.json().config).toEqual(expected);
    }
  } finally {
    await server.app.close();
    temp.cleanup();
  }
});
