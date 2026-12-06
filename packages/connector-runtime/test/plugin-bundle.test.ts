import { describe, expect, it } from 'vitest';
import { createPluginPackage } from '../src/plugin-package.js';
import { compilePluginBundle } from '../src/plugin-bundle.js';
import { connectorSchema } from '../src/domains/contract.js';
import { Ajv } from 'ajv';
import { pluginHostRequirementJsonSchema, pluginHostRequirementSchema } from '../src/plugin.js';
import { pluginRuntimeRequirementJsonSchema, pluginRuntimeRequirementSchema } from '../src/plugin-runtime-requirement.js';
import { pluginBrowserGrantJsonSchema, pluginBrowserGrantSchema, validatePluginBrowserGrant, matchesBrowserUrlPattern } from '../src/plugin-browser.js';
import { pluginManifestJsonSchema, pluginManifestSchema } from '../src/plugin-manifest.js';
import { compilePlugin } from '../src/plugin.js';

function bundle(runtime = { name: 'http' }) {
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/services', version: '1.0.0', name: 'Services', connectors: [
    { id: 'first', manifest: 'connectors/first.json', runtime },
    { id: 'second', manifest: 'connectors/second.json', runtime: { name: 'http' } },
  ] };
  const definition = (id: string) => ({ connector: id, version: '1.0.0', title: id, access: 'official_api', http: { base: 'https://example.invalid' }, capabilities: [{ id: 'items.read', title: 'Items', description: 'Read items', kind: 'query', effect: 'read', cache: null, request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }] });
  const files = new Map<string, Uint8Array>([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['connectors/first.json', Buffer.from(JSON.stringify(definition('first')))],
    ['connectors/second.json', Buffer.from(JSON.stringify(definition('second')))],
  ]);
  return { manifest, files };
}
describe('packaged connector contract', () => {
  it('shares manifest structure across source and archive forms', () => {
    const validate = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
    const input = bundle();
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    const embedded = { apiVersion: input.manifest.apiVersion, id: input.manifest.id, version: input.manifest.version,
      name: input.manifest.name, connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition } };
    expect(pluginManifestJsonSchema['$id']).toBe('owngate.plugin/v1');
    for (const manifest of [input.manifest, embedded]) {
      expect(validate(manifest)).toBe(true);
      expect(pluginManifestSchema.parse(manifest)).toEqual(manifest);
      expect(compilePluginBundle(createPluginPackage(new Map([...input.files, ['plugin.json', Buffer.from(JSON.stringify(manifest))]])), { allowUnsigned: true }).id).toBe(manifest.id);
      for (const patch of [{ name: '' }, { name: '  ' }, { name: 'x'.repeat(201) }, { summary: 1 }, { summary: '' },
        { summary: '  ' }, { summary: 'x'.repeat(2001) }, { extra: true }, { host: { contract: 'unknown' } },
        { connector: embedded.connector, connectors: input.manifest.connectors }]) {
        const raw = { ...manifest, ...patch };
        expect(validate(raw), JSON.stringify(patch)).toBe(false);
        expect(pluginManifestSchema.safeParse(raw).success).toBe(false);
        expect(() => compilePluginBundle(createPluginPackage(new Map([...input.files, ['plugin.json', Buffer.from(JSON.stringify(raw))]])), { allowUnsigned: true })).toThrow();
        if ('connector' in manifest) expect(() => compilePlugin(JSON.stringify(raw))).toThrow();
      }
    }
    const invalidReference = { ...input.manifest, connectors: [{ ...input.manifest.connectors[0]!, manifest: '../missing.json' }] };
    expect(validate(invalidReference)).toBe(true);
    expect(() => compilePluginBundle(createPluginPackage(new Map([...input.files, ['plugin.json', Buffer.from(JSON.stringify(invalidReference))]])), { allowUnsigned: true })).toThrow('Invalid package reference');
  });
  it.each([{ timeout_m: 2000 }, { extra: true }, { extra: null }, { rate_limit: { rpm: 1, extra: null } }])('rejects unknown HTTP fields in external and embedded archive connectors: %j', extra => {
    const input = bundle();
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    Object.assign(definition.http, extra);
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/Unrecognized key/);
    const manifest = {
      apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
      connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition },
    };
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
    expect(() => compilePluginBundle(archive, { allowUnsigned: true })).toThrow();
  });
  it('rejects HTTP archives without an HTTP implementation before assigning executable bindings', () => {
    const input = bundle();
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    delete definition.http;
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true }))
      .toThrow(/HTTP runtime requires HTTP configuration/);
  });
  it('preserves code and remote bindings without HTTP declarations', () => {
    for (const name of ['code', 'remote']) {
      const input = bundle({ name });
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      delete definition.http;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      if (name === 'code') {
        Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs' });
        input.files.set('dist/adapter.mjs', Buffer.from('throw Error("must never import")'));
      }
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      const connector = compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true }).connectors[0]!;
      expect(connector.compiled.http).toBeUndefined();
      expect(connector.compiled.executionBindings['items.read']).toMatchObject(name === 'code'
        ? { kind: 'code' } : { kind: 'unavailable', reason: 'remote' });
    }
  });
  it('shares bounded SemVer validation across public schemas, source and archive manifests', () => {
    const validate = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
    const valid = ['0.0.0', '1.2.3', '1.2.3-alpha.0', '1.2.3-0alpha.1+build.001', `1.2.3+${'a'.repeat(194)}`];
    const invalid = [null, 123, [], {}, '', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-alpha.01',
      '1.2', 'v1.2.3', '^1.2.3', ' 1.2.3', '1.2.3 ', '1.2.3\n', '1.2.3\r', '1.2.3-', '1.2.3+', `1.2.3+${'a'.repeat(195)}`];
    for (const version of [...valid, ...invalid]) {
      const accepted = valid.includes(version as string);
      const input = bundle();
      for (const [path, bytes] of input.files) {
        if (path === 'plugin.json') continue;
        const definition = JSON.parse(Buffer.from(bytes).toString());
        definition.version = version;
        input.files.set(path, Buffer.from(JSON.stringify(definition)));
      }
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      const embedded = { apiVersion: input.manifest.apiVersion, id: input.manifest.id, version, name: input.manifest.name,
        connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition } };
      for (const manifest of [{ ...input.manifest, version }, embedded]) {
        const before = structuredClone(manifest);
        expect(validate(manifest), JSON.stringify(version)).toBe(accepted);
        expect(pluginManifestSchema.safeParse(manifest).success, JSON.stringify(version)).toBe(accepted);
        expect(manifest).toEqual(before);
        const compile = () => compilePluginBundle(createPluginPackage(new Map([...input.files,
          ['plugin.json', Buffer.from(JSON.stringify(manifest))]])), { allowUnsigned: true });
        if (accepted) expect(compile().version).toBe(version);
        else expect(compile).toThrow('Invalid plugin manifest identity or version');
      }
      if (accepted) expect(compilePlugin(JSON.stringify(embedded)).manifest.version).toBe(version);
      else expect(() => compilePlugin(JSON.stringify(embedded))).toThrow(/version must be/);
    }
  });
  it('shares runtime declaration structure across Zod, JSON Schema and bundle compilation', () => {
    const validate = new Ajv({ strict: true }).compile(pluginRuntimeRequirementJsonSchema);
    const validateManifest = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
    expect(pluginRuntimeRequirementJsonSchema['$id']).toBe('owngate.runtime-requirement/v1');
    for (const raw of [{ name: 'http' }, { name: 'remote' },
      { name: 'code', entrypoint: 'dist/adapter.mjs' },
      { name: 'browser', entrypoint: 'dist/adapter.mjs', browser: {} }]) {
      expect(validate(raw)).toBe(true);
      expect(pluginRuntimeRequirementSchema.parse(raw)).toEqual(raw);
    }
    for (const raw of [null, [], {}, { name: 'unknown' }, { name: ['http'] }, { name: 'http', extra: true },
      { name: 'code', entrypoint: 1 }, { name: 'code', requires: ['storage'] }, { name: 'code', requires: ['http', 'http'] },
      { name: 'code', config: [null] }, { name: 'browser', browser: { read: { origins: [], selectors: [], target: '/', extra: true } } },
    ]) {
      expect(validate(raw), JSON.stringify(raw)).toBe(false);
      expect(pluginRuntimeRequirementSchema.safeParse(raw).success).toBe(false);
      const input = bundle(); input.manifest.connectors[0]!.runtime = raw as { name: string };
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow();
    }
    for (const runtime of [{ name: 'http' }, { name: 'remote' }, { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http'], config: [] }]) {
      const input = bundle(runtime);
      input.files.set('dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{}}}}}'));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(validate(runtime)).toBe(true);
      expect(compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true }).connectors[0]!.runtime).toEqual(runtime);
    }
    for (const runtime of [{ name: 'code' }, { name: 'browser' }, { name: 'browser', entrypoint: 'dist/adapter.mjs' },
      ...['http', 'remote'].flatMap(name => [{ name, entrypoint: 'dist/adapter.mjs' }, { name, requires: [] }, { name, config: [] }, { name, browser: {} }]),
      { name: 'code', entrypoint: 'dist/adapter.mjs', browser: {} },
      { name: 'browser', entrypoint: 'dist/adapter.mjs', browser: {}, requires: [] },
      { name: 'browser', entrypoint: 'dist/adapter.mjs', browser: {}, config: [] }]) {
      expect(validate(runtime)).toBe(false);
      expect(pluginRuntimeRequirementSchema.safeParse(runtime).success).toBe(false);
      const input = bundle(runtime);
      expect(validateManifest(input.manifest)).toBe(false);
      expect(pluginManifestSchema.safeParse(input.manifest).success).toBe(false);
      input.files.set('dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{}}}}}'));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow();
    }
  });
  it('preserves host engines for external and embedded archive connectors and rejects invalid ranges before loading definitions', () => {
    const input = bundle();
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    const embedded = { apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
      connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition } };
    for (const source of [input.manifest, embedded]) {
      const engines = { owngate: '>=0.1.5 <1.0.0', sdk: '^0.1.5' };
      const manifest = { ...source, engines };
      const files = new Map([...input.files, ['plugin.json', Buffer.from(JSON.stringify(manifest))]]);
      expect(compilePluginBundle(createPluginPackage(files), { allowUnsigned: true }).engines).toEqual(engines);
      for (const engines of [{ owngate: 'invalid' }, { owngate: '*', sdk: 'invalid' }]) {
        expect(() => compilePluginBundle(createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify({ ...source, engines }))]])), { allowUnsigned: true }))
          .toThrow(/engines/);
      }
    }
  });
  it('compiles multiple ordinary connector declarations with release identity', () => {
    const draft = compilePluginBundle(createPluginPackage(bundle().files), { allowUnsigned: true });
    expect(draft.connectors.map(value => value.id)).toEqual(['example/services:first', 'example/services:second']);
    expect(draft.connectors[0]?.compiled.capabilities['items.read']?.effect).toBe('read');
    expect(draft.digest).toHaveLength(64);
  });
  it('validates archived login conditions at the same boundary as ordinary manifests', () => {
    const valid = [{ cookie: { name: 'sid', domain: '.example.invalid' } }, { url_not_contains: '/login' }];
    for (const conditions of [valid, Array.from({ length: 20 }, () => valid[0]!), [],
      Array.from({ length: 21 }, () => valid[0]!), [{ cookie: { name: ' ', domain: '.example.invalid' } }],
      [{ cookie: { name: 'sid', domain: '\t ' } }], [{ url_not_contains: '\n ' }],
      [{ cookie: { name: 'sid', domain: '.example.invalid', extra: true } }]]) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.login = { url: 'https://example.invalid/login', success_when: { any: conditions } };
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (conditions === valid || conditions.length === 20) {
        const compiled = compile().connectors[0]!.compiled;
        expect(compiled.login?.successWhen).toHaveLength(conditions.length);
        expect(compiled.login?.successWhen[0]).toEqual({ type: 'cookie', name: 'sid', domain: '.example.invalid' });
      } else expect(compile).toThrow(/manifest\.login\.success_when\.any/);
    }
  });
  it.each([{ qurey: { id: 'item_id' } }, { extra: true }, { extra: null }])('rejects unknown request fields in external and embedded archive connectors: %j', extra => {
    const input = bundle();
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    Object.assign(definition.capabilities[0].request, extra);
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/Unrecognized key/);
    const manifest = {
      apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
      connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition },
    };
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
    expect(() => compilePluginBundle(archive, { allowUnsigned: true })).toThrow();
  });
  it('rejects non-string request methods and paths in external and embedded archive connectors', () => {
    for (const field of ['method', 'path'] as const) {
      for (const value of [field === 'method' ? ['GET'] : ['/items'], null, true, 1, {}]) {
        const input = bundle();
        const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
        definition.capabilities[0].request[field] = value;
        input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
        expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(new RegExp(`request: "${field}" must be a non-empty string`));
        const manifest = {
          apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
          connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition },
        };
        const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
        expect(() => compilePluginBundle(archive, { allowUnsigned: true })).toThrow(/request.method.*request.path/);
      }
    }
  });
  it.each(['execution', 'idempotency', 'retry', 'cancel', 'reconcile', 'verify'])('rejects unsupported %s declarations in external and embedded archive connectors', field => {
    for (const value of ['none', 'native', 'remote', 'items.check', null, false, 1, [], {}, { max_attempts: 2 }]) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0][field] = value;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(`unsupported execution policy field "${field}"`);
      const manifest = {
        apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
        connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition },
      };
      const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
      expect(() => compilePluginBundle(archive, { allowUnsigned: true })).toThrow(`unsupported field ${field}`);
    }
  });
  it.each(['write', 'destructive', 'external_send', 'financial'])('rejects cached %s queries in external and embedded archive connectors', effect => {
    const input = bundle();
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    Object.assign(definition.capabilities[0], { effect, cache: { ttl: 60 } });
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow('"cache" must be null for actions or non-read effects');
    const manifest = {
      apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
      connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition },
    };
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
    expect(() => compilePluginBundle(archive, { allowUnsigned: true })).toThrow('"cache" must be null for actions or non-read effects');
  });
  it('validates approval declarations in archive connectors', () => {
    for (const approval of ['never', 'always', 'policy', true, false, 1, null, {}, [], '', 'invalid']) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0].approval = approval;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (['never', 'always', 'policy'].includes(approval as string)) expect(compile().connectors[0]?.compiled.capabilities['items.read']?.approval).toBe(approval);
      else expect(compile).toThrow(/"approval" must be one of never \| always \| policy/);
    }
  });
  it.each(['success_when', 'auth_failed_when'])('validates and preserves %s in archive connectors', field => {
    for (const value of [' status in [200, 201] ', true, false, 1, null, {}, [], '', ' \n ']) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0][field] = value;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (typeof value === 'string' && value.trim()) expect(compile().connectors[0]?.compiled.capabilityDefs?.['items.read']).toHaveProperty(field, value);
      else expect(compile).toThrow(`${field} must be a non-empty string`);
    }
  });
  it('preserves dynamic output units and rejects malformed declarations in archive connectors', () => {
    for (const units of [['credits', 'USD'], null, 'USD', [], [''], [1], ['USD', 'USD'], ['x'.repeat(101)], Array.from({ length: 21 }, (_, i) => String(i))]) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0].output.count.schema = { type: ['number', 'null'], 'x-units': units };
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (Array.isArray(units) && units[0] === 'credits')
        expect(compile().connectors[0]?.compiled.capabilities['items.read']?.output['properties']).toMatchObject({ count: { 'x-units': units } });
      else expect(compile).toThrow(/x-units/);
    }
  });
  it('rejects malformed schema flags in archived embedded restricted connectors', () => {
    for (const schema of [{ type: 'number', nullable: 'true' }, { type: 'number', exclusiveMinimum: true }, { type: 'number', maximum: 3, exclusiveMaximum: 'true' }]) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0].output.count.schema = schema;
      const manifest = {
        apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
        connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition },
      };
      const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
      expect(() => compilePluginBundle(archive, { allowUnsigned: true })).toThrow(/nullable|exclusiveMinimum|exclusiveMaximum/);
    }
  });
  it('validates data timestamps in archive connectors', () => {
    for (const data_time of [{ now: true }, null, true, false, 1, 'now', [], {}, { now: false }, { now: 'true' }, { now: true, extra: true }]) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0].data_time = data_time;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (typeof data_time === 'object' && data_time !== null && 'now' in data_time && data_time.now === true && Object.keys(data_time).length === 1)
        expect(compile().connectors[0]?.compiled.capabilityDefs?.['items.read']?.data_time).toEqual({ now: true });
      else expect(compile).toThrow(/data_time/);
    }
  });
  it('preserves validated async declarations in archive connectors', () => {
    for (const long_running of [true, false, 'true', 1, null]) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.capabilities[0].long_running = long_running;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (typeof long_running === 'boolean') expect(compile().connectors[0]?.compiled.capabilities['items.read']?.long_running).toBe(long_running);
      else expect(compile).toThrow(/long_running must be a boolean/);
    }
  });
  it('compiles explicit nonsecret scalar configuration selections only for code runtimes', () => {
    for (const selection of [[], ['ratio'], ['token'], ['nested'], ['missing'], ['ratio', 'ratio']]) {
      const input = bundle({ name: 'code' });
      Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', config: selection });
      input.files.set('dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{count:1}}}}}'));
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.config = { ratio: { type: 'number' }, token: { type: 'string', secret: true }, nested: { type: 'object' } };
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (selection.length === 0 || selection.join() === 'ratio') expect(compile().connectors[0]?.runtime.config).toEqual(selection);
      else expect(compile).toThrow(/runtime.config/);
    }
    const input = bundle();
    Object.assign(input.manifest.connectors[0]!.runtime, { config: [] });
    input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/only supported for code/);
  });
  it('rejects selected configuration defaults that cannot be used at invocation', () => {
    for (const field of [
      { type: 'number', default: '1' },
      { type: 'integer', default: 1.5 },
      { type: 'string', enum: ['valid'], default: 'other' },
      { type: 'number', minimum: 1, default: 0 },
      { type: 'number', maximum: 1, default: 2 },
      { type: 'string', minLength: 2, default: '😀' },
      { type: 'string', maxLength: 1, default: '😀x' },
      { type: 'string', default: 'x'.repeat(4097) },
    ]) {
      const input = bundle({ name: 'code' });
      Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', config: ['value'] });
      input.files.set('dist/adapter.mjs', Buffer.from('export default {async invoke(){return {}}}'));
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.config = { value: field };
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true }), JSON.stringify(field))
        .toThrow(/Invalid plugin configuration default/);
    }
  });
  it('rejects caller-controlled upstream bases during archive compilation', () => {
    for (const base of ['{{input.url}}', 'https://{{input.host}}/api', 'https://example.invalid/{{secret.token}}', 'https://example.invalid/{{unknown.host}}', 'file:///tmp/data', 'https://user:password@example.invalid']) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.http.base = base;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow();
    }
  });
  it('accepts local IDs of 1–64 characters and rejects invalid boundaries', () => {
    for (const id of ['x', 'ab', 'a'.repeat(64), '', 'a'.repeat(65), 'X', '1x', 'a/b', 'a:b', 'a b']) {
      const input = bundle(); input.manifest.connectors[0]!.id = id;
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.connector = id;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (['x', 'ab', 'a'.repeat(64)].includes(id)) expect(compile().connectors[0]?.id).toBe(`example/services:${id}`);
      else expect(compile).toThrow();
    }
  });
  it('accepts the same namespaced IDs in domain connector declarations', () => {
    const definition = {
      contract: 2, version: '1.0.0', auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'source', identity: 'id', pagination: 'none' }],
      operations: [{ id: 'items.read', domain: 'query', execution: 'request', effect: 'read',
        idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'managed-query',
        input: {}, output: {}, retry: { max_attempts: 1, delay_ms: 100 } }],
    };
    for (const local of ['x', 'ab', 'a'.repeat(64)])
      expect(connectorSchema.parse({ ...definition, id: `example/services:${local}` }).id).toBe(`example/services:${local}`);
    for (const local of ['', 'a'.repeat(65), 'X', '1x', 'a/b', 'a:b', 'a b'])
      expect(connectorSchema.safeParse({ ...definition, id: `example/services:${local}` }).success).toBe(false);
  });
  it('accepts supported authentication declarations and rejects unsupported schemes before installation', () => {
    for (const type of ['none', 'bearer', 'api_key', 'basic', 'oauth2', 'cookie', 'unknown', '']) {
      const input = bundle();
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.auth = { type, fields: type === 'none' ? {} : { token: { type: 'string', secret: true } } };
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (['none', 'bearer', 'api_key'].includes(type)) expect(compile().connectors[0]?.compiled.auth).toEqual(definition.auth);
      else expect(compile).toThrow(/Unsupported plugin authentication type/);
    }
  });
  it('validates an explicit host contract before loading any connector definition', () => {
    const input = bundle();
    Object.assign(input.manifest, { host: { contract: 'owngate.plugin-host/v1' } });
    input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
    const draft = compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
    expect(draft.host).toEqual({ contract: 'owngate.plugin-host/v1' });
    expect(draft.package.manifest['host']).toEqual(draft.host);
    const validate = new Ajv({ strict: true }).compile(pluginHostRequirementJsonSchema);
    expect(validate(draft.host)).toBe(true);
    expect(pluginHostRequirementSchema.parse(draft.host)).toEqual(draft.host);
    for (const host of [null, [], 'v1', {}, { contract: null }, { contract: true }, { contract: 1 }, { contract: [] }, { contract: {} }, { contract: 'owngate.plugin-host/v2' }, { contract: '^1.0.0' }, { contract: 'owngate.plugin-host/v1', optional: true }]) {
      expect(validate(host)).toBe(false);
      expect(pluginHostRequirementSchema.safeParse(host).success).toBe(false);
      Object.assign(input.manifest, { host });
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      input.files.delete('connectors/first.json');
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/host/);
    }
  });
  it('checks and retains host requirements on archived embedded restricted connectors', () => {
    const input = bundle();
    const manifest = {
      apiVersion: input.manifest.apiVersion, id: input.manifest.id, name: input.manifest.name, version: input.manifest.version,
      host: { contract: 'owngate.plugin-host/v1' },
      connector: { id: 'first', format: 'owngate.restricted/v1', runtime: 'http', definition: JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString()) },
    };
    const archive = () => createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]));
    const compiled = compilePluginBundle(archive(), { allowUnsigned: true });
    expect(compiled.restricted?.manifest.host).toEqual(manifest.host);
    expect(compiled.host).toEqual(manifest.host);
    expect(compiled.connectors).toHaveLength(1);
    manifest.host.contract = 'owngate.plugin-host/v2';
    expect(() => compilePluginBundle(archive(), { allowUnsigned: true })).toThrow(/Unsupported host contract/);
  });
  it('rejects unsupported compatibility mechanisms instead of ignoring their requirements', () => {
    for (const patch of [{ requires: ['node'] }, { dependencies: { other: '*' } }]) {
      const input = bundle(); Object.assign(input.manifest, patch);
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/unsupported field/);
    }
  });
  it('retains bounded code broker requirements without importing the entrypoint', () => {
    for (const requires of [[], ['http']]) {
      const input = bundle({ name: 'code' });
      Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', requires });
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      input.files.set('dist/adapter.mjs', Buffer.from('throw new Error("must never import")'));
      expect(compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true }).connectors[0]?.runtime)
        .toEqual({ name: 'code', entrypoint: 'dist/adapter.mjs', requires });
    }
  });
  it('checks required HTTP implementation while admitting code without that dependency', () => {
    for (const requires of [undefined, [], ['http']]) {
      const input = bundle({ name: 'code' });
      Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', ...(requires ? { requires } : {}) });
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      delete definition.http;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      input.files.set('dist/adapter.mjs', Buffer.from('throw new Error("must never import")'));
      const compile = () => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
      if (requires?.includes('http')) expect(compile).toThrow('Required HTTP broker requires HTTP configuration');
      else expect(compile().connectors[0]!.compiled.executionBindings['items.read']).toMatchObject({ kind: 'code' });
    }
  });
  it('rejects unsupported, duplicate, malformed and runtime-inappropriate requirements', () => {
    for (const requires of [null, {}, 'http', [null], ['storage'], ['HTTP'], ['http', 'http'], ['http', 'browser'], Array(100).fill('http')]) {
      const input = bundle({ name: 'code' });
      Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', requires });
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      input.files.set('dist/adapter.mjs', Buffer.from('throw new Error("must never import")'));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/runtime requirements/);
    }
    for (const name of ['http', 'browser', 'remote']) {
      const input = bundle({ name });
      Object.assign(input.manifest.connectors[0]!.runtime, { requires: [] });
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/only supported for code/);
    }
    const input = bundle();
    Object.assign(input.manifest.connectors[0]!.runtime, { node: '>=24' });
    input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/unsupported field node/);
  });
  it('rejects package-supplied runtime boundary claims', () => {
    for (const boundary of [null, {}, { contract: 'owngate.runtime-boundary/v1', direct_network: true }]) {
      const input = bundle();
      Object.assign(input.manifest.connectors[0]!.runtime, { boundary });
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/unsupported field boundary/);
    }
  });
  it('rejects runtime names that only stringify to a supported runtime', () => {
    for (const name of [['http'], ['code'], null, 1, {}]) {
      const input = bundle(); Object.assign(input.manifest.connectors[0]!.runtime, { name });
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/Unsupported runtime/);
    }
  });
  it('shares browser grant structure without replacing host authority validation', () => {
    const validate = new Ajv({ strict: true }).compile(pluginBrowserGrantJsonSchema);
    const validateRuntime = new Ajv({ strict: true }).compile(pluginRuntimeRequirementJsonSchema);
    const valid = { origins: ['https://example.invalid'], selectors: ['.items'], target: 'https://example.invalid/items' };
    expect(pluginBrowserGrantJsonSchema['$id']).toBe('owngate.browser-grant/v1');
    expect(validate(valid)).toBe(true);
    expect(pluginBrowserGrantSchema.parse(valid)).toEqual(valid);
    const grant = validatePluginBrowserGrant(valid);
    grant.origins.push('https://other.invalid'); grant.selectors.push('body');
    expect(valid.origins).toEqual(['https://example.invalid']);
    expect(valid.selectors).toEqual(['.items']);
    for (const raw of [null, [], {}, { ...valid, extra: true }, { ...valid, origins: [1] }, { ...valid, selectors: null }, { ...valid, target: 1 }]) {
      expect(validate(raw)).toBe(false);
      expect(pluginBrowserGrantSchema.safeParse(raw).success).toBe(false);
      expect(validateRuntime({ name: 'browser', entrypoint: 'dist/adapter.mjs', browser: { read: raw } })).toBe(false);
      expect(pluginRuntimeRequirementSchema.safeParse({ name: 'browser', entrypoint: 'dist/adapter.mjs', browser: { read: raw } }).success).toBe(false);
      expect(() => validatePluginBrowserGrant(raw)).toThrow();
    }
    for (const raw of [{ ...valid, origins: [] }, { ...valid, origins: ['https://example.invalid/'] },
      { ...valid, selectors: ['body >> iframe'] }, { ...valid, target: 'https://other.invalid/items' }]) {
      expect(validate(raw)).toBe(true);
      expect(pluginBrowserGrantSchema.safeParse(raw).success).toBe(true);
      expect(validateRuntime({ name: 'browser', entrypoint: 'dist/adapter.mjs', browser: { read: raw } })).toBe(true);
      expect(() => validatePluginBrowserGrant(raw)).toThrow();
    }
  });
  it('retains every browser capability grant across public schemas and archive compilation', () => {
    const grant = { origins: ['https://example.invalid'], selectors: ['.items'], target: 'https://example.invalid/items' };
    const browser = Object.fromEntries(['__proto__', 'constructor', 'toString', 'items.read'].map(key => [key, structuredClone(grant)]));
    const runtime = { name: 'browser', entrypoint: 'dist/adapter.mjs', browser };
    const validate = new Ajv({ strict: true }).compile(pluginRuntimeRequirementJsonSchema);
    const validateManifest = new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
    const input = bundle(runtime);
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    definition.access = 'browser'; definition.transport = 'browser';
    definition.capabilities = Object.keys(browser).map(id => {
      const capability = structuredClone(definition.capabilities[0]);
      capability.id = id; capability.request.method = 'ADAPTER';
      return capability;
    });
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    input.files.set('dist/adapter.mjs', Buffer.from('throw Error("must never import")'));
    expect(validate(runtime)).toBe(true);
    expect(validateManifest(input.manifest)).toBe(true);
    const parsed = pluginRuntimeRequirementSchema.parse(runtime);
    if (parsed.name !== 'browser') throw Error('Expected browser runtime');
    expect(Object.keys(parsed.browser)).toEqual(Object.keys(browser));
    expect(Object.getPrototypeOf(parsed.browser)).toBe(Object.prototype);
    expect(parsed.browser).not.toBe(browser);
    for (const key of Object.keys(browser)) {
      expect(Object.hasOwn(parsed.browser, key)).toBe(true);
      expect(parsed.browser[key]).toEqual(grant);
      expect(parsed.browser[key]).not.toBe(browser[key]);
      expect(parsed.browser[key]?.origins).not.toBe(browser[key]?.origins);
    }
    const manifest = pluginManifestSchema.parse(input.manifest);
    if (!('connectors' in manifest)) throw Error('Expected archive manifest');
    expect(manifest.connectors[0]?.runtime).toEqual(parsed);
    const compiled = compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
    expect(compiled.connectors[0]?.runtime.browser).toEqual(browser);
    const invalid = { ...runtime, browser: { ...browser, ['__proto__']: { ...grant, target: 1 } } };
    expect(validate(invalid)).toBe(false);
    const rejected = pluginRuntimeRequirementSchema.safeParse(invalid);
    expect(rejected.success).toBe(false);
    if (!rejected.success) expect(rejected.error.issues.some(issue => issue.path.join('.') === 'browser.__proto__.target')).toBe(true);
    const invalidManifest = { ...input.manifest, connectors: [{ ...input.manifest.connectors[0], runtime: invalid }] };
    expect(validateManifest(invalidManifest)).toBe(false);
    expect(pluginManifestSchema.safeParse(invalidManifest).success).toBe(false);
  });
  it('validates capability-scoped browser grants before importing code', () => {
    const valid = { origins: ['https://example.invalid'], selectors: ['.items'], target: 'https://example.invalid/items' };
    const compile = (grant: unknown, capability = { kind: 'query', effect: 'read', method: 'ADAPTER' }, key = 'items.read') => {
      const input = bundle({ name: 'browser' });
      Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', browser: { [key]: grant } });
      const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
      definition.access = 'browser'; definition.transport = 'browser';
      Object.assign(definition.capabilities[0], { kind: capability.kind, effect: capability.effect });
      definition.capabilities[0].request.method = capability.method;
      input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      input.files.set('dist/adapter.mjs', Buffer.from('throw Error("must never import")'));
      return compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
    };
    expect(compile(valid).connectors[0]?.runtime.browser).toEqual({ 'items.read': valid });
    for (const patch of [
      { origins: [] }, { origins: ['https://example.invalid/'] }, { origins: ['https://user:pass@example.invalid'] },
      { origins: ['https://example.invalid', 'https://example.invalid'] }, { selectors: [] }, { selectors: ['body >> iframe'] },
      { selectors: ['.items', '.items'] }, { selectors: [' '] }, { selectors: ['x'.repeat(513)] },
      { target: 'https://other.invalid/items' }, { target: 'file:///etc/passwd' }, { target: 'https://example.invalid' }, { extra: true },
    ]) expect(() => compile({ ...valid, ...patch })).toThrow();
    expect(() => compile(valid, undefined, 'undeclared.read')).toThrow();
    expect(() => compile(valid, { kind: 'action', effect: 'write', method: 'ADAPTER' })).toThrow();
    expect(() => compile(valid, { kind: 'query', effect: 'read', method: 'GET' })).toThrow();
  });
  it('requires executable entrypoints within verified payload files', () => {
    const input = bundle({ name: 'code' });
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/entrypoint/);
    Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs' });
    input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
    input.files.set('dist/adapter.mjs', Buffer.from('throw new Error("must never import during compilation")'));
    expect(compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true }).connectors[0]?.runtime).toEqual({ name: 'code', entrypoint: 'dist/adapter.mjs' });
  });
  it('rejects identity mismatches, duplicate IDs and out-of-package references', () => {
    for (const patch of [{ id: 'first' }, { manifest: '../outside.yaml' }, { manifest: 'missing.yaml' }]) {
      const input = bundle(); Object.assign(input.manifest.connectors[1]!, patch);
      input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
      expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow();
    }
  });
  it('validates L2 intercept and L3 interact browser grants and allows controlled non-read archive capabilities', () => {
    const validate = new Ajv({ strict: true }).compile(pluginBrowserGrantJsonSchema);
    const l2Grant = {
      origins: ['https://api.example.invalid', 'https://www.example.invalid'],
      selectors: [],
      target: 'https://www.example.invalid/feed',
      navigations: ['https://www.example.invalid/feed', 'https://www.example.invalid/c/*'],
      intercept: {
        url_patterns: ['https://api.example.invalid/v1/*/feed', 'https://api.example.invalid/v1/profile'],
        max_responses: 12,
        max_scrolls: 4,
        scroll_wait_ms: 500,
      },
    };
    expect(validate(l2Grant)).toBe(true);
    expect(validatePluginBrowserGrant(l2Grant)).toEqual(l2Grant);
    expect(matchesBrowserUrlPattern('https://api.example.invalid/v1/abc123/feed?page=1', 'https://api.example.invalid/v1/*/feed')).toBe(true);
    expect(matchesBrowserUrlPattern('https://api.example.invalid/v1/a/b/feed', 'https://api.example.invalid/v1/*/feed')).toBe(false);
    expect(matchesBrowserUrlPattern('https://www.example.invalid/c/chat-1', 'https://www.example.invalid/c/*')).toBe(true);
    expect(matchesBrowserUrlPattern('https://www.example.invalid/admin', 'https://www.example.invalid/')).toBe(false);

    for (const bad of [
      { ...l2Grant, navigations: ['https://evil.invalid/feed'] },
      { ...l2Grant, navigations: ['https://www.example.invalid/**'] },
      { ...l2Grant, intercept: { url_patterns: ['https://evil.invalid/api'] } },
      { ...l2Grant, intercept: { url_patterns: ['https://api.example.invalid/v1/**'] } },
      { ...l2Grant, intercept: { url_patterns: ['https://api.example.invalid/v1/feed?x=*'] } },
      { ...l2Grant, intercept: { url_patterns: ['https://api.example.invalid/v1/feed'], scroll_selectors: ['nav >> ul'] } },
      { ...l2Grant, intercept: { url_patterns: ['https://api.example.invalid/v1/feed'], scroll_selectors: ['nav', 'nav'] } },
      { origins: ['https://www.example.invalid'], selectors: [], target: 'https://www.example.invalid/', interact: { actions: ['click'], selectors: ['#btn'] } },
    ]) {
      expect(() => validatePluginBrowserGrant(bad)).toThrow();
    }

    const l2WithScroll = {
      ...l2Grant,
      intercept: { ...l2Grant.intercept, scroll_selectors: ['nav[aria-label="History"]'] },
    };
    expect(validatePluginBrowserGrant(l2WithScroll)).toEqual(l2WithScroll);

    const input = bundle({ name: 'browser' });
    Object.assign(input.manifest.connectors[0]!.runtime, { entrypoint: 'dist/adapter.mjs', browser: { 'items.list': l2WithScroll } });
    const definition = JSON.parse(Buffer.from(input.files.get('connectors/first.json')!).toString());
    definition.access = 'browser'; definition.transport = 'browser';
    definition.capabilities = [{ id: 'items.list', title: 'List', description: 'List items', kind: 'query', effect: 'read', cache: null, request: { method: 'ADAPTER', path: '/items' }, output: { items: { from: '$.items', type: 'array' } } }];
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    const secondDef = JSON.parse(Buffer.from(input.files.get('connectors/second.json')!).toString());
    secondDef.capabilities.push({ id: 'items.create', title: 'Create', description: 'Create item', kind: 'action', effect: 'write', cache: null, request: { method: 'POST', path: '/items' }, output: { id: { from: '$.id', type: 'string' } } });
    secondDef.capabilities.push({ id: 'items.mutate_query', title: 'Mutate', description: 'Non-read query', kind: 'query', effect: 'write', cache: null, request: { method: 'POST', path: '/mutate' }, output: { id: { from: '$.id', type: 'string' } } });
    input.files.set('connectors/second.json', Buffer.from(JSON.stringify(secondDef)));
    input.files.set('plugin.json', Buffer.from(JSON.stringify(input.manifest)));
    input.files.set('dist/adapter.mjs', Buffer.from('export default { invoke() {} }'));
    const compiled = compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true });
    expect(compiled.connectors[0]?.runtime.browser?.['items.list']).toEqual(l2WithScroll);
    expect(compiled.connectors[1]?.compiled.capabilities['items.create']?.approval).toBe('always');
    expect(compiled.connectors[1]?.compiled.capabilities['items.mutate_query']?.approval).toBe('always');

    // Non-read browser capabilities are rejected at bundle compile time.
    definition.capabilities[0].kind = 'action';
    definition.capabilities[0].effect = 'external_send';
    input.files.set('connectors/first.json', Buffer.from(JSON.stringify(definition)));
    expect(() => compilePluginBundle(createPluginPackage(input.files), { allowUnsigned: true })).toThrow(/read-only/i);
  });
});
