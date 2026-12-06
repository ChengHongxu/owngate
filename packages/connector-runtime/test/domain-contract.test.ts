import { expect, it } from 'vitest';
import { resourceDefinitionSchema, resourceDefinitionJsonSchema, authDefinitionSchema, authDefinitionJsonSchema, connectorSchema, connectorJsonSchema, DomainRegistry, operationJsonSchema, operationSchema, type ConnectorDefinition, type ConnectorResult, type DomainConnector, type MaterializedChannel } from '../src/domains/contract.js';
import { Ajv } from 'ajv';
import { durableExecutionSchema } from '@owngate/core';

function definition(data: unknown): ConnectorDefinition {
  return {
    contract: 2, id: 'json-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
    config: { type: 'object' },
    extensions: { 'x-fixture.metadata': { version: 1, data } },
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'fixture-runtime',
      input: { type: 'object' }, output: { type: 'object' }, cache: null,
      retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
  };
}

it.each(['execute', 'cancel', 'reconcile'] as const)('rejects non-callable %s handlers before registration', handler => {
  for (const value of [null, true, 'handler', {}]) {
    const registry = new DomainRegistry();
    registry.registerExtension('x-fixture.metadata', 1, {});
    const connector = { definition: definition(null), execute: async () => ({ output: {} }), [handler]: value };
    expect(() => registry.register(connector as unknown as DomainConnector)).toThrow(/handler/);
    expect(registry.list()).toEqual([]);
  }
});

it.each(['cancel', 'reconcile'] as const)('requires a callable %s handler when declared', handler => {
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  const declared = definition(null);
  if (handler === 'cancel') declared.operations[0]!.cancel = 'remote';
  else declared.operations[0]!.idempotency = 'reconcile';
  const connector = { definition: declared, execute: async () => ({ output: {} }) };
  expect(() => registry.register(connector)).toThrow(/requires a handler/);
  expect(registry.list()).toEqual([]);
  registry.register({ ...connector, [handler]: async () => handler === 'cancel' ? true : null } as DomainConnector);
  expect(registry.get(declared.id).definition).toEqual(declared);
});

it('preserves prototype handlers and their receiver after registration', async () => {
  class Connector implements DomainConnector {
    definition = definition(null);
    #output = { registered: true };
    async execute() { return { output: this.#output }; }
    async cancel() { return this.#output.registered; }
    async reconcile() { return this.execute(); }
  }
  const connector = new Connector();
  connector.definition.operations[0]!.cancel = 'remote';
  connector.definition.operations[0]!.idempotency = 'reconcile';
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  registry.register(connector);
  const registered = registry.get(connector.definition.id);
  const operation = registered.definition.operations[0]!;
  const context = {} as Parameters<DomainConnector['execute']>[1];
  expect(await registered.execute(operation, context)).toEqual({ output: { registered: true } });
  expect(await registered.cancel!(operation, context)).toBe(true);
  expect(await registered.reconcile!(operation, context)).toEqual({ output: { registered: true } });
  expect(registered.definition).not.toBe(connector.definition);
});

it('uses the same mutation policy at operation registration and capability discovery', () => {
  const base = definition(null).operations[0]!;
  for (const patch of [
    { effect: 'remote_mutation', cache: { ttl_ms: 1, coalesce: true } },
    { effect: 'remote_mutation', retry: { max_attempts: 2, delay_ms: 100 } },
    { effect: 'read', cache: { ttl_ms: 1, coalesce: true }, retry: { max_attempts: 2, delay_ms: 100 } },
  ]) {
    const operation = { ...base, ...patch };
    const { id: _id, input: _input, output: _output, execution, ...policy } = operation;
    const registered = operationSchema.safeParse(operation);
    const discovered = durableExecutionSchema.safeParse({ ...policy, mode: 'durable', interaction: execution });
    expect(registered.success).toBe(patch.effect === 'read');
    expect(discovered.success).toBe(registered.success);
  }
});

it('shares presentation structure between public operation and connector schemas', () => {
  const operationValidate = new Ajv({ strict: true }).compile(operationJsonSchema);
  const connectorValidate = new Ajv({ strict: true }).compile(connectorJsonSchema);
  for (const presentation of [undefined, { type: 'auto' }, { type: 'table', items: 'rows',
    columns: [{ path: 'score', format: 'number' }], max_rows: 5 }, null,
    { type: 'unknown' }, { type: 'auto', extra: true }, { type: 'auto', max_rows: 21 },
    { type: 'stats', fields: [{ path: 'total', format: 'unknown' }] }]) {
    const value = definition(null);
    const op = { ...value.operations[0]!, ...(presentation !== undefined ? { presentation } : {}) };
    const connector = { ...value, operations: [op] };
    const valid = presentation === undefined || presentation?.type === 'auto' && !('extra' in presentation) && !('max_rows' in presentation)
      || presentation?.type === 'table';
    expect(operationSchema.safeParse(op).success).toBe(valid);
    expect(operationValidate(op), JSON.stringify(operationValidate.errors)).toBe(valid);
    expect(connectorSchema.safeParse(connector).success).toBe(valid);
    expect(connectorValidate(connector), JSON.stringify(connectorValidate.errors)).toBe(valid);
  }
});

it('validates optional approval with the same public and registration contract', () => {
  const validate = new Ajv({ strict: true }).compile(operationJsonSchema);
  const base = definition(null).operations[0]!;
  expect(validate(base)).toBe(true);
  expect(operationSchema.parse(base)).not.toHaveProperty('approval');
  for (const approval of ['never', 'always', 'policy']) {
    const value = { ...base, approval };
    expect(validate(value)).toBe(true);
    expect(operationSchema.parse(value).approval).toBe(approval);
  }
  for (const approval of [null, true, 1, {}, [], '', 'sometimes']) {
    const value = { ...base, approval };
    expect(validate(value)).toBe(false);
    expect(operationSchema.safeParse(value).success).toBe(false);
  }
});

it('keeps the public operation schema aligned with registration policy and defaults', () => {
  const validate = new Ajv({ strict: true }).compile(operationJsonSchema);
  const base = definition(null).operations[0]!;
  for (const domain of ['query', 'sync'])
    for (const execution of ['request', 'stream', 'receive'])
      for (const effect of ['read', 'remote_mutation'])
        for (const idempotency of ['none', 'native', 'reconcile'])
          for (const cancel of ['local', 'remote'])
            for (const concurrency of ['connection', 'resource']) {
              const value = { ...base, domain, execution, effect, idempotency, cancel, concurrency };
              expect(validate(value)).toBe(true);
              expect(operationSchema.safeParse(value).success).toBe(true);
            }
  for (const patch of [
    { effect: 'remote_mutation', cache: { ttl_ms: 1, coalesce: false } },
    { effect: 'remote_mutation', retry: { max_attempts: 2, delay_ms: 100 } },
    { execution: 'unknown' }, { interaction: 'request' }, { id: 'invalid/id' },
    { runtime: '' }, { input: null }, { output: [] },
    { cache: { ttl_ms: 86400001, coalesce: true } }, { features: ['unknown'] },
  ]) {
    const value = { ...base, ...patch };
    expect(validate(value)).toBe(false);
    expect(operationSchema.safeParse(value).success).toBe(false);
  }
  for (const key of ['id', 'domain', 'execution', 'effect', 'idempotency', 'cancel', 'concurrency', 'runtime', 'input', 'output', 'retry']) {
    const value: Record<string, unknown> = { ...base };
    delete value[key];
    expect(validate(value)).toBe(false);
    expect(operationSchema.safeParse(value).success).toBe(false);
  }
  const { cache: _cache, features: _features, ...value } = base;
  expect(validate(value)).toBe(true);
  expect(value).not.toHaveProperty('cache');
  expect(value).not.toHaveProperty('features');
  expect(operationSchema.parse(value)).toEqual(base);
});

it('exports a structural connector schema with nested operation policies and non-mutating defaults', () => {
  const validate = new Ajv({ strict: true }).compile(connectorJsonSchema);
  expect(connectorJsonSchema['$id']).toBe('owngate.connector/v2');
  const base = definition(null);
  expect(validate(base)).toBe(true);
  for (const patch of [
    { contract: 1 }, { id: 'invalid/id' }, { version: '01.0.0' },
    { auth: { kind: 'none' } }, { resources: [] }, { operations: [] }, { extra: true },
    { resources: [{ type: 'entry', identity: '', pagination: 'none' }] },
    { operations: [{ ...base.operations[0], effect: 'remote_mutation', cache: { ttl_ms: 1, coalesce: false } }] },
    { operations: [{ ...base.operations[0], effect: 'remote_mutation', retry: { max_attempts: 2, delay_ms: 100 } }] },
  ]) {
    const value = { ...base, ...patch };
    expect(validate(value), JSON.stringify(patch)).toBe(false);
    expect(connectorSchema.safeParse(value).success).toBe(false);
  }
  for (const key of ['contract', 'id', 'version', 'auth', 'resources', 'operations']) {
    const value: Record<string, unknown> = { ...base };
    delete value[key];
    expect(validate(value), key).toBe(false);
    expect(connectorSchema.safeParse(value).success).toBe(false);
  }
  const { config: _config, extensions: _extensions, ...minimal } = base;
  const { cache: _cache, features: _features, ...operation } = base.operations[0]!;
  const value = { ...minimal, operations: [operation] };
  const before = structuredClone(value);
  expect(validate(value)).toBe(true);
  expect(value).toEqual(before);
  expect(connectorSchema.parse(value)).toEqual({ ...base, extensions: {} });
});

it('shares strict optional verification structure between v2 Zod and JSON Schema', () => {
  const validate = new Ajv({ strict: true }).compile(connectorJsonSchema);
  const base = definition(null);
  expect(connectorSchema.parse(base)).not.toHaveProperty('verification');
  for (const verification of [{ capabilities: [] }, { capabilities: ['entries.read'], auth: 'entries.read' }]) {
    const value = { ...base, verification };
    expect(validate(value)).toBe(true);
    expect(connectorSchema.parse(value).verification).toEqual(verification);
    expect(connectorSchema.parse(value).verification!.capabilities).not.toBe(verification.capabilities);
  }
  for (const verification of [null, {}, { capabilities: 'entries.read' },
    { capabilities: ['invalid/id'] }, { capabilities: [], extra: true },
    { capabilities: Array.from({ length: 51 }, () => 'entries.read') }]) {
    const value = { ...base, verification };
    expect(validate(value)).toBe(false);
    expect(connectorSchema.safeParse(value).success).toBe(false);
  }
});

it('validates capability-level subscribable and min_interval_seconds on operations and rejects legacy top-level views/subscription', () => {
  const validateOp = new Ajv({ strict: true }).compile(operationJsonSchema);
  const validateConnector = new Ajv({ strict: true }).compile(connectorJsonSchema);
  const base = definition(null);
  const op = { ...base.operations[0]!, title: 'Entries', subscribable: { format: 'feed-item/v1' as const, min_interval_seconds: 120 }, min_interval_seconds: 120 };
  expect(validateOp(op)).toBe(true);
  expect(operationSchema.parse(op).subscribable).toEqual({ format: 'feed-item/v1', min_interval_seconds: 120 });
  expect(validateConnector({ ...base, operations: [op] })).toBe(true);
  for (const invalidOp of [
    { ...op, effect: 'remote_mutation', cache: null, retry: { max_attempts: 1, delay_ms: 100 } },
    { ...op, subscribable: { format: 'social-feed-v1' } },
    { ...op, subscribable: { format: 'feed-item/v1', min_interval_seconds: 5 } },
    { ...op, min_interval_seconds: 5 },
  ]) {
    expect(validateOp(invalidOp)).toBe(false);
    expect(operationSchema.safeParse(invalidOp).success).toBe(false);
  }
  expect(validateConnector({ ...base, subscription: { version: 1, capability: 'entries.read', format: 'social-feed-v1' } })).toBe(false);
  expect(connectorSchema.safeParse({ ...base, subscription: { version: 1, capability: 'entries.read', format: 'social-feed-v1' } }).success).toBe(false);
  expect(validateConnector({ ...base, views: [] })).toBe(false);
  expect(connectorSchema.safeParse({ ...base, views: [] }).success).toBe(false);
});

it('preserves own embedded schema keys through parsing and registration', () => {
  const schema = JSON.parse('{"type":"object","__proto__":{"note":"preserved"},"constructor":{"note":"constructor"},"prototype":{"note":"prototype"}}') as Record<string, unknown>;
  const value = definition(null);
  value.config = schema;
  value.operations[0]!.input = schema;
  value.operations[0]!.output = schema;
  const before = structuredClone(value);
  expect(new Ajv({ strict: true }).compile(connectorJsonSchema)(value)).toBe(true);
  const parsed = connectorSchema.parse(value);
  expect(parsed).toEqual(before);
  for (const embedded of [parsed.config, parsed.operations[0]!.input, parsed.operations[0]!.output]) {
    for (const key of ['__proto__', 'constructor', 'prototype']) expect(Object.hasOwn(embedded, key)).toBe(true);
    expect(embedded).not.toBe(schema);
    expect(Object.getPrototypeOf(embedded)).toBe(Object.prototype);
    embedded['extra'] = true;
  }
  expect(value).toEqual(before);
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  registry.register({ definition: value, execute: async () => ({ output: {} }) });
  expect(registry.get(value.id).definition).toEqual(before);
});

it('shares exact materialized channel declarations with the public operation and connector schemas', () => {
  const validateOperation = new Ajv({ strict: true }).compile(operationJsonSchema);
  const validateConnector = new Ajv({ strict: true }).compile(connectorJsonSchema);
  const base = definition(null);
  const materialized = {
    items: { type: 'array' },
    cursor: { 'x-sensitivity': 'content' }, remote: { type: 'object' }, mapping: { type: 'object' },
  };
  const value = { ...base, operations: [{ ...base.operations[0]!, materialized }] };
  expect(operationSchema.parse(value.operations[0]).materialized).toEqual(materialized);
  expect(validateOperation(value.operations[0])).toBe(true);
  expect(connectorSchema.parse(value).operations[0]!.materialized).toEqual(materialized);
  expect(validateConnector(value)).toBe(true);
  for (const invalid of [null, [], { unknown: {} }, { output: {} }, { reply: {} }, { delta: {} }, { messages: {} },
    ...['__proto__', 'constructor', 'prototype', 'toString'].map(key => Object.fromEntries([[key, {}]])),
    ...[null, true, false, [], '', 1].map(items => ({ items }))]) {
    const operation = { ...base.operations[0]!, materialized: invalid };
    const connector = { ...base, operations: [operation] };
    expect(operationSchema.safeParse(operation).success).toBe(false);
    expect(validateOperation(operation)).toBe(false);
    expect(connectorSchema.safeParse(connector).success).toBe(false);
    expect(validateConnector(connector)).toBe(false);
  }
});

it('validates actual whole materialized values independently of operation output', () => {
  const value = definition(null);
  value.extensions = {};
  value.operations[0]!.output = { type: 'object', additionalProperties: false, required: ['count'], properties: { count: { type: 'integer' } } };
  value.operations[0]!.materialized = {
    items: { type: 'array', maxItems: 0, items: {} },
    cursor: { type: 'null' }, remote: { type: 'object', maxProperties: 0, additionalProperties: false },
    mapping: { type: 'object', additionalProperties: { type: 'string' } },
  };
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute: async () => ({ output: { count: 1 } }) });
  const operation = registry.get(value.id).definition.operations[0]!;
  const result = { output: { count: 1 }, items: [], cursor: null, remote: {} };
  expect(() => registry.validateResult(operation, result)).not.toThrow();
  expect(() => registry.validateMaterialized(operation, 'mapping', { 'operation:one': 'remote-id' })).not.toThrow();
  for (const [channel, invalid] of [
    ['items', [{ id: 'one', title: '', text: '' }]],
    ['cursor', 0], ['remote', { id: 'other' }], ['mapping', { key: 1 }],
  ] as const) {
    expect(() => registry.validateMaterialized(operation, channel, invalid)).toThrow('SCHEMA_INVALID');
    if (channel !== 'mapping')
      expect(() => registry.validateResult(operation, { ...result, [channel]: invalid } as ConnectorResult)).toThrow('SCHEMA_INVALID');
  }
  expect(() => registry.validateResult(operation, { ...result, output: { count: 'one' } })).toThrow('SCHEMA_INVALID');
});

it('rejects undeclared own returned channels and ignores absent or inherited channels', () => {
  const value = definition(null);
  value.extensions = {};
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute: async () => ({ output: {} }) });
  const operation = registry.get(value.id).definition.operations[0]!;
  expect(() => registry.validateResult(operation, { output: {} })).not.toThrow();
  for (const channel of ['items', 'cursor', 'remote', 'mapping'] as const) {
    expect(() => registry.validateMaterialized(operation, channel, null)).toThrow('MATERIALIZED_OUTPUT_UNDECLARED');
    if (channel !== 'mapping')
      expect(() => registry.validateResult(operation, { output: {}, [channel]: undefined })).toThrow('MATERIALIZED_OUTPUT_UNDECLARED');
  }
  const inherited = Object.assign(Object.create({ cursor: null }), { output: {} });
  expect(() => registry.validateResult(operation, inherited)).not.toThrow();
  expect(() => registry.validateResult({ ...operation, output: { type: 'number' } }, { output: {}, cursor: null })).toThrow('SCHEMA_INVALID');
  expect(() => registry.validateMaterialized({ ...operation, materialized: Object.create({ cursor: {} }) }, 'cursor', '')).toThrow('MATERIALIZED_OUTPUT_UNDECLARED');
});

it('compiles materialized schemas atomically and snapshots their exact own keys', () => {
  const value = definition(null);
  value.extensions = {};
  const schema = JSON.parse('{"$id":"urn:fixture:materialized","type":"string","enum":["original"],"__proto__":{"note":"kept"},"constructor":{"note":"kept"},"prototype":{}}');
  value.operations[0]!.materialized = { cursor: schema, mapping: { $id: 'urn:fixture:materialized', type: 'string' } };
  const before = structuredClone(value);
  const registry = new DomainRegistry();
  registry.register({ definition: value, execute: async () => ({ output: {} }) });
  const operation = registry.get(value.id).definition.operations[0]!;
  const registered = operation.materialized!.cursor!;
  expect(registry.list()[0]).toEqual(before);
  expect(registered).not.toBe(schema);
  for (const key of ['__proto__', 'constructor', 'prototype']) expect(Object.hasOwn(registered, key)).toBe(true);
  expect(Object.getPrototypeOf(registered)).toBe(Object.prototype);
  schema.enum[0] = 'changed';
  expect(() => registry.validateMaterialized(operation, 'cursor', 'original')).not.toThrow();
  expect(() => registry.validateMaterialized(operation, 'cursor', 'changed')).toThrow('SCHEMA_INVALID');
  expect(() => { operation.materialized!.cursor!['type'] = 'number'; }).toThrow(TypeError);
  expect(() => { (registered['enum'] as string[]).push('changed'); }).toThrow(TypeError);
  for (const channel of ['items', 'cursor', 'remote', 'mapping'] as MaterializedChannel[]) {
    const invalid = structuredClone(before);
    invalid.id = 'invalid-' + channel;
    invalid.operations[0]!.materialized![channel] = { type: 'invalid' };
    expect(() => registry.register({ definition: invalid, execute: async () => ({ output: {} }) })).toThrow();
    expect(registry.list()).toHaveLength(1);
    invalid.operations[0]!.materialized![channel] = { type: 'string' };
    registry.register({ definition: invalid, execute: async () => ({ output: {} }) });
    registry.unregister(invalid.id);
  }
});

it('isolates registered schemas and extension data from later declaration changes', () => {
  const registry = new DomainRegistry();
  const extension = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] };
  registry.registerExtension('x-fixture.metadata', 1, extension);
  extension.properties.label.type = 'number';
  const value = definition({ label: 'original' });
  value.config = { type: 'object', properties: { count: { type: 'number' } } };
  value.operations[0]!.input = { type: 'object', properties: { count: { type: 'number' } } };
  value.operations[0]!.output = { type: 'object', properties: { count: { type: 'number' } } };
  const before = structuredClone(value);
  registry.register({ definition: value, execute: async () => ({ output: {} }) });
  for (const schema of [value.config, value.operations[0]!.input, value.operations[0]!.output])
    (schema['properties'] as Record<string, { type: string }>)['count']!.type = 'string';
  (value.extensions['x-fixture.metadata']!.data as { label: string }).label = 'changed';
  const registered = registry.get(value.id).definition;
  expect(registered).toEqual(before);
  for (const schema of [registered.config, registered.operations[0]!.input, registered.operations[0]!.output]) {
    expect(() => registry.validate(schema, { count: 1 })).not.toThrow();
    expect(() => registry.validate(schema, { count: 'one' })).toThrow('SCHEMA_INVALID');
  }
  const next = definition({ label: 'next' });
  next.id = 'next-fixture';
  expect(() => registry.register({ definition: next, execute: async () => ({ output: {} }) })).not.toThrow();
});

it('keeps registered definitions immutable through discovery', () => {
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  const value = definition({ labels: ['original'] });
  value.operations[0]!.input = { type: 'object', properties: { count: { type: 'number' } } };
  registry.register({ definition: value, execute: async () => ({ output: {} }) });
  const registered = registry.get(value.id);
  const discovered = registry.list()[0]!;
  expect(() => { registered.definition = structuredClone(value); }).toThrow(TypeError);
  expect(() => { Object.defineProperty(registered, 'definition', { value }); }).toThrow(TypeError);
  const operation = discovered.operations[0]!;
  expect(() => { operation.effect = 'remote_mutation'; }).toThrow(TypeError);
  expect(() => { operation.retry.max_attempts = 5; }).toThrow(TypeError);
  expect(() => { (operation.input['properties'] as Record<string, { type: string }>)['count']!.type = 'string'; }).toThrow(TypeError);
  expect(() => { (discovered.extensions['x-fixture.metadata']!.data as { labels: string[] }).labels.push('changed'); }).toThrow(TypeError);
  expect(connectorSchema.safeParse(discovered).success).toBe(true);
  expect(() => registry.validate(operation.input, { count: 1 })).not.toThrow();
  expect(() => registry.validate(operation.input, { count: 'one' })).toThrow('SCHEMA_INVALID');
  expect(Object.isFrozen(value)).toBe(false);
});

it('scopes schema IDs to individual declarations across registration and replacement', () => {
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, { $id: 'urn:fixture:shared', type: 'null' });
  for (let i = 0; i < 5; i++) {
    const value = definition(null);
    value.config = { $id: 'urn:fixture:shared', type: 'object' };
    value.operations[0]!.input = {
      $id: 'urn:fixture:shared', type: 'object',
      definitions: { count: { type: 'number' } }, properties: { count: { $ref: '#/definitions/count' } },
    };
    value.operations[0]!.output = { $id: 'urn:fixture:shared', type: 'string' };
    registry.register({ definition: value, execute: async () => ({ output: 'ok' }) });
    const operation = registry.get(value.id).definition.operations[0]!;
    expect(() => registry.validate(operation.input, { count: 1 })).not.toThrow();
    expect(() => registry.validate(operation.input, { count: 'one' })).toThrow('SCHEMA_INVALID');
    expect(() => registry.validate(operation.output, 'ok')).not.toThrow();
    registry.unregister(value.id);
    expect(registry.list()).toEqual([]);
  }
});

it('does not retain schema IDs after a failed registration', () => {
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  const value = definition(null);
  value.config = { $id: 'urn:fixture:config', type: 'object' };
  value.operations[0]!.output = { type: 'invalid' };
  expect(() => registry.register({ definition: value, execute: async () => ({ output: {} }) })).toThrow();
  expect(registry.list()).toEqual([]);
  value.operations[0]!.output = { type: 'object' };
  expect(() => registry.register({ definition: value, execute: async () => ({ output: {} }) })).not.toThrow();
});

it('shares bounded SemVer acceptance across connector declarations and registration', () => {
  const validate = new Ajv({ strict: true }).compile(connectorJsonSchema);
  for (const [version, valid] of [
    ['0.0.0', true], ['2.1.0-rc.1+build.42', true], [`1.0.0+${'a'.repeat(194)}`, true],
    ['1', false], ['01.0.0', false], ['1.0.0-01', false], ['v1.0.0', false],
    ['1.0.0\n', false], [`1.0.0+${'a'.repeat(195)}`, false], [null, false], [1, false],
  ] as const) {
    const value = { ...definition(null), version };
    const before = structuredClone(value);
    expect(validate(value), String(version)).toBe(valid);
    expect(connectorSchema.safeParse(value).success).toBe(valid);
    expect(value).toEqual(before);
    const registry = new DomainRegistry();
    registry.registerExtension('x-fixture.metadata', 1, {});
    const register = () => registry.register({ definition: value, execute: async () => ({ output: {} }) } as DomainConnector);
    if (valid) {
      register();
      expect(registry.get(value.id).definition.version).toBe(version);
    } else {
      expect(register).toThrow();
      expect(registry.list()).toEqual([]);
    }
  }
});

it('leaves malformed embedded schema rejection to registration without crashing structural parsing', () => {
  for (const properties of ['invalid', 1, true]) {
    const value = { ...definition(null), config: { type: 'object', properties } };
    expect(connectorSchema.safeParse(value).success).toBe(true);
    const registry = new DomainRegistry();
    registry.registerExtension('x-fixture.metadata', 1, {});
    expect(() => registry.register({ definition: value, execute: async () => ({ output: {} }) })).toThrow(/schema/);
    expect(registry.list()).toEqual([]);
  }
});

it('keeps connector semantic checks beyond the structural JSON Schema', () => {
  const validate = new Ajv({ strict: true }).compile(connectorJsonSchema);
  const base = definition(null);
  for (const patch of [
    { operations: [base.operations[0], base.operations[0]] },
    { operations: [{ ...base.operations[0], id: 'gateway.reserved' }] },
    { config: { type: 'object', properties: { allow_private: { type: 'boolean' } } } },
  ]) {
    const value = { ...base, ...patch };
    expect(validate(value)).toBe(true);
    expect(connectorSchema.safeParse(value).success).toBe(false);
  }
});

it('rejects every undeclared extension key without silently discarding special names', () => {
  const validate = new Ajv({ strict: true }).compile(connectorJsonSchema);
  for (const key of ['__proto__', 'constructor', 'prototype', 'invalid', 'x-missing.metadata']) {
    const value = { ...definition(null), extensions: Object.fromEntries([[key, { version: 1, data: null }]]) };
    const registry = new DomainRegistry();
    expect(() => registry.register({ definition: value, execute: async () => ({ output: {} }) })).toThrow();
    expect(registry.list()).toEqual([]);
    expect(validate(value)).toBe(key.startsWith('x-'));
    expect(connectorSchema.safeParse(value).success).toBe(key.startsWith('x-'));
  }
});

it('shares every authentication declaration combination with JSON Schema and connector registration', () => {
  const validate = new Ajv({ strict: true }).compile(authDefinitionJsonSchema);
  expect(authDefinitionJsonSchema['$id']).toBe('owngate.auth-definition/v1');
  for (const kind of ['none', 'bearer', 'managed_session', 'protocol'])
    for (const recovery of ['none', 'manual'])
      for (const refresh of ['none', 'runtime']) {
        const auth = { kind, recovery, refresh };
        expect(validate(auth)).toBe(true);
        expect(authDefinitionSchema.parse(auth)).toEqual(auth);
        expect(connectorSchema.parse({ ...definition(null), auth }).auth).toEqual(auth);
      }
  for (const auth of [null, [], {}, { kind: 'oauth', recovery: 'none', refresh: 'none' },
    { kind: 'none', recovery: 'automatic', refresh: 'none' },
    { kind: 'none', recovery: 'none', refresh: 'automatic' },
    { kind: 'none', recovery: 'none' }, { kind: 'none', recovery: 'none', refresh: 'none', secret: 'key' }]) {
    expect(validate(auth), JSON.stringify(auth)).toBe(false);
    expect(authDefinitionSchema.safeParse(auth).success).toBe(false);
    expect(connectorSchema.safeParse({ ...definition(null), auth }).success).toBe(false);
  }
});

it('shares resource declarations with JSON Schema and connector registration', () => {
  const validate = new Ajv({ strict: true }).compile(resourceDefinitionJsonSchema);
  expect(resourceDefinitionJsonSchema['$id']).toBe('owngate.resource-definition/v1');
  for (const pagination of ['none', 'cursor', 'offset']) {
    const resource = { type: 'entry', identity: 'remote.id', pagination };
    expect(validate(resource)).toBe(true);
    expect(resourceDefinitionSchema.parse(resource)).toEqual(resource);
    expect(connectorSchema.parse({ ...definition(null), resources: [resource] }).resources).toEqual([resource]);
  }
  for (const resource of [null, [], {},
    { type: 'invalid/type', identity: 'id', pagination: 'none' },
    { type: 'a'.repeat(129), identity: 'id', pagination: 'none' },
    { type: 'entry', identity: '', pagination: 'none' },
    { type: 'entry', identity: 1, pagination: 'none' },
    { type: 'entry', identity: 'id', pagination: 'page' },
    { type: 'entry', identity: 'id' },
    { type: 'entry', identity: 'id', pagination: 'none', extra: true }]) {
    expect(validate(resource), JSON.stringify(resource)).toBe(false);
    expect(resourceDefinitionSchema.safeParse(resource).success).toBe(false);
    expect(connectorSchema.safeParse({ ...definition(null), resources: [resource] }).success).toBe(false);
  }
  expect(connectorSchema.safeParse({ ...definition(null), resources: [] }).success).toBe(false);
});

const circular: Record<string, unknown> = {};
circular['self'] = circular;

it.each([
  ['function', () => {}], ['bigint', 1n], ['cycle', circular],
  ['undefined', undefined], ['NaN', NaN], ['infinity', Infinity],
  ['date', new Date(0)], ['map', new Map()], ['symbol', Symbol('metadata')],
])('rejects non-JSON %s metadata before catalog construction', (_name, data) => {
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  expect(() => registry.register({ definition: definition(data), execute: async () => ({ output: {} }) }))
    .toThrow('Connector declarations must contain only JSON values');
  expect(registry.list()).toEqual([]);
});

it('rejects declaration accessors without executing them', () => {
  const registry = new DomainRegistry();
  let calls = 0;
  const schema = Object.defineProperty({}, 'type', { enumerable: true, get() { calls++; return 'object'; } });
  expect(() => registry.registerExtension('x-fixture.metadata', 1, schema))
    .toThrow('Connector declarations must contain only JSON values');
  expect(calls).toBe(0);
  const invalid = definition(null);
  Object.defineProperty(invalid, 'config', { enumerable: true, get() { calls++; return { type: 'object' }; } });
  expect(() => registry.register({ definition: invalid, execute: async () => ({ output: {} }) }))
    .toThrow('Connector declarations must contain only JSON values');
  expect(calls).toBe(0);
  expect(registry.list()).toEqual([]);
});

it('rejects declaration properties and array prototypes that JSON cannot preserve', () => {
  class Values extends Array<string> { toJSON() { throw new Error('Must not serialize'); } }
  const named = Object.assign(['value'], { extra: 'discarded' });
  for (const data of [
    new Values('value'), named, [, 'value'],
    Object.defineProperty({}, 'hidden', { value: 'discarded' }),
    { [Symbol('metadata')]: 'discarded' },
  ]) {
    const registry = new DomainRegistry();
    registry.registerExtension('x-fixture.metadata', 1, {});
    expect(() => registry.register({ definition: definition(data), execute: async () => ({ output: {} }) }))
      .toThrow('Connector declarations must contain only JSON values');
    expect(registry.list()).toEqual([]);
  }
});

it('accepts JSON metadata with shared references and preserves it through clone and serialization', () => {
  const shared = { labels: ['one'], enabled: true, count: 2, empty: null };
  const registry = new DomainRegistry();
  registry.registerExtension('x-fixture.metadata', 1, {});
  registry.register({ definition: definition({ first: shared, second: shared }), execute: async () => ({ output: {} }) });
  const declarations = registry.list();
  expect(JSON.parse(JSON.stringify(structuredClone(declarations)))).toEqual(declarations);
});

it('rejects non-JSON schema annotations before compiling declarations or extensions', () => {
  const registry = new DomainRegistry();
  expect(() => registry.registerExtension('x-fixture.metadata', 1, { 'x-data': 1n }))
    .toThrow('Connector declarations must contain only JSON values');
  registry.registerExtension('x-fixture.metadata', 1, {});
  const invalid = definition(null);
  invalid.config['x-data'] = () => {};
  expect(() => registry.register({ definition: invalid, execute: async () => ({ output: {} }) }))
    .toThrow('Connector declarations must contain only JSON values');
});
