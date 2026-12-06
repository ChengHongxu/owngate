import { expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildServer } from '../src/main.js';
import { DomainRegistry } from '../src/domains/contract.js';
import { registerDomainCatalog } from '../src/domains/catalog.js';
import { adminWithStepUp, tempDbPath } from './helpers/admin.js';

it('uses expanded domain schemas for ordinary connection configuration and capability discovery', async () => {
  const temp = tempDbPath('owngate-shared-domain-');
  const connectorsDir = join(dirname(temp.path), 'empty-connectors');
  mkdirSync(connectorsDir);
  const server = await buildServer({ dbPath: temp.path, connectorsDir });
  try {
    const admin = await adminWithStepUp(server.app);
    const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
    const domains = new DomainRegistry();
    domains.register({ definition: { contract: 2, id: 'shared-schema-fixture', version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'entry', identity: 'id', pagination: 'none' }], extensions: {},
      components: { schemas: {
        Identifier: { type: 'string', minLength: 2, 'x-metadata': { $id: 'urn:fixture:literal', $anchor: 'literal' } },
        Region: { type: 'string', enum: ['east', 'west'], 'x-metadata': { $id: 'urn:fixture:region' } },
        Config: { type: 'object', required: ['region'], properties: { region: ref('Region'), backup: ref('Region') }, additionalProperties: false },
        Input: { type: 'object', required: ['id'], properties: { id: ref('Identifier'), alias: ref('Identifier') }, additionalProperties: false },
        Output: { type: 'object', required: ['id'], properties: { id: ref('Identifier') }, additionalProperties: false },
      } }, config: ref('Config'),
      operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
        input: ref('Input'), output: ref('Output'), cache: null,
        retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
    }, execute: async () => ({ output: { id: 'ab' } }) });
    registerDomainCatalog(domains, server.connectorRegistry);
    server.domainService.registry.register(domains.get('shared-schema-fixture'));
    const create = (region: string) => server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
      payload: { connector_id: 'shared-schema-fixture', label: 'Shared schemas', config: { region } } });
    expect((await create('invalid')).statusCode).toBe(400);
    const created = await create('east');
    expect(created.statusCode, created.body).toBe(201);
    const connection = created.json();
    expect(connection.config.region).toBe('east');
    const changed = await server.app.inject({ method: 'PATCH', url: `/admin/connections/${connection.id}`, headers: admin.headers,
      payload: { config: { region: 'invalid' } } });
    expect(changed.statusCode).toBe(400);
    expect(server.services.connections.get(connection.id)?.config['region']).toBe('east');
    const clientResponse = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'Shared schema client' } });
    expect(clientResponse.statusCode, clientResponse.body).toBe(201);
    const client = clientResponse.json();
    const grant = await server.app.inject({ method: 'POST', url: '/admin/grants', headers: admin.headers,
      payload: { client_id: client.id, connection_id: connection.id, capabilities: ['entries.read'] } });
    expect(grant.statusCode, grant.body).toBe(201);
    const listing = await server.app.inject({ method: 'GET', url: `/api/connections/${connection.id}/capabilities`,
      headers: { authorization: `Bearer ${client.token}` } });
    expect(listing.statusCode, listing.body).toBe(200);
    const capability = listing.json().capabilities.find((value: { id: string }) => value.id === 'entries.read');
    expect(capability.input).toMatchObject({ properties: {
      id: { type: 'string', minLength: 2, 'x-metadata': { $id: 'urn:fixture:literal', $anchor: 'literal' } },
      alias: { type: 'string', minLength: 2, 'x-metadata': { $id: 'urn:fixture:literal', $anchor: 'literal' } },
    }, required: ['id'] });
    expect(capability.output).toMatchObject({ properties: { id: { type: 'string', minLength: 2 } }, required: ['id'] });
    expect(JSON.stringify(capability)).not.toContain('#/components/schemas/');
  } finally {
    await server.app.close();
    temp.cleanup();
  }
});

it('exposes validated declarations in the shared admin catalog without changing authentication flags', async () => {
  const temp = tempDbPath('owngate-connector-metadata-');
  const connectorsDir = join(dirname(temp.path), 'empty-connectors');
  mkdirSync(connectorsDir);
  const server = await buildServer({ dbPath: temp.path, connectorsDir });
  try {
    const admin = await adminWithStepUp(server.app);
    const domains = new DomainRegistry();
    for (const kind of ['none', 'bearer', 'protocol'] as const) {
      domains.register({
        definition: { contract: 2, id: `fixture-${kind}`, version: '1.0.0',
          auth: { kind, recovery: 'manual', refresh: 'runtime' },
          resources: [{ type: 'entry', identity: 'record.id', pagination: 'offset' }],
          config: { $id: `https://fixture.invalid/config/${kind}`, type: 'object', additionalProperties: false, required: ['name'],
            $defs: { region: { type: 'string', enum: ['east', 'west'] } },
            allOf: [{ if: { properties: { name: { const: 'limited' } } }, then: { properties: { count: { maximum: 2 } } } }],
            properties: {
            name: { type: 'string' }, count: { type: 'integer', default: 2, minimum: 1 },
            settings: { type: 'object', required: ['region'], properties: { region: { $ref: '#/$defs/region' } } },
            note: { type: ['string', 'null'] },
            nonempty: { type: 'string', minLength: 1 },
            choice: { type: 'object', enum: [{ kind: 'safe' }] },
            uri: { type: 'string', format: 'uri' },
            exact: { type: 'string', const: 'https://fixture.invalid/' },
          } }, extensions: {},
          operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
            idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
            input: { type: 'object' }, output: { type: 'object' }, cache: null,
            retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
        },
        execute: async () => ({ output: {} }), cancel: async () => true, reconcile: async () => null,
      });
    }
    server.connectorRegistry.register('ordinary', { id: 'ordinary', version: '1.0.0', title: 'Ordinary', transport: 'http', capabilities: {}, executionBindings: {} });
    registerDomainCatalog(domains, server.connectorRegistry);
    const response = await server.app.inject({ method: 'GET', url: '/admin/connectors', headers: admin.headers });
    expect(response.statusCode, response.body).toBe(200);
    const connectors = response.json().connectors as Array<Record<string, unknown>>;
    for (const definition of domains.list()) {
      const connector = connectors.find(value => value['id'] === definition.id)!;
      expect(connector).toMatchObject({ authDeclaration: definition.auth, resources: definition.resources,
        configSchema: definition.config, extensions: definition.extensions,
        has_auth: definition.auth.kind === 'bearer', has_login: false });
      if (definition.auth.kind === 'bearer') expect(connector['auth']).toMatchObject({ type: 'bearer', fields: { access_token: { secret: true } } });
      else expect(connector).not.toHaveProperty('auth');
    }
    const ordinary = connectors.find(value => value['id'] === 'ordinary')!;
    expect(ordinary).toMatchObject({ has_auth: false, has_login: false });
    expect(ordinary).not.toHaveProperty('authDeclaration');
    expect(ordinary).not.toHaveProperty('resources');
    expect(ordinary).not.toHaveProperty('configSchema');
    expect(ordinary).not.toHaveProperty('extensions');
    const create = (config: Record<string, unknown>) => server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
      payload: { connector_id: 'fixture-none', label: 'Schema fixture', config } });
    expect((await create({})).statusCode).toBe(400);
    expect((await create({ name: 'fixture', unknown: true })).statusCode).toBe(400);
    for (const config of [
      { name: 'fixture', settings: {} },
      { name: 'fixture', settings: { region: 'invalid' } },
      { name: 'limited', count: 3 },
      { name: 'fixture', count: null },
      { name: 'fixture', count: 'Infinity' },
      { name: 'fixture', count: 'invalid' },
      { name: 'fixture', count: '' },
    ]) expect((await create(config)).statusCode).toBe(400);
    expect((await create({ name: 'fixture', nonempty: '' })).statusCode).toBe(400);
    expect((await create({ name: '', choice: { kind: 'safe' }, uri: 'mailto:admin@example.com', exact: 'https://fixture.invalid/' })).statusCode).toBe(201);
    expect((await create({ name: '  preserved  ' })).json().config.name).toBe('  preserved  ');
    const cloned = server.connectorRegistry.getManifest('fixture-none')!.compiled;
    server.connectorRegistry.register('fixture-none', { ...cloned, configSchema: structuredClone(cloned.configSchema!) });
    const created = await create({ name: 'fixture', count: '3', note: null, allow_private: true });
    expect(created.statusCode, created.body).toBe(201);
    const connection = created.json();
    expect(connection.config).toMatchObject({ name: 'fixture', count: 3, note: null, allow_private: true });
    expect(connection.config).not.toHaveProperty('settings');
    const update = (config: Record<string, unknown>) => server.app.inject({ method: 'PATCH', url: `/admin/connections/${connection.id}`, headers: admin.headers, payload: { config } });
    const changed = await update({ name: 'updated', settings: { region: 'east' } });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().config).toMatchObject({ name: 'updated', count: 2, settings: { region: 'east' } });
    for (const config of [{}, { name: 'bad', unknown: true }, { name: 'bad', count: 'invalid' },
      { name: 'bad', settings: {} }, { name: 'bad', settings: { region: 'invalid' } },
      { name: 'limited', count: 3 }, { name: 'bad', count: null }]) {
      expect((await update(config)).statusCode).toBe(400);
    }
    const composedId = 'fixture-composed';
    server.connectorRegistry.register(composedId, { id: composedId, version: '1.0.0', title: 'Composed', transport: 'browser',
      config: { region: { type: 'string' }, base_url: { type: 'string' } },
      executionBindings: { 'entries.read': { kind: 'unavailable', reason: 'missing-implementation' } },
      capabilities: { 'entries.read': { id: 'entries.read', transport: 'browser' } as never },
    });
    const composed = new DomainRegistry();
    composed.register({ definition: { ...domains.get('fixture-none').definition, id: composedId,
      auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
      config: { type: 'object', required: ['region'], allOf: [{ properties: { region: { enum: ['east', 'west'] } } }] },
      operations: domains.get('fixture-none').definition.operations,
    }, execute: async () => ({ output: {} }) });
    registerDomainCatalog(composed, server.connectorRegistry);
    const createComposed = (region: string) => server.app.inject({ method: 'POST', url: '/admin/connections', headers: admin.headers,
      payload: { connector_id: composedId, label: 'Composed fixture', config: { region, base_url: 'https://fixture.invalid' } } });
    expect((await createComposed('east')).statusCode).toBe(201);
    expect((await createComposed('invalid')).statusCode).toBe(400);
    const nestedId = 'urn:owngate:test:config-nested';
    server.connectorRegistry.register('fixture-none', { ...cloned, config: {}, configSchema: {
      $id: 'urn:owngate:test:config-first', type: 'object',
      definitions: { value: { $id: nestedId, type: 'string' } },
      properties: { value: { $ref: nestedId } }, required: ['value'],
    } });
    expect((await create({ value: 'first' })).statusCode).toBe(201);
    server.connectorRegistry.register('fixture-none', { ...cloned, config: {}, configSchema: {
      $id: nestedId, type: 'object', properties: { child: { $ref: nestedId } }, additionalProperties: false,
    } });
    expect((await create({ child: {} })).statusCode).toBe(201);
    expect((await create({ child: 'invalid' })).statusCode).toBe(400);
    expect((await update({ child: 'invalid' })).statusCode).toBe(400);
    const nestedUpdate = await update({ child: {} });
    expect(nestedUpdate.statusCode, nestedUpdate.body).toBe(200);
    const saved = await server.app.inject({ method: 'GET', url: '/admin/connections', headers: admin.headers });
    expect(saved.json().connections.find((value: { id: string }) => value.id === connection.id).config).toEqual(nestedUpdate.json().config);
  } finally {
    await server.app.close();
    temp.cleanup();
  }
});
