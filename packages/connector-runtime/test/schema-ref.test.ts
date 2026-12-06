import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { loadManifest, type CompiledConnector } from '../src/loader.js';
import { compileExtension, parseExtensionSource } from '../src/openapi.js';
import { compilePlugin } from '../src/plugin.js';
import { compilePluginBundle } from '../src/plugin-bundle.js';
import { createPluginPackage } from '../src/plugin-package.js';
import { resolveSchemaRefs, schemaRefJsonSchema, schemaRefSchema, SCHEMA_REF_LIMITS } from '../src/schema-ref.js';

const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const shared = {
  Identifier: { type: 'string', minLength: 2, maxLength: 8 },
  Input: { type: 'object', properties: { id: ref('Identifier') }, required: ['id'], additionalProperties: false },
  Row: { type: 'object', properties: { id: ref('Identifier') }, required: ['id'], additionalProperties: false },
};
function definition() {
  return {
    connector: 'records', version: '1.0.0', title: 'Records', access: 'official_api',
    http: { base: 'https://upstream.example' }, components: { schemas: structuredClone(shared) },
    capabilities: [{ id: 'records.read', title: 'Records', kind: 'query', effect: 'read',
      input: ref('Input'), request: { method: 'GET', path: '/items/{{input.id}}' },
      output: { items: { from: '$.items', schema: { type: 'array', items: ref('Row') } } },
    }],
  };
}

function compilers(native: Record<string, unknown>): Array<() => CompiledConnector> {
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/records', name: 'Records', version: '1.0.0',
    connector: { id: 'records', format: 'owngate.restricted/v1', runtime: 'http', definition: native } };
  const packaged = { apiVersion: manifest.apiVersion, id: manifest.id, name: manifest.name, version: manifest.version,
    connectors: [{ id: 'records', manifest: 'connectors/records.json', runtime: { name: 'http' } }] };
  return [
    () => loadManifest(JSON.stringify(native)),
    () => compileExtension(JSON.stringify(native), 'manifest').compiled,
    () => compilePlugin(JSON.stringify(manifest)).extension.compiled,
    () => compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(packaged))],
      ['connectors/records.json', Buffer.from(JSON.stringify(native))],
    ])), { allowUnsigned: true }).connectors[0]!.compiled,
    () => compilePluginBundle(createPluginPackage(new Map([
      ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ])), { allowUnsigned: true }).connectors[0]!.compiled,
  ];
}

it('shares the exact manifest-local reference contract without mutating declarations', () => {
  const validate = new Ajv({ strict: true }).compile(schemaRefJsonSchema);
  expect(schemaRefJsonSchema['$id']).toBe('owngate.schema-ref/v1');
  for (const name of ['Input', '__proto__', 'a'.repeat(128)]) {
    const value = ref(name);
    const before = structuredClone(value);
    expect(validate(value)).toBe(true);
    expect(schemaRefSchema.parse(value)).toEqual(value);
    expect(value).toEqual(before);
  }
  for (const value of [{}, null, [], { $ref: 1 }, ref(''), ref('a'.repeat(129)), ref('path/child'),
    { $ref: 'https://upstream.example/schema' }, { $ref: 'file:///tmp/schema.json' },
    { $ref: '#/definitions/Input' }, { ...ref('Input'), type: 'object' }]) {
    expect(validate(value), JSON.stringify(value)).toBe(false);
    expect(schemaRefSchema.safeParse(value).success).toBe(false);
  }
});

it('expands named dependencies into independently usable schemas and independent copies', () => {
  const input = { type: 'object', properties: { first: ref('Input'), second: ref('Input') } };
  const before = structuredClone(shared);
  const resolved = resolveSchemaRefs(input, shared);
  const validate = new Ajv({ strict: true }).compile(resolved);
  expect(validate({ first: { id: 'ab' }, second: { id: 'cd' } })).toBe(true);
  expect(validate({ first: { id: 'a' } })).toBe(false);
  expect(validate({ first: { id: 'ab', extra: true } })).toBe(false);
  expect(JSON.stringify(resolved)).not.toContain('#/components/schemas/');
  const properties = resolved['properties'] as Record<string, Record<string, unknown>>;
  properties['first']!['required'] = [];
  expect(properties['second']!['required']).toEqual(['id']);
  expect(shared).toEqual(before);
  expect(input.properties.first).toEqual(ref('Input'));
});

it('walks schema positions while preserving literal data and special property names', () => {
  const literal = { $ref: '#/components/schemas/DoesNotExist' };
  const schema = { type: 'object', properties: Object.fromEntries([
    ['__proto__', ref('Identifier')], ['$ref', { type: 'string' }],
    ['literal', { const: literal, default: literal, examples: [literal] }],
  ]), required: ['__proto__'] };
  const resolved = resolveSchemaRefs(schema, shared);
  const properties = resolved['properties'] as Record<string, unknown>;
  expect(Object.hasOwn(properties, '__proto__')).toBe(true);
  expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
  expect(properties['__proto__']).toEqual(shared.Identifier);
  expect(properties['$ref']).toEqual({ type: 'string' });
  expect(properties['literal']).toEqual({ const: literal, default: literal, examples: [literal] });
});

it('expands dependencies in draft-07 schema containers without interpreting property dependencies as schemas', () => {
  const schema = {
    definitions: { identifier: ref('Identifier') }, $defs: { other: ref('Identifier') },
    properties: { value: ref('Identifier') }, patternProperties: { '^id': ref('Identifier') },
    allOf: [{ type: 'object' }], anyOf: [ref('Input')], oneOf: [ref('Input')],
    additionalProperties: ref('Identifier'), additionalItems: ref('Identifier'),
    items: [ref('Identifier')], contains: ref('Identifier'), not: ref('Input'),
    propertyNames: ref('Identifier'), if: ref('Input'), then: ref('Input'), else: ref('Input'),
    dependencies: { named: ref('Input'), list: ['other'] },
    dependentSchemas: { other: ref('Input') },
  };
  const resolved = resolveSchemaRefs(schema, shared);
  expect(JSON.stringify(resolved)).not.toContain('#/components/schemas/');
  expect(resolved['dependencies']).toMatchObject({ list: ['other'] });
  expect(schema.items).toEqual([ref('Identifier')]);
  const local = { $id: 'local-root', definitions: { value: { type: 'string' } }, $ref: '#/definitions/value' };
  expect(resolveSchemaRefs(local)).toEqual(local);
});

it('rejects missing, inherited, cyclic, ambiguous and scoped shared references', () => {
  expect(() => resolveSchemaRefs(ref('Missing'), shared)).toThrow(/引用不存在/);
  expect(() => resolveSchemaRefs(ref('constructor'))).toThrow(/引用不存在/);
  for (const schemas of [
    { A: ref('A') }, { A: ref('B'), B: ref('A') },
    { A: { ...ref('Identifier'), minLength: 1 }, ...shared },
    { A: { $id: 'nested', type: 'string' } },
    { A: { $ref: '#/definitions/Inner', definitions: { Inner: { type: 'string' } } } },
    { A: { $ref: 'file:///tmp/schema.json' } }, { A: { $ref: 'https://upstream.example/schema' } },
  ]) expect(() => resolveSchemaRefs(ref('A'), schemas)).toThrow(/引用/);
  const special = Object.fromEntries([['__proto__', shared.Identifier]]);
  expect(resolveSchemaRefs(ref('__proto__'), special)).toEqual(shared.Identifier);
});

it('bounds expanded structure and bytes before publishing a schema', () => {
  const schemas: Record<string, unknown> = { Leaf: { type: 'string' } };
  for (let i = 0; i < 15; i++) schemas['Layer' + i] = {
    anyOf: [ref(i ? 'Layer' + (i - 1) : 'Leaf'), ref(i ? 'Layer' + (i - 1) : 'Leaf')],
  };
  expect(() => resolveSchemaRefs(ref('Layer14'), schemas)).toThrow(/超过/);
  expect(() => resolveSchemaRefs({ anyOf: Array.from({ length: SCHEMA_REF_LIMITS.nodes }, () => true) }))
    .toThrow(/结构限制/);
  expect(() => resolveSchemaRefs({ description: 'x'.repeat(SCHEMA_REF_LIMITS.bytes) })).toThrow(/128 KiB/);
  expect(() => resolveSchemaRefs({ description: '😀'.repeat(40000) })).toThrow(/128 KiB/);
});

it('accounts encoded bytes while copying shared schemas, including escaping and UTF-8', () => {
  const overhead = Buffer.byteLength(JSON.stringify({ description: '' }));
  const exact = { description: 'x'.repeat(SCHEMA_REF_LIMITS.bytes - overhead) };
  expect(resolveSchemaRefs(exact)).toEqual(exact);
  expect(() => resolveSchemaRefs({ description: exact.description + 'x' })).toThrow(/128 KiB/);
  for (const character of ['"', '\n', '😀']) {
    const width = Buffer.byteLength(JSON.stringify(character)) - 2;
    const count = Math.floor((SCHEMA_REF_LIMITS.bytes - overhead) / width);
    const schema = { description: character.repeat(count) };
    expect(resolveSchemaRefs(schema)).toEqual(schema);
    expect(() => resolveSchemaRefs({ description: schema.description + character })).toThrow(/128 KiB/);
  }
  const schemas = { Leaf: { type: 'string', description: 'x'.repeat(32000) } };
  expect(() => resolveSchemaRefs({ anyOf: Array.from({ length: 2048 }, () => ref('Leaf')) }, schemas)).toThrow(/128 KiB/);
});

it('compiles native, source and archive declarations to the same self-contained schemas', () => {
  const native = definition();
  const compiled = compilers(native).map(compile => compile());
  for (const connector of compiled) {
    const capability = connector.capabilities['records.read']!;
    const validateInput = new Ajv({ strict: true }).compile(capability.input);
    const validateOutput = new Ajv({ strict: false }).compile(capability.output);
    expect(validateInput({ id: 'ab' })).toBe(true);
    expect(validateInput({ id: 'a' })).toBe(false);
    expect(validateOutput({ items: [{ id: 'ab' }] })).toBe(true);
    expect(validateOutput({ items: [{ id: 1 }] })).toBe(false);
    expect(capability.input).toEqual(compiled[0]!.capabilities['records.read']!.input);
    expect(capability.output).toEqual(compiled[0]!.capabilities['records.read']!.output);
  }
  expect(native.capabilities[0]!.input).toEqual(ref('Input'));
});

it('preserves literal references and properties named $ref through source and archive compilation', () => {
  const native = definition();
  const literal = { id: 'ab', $ref: 'literal' };
  Object.assign(native.http, { headers: { $ref: 'literal' } });
  Object.assign(native.capabilities[0]!.request, { query: { id: '$ref' } });
  for (const schema of [native.components.schemas.Input, native.components.schemas.Row]) {
    Object.assign(schema.properties, { $ref: { type: 'string' } });
    Object.assign(schema, { default: literal, enum: [literal], examples: [literal] });
  }
  Object.assign(native.capabilities[0]!.output, {
    default: { from: '$.default', schema: ref('Row') },
    schema: { from: '$.schema', schema: ref('Row') },
    $ref: { from: '$["$ref"]', schema: ref('Row') },
  });
  expect(parseExtensionSource(JSON.stringify(native))).toEqual(native);
  for (const compile of compilers(native)) {
    const capability = compile().capabilities['records.read']!;
    const expected = { properties: { $ref: { type: 'string' } }, default: literal, enum: [literal] };
    expect(capability.input).toMatchObject(expected);
    expect(capability.output).toMatchObject({ properties: {
      items: { items: expected }, default: expected, schema: expected, $ref: expected,
    } });
    expect(new Ajv({ strict: true }).compile(capability.input)(literal)).toBe(true);
  }
});

it('keeps rejecting actual file and remote schema references in source and archives', () => {
  for (const target of ['file:///tmp/schema.json', 'https://upstream.example/schema']) {
    for (const name of ['default', 'schema', '$ref']) {
      const native = definition();
      Object.assign(native.capabilities[0]!.output, { [name]: { from: '$.value', schema: { $ref: target } } });
      for (const compile of compilers(native).slice(1)) expect(compile).toThrow(/引用/);
    }
  }
});

it('expands v1 configuration fields consistently into independent copies', () => {
  const native = definition();
  const regionField = { type: 'string', enum: ['east', 'west'], default: 'east', required: true,
    label: 'Region' };
  Object.assign(native.components.schemas, { Region: regionField });
  Object.assign(native, { config: { region: ref('Region'), backup: ref('Region') } });
  const before = structuredClone(native);
  for (const compile of compilers(native)) {
    const connector = compile();
    expect(connector.config).toEqual({
      region: regionField,
      backup: regionField,
    });
    const region = connector.config!['region'] as Record<string, unknown>;
    region['label'] = 'Changed';
    expect(connector.config!['backup']).toMatchObject({ label: 'Region' });
  }
  expect(native).toEqual(before);
});

it('preserves native v1 configuration literal data without resolving metadata references', () => {
  const native = definition();
  const literal = { $ref: '#/components/schemas/Missing' };
  const field = { type: 'string', default: literal, enum: [literal], 'x-metadata': literal };
  Object.assign(native.components.schemas, { Field: field });
  Object.assign(native, { config: { value: ref('Field') } });
  expect(parseExtensionSource(JSON.stringify(native))).toEqual(native);
  const compile = compilers(native);
  for (const nativeCompiler of [compile[0]!, compile[3]!]) {
    expect(nativeCompiler().config!['value']).toEqual(field);
  }
});

it('bounds the entire v1 configuration field map rather than each referenced field separately', () => {
  const native = definition();
  Object.assign(native.components.schemas, { Field: { type: 'string', description: 'x'.repeat(24000) } });
  Object.assign(native, { config: Object.fromEntries(Array.from({ length: 6 }, (_, i) => ['field' + i, ref('Field')])) });
  for (const compile of compilers(native)) expect(compile).toThrow(/128 KiB/);
});

it('rejects unresolved, cyclic, scoped and oversized v1 configuration dependencies at every entrypoint', () => {
  for (const schema of [ref('Missing'), ref('Loop'), ref('Scoped'), ref('Large'), { ...ref('Identifier'), default: 'ab' }]) {
    const native = definition();
    Object.assign(native.components.schemas, { Loop: ref('Loop'), Scoped: { $id: 'scope', type: 'string' },
      Large: { description: 'x'.repeat(32000), allOf: Array.from({ length: 5 }, () => ref('Text')) },
      Text: { type: 'string', description: 'x'.repeat(24000) } });
    Object.assign(native, { config: { value: schema } });
    for (const compile of compilers(native)) expect(compile).toThrow();
  }
});

it('preserves restricted configuration safety checks after resolving shared fields', () => {
  for (const field of [
    { type: 'string', secret: true }, { type: 'object', properties: {} },
    { type: 'string', unsupported: true },
  ]) {
    const native = definition();
    Object.assign(native.components.schemas, { Field: field });
    Object.assign(native, { config: { value: ref('Field') } });
    const compile = compilers(native);
    for (const restricted of [compile[2]!, compile[4]!]) expect(restricted).toThrow();
  }
  const native = definition();
  Object.assign(native.components.schemas, { Field: { type: 'string', secret: true } });
  Object.assign(native, { config: { value: ref('Field') } });
  expect(compilers(native)[1]).toThrow(/秘密字段/);
});

it('rejects uncompileable capability schemas at every manifest entrypoint', () => {
  for (const position of ['input', 'output']) {
    const native = definition();
    if (position === 'input') Object.assign(native.components.schemas.Input, { minProperties: -1 });
    else Object.assign(native.components.schemas.Row, { minProperties: -1 });
    for (const compile of compilers(native)) expect(compile).toThrow();
  }
});

it('preserves annotations and unknown formats through every compiler entrypoint', () => {
  const native = definition();
  Object.assign(native.components.schemas, { Identifier: { type: 'string', format: 'fixture-format' } });
  Object.assign(native.capabilities[0]!, { input: {
    title: 'Fixture record', type: 'object', additionalProperties: false,
    properties: { id: { type: 'string' } },
  } });
  const input = structuredClone(native.capabilities[0]!.input);
  const before = structuredClone(native);
  for (const compile of compilers(native)) {
    const capability = compile().capabilities['records.read']!;
    expect(capability.input).toEqual(input);
    expect(capability.output).toMatchObject({ properties: { items: { items: {
      properties: { id: { type: 'string', format: 'fixture-format' } },
    } } } });
  }
  expect(native).toEqual(before);
});

it('keeps native local reference scopes independent between capabilities', () => {
  const native = definition();
  const input = {
    $id: 'fixture-record', type: 'object',
    definitions: { id: { type: 'string' } },
    properties: { id: { $ref: '#/definitions/id' } },
  };
  Object.assign(native.capabilities[0]!, { input });
  native.capabilities.push({ ...native.capabilities[0]!, id: 'records.other' });
  const compiled = loadManifest(JSON.stringify(native));
  expect(compiled.capabilities['records.read']!.input).toEqual(input);
  expect(compiled.capabilities['records.other']!.input).toEqual(input);
  input.properties.id.$ref = '#/definitions/missing';
  expect(() => loadManifest(JSON.stringify(native))).toThrow(/records.read.*input schema/);
});

it('does not resolve references through a previously compiled capability registry', () => {
  const native = definition();
  Object.assign(native.capabilities[0]!, { input: {
    $id: 'https://fixture.invalid/previous', type: 'string',
    definitions: { nested: { $id: 'nested', type: 'string' } },
  } });
  for (const target of ['https://fixture.invalid/previous', 'https://fixture.invalid/nested']) {
    native.capabilities[1] = { ...native.capabilities[0]!, id: 'records.other', input: { $ref: target } } as typeof native.capabilities[number];
    expect(() => loadManifest(JSON.stringify(native))).toThrow(/records.other.*input schema/);
  }
});

it('checks adapter readonly paths against resolved input declarations', () => {
  const native = definition();
  Object.assign(native.capabilities[0]!.request, { method: 'ADAPTER', readonly_paths: ['/detail/{{input.id}}'] });
  expect(loadManifest(JSON.stringify(native)).capabilityDefs?.['records.read']?.request.readonly_paths)
    .toEqual(['/detail/{{input.id}}']);
});
