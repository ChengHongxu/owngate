import { expect, it } from 'vitest';
import { DomainRegistry, type ConnectorDefinition, type OperationDefinition } from '../src/domains/contract.js';
import { registerDomainCatalog } from '../src/domains/catalog.js';
import { ConnectorRegistry } from '../src/registry.js';
import { registerManagedFeeds } from '../src/domains/managed-feed.js';

it('publishes native capability subscribable metadata without replacing its registered domain handler', () => {
  const domains = new DomainRegistry();
  const definition: ConnectorDefinition = {
    contract: 2, id: 'native-feed-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
    config: { type: 'object' }, extensions: {},
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
      input: { type: 'object' }, output: { type: 'object' }, cache: null,
      subscribable: { format: 'feed-item/v1', min_interval_seconds: 120 },
      retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
  };
  domains.register({ definition, execute: async () => ({ output: {} }) });
  const original = domains.get(definition.id);
  const catalog = new ConnectorRegistry();
  registerDomainCatalog(domains, catalog);
  const compiled = catalog.getManifest(definition.id)!.compiled;
  expect(compiled.capabilities['entries.read']?.subscribable).toEqual(definition.operations[0]!.subscribable);
  expect(compiled.capabilities['entries.read']?.subscribable).not.toBe(original.definition.operations[0]!.subscribable);
  expect(catalog.getExecutionBinding(definition.id, 'entries.read')).toEqual({
    kind: 'domain', definition_id: definition.id, operation_id: 'entries.read',
  });
  const refresh = registerManagedFeeds(domains, catalog);
  refresh();
  expect(domains.get(definition.id)).toBe(original);
  expect(domains.get(definition.id).definition.operations[0]!.runtime).toBe('fixture-runtime');
});

it('preserves validated operation semantics in the ordinary capability catalog', () => {
  const domains = new DomainRegistry();
  const operations: OperationDefinition[] = ['request', 'stream', 'receive'].map((interaction, index) => ({
    id: `items.${interaction}`, domain: index === 0 ? 'query' : 'sync',
    execution: interaction as OperationDefinition['execution'],
    effect: index === 1 ? 'remote_mutation' : 'read',
    idempotency: index === 1 ? 'reconcile' : 'none',
    cancel: index === 1 ? 'remote' : 'local',
    concurrency: index === 0 ? 'connection' : 'resource', runtime: 'fixture-runtime',
    input: { type: 'object', properties: { cursor: { type: 'string' } } },
    output: { type: 'object', properties: { items: { type: 'array' } } },
    cache: index === 0 ? { ttl_ms: 5000, coalesce: true } : null,
    retry: { max_attempts: index === 0 ? 3 : 1, delay_ms: 250 },
    features: index === 2 ? ['push', 'backfill', 'revision'] : [],
  }));
  const embedded = JSON.parse('{"type":"object","__proto__":{"note":"preserved"},"constructor":{},"prototype":{}}') as Record<string, unknown>;
  operations[0]!.input = embedded;
  operations[0]!.output = embedded;
  domains.register({
    definition: { contract: 2, id: 'catalog-fixture', version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'asset', identity: 'id', pagination: 'cursor' }],
      config: { type: 'object' }, operations, extensions: {},
    },
    execute: async () => ({ output: {} }), cancel: async () => true, reconcile: async () => null,
  });
  const catalog = new ConnectorRegistry();
  registerDomainCatalog(domains, catalog);
  for (const operation of domains.get('catalog-fixture').definition.operations) {
    const { id, input, output, execution: interaction, ...semantics } = operation;
    const capability = catalog.getCapability('catalog-fixture', id)!;
    expect(capability.execution).toEqual({ mode: 'durable', interaction, ...semantics });
    expect(capability.input).toEqual(input);
    expect(capability.output).toEqual(output);
    expect(capability.cache).toBeNull();
  }
});

it.each(['never', 'always', 'policy'] as const)('preserves domain approval %s outside execution policy', approval => {
  const domains = new DomainRegistry();
  domains.register({
    definition: { contract: 2, id: 'approval-fixture', version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
      config: { type: 'object' }, extensions: {},
      operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
        approval, idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
        input: {}, output: {}, cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
    }, execute: async () => ({ output: {} }),
  });
  const catalog = new ConnectorRegistry();
  registerDomainCatalog(domains, catalog);
  const capability = catalog.getCapability('approval-fixture', 'entries.read')!;
  expect(capability.approval).toBe(approval);
  expect(capability.execution).not.toHaveProperty('approval');
});

it('preserves complete configuration and validated extensions without overwriting nested requiredness', () => {
  const domains = new DomainRegistry();
  domains.registerExtension('x-fixture.metadata', 1, { type: 'object', required: ['labels'], properties: { labels: { type: 'array', items: { type: 'string' } } }, additionalProperties: false });
  const definition: ConnectorDefinition = {
    contract: 2, id: 'schema-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
    config: {
      type: 'object', additionalProperties: false, required: ['settings'],
      $defs: { region: { type: 'string', enum: ['east', 'west'] } },
      properties: {
        settings: { type: 'object', required: ['region'], properties: { region: { $ref: '#/$defs/region' } } },
        optional: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      },
      allOf: [{ properties: { settings: { minProperties: 1 } } }],
    },
    extensions: { 'x-fixture.metadata': { version: 1, data: { labels: ['nested'] } } },
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
      input: { type: 'object' }, output: { type: 'object' }, cache: null,
      retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
  };
  const connector = { definition, execute: async () => ({ output: {} }) };
  for (const extensions of [
    { 'x-fixture.metadata': { version: 2, data: { labels: [] } } },
    { 'x-fixture.metadata': { version: 1, data: { labels: [1] } } },
  ]) {
    expect(() => domains.register({ ...connector, definition: { ...definition, extensions } })).toThrow();
  }
  domains.register(connector);
  const catalog = new ConnectorRegistry();
  registerDomainCatalog(domains, catalog);
  const compiled = catalog.getManifest(definition.id)!.compiled;
  const validated = domains.get(definition.id).definition;
  expect(compiled.configSchema).toEqual(validated.config);
  expect(compiled.extensions).toEqual(validated.extensions);
  expect(compiled.config?.['settings']).toMatchObject({ required: ['region'], 'x-form-required': true });
  expect(compiled.config?.['optional']).toMatchObject({ required: ['name'], 'x-form-required': false });
  expect(compiled.config).toHaveProperty('allow_private');
  expect(compiled.configSchema).not.toHaveProperty('properties.allow_private');
  (compiled.configSchema!['$defs'] as Record<string, unknown>)['region'] = {};
  (compiled.extensions!['x-fixture.metadata']!.data as { labels: string[] }).labels.push('changed');
  ((compiled.config!['settings'] as Record<string, unknown>)['required'] as string[]).push('changed');
  expect(validated.config).toEqual(definition.config);
  expect(validated.extensions).toEqual(definition.extensions);
});

it.each([
  { allOf: [{ properties: { region: { enum: ['east', 'west'] } } }] },
  { $defs: { fields: { properties: { region: { enum: ['east', 'west'] } } } }, $ref: '#/$defs/fields' },
  { patternProperties: { '^region$': { enum: ['east', 'west'] } } },
  { dependencies: { enabled: { properties: { region: { enum: ['east', 'west'] } } } } },
  { dependencies: { region: ['enabled'] } },
  { dependencies: { enabled: ['region'] } },
])('keeps composed configuration fields in connector validation: %j', schema => {
  const domains = new DomainRegistry();
  domains.register({
    definition: { contract: 2, id: 'composed-fixture', version: '1.0.0',
      auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
      resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
      config: { type: 'object', ...schema }, extensions: {},
      operations: [{ id: 'items.read', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
        input: {}, output: {}, cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
    }, execute: async () => ({ output: {} }),
  });
  const catalog = new ConnectorRegistry();
  catalog.register('composed-fixture', { id: 'composed-fixture', version: '1.0.0', title: 'Composed', transport: 'browser',
    config: { region: { type: 'string' }, base_url: { type: 'string' } },
    executionBindings: { 'items.read': { kind: 'unavailable', reason: 'missing-implementation' } },
    capabilities: { 'items.read': { id: 'items.read', transport: 'browser' } as never },
  });
  registerDomainCatalog(domains, catalog);
  expect(catalog.getManifest('composed-fixture')!.compiled.configHostFields).toEqual(['base_url']);
});

it.each(['write', 'destructive', 'external_send', 'financial'] as const)(
  'preserves declared %s effects across repeated browser catalog merges', effect => {
    const domains = new DomainRegistry();
    domains.register({
      definition: { contract: 2, id: 'effect-fixture', version: '1.0.0',
        auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
        resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
        config: { type: 'object' }, extensions: {},
        operations: [{ id: 'entries.change', domain: 'sync', execution: 'request', effect: 'remote_mutation',
          idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
          input: {}, output: {}, cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
      }, execute: async () => ({ output: {} }),
    });
    const catalog = new ConnectorRegistry();
    catalog.register('effect-fixture', { id: 'effect-fixture', version: '1.0.0', title: 'Effects', transport: 'browser',
      executionBindings: { 'entries.change': { kind: 'unavailable', reason: 'missing-implementation' } },
      capabilities: { 'entries.change': { id: 'entries.change', kind: 'action', effect, transport: 'browser' } as never },
    });
    for (let pass = 0; pass < 2; pass++) {
      registerDomainCatalog(domains, catalog);
      expect(catalog.getCapability('effect-fixture', 'entries.change')).toMatchObject({
        kind: 'action', effect, transport: 'browser', execution: { effect: 'remote_mutation' },
      });
    }
  },
);

it.each(['none', 'bearer', 'managed_session', 'protocol'] as const)(
  'preserves resources and %s lifecycle declarations independently of credential forms', kind => {
    for (const recovery of ['none', 'manual'] as const) {
      for (const refresh of ['none', 'runtime'] as const) {
        const domains = new DomainRegistry();
        const definition: ConnectorDefinition = {
          contract: 2, id: 'metadata-fixture', version: '1.0.0',
          auth: { kind, recovery, refresh },
          resources: [
            { type: 'entry', identity: 'record.id', pagination: 'none' },
            { type: 'feed', identity: 'uri', pagination: 'cursor' },
            { type: 'archive', identity: 'key', pagination: 'offset' },
          ],
          config: { type: 'object' }, extensions: {},
          operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
            idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
            input: { type: 'object' }, output: { type: 'object' }, cache: null,
            retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
        };
        domains.register({ definition, execute: async () => ({ output: {} }), cancel: async () => true, reconcile: async () => null });
        const catalog = new ConnectorRegistry();
        registerDomainCatalog(domains, catalog);
        const compiled = catalog.getManifest(definition.id)!.compiled;
        expect(compiled.authDeclaration).toEqual(definition.auth);
        expect(compiled.resources).toEqual(definition.resources);
        const validated = domains.get(definition.id).definition;
        expect(compiled.authDeclaration).not.toBe(validated.auth);
        expect(compiled.resources).not.toBe(validated.resources);
        expect(compiled.resources![0]).not.toBe(validated.resources[0]);
        if (kind === 'bearer') {
          expect(compiled.auth).toEqual({ type: 'bearer', fields: {
            access_token: { type: 'string', label: '访问令牌', secret: true, required: true },
          } });
        } else expect(compiled.auth).toBeUndefined();
        expect(compiled.login).toBeUndefined();
      }
    }
  },
);
