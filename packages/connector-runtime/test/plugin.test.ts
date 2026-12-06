import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { Ajv } from 'ajv';
import { compilePlugin, PLUGIN_HOST_CONTRACT, pluginHostRequirementSchema, pluginHostRequirementJsonSchema, restrictedPluginManifestSchema, validatePluginHostRequirement } from '../src/plugin.js';
import { pluginManifestJsonSchema, pluginManifestSchema } from '../src/plugin-manifest.js';

function bundle() {
  return { apiVersion: 'owngate.plugin/v1', id: 'example/library', name: 'Library', version: '1.0.0', connector: {
    id: 'library', format: 'owngate.restricted/v1', runtime: 'http', definition: {
      connector: 'library', version: '1.0.0', title: 'Library', access: 'official_api', http: { base: 'https://example.invalid' },
      capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }],
    },
  } };
}
describe('versioned plugin source bundle', () => {
  it('preserves embedded definition keys for subsequent semantic compilation', () => {
    const validate = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
    for (const key of ['__proto__', 'constructor', 'toString', 'unsupported']) {
      const input = bundle();
      Object.defineProperty(input.connector.definition, key, { value: { declared: true }, enumerable: true, writable: true });
      const before = structuredClone(input);
      const rejection = ['__proto__', 'constructor'].includes(key)
        ? '内容包含不允许的对象键' : `connector.definition: unsupported field ${key}`;
      expect(validate(input)).toBe(true);
      for (const schema of [restrictedPluginManifestSchema, pluginManifestSchema]) {
        const parsed = schema.parse(input);
        if (!('connector' in parsed)) throw new Error('Expected restricted connector');
        const definition = parsed.connector.definition;
        expect(Object.keys(definition)).toEqual(Object.keys(input.connector.definition));
        expect(Object.hasOwn(definition, key)).toBe(true);
        expect(definition[key]).toEqual({ declared: true });
        expect(Object.getPrototypeOf(definition)).toBe(Object.prototype);
        expect(definition).not.toBe(input.connector.definition);
        expect(() => compilePlugin(JSON.stringify(parsed))).toThrow(rejection);
        definition[key] = null;
      }
      expect(input).toEqual(before);
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(rejection);
    }
    for (const definition of [null, [], 'invalid', 1, true]) {
      const input = bundle();
      Object.assign(input.connector, { definition });
      expect(validate(input)).toBe(false);
      expect(restrictedPluginManifestSchema.safeParse(input).success).toBe(false);
      expect(pluginManifestSchema.safeParse(input).success).toBe(false);
    }
  });
  it('compiles an embedded restricted connector into its ordinary namespaced registry identity and canonical release digest', () => {
    const input = bundle(); const draft = compilePlugin(JSON.stringify(input));
    expect(draft.connector_id).toBe('example/library:library'); expect(draft.extension.compiled.id).toBe(draft.connector_id);
    expect(draft.extension.operations[0]?.eligible).toBe(true); expect(draft.runtime.available).toBe(true);
    expect(compilePlugin(stringify(input)).digest).toBe(draft.digest);
    expect(compilePlugin(JSON.stringify(Object.fromEntries(Object.entries(input).reverse()))).digest).toBe(draft.digest);
    input.name = 'Changed'; expect(compilePlugin(JSON.stringify(input)).digest).not.toBe(draft.digest);
  });
  it('validates HTTP timeouts before activating restricted source plugins', () => {
    for (const timeout_ms of [0.5, 0, -1, 2_147_483_648, 4_294_967_296, '1000', null]) {
      const input = bundle();
      Object.assign(input.connector.definition.http, { timeout_ms });
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(/manifest.http.*timeout_ms/);
    }
    for (const timeout_ms of [1, 10000, 2_147_483_647]) {
      const input = bundle();
      Object.assign(input.connector.definition.http, { timeout_ms });
      expect(compilePlugin(JSON.stringify(input)).extension.compiled.http?.timeout_ms).toBe(timeout_ms);
    }
    expect(compilePlugin(JSON.stringify(bundle())).extension.compiled.http?.timeout_ms).toBeUndefined();
  });
  it('rejects non-string request methods and paths in restricted source plugins', () => {
    for (const field of ['method', 'path'] as const) {
      for (const value of [field === 'method' ? ['GET'] : ['/items'], null, true, 1, {}]) {
        const input = bundle();
        Object.assign(input.connector.definition.capabilities[0]!.request, { [field]: value });
        expect(() => compilePlugin(JSON.stringify(input))).toThrow(/request.method.*request.path/);
      }
    }
  });
  it.each(['execution', 'idempotency', 'retry', 'cancel', 'reconcile', 'verify'])('rejects unsupported %s declarations in restricted source plugins', field => {
    for (const value of ['none', 'native', 'remote', 'items.check', null, false, 1, [], {}, { max_attempts: 2 }]) {
      const input = bundle();
      Object.assign(input.connector.definition.capabilities[0]!, { [field]: value });
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(`unsupported field ${field}`);
    }
  });
  it.each(['write', 'destructive', 'external_send', 'financial'])('rejects cached %s queries before restricted plugin eligibility checks', effect => {
    const input = bundle();
    Object.assign(input.connector.definition.capabilities[0]!, { effect, cache: { ttl: 60 } });
    expect(() => compilePlugin(JSON.stringify(input))).toThrow('"cache" must be null for actions or non-read effects');
  });
  it('validates approval declarations in restricted source plugins', () => {
    for (const approval of ['never', 'always', 'policy', true, false, 1, null, {}, [], '', 'invalid']) {
      const input = bundle();
      Object.assign(input.connector.definition.capabilities[0]!, { approval });
      const compile = () => compilePlugin(JSON.stringify(input));
      if (['never', 'always', 'policy'].includes(approval as string)) expect(compile().extension.compiled.capabilities['items.read']?.approval).toBe(approval);
      else expect(compile).toThrow(/"approval" must be one of never \| always \| policy/);
    }
  });
  it.each(['success_when', 'auth_failed_when'])('validates and preserves %s in restricted source plugins', field => {
    for (const value of [' status in [200, 201] ', true, false, 1, null, {}, [], '', ' \n ']) {
      const input = bundle();
      Object.assign(input.connector.definition.capabilities[0]!, { [field]: value });
      const compile = () => compilePlugin(JSON.stringify(input));
      if (typeof value === 'string' && value.trim()) expect(compile().extension.compiled.capabilityDefs?.['items.read']).toHaveProperty(field, value);
      else expect(compile).toThrow(`${field} must be a non-empty string`);
    }
  });
  it('preserves dynamic output units and rejects malformed declarations in restricted source plugins', () => {
    for (const units of [['credits', 'USD'], null, 'USD', [], [''], [1], ['USD', 'USD'], ['x'.repeat(101)], Array.from({ length: 21 }, (_, i) => String(i))]) {
      const input = bundle();
      Object.assign(input.connector.definition.capabilities[0]!.output.count, { schema: { type: ['number', 'null'], 'x-units': units } });
      const compile = () => compilePlugin(JSON.stringify(input));
      if (Array.isArray(units) && units[0] === 'credits')
        expect(compile().extension.compiled.capabilities['items.read']?.output['properties']).toMatchObject({ count: { 'x-units': units } });
      else expect(compile).toThrow(/x-units/);
    }
  });
  it('rejects malformed schema flags in restricted source plugins', () => {
    for (const schema of [{ type: 'number', nullable: 'true' }, { type: 'number', exclusiveMinimum: true }, { type: 'number', maximum: 3, exclusiveMaximum: 'true' }]) {
      const input = bundle();
      Object.assign(input.connector.definition.capabilities[0]!.output.count, { schema });
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(/nullable|exclusiveMinimum|exclusiveMaximum/);
    }
  });
  it('validates data timestamps in restricted source plugins', () => {
    const input = bundle();
    Object.assign(input.connector.definition.capabilities[0]!, { data_time: { now: true } });
    expect(compilePlugin(JSON.stringify(input)).extension.compiled.capabilityDefs?.['items.read']?.data_time).toEqual({ now: true });
    for (const data_time of [null, true, false, 1, 'now', [], {}, { now: false }, { now: 'true' }, { now: true, extra: true }]) {
      Object.assign(input.connector.definition.capabilities[0]!, { data_time });
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(/data_time/);
    }
  });
  it('preserves validated async declarations in restricted source plugins', () => {
    for (const long_running of [true, false, 'true', 1, null]) {
      const input = bundle();
      Object.assign(input.connector.definition.capabilities[0]!, { long_running });
      const compile = () => compilePlugin(JSON.stringify(input));
      if (typeof long_running === 'boolean') expect(compile().extension.compiled.capabilities['items.read']?.long_running).toBe(long_running);
      else expect(compile).toThrow(/long_running must be a boolean/);
    }
  });
  it('rejects unknown versions/fields, invalid identities/semver, duplicate YAML keys and connector mismatches', () => {
    for (const patch of [{ apiVersion: 'owngate.plugin/v2' }, { id: 'library' }, { version: '01.0.0' }, { publisher: 'other' }, { connectors: [] }, { code: 'do evil' }])
      expect(() => compilePlugin(JSON.stringify({ ...bundle(), ...patch }))).toThrow();
    const input = bundle(); input.connector.definition.connector = 'other'; expect(() => compilePlugin(JSON.stringify(input))).toThrow();
    expect(() => compilePlugin('apiVersion: owngate.plugin/v1\napiVersion: other')).toThrow();
    const unknown = bundle(); Object.assign(unknown.connector.definition.capabilities[0]!, { entrypoint: './evil.js' }); expect(() => compilePlugin(JSON.stringify(unknown))).toThrow(/unsupported field/);
  });
  it('accepts local IDs of 1–64 characters and rejects invalid boundaries', () => {
    for (const id of ['x', 'ab', 'a'.repeat(64)]) {
      const input = bundle(); input.connector.id = id; input.connector.definition.connector = id;
      expect(compilePlugin(JSON.stringify(input)).connector_id).toBe(`example/library:${id}`);
    }
    for (const id of ['', 'a'.repeat(65), 'X', '1x', 'a/b', 'a:b', 'a b']) {
      const input = bundle(); input.connector.id = id; input.connector.definition.connector = id;
      expect(() => compilePlugin(JSON.stringify(input))).toThrow();
    }
  });
  it('uses the same authentication types as packaged connector declarations', () => {
    for (const type of ['none', 'bearer', 'api_key', 'basic', 'oauth2', 'cookie', 'unknown', '']) {
      const input = bundle();
      Object.assign(input.connector.definition, { auth: { type } });
      const compile = () => compilePlugin(JSON.stringify(input));
      if (['none', 'bearer', 'api_key'].includes(type)) expect(compile().extension.compiled.auth?.type).toBe(type);
      else expect(compile).toThrow(/Unsupported plugin authentication type/);
    }
  });
  it('aligns the public host schemas with source compilation without changing declarations', () => {
    const validate = new Ajv({ strict: true }).compile(pluginHostRequirementJsonSchema);
    expect(pluginHostRequirementJsonSchema['$id']).toBe(PLUGIN_HOST_CONTRACT);
    for (const host of [
      { contract: PLUGIN_HOST_CONTRACT }, null, [], 'v1', {},
      { contract: null }, { contract: true }, { contract: 1 }, { contract: [] }, { contract: {} },
      { contract: 'owngate.plugin-host/v2' }, { contract: '^1.0.0' },
      { contract: PLUGIN_HOST_CONTRACT, node: '>=24' },
    ]) {
      const accepted = validate(host);
      expect(pluginHostRequirementSchema.safeParse(host).success).toBe(accepted);
      const compile = () => compilePlugin(JSON.stringify({ ...bundle(), host }));
      if (accepted) {
        expect(validatePluginHostRequirement(host)).toEqual(host);
        expect(compile().manifest.host).toEqual(host);
      } else {
        expect(() => validatePluginHostRequirement(host)).toThrow(/host/);
        expect(compile).toThrow(/host/);
      }
    }
    expect(validate(undefined)).toBe(false);
    expect(pluginHostRequirementSchema.safeParse(undefined).success).toBe(false);
    expect(() => validatePluginHostRequirement(undefined)).toThrow('host must be an object');
    expect(() => validatePluginHostRequirement({ contract: PLUGIN_HOST_CONTRACT, extra: true }))
      .toThrow('host: unsupported field extra');
    expect(() => validatePluginHostRequirement({ contract: 'owngate.plugin-host/v2' }))
      .toThrow(`Unsupported host contract: expected ${PLUGIN_HOST_CONTRACT}`);
    expect(compilePlugin(JSON.stringify(bundle())).manifest).not.toHaveProperty('host');
  });
  it('preserves valid host version ranges without tying package compilation to the current server', () => {
    for (const owngate of ['*', '^0.1.5', '>=0.1.5 <1.0.0', '1.2.x', '1.0.0-rc.1', '1.0.0 || ^2.0.0']) {
      for (const sdk of [undefined, owngate]) {
        const input = { ...bundle(), engines: { owngate, ...(sdk === undefined ? {} : { sdk }) } };
        const draft = compilePlugin(JSON.stringify(input));
        expect(draft.manifest.engines).toEqual(input.engines);
        expect(draft.digest).not.toBe(compilePlugin(JSON.stringify(bundle())).digest);
        expect(compilePlugin(stringify(input)).digest).toBe(draft.digest);
        expect(compilePlugin(JSON.stringify({ ...input, engines: { ...input.engines, sdk: '>=999.0.0' } })).digest).not.toBe(draft.digest);
      }
    }
    for (const engines of [null, [], {}, { node: '>=24' }, { owngate: 1 }, { owngate: '' }, { owngate: 'invalid' },
      { owngate: ' >=0.1.5' }, { owngate: '*', extra: true }, { owngate: 'x'.repeat(201) },
      { owngate: '*', sdk: 'invalid' }, { owngate: '*', sdk: null }, { owngate: '*', sdk: ' ^0.1.5' }, { sdk: '*' }]) {
      expect(() => compilePlugin(JSON.stringify({ ...bundle(), engines }))).toThrow(/engines/);
    }
  });
  it('validates the same host contract for source and embedded archive manifests', () => {
    const input = { ...bundle(), host: { contract: 'owngate.plugin-host/v1' } };
    expect(compilePlugin(JSON.stringify(input)).manifest.host).toEqual(input.host);
    expect(compilePlugin(stringify(input)).digest).toBe(compilePlugin(JSON.stringify(input)).digest);
    expect(compilePlugin(JSON.stringify(input)).digest).not.toBe(compilePlugin(JSON.stringify(bundle())).digest);
    for (const host of [null, [], 'v1', {}, { contract: 'owngate.plugin-host/v2' }, { contract: 'owngate.plugin-host/v1', node: '>=24' }])
      expect(() => compilePlugin(JSON.stringify({ ...bundle(), host }))).toThrow(/host/);
    expect(() => compilePlugin(JSON.stringify({ ...input, dependencies: { other: '*' } }))).toThrow(/unsupported field dependencies/);
  });
  it('rejects archive runtime requirements on restricted source connectors', () => {
    const input = bundle();
    Object.assign(input.connector, { requires: ['http'] });
    expect(() => compilePlugin(JSON.stringify(input))).toThrow(/unsupported field requires/);
  });
  it('rejects source-supplied runtime boundary claims', () => {
    for (const boundary of [null, {}, { contract: 'owngate.runtime-boundary/v1', direct_network: true }]) {
      const input = bundle();
      Object.assign(input.connector, { boundary });
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(/unsupported field boundary/);
    }
  });
  it('rejects non-string runtime declarations', () => {
    for (const runtime of [['http'], ['code'], null, 1, {}]) {
      const input = bundle(); Object.assign(input.connector, { runtime });
      expect(() => compilePlugin(JSON.stringify(input))).toThrow(/Unsupported runtime/);
    }
  });
  it('allows capability-level subscribable declarations in restricted plugins and rejects legacy views/subscription', () => {
    const input = bundle();
    Object.assign(input.connector.definition.capabilities[0]!, {
      subscribable: { format: 'feed-item/v1', min_interval_seconds: 120 },
    });
    const draft = compilePlugin(JSON.stringify(input));
    expect(draft.extension.compiled.capabilities['items.read']?.subscribable).toEqual({
      format: 'feed-item/v1',
      min_interval_seconds: 120,
    });
    const withViews = bundle();
    Object.assign(withViews.connector.definition, { views: [] });
    expect(() => compilePlugin(JSON.stringify(withViews))).toThrow('connector.definition: unsupported field views');
    const badSub = bundle();
    Object.assign(badSub.connector.definition.capabilities[0]!, { subscribable: { format: 'feed-item/v1', extra: true } });
    expect(() => compilePlugin(JSON.stringify(badSub))).toThrow('subscribable: unsupported field extra');
  });
  it('reports code/browser/remote runtime unavailable without executing or loading code', () => {
    for (const runtime of ['code', 'browser', 'remote']) {
      const input = bundle(); input.connector.runtime = runtime;
      expect(compilePlugin(JSON.stringify(input)).runtime).toMatchObject({ name: runtime, available: false });
    }
  });
});
