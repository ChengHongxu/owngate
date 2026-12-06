#!/usr/bin/env node
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

const temp = await mkdtemp(join(tmpdir(), 'owngate-plugin-grant-'));
let backend, upstream, origin, cookie = '';
let hits = 0, holdNextRequest = false, heldResponse, onHeld;
let continuationRequest;
const keys = generateKeyPairSync('ed25519');
const password = randomBytes(24).toString('hex');
Object.assign(process.env, { NODE_ENV: 'test', VITEST: '1', DEV_SKIP_AUTH: '0', LOG_LEVEL: 'silent',
  MASTER_KEY_HEX: randomBytes(32).toString('hex'), BROWSER_RPC_URL: 'http://127.0.0.1:1',
  HTTP_RUNTIME_URL: '', HTTP_BROKER_ORIGIN: '', OWNGATE_DOMAIN_CONNECTORS_DIR: '' });
try {
  upstream = createServer((request, response) => {
    hits++;
    const url = new URL(request.url, 'http://fixture.invalid');
    assert(['/items', '/other', '/items/a%2Fb%20%3F/tokens', '/policy'].includes(url.pathname));
    if (url.pathname === '/policy') {
      if (url.searchParams.has('continuation')) {
        continuationRequest = [url.searchParams.get('continuation'), url.searchParams.get('history')];
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ text: url.searchParams.has('continuation') ? 'private@example.invalid' : url.searchParams.get('history') ?? 'private@example.invalid' }));
      return;
    }
    if (url.searchParams.has('value')) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ echo: JSON.parse(url.searchParams.get('value')), count: 7 }));
      return;
    }
    if (url.searchParams.has('page')) assert.equal(url.searchParams.get('page'), '2');
    if (url.pathname === '/items/a%2Fb%20%3F/tokens') assert.equal(request.headers.authorization, 'Bearer destination-smoke-token');
    response.setHeader('content-type', 'application/json');
    if (holdNextRequest) {
      holdNextRequest = false; heldResponse = response; onHeld();
    } else response.end(url.searchParams.get('id') === 'invalid-output' ? '{"count":"invalid"}' : '{"count":7}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  process.env.HTTP_PRIVATE_ORIGINS = base;
  await mkdir(join(temp, 'connectors'));
  const domainDirectory = join(temp, 'domains');
  await mkdir(domainDirectory);
  const ref = name => ({ $ref: '#/components/schemas/' + name });
  const domainDefinition = { contract: 2, id: 'shared-schema-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }], extensions: {},
    components: { schemas: {
      Identifier: { type: 'string', minLength: 2, 'x-metadata': { $id: 'urn:fixture:identifier', $anchor: 'literal' } },
      Region: { type: 'string', enum: ['east', 'west'], 'x-metadata': { $id: 'urn:fixture:region' } },
      Config: { type: 'object', required: ['endpoint', 'region'], additionalProperties: false,
        properties: { endpoint: { type: 'string' }, region: ref('Region'), backup: ref('Region') } },
      Input: { type: 'object', required: ['id'], properties: { id: ref('Identifier'), alias: ref('Identifier') }, additionalProperties: false },
      Output: { type: 'object', required: ['id', 'region', 'count'], additionalProperties: false,
        properties: { id: ref('Identifier'), region: ref('Region'), count: { type: 'number', minimum: 0 } } },
    } }, config: ref('Config'),
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'http',
      input: ref('Input'), output: ref('Output'), cache: null,
      retry: { max_attempts: 1, delay_ms: 100 }, features: [] },
      { id: 'values.echo', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'http',
        input: { enum: [null, false, 0, '', [null, { nested: true }], {}] },
        output: { type: 'object', required: ['echo', 'count'], additionalProperties: false,
          properties: { echo: { 'x-sensitivity': 'content' }, count: { type: 'number' } } },
        cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
  };
  // Operator-owned fixture exercises trusted module loading, not uploaded plugin code execution.
  await writeFile(join(domainDirectory, 'shared.mjs'), `export default {definition:${JSON.stringify(domainDefinition)},
    async execute(operation, context) {
      if (JSON.stringify([operation.input, operation.output]).includes('#/components/schemas/')) throw Error('Unexpanded operation schema');
      if (operation.id === 'values.echo') {
        const url = new URL(context.state.config.endpoint); url.searchParams.set('value', JSON.stringify(context.input));
        return {output:await (await context.request(url.href)).json()};
      }
      const url = new URL(context.state.config.endpoint); url.searchParams.set('id', context.input.id);
      const response = await context.request(url.href, {method:'GET', signal:context.signal});
      return {output:{id:context.input.id, region:context.state.config.region, ...await response.json()}};
    }};`);
  const syncVisibilityDefinition = { contract: 2, id: 'visibility-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'sync', identity: 'OwnGate resource', pagination: 'none' }], extensions: {},
    config: { type: 'object', required: ['endpoint'], additionalProperties: false, properties: { endpoint: { type: 'string' } } },
    operations: ['private.send', 'public.send'].map(id => ({ id, domain: 'sync', execution: 'stream', effect: 'remote_mutation', approval: 'never',
      idempotency: 'none', cancel: 'local', concurrency: 'resource', runtime: 'http',
      input: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string', 'x-sensitivity': 'pii' } } },
      output: { type: 'object', required: ['text'], additionalProperties: false,
        properties: { text: { type: 'string', ...(id === 'private.send' ? { 'x-sensitivity': 'pii' } : {}) } } },
      materialized: { cursor: { type: 'string', 'x-sensitivity': id === 'private.send' ? 'pii' : 'content' },
        mapping: { type: 'object', additionalProperties: false, required: ['reference'], properties: {
          reference: { type: 'string', 'x-sensitivity': id === 'private.send' ? 'pii' : 'content' },
        } } },
      cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] })),
  };
  await writeFile(join(domainDirectory, 'visibility.mjs'), `export default {definition:${JSON.stringify(syncVisibilityDefinition)},
    async execute(operation, context) {
      if (JSON.stringify(context.state).includes('__owngate_materialized_origins')) throw Error('Internal provenance escaped');
      const url = new URL(context.state.config.endpoint);
      if (operation.id === 'public.send') url.searchParams.set('history', String(context.state.cursor ?? ''));
      if (context.input.text === 'new explicit input') {
        url.searchParams.set('continuation', context.input.text);
        url.searchParams.set('history', String(context.state.cursor ?? ''));
      }
      const value = await (await context.request(url.href)).json();
      if (context.input.text === 'pagination fixture') {
        for (let i = 0; i < 205; i++) await context.emit('mapping', {reference:'pagination chunk ' + i});
      }
      await context.emit('mapping', {reference:value.text});
      return {output:value, cursor:value.text};
    }};`);
  process.env.OWNGATE_DOMAIN_CONNECTORS_DIR = domainDirectory;
  const shippedId = 'shipped-unavailable';
  const shippedDirectory = join(temp, 'connectors', shippedId);
  await mkdir(shippedDirectory);
  await writeFile(join(shippedDirectory, 'plugin.json'), JSON.stringify({ apiVersion: 'owngate.plugin/v1',
    id: 'example/shipped-unavailable', name: 'Shipped availability fixture', version: '1.0.0', engines: { owngate: '>=999.0.0' },
    connectors: [{ id: shippedId, manifest: 'manifest.yaml', runtime: { name: 'http' } }] }));
  await writeFile(join(shippedDirectory, 'manifest.yaml'), JSON.stringify({ connector: shippedId,
    title: 'Shipped availability fixture', version: '1.0.0', access: 'official_api', http: { base },
    capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', cache: null,
      request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }] }));
  const { buildServer } = await import('../apps/server/dist/main.js');
  const { totpAt } = await import('../apps/server/dist/auth/totp.js');
  const { createPluginPackage, verifyPluginPackage } = await import('../packages/connector-runtime/dist/index.js');
  const { taskEventSchema, taskViewSchema, isResultEnvelope } = await import('../packages/core/dist/index.js');
  const serverRequire = createRequire(new URL('../apps/server/package.json', import.meta.url));
  const { Client: McpClient } = await import(serverRequire.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { StreamableHTTPClientTransport } = await import(serverRequire.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js'));
  const { setTimeout: delay } = await import('node:timers/promises');
  const start = async () => {
    backend = await buildServer({ dbPath: join(temp, 'smoke.db'), connectorsDir: join(temp, 'connectors'), pluginTrustedKeys: { example: [keys.publicKey] } });
    origin = await backend.app.listen({ host: '127.0.0.1', port: 0 });
    await backend.taskService.start();
    backend.domainService.start();
    process.env.OWNGATE_ORIGIN = origin;
  };
  const call = async (path, body, headers = {}, method = 'POST') => {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(10000),
      headers: { origin, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const session = response.headers.getSetCookie().find(value => value.startsWith('og_session='));
    if (session) cookie = session.split(';')[0];
    return { response, value: await response.json() };
  };
  const post = async (path, body) => {
    const result = await call(path, body);
    assert(result.response.ok, `${path}: HTTP ${result.response.status}`);
    return result.value;
  };
  await start();
  await post('/auth/bootstrap', { username: 'grant-smoke', password });
  await post('/auth/mfa/setup', { password });
  const { secretBase32 } = await post('/auth/totp/enroll', {});
  const code = () => totpAt(secretBase32, Math.floor(Date.now() / 1000));
  await post('/auth/totp/confirm', { code: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const bundle = { apiVersion: 'owngate.plugin/v1', id: 'example/grant-smoke', publisher: 'example', name: 'Grant smoke', version: '1.0.0',
    connector: { id: 'fixture', format: 'owngate.restricted/v1', runtime: 'http', definition: {
      connector: 'fixture', version: '1.0.0', title: 'Fixture', access: 'official_api', http: { base },
      config: { region: { $ref: '#/components/schemas/Region' }, backup: { $ref: '#/components/schemas/Region' } },
      components: { schemas: {
        Region: { type: 'string', enum: ['east', 'west'], default: 'east', required: true },
        Input: { type: 'object', properties: { page: { type: 'integer', minimum: 1 } }, additionalProperties: false },
        Count: { type: ['number', 'null'], minimum: 0 },
      } },
      capabilities: ['items', 'other'].map(name => ({ id: `${name}.read`, title: name, kind: 'query', effect: 'read', cache: { ttl: 60 },
        input: { $ref: '#/components/schemas/Input' },
        request: { method: 'GET', path: `/${name}`, query: { page: 'page' } },
        output: { count: { from: '$.count', schema: { $ref: '#/components/schemas/Count' } },
          token: { from: '$.count', type: 'number' } } })),
    } } };
  const invalidDeclarations = [
    ...Object.entries({ execution: { mode: 'durable' }, idempotency: 'native', retry: { max_attempts: 2 }, cancel: 'remote', reconcile: 'items.read', verify: null }),
    ...['write', 'destructive', 'external_send', 'financial'].map(effect => ['effect', effect]),
  ];
  for (const [field, value] of invalidDeclarations) {
    const invalid = structuredClone(bundle);
    invalid.connector.definition.capabilities[0][field] = value;
    const source = await call('/admin/plugin-plans', { source: JSON.stringify(invalid), enabled_capabilities: ['items.read'] });
    assert.equal(source.response.status, 400);
    assert.equal(source.value.code, 'PLUGIN_INVALID');
    const manifest = { apiVersion: bundle.apiVersion, id: bundle.id, name: bundle.name, version: bundle.version,
      connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'http' } }] };
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['connector.json', Buffer.from(JSON.stringify(invalid.connector.definition))]]), { signingKey: keys.privateKey });
    const packaged = await call('/admin/plugin-plans', { archive_base64: archive.toString('base64'), enabled_capabilities: ['items.read'] });
    assert.equal(packaged.response.status, 400);
    assert.equal(packaged.value.code, 'PLUGIN_ARCHIVE_INVALID');
  }
  assert.equal(hits, 0, 'Unsupported policy previews must not call the upstream');
  assert.deepEqual(await backend.db.rawQuery('SELECT id FROM connectors'), [], 'Rejected policy previews must not install connectors');
  const shippedDeclaration = backend.connectorRegistry.getManifest(shippedId);
  const shippedProvenance = backend.connectorRegistry.getBuiltinDeclaration(shippedId);
  const shippedVersion = backend.connectorRegistry.capabilityVersion(shippedId);
  assert.equal(backend.connectorRegistry.getPluginRuntime(shippedId), undefined);
  assert.equal(backend.connectorRegistry.permitsCapability(shippedId, 'items.read'), false);
  const shippedEdit = await call('/admin/capabilities', { connector_id: shippedId,
    capability: { ...shippedDeclaration.compiled.capabilities['items.read'], support: { status: 'supported' } } });
  assert.equal(shippedEdit.response.status, 409);
  assert.equal(shippedEdit.value.code, 'CONNECTOR_MANAGED');
  assert.equal(backend.connectorRegistry.getManifest(shippedId), shippedDeclaration);
  assert.deepEqual(backend.connectorRegistry.getBuiltinDeclaration(shippedId), shippedProvenance);
  assert.equal(backend.connectorRegistry.capabilityVersion(shippedId), shippedVersion);
  const shippedConnection = await post('/admin/connections', { connector_id: shippedId, label: 'Shipped fixture', config: {} });
  const shippedRead = await post('/admin/invoke', { connection_id: shippedConnection.id, capability_id: 'items.read', input: {} });
  assert.equal(shippedRead.error?.code, 'CAPABILITY_DISABLED');
  assert.equal(hits, 0, 'Dynamic registration cannot bypass shipped host requirements');
  assert((await call(`/admin/connections/${shippedConnection.id}`, undefined, {}, 'DELETE')).response.ok);
  const schemaProvider = createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/input-types', name: 'Input types', version: '1.0.0',
      schema_exports: [{ name: 'Input', connector: 'types', schema: 'Input' }],
      connectors: [{ id: 'types', manifest: 'types.json', runtime: { name: 'code', entrypoint: 'dist/provider.mjs' } }] }))],
    ['types.json', Buffer.from(JSON.stringify({ connector: 'types', version: '1.0.0', title: 'Input types', access: 'official_api',
      components: { schemas: { Identifier: { type: 'string', minLength: 1 },
        Input: { type: 'object', required: ['id'], properties: { id: { $ref: '#/components/schemas/Identifier' } } } } },
      capabilities: [{ id: 'types.read', title: 'Types', kind: 'query', effect: 'read',
        request: { method: 'ADAPTER', path: '/' }, output: { value: { from: '$.value' } } }] }))],
    ['dist/provider.mjs', Buffer.from('throw new Error("Schema provider must never execute")')],
  ]), { signingKey: keys.privateKey });
  const leafPin = { alias: 'leaf', plugin_id: 'example/input-types', version: '1.0.0', archive: 'deps/leaf.ogp',
    release_digest: verifyPluginPackage(schemaProvider, { trustedKeys: { example: [keys.publicKey] } }).digest };
  const schemaBridge = createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/input-bridge', name: 'Input bridge', version: '1.0.0',
      schema_dependencies: [leafPin], schema_exports: [{ name: 'Input', connector: 'types', schema: 'ImportedInput' }],
      connectors: [{ id: 'types', manifest: 'types.json', runtime: { name: 'code', entrypoint: 'dist/provider.mjs' },
        schema_imports: [{ local: 'ImportedInput', dependency: 'leaf', export: 'Input' }] }] }))],
    ['types.json', Buffer.from(JSON.stringify({ connector: 'types', version: '1.0.0', title: 'Input bridge', access: 'official_api',
      components: { schemas: { Identifier: { type: 'boolean' } } },
      capabilities: [{ id: 'types.read', title: 'Types', kind: 'query', effect: 'read',
        request: { method: 'ADAPTER', path: '/' }, output: { value: { from: '$.value' } } }] }))],
    ['dist/provider.mjs', Buffer.from('throw new Error("Schema bridge must never execute")')],
    ['deps/leaf.ogp', schemaProvider],
  ]), { signingKey: keys.privateKey });
  const schemaPin = { alias: 'types', plugin_id: 'example/input-bridge', version: '1.0.0', archive: 'deps/input-types.ogp',
    release_digest: verifyPluginPackage(schemaBridge, { trustedKeys: { example: [keys.publicKey] } }).digest };
  const destinationManifest = { apiVersion: 'owngate.plugin/v1', id: 'example/destination-smoke', name: 'Destination smoke', version: '1.0.0',
    schema_dependencies: [schemaPin],
    connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'http' },
      schema_imports: [{ local: 'Input', dependency: 'types', export: 'Input' }] }] };
  const destinationDefinition = { connector: 'fixture', version: '1.0.0', title: 'Destination fixture', access: 'official_api',
    config: { service_url: { type: 'string', format: 'uri', required: true }, label: { type: 'string' } },
    auth: { type: 'bearer', fields: { token: { secret: true } } },
    http: { base: '{{config.service_url}}', headers: { Authorization: 'Bearer {{secret.token}}' } },
    components: { schemas: { Identifier: { type: 'integer' } } },
    capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read',
      request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
    { id: 'items.by-id', title: 'Item tokens', kind: 'query', effect: 'read', cache: null,
      input: { $ref: '#/components/schemas/Input' },
      request: { method: 'GET', path: '/items/{{input.id}}/tokens' }, output: { count: { from: '$.count', type: 'number' } } }] };
  const destinationArchive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(destinationManifest))],
    ['connector.json', Buffer.from(JSON.stringify(destinationDefinition))], ['deps/input-types.ogp', schemaBridge]]), { signingKey: keys.privateKey });
  const destinationPlan = await post('/admin/plugin-plans', { archive_base64: destinationArchive.toString('base64'), enabled_capabilities: ['items.read', 'items.by-id'] });
  assert.deepEqual(destinationPlan.schema_dependencies, [schemaPin]);
  await post(`/admin/plugin-plans/${destinationPlan.planId}/apply`, { digest: destinationPlan.digest });
  assert.equal(backend.connectorRegistry.getManifest('example/input-types:types'), undefined);
  assert.equal(backend.connectorRegistry.getManifest('example/input-bridge:types'), undefined);
  assert.deepEqual(backend.connectorRegistry.getManifest('example/destination-smoke:fixture').compiled.capabilities['items.by-id'].input,
    { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } });
  const destinationConnection = await post('/admin/connections', { connector_id: 'example/destination-smoke:fixture', label: 'Destination fixture', config: { service_url: base } });
  const destinationPath = `/admin/connections/${destinationConnection.id}`;
  const credentialResponse = await call(destinationPath + '/credentials', { credentials: { token: 'destination-smoke-token' } }, {}, 'PUT');
  assert(credentialResponse.response.ok);
  assert.deepEqual(backend.connectorRegistry.getCredentials(destinationConnection.id), { token: 'destination-smoke-token' });
  const unchangedDestination = await call(destinationPath, { config: { service_url: base, label: 'Updated' } }, {}, 'PATCH');
  assert(unchangedDestination.response.ok);
  assert.equal((await backend.db.listCredentials(destinationConnection.id)).length, 1);
  const beforeDotSegments = hits;
  for (const id of ['.', '..']) {
    const denied = await post('/admin/invoke', { connection_id: destinationConnection.id, capability_id: 'items.by-id', input: { id }, no_cache: true });
    assert.equal(denied.error?.code, 'INVALID_PARAMS');
    assert.equal(hits, beforeDotSegments, 'Dot-segment input must not send credentials or any request upstream');
  }
  const encodedRead = await post('/admin/invoke', { connection_id: destinationConnection.id, capability_id: 'items.by-id', input: { id: 'a/b ?' }, no_cache: true });
  assert.equal(encodedRead.outcome, 'success');
  assert.equal(encodedRead.data.count, 7);
  assert.equal(hits, beforeDotSegments + 1, 'Encoded path input must still issue its authorized authenticated request');
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  await post('/auth/login', { username: 'grant-smoke', password, totp: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  assert.equal(backend.connectorRegistry.getManifest('example/input-types:types'), undefined);
  assert.equal(backend.connectorRegistry.getManifest('example/input-bridge:types'), undefined);
  assert.deepEqual(backend.connectorRegistry.getManifest('example/destination-smoke:fixture').compiled.capabilities['items.by-id'].input,
    { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } });
  const restoredRead = await post('/admin/invoke', { connection_id: destinationConnection.id, capability_id: 'items.by-id', input: { id: 'a/b ?' }, no_cache: true });
  assert.equal(restoredRead.outcome, 'success');
  assert.equal(restoredRead.data.count, 7);
  assert.equal(hits, beforeDotSegments + 2, 'Restored transitive schema consumer makes an authenticated upstream request');
  for (const destination of [base + '/another-tenant', 'https://other.example.invalid']) {
    const moved = await call(destinationPath, { config: { service_url: destination } }, {}, 'PATCH');
    assert(moved.response.ok);
    assert.deepEqual(await backend.db.listCredentials(destinationConnection.id), []);
    assert.equal(backend.connectorRegistry.getCredentials(destinationConnection.id), undefined);
    const beforeDenied = hits;
    const denied = await post('/admin/invoke', { connection_id: destinationConnection.id, capability_id: 'items.read', no_cache: true });
    assert.equal(denied.error?.code, 'AUTH_MISSING');
    assert.equal(hits, beforeDenied, 'Destination changes must not send retained credentials upstream');
    if (destination.startsWith(base)) {
      // Return to the fixture before restoring credentials; the changed destination receives none.
      assert((await call(destinationPath, { config: { service_url: base } }, {}, 'PATCH')).response.ok);
      assert((await call(destinationPath + '/credentials', { credentials: { token: 'destination-smoke-token' } }, {}, 'PUT')).response.ok);
    }
  }
  assert((await call(destinationPath, undefined, {}, 'DELETE')).response.ok);
  const removeDestination = await post('/admin/plugin-plans', { action: 'remove', plugin_id: destinationManifest.id, release_digest: destinationPlan.release_digest });
  await post(`/admin/plugin-plans/${removeDestination.planId}/apply`, { digest: removeDestination.digest });
  hits = 0;
  const preview = await post('/admin/plugin-plans', { source: JSON.stringify(bundle), enabled_capabilities: ['items.read'] });
  assert.deepEqual(Object.keys(preview.installation_grants[0].capabilities), ['items.read']);
  assert.equal(hits, 0, 'Preview must not call the upstream');
  await post(`/admin/plugin-plans/${preview.planId}/apply`, { digest: preview.digest });
  const badSharedConfig = await call('/admin/connections', { connector_id: 'example/grant-smoke:fixture', label: 'Invalid shared config', config: { region: 'invalid' } });
  assert.equal(badSharedConfig.response.status, 400);
  const connection = await post('/admin/connections', { connector_id: 'example/grant-smoke:fixture', label: 'Smoke fixture', config: {} });
  assert.equal(backend.services.connections.get(connection.id).config.region, 'east');
  const badSharedUpdate = await call(`/admin/connections/${connection.id}`, { config: { region: 'invalid' } }, {}, 'PATCH');
  assert.equal(badSharedUpdate.response.status, 400);
  assert.equal(backend.services.connections.get(connection.id).config.region, 'east');
  const client = await post('/admin/clients', { label: 'Grant smoke client' });
  await post('/admin/grants', { client_id: client.id, connection_id: connection.id, capabilities: ['*'] });
  const query = async capability_id => (await call('/api/invoke', { connection_id: connection.id, capability_id, input: {} }, { authorization: `Bearer ${client.token}`, cookie: '' })).value;
  const discovered = await call(`/api/connections/${connection.id}/capabilities`, undefined, { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  assert(discovered.response.ok);
  const readCapability = discovered.value.capabilities.find(capability => capability.id === 'items.read');
  assert.deepEqual(readCapability.input, bundle.connector.definition.components.schemas.Input);
  assert.equal(readCapability.output.properties.count.minimum, 0);
  assert(!JSON.stringify(readCapability).includes('#/components/schemas/'), 'Discovery must expose self-contained schemas');
  const beforeInvalidInput = hits;
  const invalidInput = await call('/api/invoke', { connection_id: connection.id, capability_id: 'items.read', input: { page: 0 } }, { authorization: `Bearer ${client.token}`, cookie: '' });
  assert.equal(invalidInput.value.error?.code, 'INVALID_PARAMS');
  assert.equal(hits, beforeInvalidInput, 'Referenced input constraints must reject before upstream access');
  const validInput = await call('/api/invoke', { connection_id: connection.id, capability_id: 'items.read', input: { page: 2 } }, { authorization: `Bearer ${client.token}`, cookie: '' });
  assert.equal(validInput.value.outcome, 'success');
  assert.equal(validInput.value.data.count, 7);
  assert.equal(hits, beforeInvalidInput + 1);
  assert(isResultEnvelope(validInput.value), 'REST must keep secret-named field metadata valid');
  assert.equal(validInput.value.fields.token.status, 'redacted');
  const pinnedQuery = await post('/admin/mcp-tools', { client_id: client.id, name: 'fixture_records',
    connection_id: connection.id, capability_id: 'items.read' });
  const sdk = new McpClient({ name: 'plugin-public-results-smoke', version: '1.0.0' });
  const beforeMcpQueries = hits;
  try {
    await sdk.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${client.token}` } },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
    }));
    for (const name of ['invoke_capability', 'fixture_records']) {
      const args = name === 'fixture_records' ? { page: 2 } : {
        connection_id: connection.id,
        capability_id: 'items.read', input: { page: 2 }, no_cache: true,
      };
      const response = await sdk.callTool({ name, arguments: args });
      assert.notEqual(response.isError, true, JSON.stringify(response));
      const result = response.structuredContent;
      assert(isResultEnvelope(result), `${name} must preserve host field metadata`);
      assert.equal(result.data.count, 7);
      assert.equal(result.data.token, '[REDACTED]');
      assert.equal(result.fields.token.status, 'redacted');
      assert.deepEqual(result.source.plugin, { plugin_id: bundle.id, release_digest: preview.release_digest });
      assert.equal(response._meta['owngate/untrusted'], true);
      assert.equal(response.content[0].type, 'text');
      assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
    }
    assert.equal(hits, beforeMcpQueries + 1, 'Pinned cache reads must not add an upstream request');
  } finally {
    await sdk.close();
    assert((await call('/admin/mcp-tools/' + pinnedQuery.id, undefined, {}, 'DELETE')).response.ok);
  }
  const taskCall = async (path, body, method = 'POST') => {
    const result = await call(path, body, { authorization: `Bearer ${client.token}`, cookie: '' }, method);
    assert(result.response.ok, `${path}: HTTP ${result.response.status} ${JSON.stringify(result.value)}`);
    return method === 'GET' && /^\/api\/tasks\/[^/?]+$/.test(path) ? taskViewSchema.parse(result.value) : result.value;
  };
  const assertCurrentTaskView = (actual, expected, message) => {
    const projected = structuredClone(expected);
    if (actual.result !== null) {
      const { connection_id, capability_id } = actual.result.source;
      const connection = backend.services.connections.get(connection_id);
      const capability = backend.services.capabilities.get(connection.connector_id, capability_id);
      assert.deepEqual(actual.result.source.support,
        connection.capability_states[capability_id] ?? capability.support,
        'Task delivery uses current connection support');
      projected.result.source.support = structuredClone(actual.result.source.support);
    }
    assert.deepEqual(actual, projected, message);
  };
  const taskEvents = async (id, after = 0) => {
    const { events } = await taskCall(`/api/tasks/${id}/events?after=${after}`, undefined, 'GET');
    let cursor = after;
    for (const event of events) {
      taskEventSchema.parse(event);
      assert.equal(event.task_id, id);
      assert(Number.isFinite(Date.parse(event.at)));
      assert(event.id > cursor, 'Events must preserve the increasing storage cursor');
      assert.notEqual(event.event, 'resource.created');
      cursor = event.id;
    }
    return events;
  };
  const cliDirectory = join(temp, 'cli');
  await mkdir(cliDirectory, { mode: 0o700 });
  await writeFile(join(cliDirectory, 'config.json'), JSON.stringify({ server: origin, token: client.token }), { mode: 0o600 });
  const cliTask = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [fileURLToPath(new URL('../apps/cli/dist/bin.js', import.meta.url)), 'task', ...args],
      { env: { ...process.env, OWNGATE_CONFIG_DIR: cliDirectory, NO_COLOR: '1' }, timeout: 10000 });
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  };
  const cliEvents = (id, after = 0) => cliTask('events', id, '--after', String(after));
  const waitFor = async (read, matches) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const value = await read();
      if (matches(value)) return value;
      await delay(25);
    }
    throw Error('Timed out waiting for task state');
  };
  const domainConfig = { endpoint: base + '/items', region: 'east', allow_private: true };
  const invalidConfig = await call('/admin/connections', { connector_id: domainDefinition.id, label: 'Shared schema', config: { ...domainConfig, region: 'invalid' } });
  assert.equal(invalidConfig.response.status, 400);
  const domainConnection = await post('/admin/connections', { connector_id: domainDefinition.id, label: 'Shared schema', config: domainConfig });
  const domainPath = `/admin/connections/${domainConnection.id}`;
  const invalidUpdate = await call(domainPath, { config: { ...domainConfig, region: 'invalid' } }, {}, 'PATCH');
  assert.equal(invalidUpdate.response.status, 400);
  assert.equal(backend.services.connections.get(domainConnection.id).config.region, 'east');
  const domainUpdate = await call(domainPath, { config: { ...domainConfig, region: 'west' } }, {}, 'PATCH');
  assert.equal(domainUpdate.response.status, 200);
  await post('/admin/grants', { client_id: client.id, connection_id: domainConnection.id, capabilities: ['entries.read', 'values.echo', 'gateway.events'] });
  const domainCapabilities = await taskCall(`/api/connections/${domainConnection.id}/capabilities`, undefined, 'GET');
  const domainCapability = domainCapabilities.capabilities.find(value => value.id === 'entries.read');
  assert.equal(domainCapability.input.properties.id.minLength, 2);
  assert.equal(domainCapability.output.properties.count.minimum, 0);
  assert(!JSON.stringify(domainCapability).includes('#/components/schemas/'));
  const domainInvoke = id => call('/api/invoke', { connection_id: domainConnection.id, capability_id: 'entries.read', input: { id }, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' });
  const beforeInvalidDomainInput = hits;
  const domainRows = await backend.db.rawQuery('SELECT id FROM og_operations');
  const invalidDomainInput = await domainInvoke('x');
  assert.equal(invalidDomainInput.response.status, 400);
  assert.equal(invalidDomainInput.value.error.code, 'SCHEMA_INVALID');
  assert.equal(hits, beforeInvalidDomainInput);
  assert.deepEqual(await backend.db.rawQuery('SELECT id FROM og_operations'), domainRows, 'Invalid shared input must not enqueue an operation');
  const domainRun = async (id, status) => {
    const submitted = await domainInvoke(id);
    assert.equal(submitted.response.status, 202, JSON.stringify(submitted.value));
    assert.equal(submitted.value.status, 'pending');
    return waitFor(() => taskCall(`/api/tasks/${submitted.value.task_id}`, undefined, 'GET'), value => {
      if (!['pending', 'running'].includes(value.status)) {
        assert.equal(value.status, status, JSON.stringify(value)); return true;
      }
      return false;
    });
  };
  const domainResult = await domainRun('ab', 'success');
  assert.equal(domainResult.result.outcome, 'success');
  assert.deepEqual(domainResult.result.data, { id: 'ab', region: 'west', count: 7 });
  assertCurrentTaskView(taskViewSchema.parse(await cliTask('get', domainResult.id, '--wait', '5s')), domainResult);
  assert.equal(hits, beforeInvalidDomainInput + 1);
  const { stdout: callOutput, stderr: callError } = await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../apps/cli/dist/bin.js', import.meta.url)), 'run', `id:${domainConnection.id}`, 'values.echo', '--input', 'null', '--wait', '5s'],
    { env: { ...process.env, OWNGATE_CONFIG_DIR: cliDirectory, NO_COLOR: '1' }, timeout: 10000 });
  assert.equal(callError, '');
  const callResult = JSON.parse(callOutput);
  assert.equal(callResult.status, 'success');
  assert.equal(typeof callResult.resource_id, 'string');
  assert.deepEqual(callResult.result.data, { echo: null, count: 7 });
  assert.equal((await taskCall(`/api/tasks/${callResult.id}`, undefined, 'GET')).id, callResult.id);
  const jsonTickets = [];
  for (const path of ['/api/invoke', '/api/tasks', '/api/domains']) {
    for (const input of [null, false, 0, '', [null, { nested: true }], {}]) {
      const ticket = await taskCall(path, path === '/api/domains'
        ? { action: 'invoke', connection_id: domainConnection.id, connector_id: domainDefinition.id, operation: 'values.echo', input }
        : { connection_id: domainConnection.id, capability_id: 'values.echo', input });
      const operationId = path === '/api/domains' ? ticket.id : ticket.task_id;
      if (path !== '/api/domains') assert.equal(ticket.status, 'pending');
      const result = await waitFor(() => taskCall(`/api/tasks/${operationId}`, undefined, 'GET'), value => !['pending', 'running'].includes(value.status));
      assert.equal(result.status, 'success', JSON.stringify(result));
      assert.equal(result.result.outcome, 'success');
      assert.deepEqual(result.result.data, { echo: input, count: 7 });
      assert.equal(result.result.source.connection_id, domainConnection.id);
      assert.equal(result.result.source.capability_id, 'values.echo');
      assert.equal(result.result.source.plugin, undefined, 'Trusted operator modules do not invent package provenance');
      for (const time of [result.created_at, result.started_at, result.finished_at, result.result.queried_at, result.result.data_time]) assert(Number.isFinite(Date.parse(time)));
      const stored = await backend.domainService.store.operation(operationId);
      assert.deepEqual(backend.domainService.store.open(stored.id, stored.input), input);
      jsonTickets.push({ id: operationId, input, view: result });
    }
  }
  const beforeEventRead = hits;
  const jsonEvents = await taskEvents(jsonTickets[0].id);
  assert.deepEqual(jsonEvents.find(event => event.event === 'operation.result')?.detail, { echo: null, count: 7 });
  assert.deepEqual(await cliEvents(jsonTickets[0].id), { events: jsonEvents });
  assert.deepEqual(await cliEvents(jsonTickets[0].id, jsonEvents.at(-1).id), { events: [] });
  assertCurrentTaskView(taskViewSchema.parse(await cliTask('get', jsonTickets[0].id, '--wait', '5s')), jsonTickets[0].view);
  for (const after of ['-1', '0.5', 'Infinity', '9007199254740992', 'not-a-number']) {
    const invalidCursor = await call(`/api/tasks/${jsonTickets[0].id}/events?after=${after}`, undefined,
      { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
    assert.equal(invalidCursor.response.status, 400);
    assert.equal(invalidCursor.value.error.code, 'CURSOR_INVALID');
  }
  assert.equal(hits, beforeEventRead, 'HTTP and CLI event observations must not invoke the upstream');
  const beforeInvalidJson = hits;
  const invalidJson = await call('/api/invoke', { connection_id: domainConnection.id, capability_id: 'values.echo', input: true },
    { authorization: `Bearer ${client.token}`, cookie: '' });
  assert.equal(invalidJson.response.status, 400);
  assert.equal(invalidJson.value.error.code, 'SCHEMA_INVALID');
  assert.equal(hits, beforeInvalidJson);
  const visibilityConnection = await post('/admin/connections', { connector_id: syncVisibilityDefinition.id,
    label: 'Visibility fixture', config: { endpoint: base + '/policy', allow_private: true } });
  const visibilityRights = ['private.send', 'public.send', 'gateway.subscribe', 'gateway.events', 'gateway.manage'];
  const visibilityGrant = pii => post('/admin/grants', { client_id: client.id, connection_id: visibilityConnection.id,
    capabilities: visibilityRights, visibility: { pii } });
  const domainCall = body => taskCall('/api/domains', body);
  const readContext = resource_id => domainCall({ action: 'read', resource_id });
  const contextEvents = resource_id => domainCall({ action: 'events', resource_id, after: 0 });
  await visibilityGrant(false);
  const policyCapabilities = await taskCall(`/api/connections/${visibilityConnection.id}/capabilities`, undefined, 'GET');
  assert.equal(policyCapabilities.capabilities.find(value => value.id === 'private.send').execution.materialized.cursor['x-sensitivity'], 'pii');
  const privateTicket = await domainCall({ action: 'invoke', connection_id: visibilityConnection.id, connector_id: syncVisibilityDefinition.id, operation: 'private.send',
    input: { text: 'explicit private input' }, request_key: 'private' });
  const history = { id: privateTicket.resource_id };
  const privateStatus = () => taskCall(`/api/tasks/${privateTicket.id}`, undefined, 'GET');
  const hiddenTask = await waitFor(privateStatus, value => !['pending', 'running'].includes(value.status));
  assert.equal(hiddenTask.status, 'success');
  assert.deepEqual(hiddenTask.input, { text: null });
  assert.deepEqual(hiddenTask.result.data, { text: null });
  assertCurrentTaskView(taskViewSchema.parse(await cliTask('get', privateTicket.id, '--wait', '5s')), hiddenTask);
  assert(!JSON.stringify(await readContext(history.id)).includes('private@example.invalid'));
  assert(!JSON.stringify(await contextEvents(history.id)).includes('private@example.invalid'));
  const privateEvents = () => taskEvents(privateTicket.id);
  const hiddenEvents = await privateEvents();
  assert.deepEqual(hiddenEvents.find(event => event.event === 'operation.result')?.detail, { text: null });
  assert.deepEqual(hiddenEvents.filter(event => event.event === 'remote.mapped').map(event => event.detail), [null]);
  assert(!JSON.stringify(hiddenEvents).includes('private@example.invalid'));
  await visibilityGrant(true);
  assert.equal((await privateStatus()).result.data.text, 'private@example.invalid');
  assert.deepEqual((await privateStatus()).input, { text: 'explicit private input' });
  assert(JSON.stringify(await readContext(history.id)).includes('private@example.invalid'));
  assert(JSON.stringify(await contextEvents(history.id)).includes('private@example.invalid'));
  assert.equal((await privateEvents()).find(event => event.event === 'operation.result')?.detail.text, 'private@example.invalid');
  assert.deepEqual((await privateEvents()).filter(event => event.event === 'remote.mapped').map(event => event.detail),
    [{ reference: 'private@example.invalid' }]);
  await visibilityGrant(false);
  assert(!JSON.stringify(await contextEvents(history.id)).includes('private@example.invalid'));
  assertCurrentTaskView(await privateStatus(), hiddenTask);
  const beforeContinuation = hits;
  const deniedContinuation = await call('/api/domains', { action: 'submit', resource_id: history.id, operation: 'public.send',
    input: { text: 'new explicit input' }, request_key: 'public' }, { authorization: `Bearer ${client.token}`, cookie: '' });
  assert.equal(deniedContinuation.response.status, 403);
  assert.equal(hits, beforeContinuation);
  const continuation = await domainCall({ action: 'submit', resource_id: history.id, operation: 'private.send',
    input: { text: 'new explicit input' }, request_key: 'public' });
  const continuationStatus = await waitFor(() => taskCall(`/api/tasks/${continuation.id}`, undefined, 'GET'),
    value => !['pending', 'running'].includes(value.status));
  assert.equal(continuationStatus.status, 'success', JSON.stringify(continuationStatus));
  assert.deepEqual(continuationRequest, ['new explicit input', ''], 'The upstream receives fresh explicit input without hidden state');
  const finalHistory = await readContext(history.id);
  assert(!JSON.stringify(finalHistory).includes('private@example.invalid'));
  assert(!JSON.stringify(finalHistory).includes('__owngate_materialized_origins'));
  await visibilityGrant(true);
  assert(JSON.stringify(await readContext(history.id)).includes('private@example.invalid'), 'Canonical state survives projection changes');
  await visibilityGrant(false);
  assert(!JSON.stringify(await privateEvents()).includes('private@example.invalid'));
  const beforeProtectedEvents = hits;
  const otherClient = await post('/admin/clients', { label: 'Other event observer' });
  await post('/admin/grants', { client_id: otherClient.id, connection_id: visibilityConnection.id, capabilities: visibilityRights });
  for (const suffix of ['', '/events']) {
    const wrongOwner = await call(`/api/tasks/${privateTicket.id}${suffix}`, undefined,
      { authorization: `Bearer ${otherClient.token}`, cookie: '' }, 'GET');
    assert.equal(wrongOwner.response.status, 403);
  }
  for (const missing of ['gateway.events', 'private.send']) {
    await post('/admin/grants', { client_id: client.id, connection_id: visibilityConnection.id,
      capabilities: visibilityRights.filter(right => right !== missing), visibility: { pii: false } });
    const denied = await call(`/api/tasks/${privateTicket.id}/events`, undefined,
      { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
    assert.equal(denied.response.status, 403, `Missing ${missing} must deny task event reads`);
    if (missing === 'gateway.events') assertCurrentTaskView(await privateStatus(), hiddenTask);
    else {
      const deniedTask = await call(`/api/tasks/${privateTicket.id}`, undefined,
        { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
      assert.equal(deniedTask.response.status, 403, `Missing ${missing} must deny task result reads`);
    }
  }
  await visibilityGrant(false);
  assert.deepEqual(await privateEvents(), hiddenEvents, 'Restoring rights must project the original canonical events');
  assert.equal(hits, beforeProtectedEvents, 'Rejected or restored event reads must not invoke the upstream');
  const streamed = await domainCall({ action: 'invoke', connection_id: visibilityConnection.id, connector_id: syncVisibilityDefinition.id, operation: 'public.send',
    input: { text: 'pagination fixture' }, request_key: 'stream-page' });
  const pagedContext = { id: streamed.resource_id };
  await waitFor(() => taskCall(`/api/tasks/${streamed.id}`, undefined, 'GET'), value => value.status === 'success');
  const firstPage = await taskEvents(streamed.id);
  assert.equal(firstPage.length, 200);
  const secondPage = await taskEvents(streamed.id, firstPage.at(-1).id);
  assert(secondPage.length > 0 && secondPage.length < 200);
  assert(secondPage.some(event => event.event === 'operation.result'));
  assert.equal(secondPage.at(-1).event, 'operation.success');
  assert.deepEqual(await taskEvents(streamed.id, secondPage.at(-1).id), []);
  const isolated = await domainCall({ action: 'submit', resource_id: pagedContext.id, operation: 'public.send',
    input: { text: 'isolated event' }, request_key: 'after-stream' });
  await waitFor(() => taskCall(`/api/tasks/${isolated.id}`, undefined, 'GET'), value => value.status === 'success');
  const isolatedEvents = await taskEvents(isolated.id);
  assert(isolatedEvents.length > 0 && isolatedEvents.length < 200);
  assert(isolatedEvents.every(event => event.id > secondPage.at(-1).id));
  assert(!JSON.stringify(isolatedEvents).includes('pagination chunk'));
  assert(!JSON.stringify(isolatedEvents).includes('private@example.invalid'));
  assert.deepEqual(isolatedEvents.find(event => event.event === 'operation.result')?.detail, { text: '' });
  assert.equal((await query('items.read')).outcome, 'success');
  const taskSource = { plugin_id: bundle.id, release_digest: preview.release_digest };
  const completedTask = await taskCall('/api/tasks', { connection_id: connection.id, capability_id: 'items.read', input: {}, no_cache: true });
  const completed = await waitFor(() => taskCall(`/api/tasks/${completedTask.task_id}`, undefined, 'GET'), value => value.status === 'success');
  assert.deepEqual(completed.result.source.plugin, taskSource);
  const taskHeld = new Promise(resolve => { onHeld = resolve; });
  holdNextRequest = true;
  const cancelledTask = await taskCall('/api/tasks', { connection_id: connection.id, capability_id: 'items.read', input: {}, no_cache: true });
  const taskDeadline = new AbortController();
  try {
    await Promise.race([taskHeld, delay(10000, undefined, { signal: taskDeadline.signal }).then(() => { throw Error('Task did not reach upstream'); })]);
  } finally { taskDeadline.abort(); }
  const upstreamClosed = new Promise(resolve => heldResponse.once('close', resolve));
  await taskCall(`/api/tasks/${cancelledTask.task_id}/cancel`, {});
  const closeDeadline = new AbortController();
  try {
    await Promise.race([upstreamClosed, delay(10000, undefined, { signal: closeDeadline.signal }).then(() => { throw Error('Cancelled task did not close its upstream HTTP read'); })]);
  } finally { closeDeadline.abort(); }
  heldResponse = undefined;
  const cancelledEvents = await waitFor(() => taskCall(`/api/tasks/${cancelledTask.task_id}/events`, undefined, 'GET'),
    value => value.events.some(event => event.event === 'attempt_returned'));
  assert.deepEqual(cancelledEvents.events.find(event => event.event === 'attempt_returned').source.plugin, taskSource);
  const cancelled = await taskCall(`/api/tasks/${cancelledTask.task_id}`, undefined, 'GET');
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.result, null);
  assert(!cancelledEvents.events.some(event => event.event === 'finished'));
  const beforeCache = hits;
  assert.equal((await query('items.read')).cache?.hit, true);
  assert.equal(hits, beforeCache);
  const current = backend.services.connections.get(connection.id);
  current.capability_states['other.read'] = { status: 'supported' };
  assert.equal((await query('other.read')).error?.code, 'CAPABILITY_DISABLED');
  const declaration = backend.connectorRegistry.getManifest(connection.connector_id);
  const declarationVersion = backend.connectorRegistry.capabilityVersion(connection.connector_id);
  const dynamicCapability = { ...declaration.compiled.capabilities['other.read'], support: { status: 'supported' } };
  const dynamicEdit = await call('/admin/capabilities', { connector_id: connection.connector_id, capability: dynamicCapability });
  assert.equal(dynamicEdit.response.status, 409);
  assert.equal(dynamicEdit.value.code, 'CONNECTOR_MANAGED');
  assert.equal(backend.connectorRegistry.getManifest(connection.connector_id), declaration);
  assert.equal(backend.connectorRegistry.capabilityVersion(connection.connector_id), declarationVersion);
  assert.equal((await query('other.read')).error?.code, 'CAPABILITY_DISABLED');
  const verified = await call(`/admin/connections/${connection.id}/verify`, { capability_id: 'other.read', input: {} });
  assert.notEqual(verified.value.results?.['other.read']?.outcome, 'success');
  assert.equal(hits, beforeCache, 'Verification cannot expand installation approval');
  const lifecycle = async action => {
    const plan = await post('/admin/plugin-plans', { action, plugin_id: preview.plugin.id, release_digest: preview.release_digest });
    return post(`/admin/plugin-plans/${plan.planId}/apply`, { digest: plan.digest });
  };
  const disableAdmission = backend.services.admission, originalDisableExclusive = disableAdmission.exclusiveMany;
  let onDisableReserved;
  const disableReserved = new Promise(resolve => { onDisableReserved = resolve; });
  disableAdmission.exclusiveMany = function (ids, operation) {
    const result = originalDisableExclusive.call(this, ids, operation); onDisableReserved(); return result;
  };
  const disableHeld = new Promise(resolve => { onHeld = resolve; });
  holdNextRequest = true;
  let pendingRead, pendingDisable, disableSettled = false;
  const boundedDisable = promise => {
    const controller = new AbortController();
    return Promise.race([promise, delay(10000, undefined, { signal: controller.signal }).then(() => { throw Error('Timed out waiting for disable drain'); })])
      .finally(() => controller.abort());
  };
  try {
    pendingRead = call('/admin/invoke', { connection_id: connection.id, capability_id: 'items.read', input: {}, no_cache: true });
    await boundedDisable(disableHeld);
    pendingDisable = lifecycle('disable').finally(() => { disableSettled = true; });
    await boundedDisable(Promise.race([disableReserved, pendingDisable.then(() => { throw Error('Disable settled before admission closed'); })]));
    assert.equal(disableSettled, false);
    assert(backend.connectorRegistry.getManifest(connection.connector_id));
    assert.equal((await query('items.read')).error?.code, 'CAPABILITY_DISABLED');
    assert.equal(hits, beforeCache + 1, 'Maintenance cannot start another upstream request');
    heldResponse.end('{"count":7}'); heldResponse = undefined;
    assert.equal((await pendingRead).value.outcome, 'success');
    await pendingDisable;
  } finally {
    disableAdmission.exclusiveMany = originalDisableExclusive;
    heldResponse?.end('{"count":7}'); heldResponse = undefined;
    await Promise.allSettled([pendingRead, pendingDisable].filter(Boolean));
  }
  assert.notEqual((await query('items.read')).outcome, 'success');
  assert.equal(hits, beforeCache + 1, 'Disabled installations cannot return or refill cached data');
  const disabledEdit = await call('/admin/capabilities', { connector_id: connection.connector_id, capability: dynamicCapability });
  assert.equal(disabledEdit.response.status, 409);
  assert.equal(disabledEdit.value.code, 'CONNECTOR_MANAGED');
  assert.equal(backend.connectorRegistry.getManifest(connection.connector_id), undefined);
  await lifecycle('enable');
  assert.equal((await query('items.read')).outcome, 'success');
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  await post('/auth/login', { username: 'grant-smoke', password, totp: code() });
  assert.equal(backend.services.connections.get(domainConnection.id).config.region, 'west');
  assert.deepEqual((await domainRun('restart', 'success')).result.data, { id: 'restart', region: 'west', count: 7 });
  const beforeJsonHistory = hits;
  for (const ticket of jsonTickets) {
    const result = await taskCall(`/api/tasks/${ticket.id}`, undefined, 'GET');
    assertCurrentTaskView(result, ticket.view, 'Restart preserves the task result and execution timestamps with current support');
    assert.deepEqual(result.result.data, { echo: ticket.input, count: 7 });
    assert.deepEqual((await taskEvents(ticket.id)).find(event => event.event === 'operation.result')?.detail,
      { echo: ticket.input, count: 7 });
  }
  assert.deepEqual(await taskEvents(privateTicket.id), hiddenEvents);
  assertCurrentTaskView(await privateStatus(), hiddenTask);
  await writeFile(join(cliDirectory, 'config.json'), JSON.stringify({ server: origin, token: client.token }), { mode: 0o600 });
  assertCurrentTaskView(taskViewSchema.parse(await cliTask('get', jsonTickets[0].id, '--wait', '5s')), jsonTickets[0].view);
  const listedTasks = [];
  let listCursor;
  do {
    const path = `/api/tasks?limit=3${listCursor ? `&before=${encodeURIComponent(listCursor)}` : ''}`;
    const page = await taskCall(path, undefined, 'GET');
    assert(Array.isArray(page.tasks));
    for (const task of page.tasks) listedTasks.push(taskViewSchema.parse(task));
    listCursor = page.next_cursor;
    assert(listedTasks.length < 200, 'Task list pagination must progress');
  } while (listCursor);
  assert.equal(new Set(listedTasks.map(task => task.id)).size, listedTasks.length);
  for (const id of [completedTask.task_id, ...jsonTickets.map(ticket => ticket.id)]) {
    assert(listedTasks.some(task => task.id === id), `Unified list includes ${id}`);
  }
  const listSdk = new McpClient({ name: 'plugin-task-list-smoke', version: '1.0.0' });
  try {
    await listSdk.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${client.token}` } },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
    }));
    assert((await listSdk.listTools()).tools.some(tool => tool.name === 'task_list'));
    const mcpTasks = [];
    let before;
    do {
      const response = await listSdk.callTool({ name: 'task_list', arguments: { limit: 3, ...(before ? { before } : {}) } });
      assert.notEqual(response.isError, true, JSON.stringify(response));
      assert.equal(response._meta['owngate/untrusted'], true);
      assert.equal(response.content[0].type, 'text');
      assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
      const page = response.structuredContent;
      mcpTasks.push(...page.tasks.map(task => taskViewSchema.parse(task)));
      before = page.next_cursor;
      assert(mcpTasks.length < 200, 'MCP task pagination must progress');
    } while (before);
    assert.deepEqual(mcpTasks, listedTasks, 'MCP and HTTP share the mixed task list and current projections');
  } finally { await listSdk.close(); }
  const cliList = await cliTask('ls', '--limit', '1', '--json');
  assert.equal(cliList.tasks.length, 1);
  assert.equal(typeof cliList.next_cursor, 'string');
  const cliNext = await cliTask('list', '--limit', '1', '--before', cliList.next_cursor, '--json');
  assert.equal(cliNext.tasks.length, 1);
  assert.notEqual(cliNext.tasks[0].id, cliList.tasks[0].id);
  assert.equal(hits, beforeJsonHistory, 'Reading restored task views, results, events and mixed task lists through HTTP and CLI must not query upstream');
  const restoredEvents = await taskCall(`/api/tasks/${cancelledTask.task_id}/events`, undefined, 'GET');
  assert.deepEqual(restoredEvents.events.find(event => event.event === 'attempt_returned').source.plugin, taskSource);
  assert.deepEqual((await taskCall(`/api/tasks/${completedTask.task_id}`, undefined, 'GET')).result.source.plugin, taskSource);
  assert.equal((await query('items.read')).outcome, 'success');
  const beforeDenied = hits;
  assert.equal((await query('other.read')).error?.code, 'CAPABILITY_DISABLED');
  assert.equal(hits, beforeDenied);
  const rows = await backend.db.rawQuery('SELECT manifest FROM connectors WHERE id=?', [connection.connector_id]);
  const stored = JSON.parse(rows[0].manifest);
  assert.deepEqual(stored.installation_grants, preview.installation_grants);
  delete stored.installation_grants;
  await backend.db.rawRun('UPDATE connectors SET manifest=? WHERE id=?', [JSON.stringify(stored), connection.connector_id]);
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  const blocked = await query('items.read');
  assert.notEqual(blocked.outcome, 'success');
  assert.equal(hits, beforeDenied, 'Missing persisted approval must fail closed');
  await post('/auth/login', { username: 'grant-smoke', password, totp: code() });
  const listed = await call('/admin/plugins', undefined, {}, 'GET');
  assert.equal(listed.value.plugins[0].status, 'quarantined');
  const quarantinedEdit = await call('/admin/capabilities', { connector_id: connection.connector_id, capability: dynamicCapability });
  assert.equal(quarantinedEdit.response.status, 409);
  assert.equal(quarantinedEdit.value.code, 'CONNECTOR_MANAGED');
  assert.equal(backend.connectorRegistry.getManifest(connection.connector_id), undefined);
  assert.equal(hits, beforeDenied);
  await post('/auth/step-up/totp', { code: code(), password });
  const executableId = 'example/code-switch';
  const executableFiles = (version, multiplier) => {
    const manifest = { apiVersion: 'owngate.plugin/v1', id: executableId, name: 'Executable switch fixture', version,
      connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', config: ['factor'], requires: ['http'] } }] };
    const definition = { connector: 'fixture', title: 'Executable fixture', version, access: 'official_api',
      config: { factor: { type: 'number', default: 1 } }, http: { base, timeout_ms: 10000 },
      capabilities: [{ id: 'items.read', title: 'Read items', kind: 'query', effect: 'read', cache: { ttl: 60 },
        request: { method: 'ADAPTER', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }] };
    return new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['connector.json', Buffer.from(JSON.stringify(definition))],
      ['dist/adapter.mjs', Buffer.from(`export default {async invoke({capabilityId,input},context){const response=await context.http.request(context.http.targets[0]);return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{count:response.body.count*context.config.factor*${multiplier}}}}}}`)]]);
  };
  const executableArchive = (version, multiplier) => createPluginPackage(executableFiles(version, multiplier),
    { signingKey: keys.privateKey }).toString('base64');
  const firstPlan = await post('/admin/plugin-plans', { archive_base64: executableArchive('1.0.0', 1), enabled_capabilities: ['items.read'] });
  await post(`/admin/plugin-plans/${firstPlan.planId}/apply`, { digest: firstPlan.digest });
  const executableConnection = await post('/admin/connections', { connector_id: `${executableId}:fixture`, label: 'Executable switch', config: { factor: 3 } });
  await post('/admin/grants', { client_id: client.id, connection_id: executableConnection.id, capabilities: ['*'] });
  const executableQuery = async (no_cache = false) => (await call('/api/invoke', { connection_id: executableConnection.id, capability_id: 'items.read', input: {}, no_cache },
    { authorization: `Bearer ${client.token}`, cookie: '' })).value;
  const assertExecution = (result, digest, count) => {
    assert.deepEqual(backend.connectorRegistry.getPluginRuntime(executableConnection.connector_id).requires, ['http']);
    assert.equal(result.outcome, 'success', JSON.stringify(result.error));
    assert.equal(result.data.count, count);
    assert.deepEqual(result.source.plugin, { plugin_id: executableId, release_digest: digest });
  };
  const executableRuntime = backend.connectorRegistry.getPluginRuntime(executableConnection.connector_id);
  const executableDeclaration = backend.connectorRegistry.getManifest(executableConnection.connector_id);
  const executableEdit = await call('/admin/capabilities', { connector_id: executableConnection.connector_id,
    capability: { ...executableDeclaration.compiled.capabilities['items.read'], title: 'Changed' } });
  assert.equal(executableEdit.response.status, 409);
  assert.equal(executableEdit.value.code, 'CONNECTOR_MANAGED');
  assert.equal(backend.connectorRegistry.getPluginRuntime(executableConnection.connector_id), executableRuntime);
  assert.equal(backend.connectorRegistry.getManifest(executableConnection.connector_id), executableDeclaration);
  assertExecution(await executableQuery(), firstPlan.release_digest, 21);
  const executableTask = await taskCall('/api/tasks', { connection_id: executableConnection.id, capability_id: 'items.read', input: {}, no_cache: true });
  const executableCompleted = await waitFor(() => taskCall(`/api/tasks/${executableTask.task_id}`, undefined, 'GET'), value => value.status === 'success');
  assertExecution(executableCompleted.result, firstPlan.release_digest, 21);
  const assertTaskHistory = async () => {
    const historical = await taskCall(`/api/tasks/${executableTask.task_id}`, undefined, 'GET');
    assertExecution(historical.result, firstPlan.release_digest, 21);
    const events = await taskCall(`/api/tasks/${executableTask.task_id}/events`, undefined, 'GET');
    const finished = events.events.filter(event => event.event === 'finished');
    assert.equal(finished.length, 1);
    assert.deepEqual(finished[0].source.plugin, { plugin_id: executableId, release_digest: firstPlan.release_digest });
  };
  assert.equal((await executableQuery()).cache?.hit, true);
  const beforeConnection = await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [executableConnection.id]);
  const beforeGrants = await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [executableConnection.id]);
  const upgraded = await post('/admin/plugin-plans', { action: 'upgrade', plugin_id: executableId, release_digest: firstPlan.release_digest,
    archive_base64: executableArchive('2.0.0', 2), enabled_capabilities: ['items.read'] });
  const oldConfirmation = await call(`/admin/plugin-plans/${upgraded.planId}/apply`, { digest: firstPlan.digest });
  assert.equal(oldConfirmation.response.status, 409);
  assert.equal(oldConfirmation.value.code, 'PLAN_CHANGED');
  const admission = backend.services.admission, originalExclusive = admission.exclusiveMany;
  let onReserved;
  const reserved = new Promise(resolve => { onReserved = resolve; });
  admission.exclusiveMany = function (ids, operation) {
    const result = originalExclusive.call(this, ids, operation); onReserved(); return result;
  };
  const held = new Promise(resolve => { onHeld = resolve; });
  holdNextRequest = true;
  let pendingInvocation, pendingUpgrade;
  const bounded = promise => {
    const controller = new AbortController();
    return Promise.race([promise, delay(10000, undefined, { signal: controller.signal }).then(() => { throw Error('Timed out waiting for executable release fixture'); })])
      .finally(() => controller.abort());
  };
  try {
    pendingInvocation = executableQuery(true);
    await bounded(held);
    pendingUpgrade = call(`/admin/plugin-plans/${upgraded.planId}/apply`, { digest: upgraded.digest });
    await bounded(reserved);
    assert.equal(backend.connectorRegistry.getPluginRuntime(executableConnection.connector_id).release_digest, firstPlan.release_digest);
    const duringMaintenance = await executableQuery();
    assert.equal(duringMaintenance.error?.code, 'CAPABILITY_DISABLED');
    heldResponse.end('{"count":7}'); heldResponse = undefined;
    assertExecution(await pendingInvocation, firstPlan.release_digest, 21);
    const upgradeResult = await pendingUpgrade;
    assert.equal(upgradeResult.response.status, 201);
    assert.equal(upgradeResult.value.digest, upgraded.release_digest);
  } finally {
    admission.exclusiveMany = originalExclusive;
    heldResponse?.end('{"count":7}'); heldResponse = undefined;
    await Promise.allSettled([pendingInvocation, pendingUpgrade].filter(Boolean));
  }
  const afterUpgrade = await executableQuery();
  assertExecution(afterUpgrade, upgraded.release_digest, 42);
  await assertTaskHistory();
  assert.notEqual(afterUpgrade.cache?.hit, true, 'The old release cache must not serve the upgraded adapter');
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [executableConnection.id]), beforeConnection);
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [executableConnection.id]), beforeGrants);
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  await post('/auth/login', { username: 'grant-smoke', password, totp: code() });
  assertExecution(await executableQuery(), upgraded.release_digest, 42);
  await assertTaskHistory();
  await post('/auth/step-up/totp', { code: code(), password });
  const rollback = await post('/admin/plugin-plans', { action: 'rollback', plugin_id: executableId, release_digest: upgraded.release_digest, target_release_digest: firstPlan.release_digest });
  await post(`/admin/plugin-plans/${rollback.planId}/apply`, { digest: rollback.digest });
  assertExecution(await executableQuery(), firstPlan.release_digest, 21);
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  assertExecution(await executableQuery(), firstPlan.release_digest, 21);
  await assertTaskHistory();
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [executableConnection.id]), beforeConnection);
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [executableConnection.id]), beforeGrants);
  // Load the exact unsigned shipped package; its newly signed copy is already installed.
  for (const [path, bytes] of executableFiles('1.0.0', 1)) {
    const file = join(temp, 'connectors', 'fixture', path);
    await mkdir(dirname(file), { recursive: true }); await writeFile(file, bytes);
  }
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  await post('/auth/login', { username: 'grant-smoke', password, totp: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const source = await post('/admin/connections', { connector_id: 'fixture', label: 'Builtin executable', config: { factor: 3 } });
  await post('/admin/grants', { client_id: client.id, connection_id: source.id, capabilities: ['*'] });
  const sourceQuery = async () => (await call('/api/invoke', { connection_id: source.id, capability_id: 'items.read', input: {}, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' })).value;
  const builtin = await sourceQuery();
  assert.equal(builtin.outcome, 'success', JSON.stringify(builtin.error)); assert.equal(builtin.data.count, 21);
  assert.equal(builtin.source.plugin, undefined, 'Shipped execution must not impersonate an installed release');
  const paused = await call(`/admin/connections/${source.id}/state`, { paused: true }, {}, 'PATCH');
  assert.equal(paused.response.status, 200);
  const migrationBefore = (await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [source.id]))[0];
  const migrationGrants = await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [source.id]);
  const migration = await post('/admin/connection-migration-plans', { connection_id: source.id, target_connector_id: `${executableId}:fixture` });
  const wrong = await call(`/admin/connection-migration-plans/${migration.planId}/apply`, { digest: firstPlan.digest });
  assert.equal(wrong.response.status, 409); assert.equal(wrong.value.code, 'PLAN_CHANGED');
  const migrated = await post(`/admin/connection-migration-plans/${migration.planId}/apply`, { digest: migration.digest });
  assert.equal(migrated.paused, true);
  const migrationAfter = (await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [source.id]))[0];
  assert.deepEqual(migrationAfter, { ...migrationBefore, connector_id: `${executableId}:fixture`,
    updated_at: migrated.updated_at, capability_states: JSON.stringify({ 'items.read': { status: 'unverified' } }) });
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [source.id]), migrationGrants);
  const resumed = await call(`/admin/connections/${source.id}/state`, { paused: false }, {}, 'PATCH');
  assert.equal(resumed.response.status, 200);
  const beforeMigrationRead = hits;
  const fresh = await sourceQuery(); assertExecution(fresh, firstPlan.release_digest, 21);
  assert.notEqual(fresh.cache?.hit, true); assert.equal(hits, beforeMigrationRead + 1);
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  const beforeRestartRead = hits;
  assertExecution(await sourceQuery(), firstPlan.release_digest, 21);
  assert.equal(hits, beforeRestartRead + 1);
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [source.id]), migrationGrants);
  const beforeInvalidOutput = hits;
  const invalidDomainOutput = await domainRun('invalid-output', 'failed');
  assert.equal(invalidDomainOutput.result.outcome, 'error');
  assert.equal(invalidDomainOutput.result.error.details.operation_code, 'SCHEMA_INVALID');
  assert.equal(invalidDomainOutput.result.data, null, 'Invalid shared output must not be delivered as success');
  assert.equal((await backend.domainService.store.operation(invalidDomainOutput.id)).result, null, 'Invalid shared output must not be stored as success');
  assert.equal(hits, beforeInvalidOutput + 1);
  await post('/auth/login', { username: 'grant-smoke', password, totp: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const localId = 'example/code-only';
  const localArchive = createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: localId, name: 'Code-only fixture', version: '1.0.0',
      connectors: [{ id: 'local', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', config: ['factor'] } }] }))],
    ['connector.json', Buffer.from(JSON.stringify({ connector: 'local', title: 'Code-only fixture', version: '1.0.0', access: 'official_api',
      config: { factor: { type: 'integer' }, private: { type: 'string' } },
      capabilities: [{ id: 'items.read', title: 'Read local items', kind: 'query', effect: 'read', request: { method: 'ADAPTER', path: '/items' },
        output: { count: { from: '$.count', type: 'number' } } }] }))],
    ['dist/adapter.mjs', Buffer.from(`export default {async invoke(request,context){
      if(request.capabilityId!=="items.read"||!Object.isFrozen(context.config)||Object.keys(context.config).join(",")!=="factor"||context.http.targets.length!==0)throw Error("Invalid code-only context");
      let denied=false;try{await context.http.request({method:"GET",url:"https://example.invalid/items"})}catch{denied=true}
      if(!denied)throw Error("Unexpected network authority");
      return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{count:context.config.factor}}}
    }}`)],
  ]), { signingKey: keys.privateKey }).toString('base64');
  const localPlan = await post('/admin/plugin-plans', { archive_base64: localArchive, enabled_capabilities: ['items.read'] });
  await post(`/admin/plugin-plans/${localPlan.planId}/apply`, { digest: localPlan.digest });
  const localConnection = await post('/admin/connections', { connector_id: `${localId}:local`, label: 'Code-only connection', config: { factor: 11, private: 'host-only' } });
  await post('/admin/grants', { client_id: client.id, connection_id: localConnection.id, capabilities: ['*'] });
  const localInput = { connection_id: localConnection.id, capability_id: 'items.read', input: {}, no_cache: true };
  const localQuery = async () => (await call('/api/invoke', localInput, { authorization: `Bearer ${client.token}`, cookie: '' })).value;
  const assertLocal = result => {
    assert.equal(result.outcome, 'success', JSON.stringify(result.error));
    assert.equal(result.data.count, 11);
    assert.deepEqual(result.source.plugin, { plugin_id: localId, release_digest: localPlan.release_digest });
  };
  const beforeLocal = hits;
  assertLocal(await localQuery());
  const localTask = await taskCall('/api/tasks', localInput);
  const localCompleted = await waitFor(() => taskCall(`/api/tasks/${localTask.task_id}`, undefined, 'GET'), value => value.status === 'success');
  assertLocal(localCompleted.result);
  await backend.app.close(); backend = undefined; cookie = '';
  await start();
  assertLocal(await localQuery());
  assertLocal((await taskCall(`/api/tasks/${localTask.task_id}`, undefined, 'GET')).result);
  assert.equal(hits, beforeLocal, 'Code-only calls must not reach the HTTP upstream');
} catch (error) {
  console.error(error); process.exitCode = 1;
} finally {
  heldResponse?.end('{"count":7}');
  try { if (backend) await backend.app.close(); }
  finally {
    try { if (upstream) { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); } }
    finally { await rm(temp, { recursive: true, force: true }); }
  }
}
if (!process.exitCode) console.log('Plugin grant socket smoke passed: shared domain config/input/output schemas, scalar/array/null inputs through REST/tasks/domain calls and restart, common durable task views and events through HTTP and built CLI with current visibility, valid public REST/MCP query/pinned/aggregate envelopes with secret-named field metadata, stable result timestamps across restart, exact owner/operation/history/event rights and operation-scoped cursor pagination, materialized channel discovery, current visibility for status/history/events and transferred messages, hidden history excluded from upstream requests, path traversal denial, encoded path credentials, destination-bound credentials, confirmation, cache, override denial, lifecycle, restart, quarantine, signed executable upgrade draining/rollback and equivalent builtin code migration');
