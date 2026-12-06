import { describe, expect, it } from 'vitest';
import { compileExtension, parseExtensionSource } from '../src/openapi.js';

function document() {
  return {
    openapi: '3.0.3', info: { title: 'Fixture service', version: '1.2.0' }, servers: [{ url: 'https://fixture.invalid/api' }],
    security: [{ bearer: [] }], components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: { Result: { type: 'object', properties: { code: { type: 'integer' }, amount: { type: 'number', 'x-unit': 'USD' } }, required: ['code'] } },
    },
    paths: { '/accounts/{id}': { get: { operationId: 'account.get', summary: 'Account', parameters: [
      { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
      { in: 'query', name: 'page', schema: { type: 'integer', default: 1, minimum: 1 } },
    ], responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Result' } } } } } } } },
  };
}
function manifest() {
  return {
    connector: 'fixture_extension', version: '1.0.0', title: 'Fixture', access: 'official_api',
    config: { base_url: { type: 'string', default: 'https://fixture.invalid' } }, http: { base: '{{config.base_url}}' },
    capabilities: [{ id: 'account.get', title: 'Account', description: '', kind: 'query', effect: 'read',
      request: { method: 'GET', path: '/account' }, output: { amount: { from: '$.amount', type: 'number' } } }],
  };
}
function protocolDeclarations() {
  return {
    config: { region: { type: 'string', label: '区域', enum: ['east', 'west'], default: 'east' } },
    verification: { capabilities: ['account.get'], auth: 'account.get' },
    presentation: { type: 'stats', fields: [{ path: '$.result.amount', label: '额度', format: 'number' }] },
  };
}

describe('extension compilation', () => {
  it.each(['execution', 'idempotency', 'retry', 'cancel', 'reconcile', 'verify'])('rejects unsupported %s declarations in native manifest imports', field => {
    for (const value of ['none', 'native', 'remote', 'account.check', null, false, 1, [], {}, { max_attempts: 2 }]) {
      const source = manifest();
      Object.assign(source.capabilities[0]!, { [field]: value });
      expect(() => compileExtension(JSON.stringify(source), 'manifest')).toThrow(`unsupported execution policy field "${field}"`);
    }
  });

  it('expands local schemas and maps scalar path/query inputs while every preview capability stays disabled', () => {
    const draft = compileExtension(JSON.stringify(document()), 'openapi', 'fixture_extension');
    expect(draft.id).toBe('fixture_extension'); expect(draft.operations[0]?.eligible).toBe(true);
    expect(draft.compiled.http?.headers).toEqual({ Authorization: 'Bearer {{secret.access_token}}' });
    expect(draft.compiled.capabilityDefs?.['account.get']?.request).toEqual({ method: 'GET', path: '/api/accounts/{{input.path_id}}', query: { query_page: 'page' } });
    expect(draft.compiled.capabilities['account.get']?.input).toMatchObject({ required: ['path_id'], properties: { query_page: { type: 'integer', default: 1 } } });
    expect(draft.compiled.capabilities['account.get']?.support.status).toBe('disabled');
    expect(draft.compiled.capabilities['account.get']?.output).toMatchObject({ properties: { result: { properties: { code: { type: 'integer' }, amount: { 'x-unit': 'USD' } } } } });
  });
  it('preserves literal $ref data and a property named $ref when importing and restoring schemas', () => {
    const source = document();
    const literal = { code: 1, $ref: 'literal' };
    Object.assign(source.components.schemas.Result.properties, { $ref: { type: 'string' } });
    Object.assign(source.components.schemas.Result, { default: literal, enum: [literal], examples: [literal] });
    expect(parseExtensionSource(JSON.stringify(source))).toEqual(source);
    const draft = compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension');
    const expected = { properties: { result: { properties: { $ref: { type: 'string' } }, default: literal, enum: [literal] } } };
    expect(draft.compiled.capabilities['account.get']?.output).toMatchObject(expected);
    expect(compileExtension(JSON.stringify(draft.manifest), 'manifest').compiled.capabilities['account.get']?.output).toMatchObject(expected);
  });
  it('distinguishes schema maps from literal data in inline and component OpenAPI schemas', () => {
    const schema = { type: 'object', properties: { $ref: { type: 'string' } },
      default: { $ref: 'literal' }, enum: [{ $ref: 'literal' }], examples: [{ $ref: 'literal' }] };
    const parameter = { in: 'query', name: 'filter', schema };
    const response = { content: { 'application/json': { schema } }, headers: { 'X-Result': { schema } } };
    const body = { content: { 'application/json': { schema } } };
    const source = { openapi: '3.0.3', components: { schemas: { Result: schema }, parameters: { Filter: parameter },
      requestBodies: { Body: body }, responses: { Result: response } },
      paths: { '/items': { parameters: [parameter], get: { parameters: [parameter], requestBody: body, responses: { 200: response } } } } };
    expect(parseExtensionSource(JSON.stringify(source))).toEqual(source);
    Object.assign(schema.properties.$ref, { $ref: 'file:///tmp/schema.json' });
    expect(() => parseExtensionSource(JSON.stringify(source))).toThrow(/引用/);
  });
  it('accepts literal media and named example values while still rejecting example references', () => {
    const source = document();
    const literal = { code: 1, $ref: 'literal' };
    const media = source.paths['/accounts/{id}'].get.responses['200'].content['application/json'];
    Object.assign(media, { example: literal, examples: { $ref: { value: literal } } });
    Object.assign(source.components, { examples: { $ref: { value: literal } } });
    Object.assign(source.paths['/accounts/{id}'].get.parameters[0]!, { example: literal, examples: { sample: { value: literal } } });
    expect(parseExtensionSource(JSON.stringify(source))).toEqual(source);
    expect(compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension').operations[0]?.eligible).toBe(true);
    for (const target of ['file:///tmp/example.json', 'https://fixture.invalid/example.json']) {
      Object.assign(media, { examples: { sample: { $ref: target } } });
      expect(() => compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension')).toThrow(/引用/);
    }
  });
  it('keeps YAML aliases independent at schema and literal positions', () => {
    const source = `connector: alias_fixture
version: 1.0.0
title: Alias fixture
access: official_api
http: { base: 'https://fixture.invalid' }
components:
  schemas:
    Identifier: { type: string }
    Input:
      type: object
      properties:
        value: &reference { $ref: '#/components/schemas/Identifier' }
      default: *reference
capabilities:
  - id: read.get
    title: Read
    kind: query
    effect: read
    input: { $ref: '#/components/schemas/Input' }
    request: { method: GET, path: /read }
    output:
      value: { from: $.value, type: string }
`;
    expect(compileExtension(source, 'manifest').compiled.capabilities['read.get']?.input).toMatchObject({
      properties: { value: { type: 'string' } }, default: { $ref: '#/components/schemas/Identifier' },
    });
    const alias = `openapi: 3.0.3
paths:
  /items:
    get:
      responses:
        '200':
          content:
            application/json:
              example: &value { $ref: 'file:///tmp/schema.json' }
              examples: { sample: { value: *value } }
`;
    expect(() => parseExtensionSource(alias)).not.toThrow();
    expect(() => parseExtensionSource(alias + 'components:\n  schemas:\n    Value: *value\n')).toThrow(/引用/);
  });
  it.each(['response', 'components'])('preserves literal Link data in %s and rejects Link reference objects', location => {
    const source = document();
    const literal = { $ref: 'literal' };
    const links: Record<string, unknown> = { $ref: {
      operationId: 'account.get', requestBody: literal, parameters: { id: literal, $ref: literal },
    } };
    const parent = location === 'response' ? source.paths['/accounts/{id}'].get.responses['200'] : source.components;
    Object.assign(parent, { links });
    expect(parseExtensionSource(JSON.stringify(source))).toEqual(source);
    expect(compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension').operations[0]?.eligible).toBe(true);
    for (const target of ['file:///tmp/link.json', 'https://fixture.invalid/link.json']) {
      links['reference'] = { $ref: target };
      expect(() => compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension')).toThrow(/引用/);
    }
  });
  it.each(['requestBody', 'parameters'])('checks operation %s references when the operation is also aliased as a Link', field => {
    for (const target of ['file:///tmp/reference.json', 'https://fixture.invalid/reference.json']) {
      const reference = `{ $ref: '${target}' }`;
      const source = `openapi: 3.0.3
info: { title: Records, version: 1.0.0 }
servers: [{ url: 'https://fixture.invalid' }]
paths:
  /items:
    get: &operation
      operationId: records.read
      ${field}: ${field === 'parameters' ? '[' + reference + ']' : reference}
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema: { type: string }
`;
      expect(() => parseExtensionSource(source)).toThrow(/引用/);
      const aliased = source + 'components:\n  links:\n    Follow: *operation\n';
      expect(() => parseExtensionSource(aliased)).toThrow(/引用/);
      expect(() => compileExtension(aliased, 'openapi', 'records')).toThrow(/引用/);
    }
  });
  it('retains header API key authentication through manifest restoration', () => {
    const source = document();
    Object.assign(source.components.securitySchemes.bearer, { type: 'apiKey', in: 'header', name: 'X-API-Key' });
    const draft = compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension');
    expect(draft.compiled.auth).toMatchObject({ type: 'api_key', fields: { api_key: { type: 'string' } } });
    expect(draft.compiled.http?.headers).toEqual({ 'X-API-Key': '{{secret.api_key}}' });
    expect(compileExtension(JSON.stringify(draft.manifest), 'manifest').compiled.auth).toEqual(draft.compiled.auth);
  });
  it('retains enum labels and read-only schema annotations through import and restoration', () => {
    const source = document();
    Object.assign(source.components.schemas.Result.properties.code, { enum: [0, 1], 'x-enum-labels': { 0: 'Pending', 1: 'Ready' }, readOnly: true });
    const draft = compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension');
    const expected = { properties: { result: { properties: { code: { enum: [0, 1], 'x-enum-labels': { 0: 'Pending', 1: 'Ready' }, readOnly: true } } } } };
    expect(draft.compiled.capabilities['account.get']?.output).toMatchObject(expected);
    expect(compileExtension(JSON.stringify(draft.manifest), 'manifest').compiled.capabilities['account.get']?.output).toMatchObject(expected);
  });
  it('accepts scalar and nullable types without coercing malformed type declarations', () => {
    for (const type of ['number', ['number', 'null'], ['null', 'number'], ['number'], [], ['number', 'string'], ['number', 'number'], 1, true, {}]) {
      const source = manifest();
      Object.assign(source.capabilities[0]!.output.amount, { schema: { type } });
      const compile = () => compileExtension(JSON.stringify(source), 'manifest');
      if (type === 'number' || Array.isArray(type) && type.length === 2 && type.includes('null'))
        expect(compile().compiled.capabilities['account.get']?.output).toMatchObject({ properties: { amount: { type: Array.isArray(type) ? ['number', 'null'] : 'number' } } });
      else expect(compile).toThrow(/type/);
    }
  });
  it('infers object types only when the type declaration is omitted', () => {
    for (const type of [undefined, null, false, 0, '']) {
      const source = manifest();
      Object.assign(source.capabilities[0]!.output.amount, { schema: { type, properties: { value: { type: 'number' } } } });
      const compile = () => compileExtension(JSON.stringify(source), 'manifest');
      if (type === undefined) expect(compile().compiled.capabilities['account.get']?.output).toMatchObject({ properties: { amount: { type: 'object', properties: { value: { type: 'number' } } } } });
      else expect(compile).toThrow(/type/);
    }
  });
  it('preserves exclusive bounds and rejects malformed schema flags', () => {
    for (const [field, bound] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']] as const) {
      for (const value of [true, false, 0, 5, 'true', null, {}, []]) {
        const source = manifest();
        Object.assign(source.capabilities[0]!.output.amount, { schema: { type: 'number', [bound]: 3, [field]: value } });
        const compile = () => compileExtension(JSON.stringify(source), 'manifest');
        if (typeof value === 'number' || typeof value === 'boolean') {
          const properties = compile().compiled.capabilities['account.get']?.output['properties'] as Record<string, Record<string, unknown>>;
          expect(properties['amount']?.[field]).toBe(value === true ? 3 : value === false ? undefined : value);
          expect(properties['amount']?.[bound]).toBe(value === true ? undefined : 3);
        } else expect(compile).toThrow(field);
      }
      const source = manifest();
      Object.assign(source.capabilities[0]!.output.amount, { schema: { type: 'number', [field]: true } });
      expect(() => compileExtension(JSON.stringify(source), 'manifest')).toThrow(field);
    }
    for (const nullable of [true, false, 'true', 1, null, {}, []]) {
      const source = manifest();
      Object.assign(source.capabilities[0]!.output.amount, { schema: { type: 'number', nullable } });
      const compile = () => compileExtension(JSON.stringify(source), 'manifest');
      if (typeof nullable === 'boolean') expect(compile().compiled.capabilities['account.get']?.output).toMatchObject({ properties: { amount: { type: nullable ? ['number', 'null'] : 'number' } } });
      else expect(compile).toThrow('nullable');
    }
  });
  it('uses the same 1–64 character connector IDs for OpenAPI and native manifests', () => {
    for (const id of ['x', 'ab', 'a'.repeat(64)]) {
      expect(compileExtension(JSON.stringify(document()), 'openapi', id).id).toBe(id);
      expect(compileExtension(JSON.stringify({ ...manifest(), connector: id }), 'manifest').id).toBe(id);
    }
    for (const id of ['', 'a'.repeat(65), 'X', '1x', 'a/b', 'a:b', 'a b']) {
      expect(() => compileExtension(JSON.stringify(document()), 'openapi', id)).toThrow();
      expect(() => compileExtension(JSON.stringify({ ...manifest(), connector: id }), 'manifest')).toThrow();
    }
  });
  it('accepts native YAML and ordinary response fields called code or script', () => {
    const draft = compileExtension(`connector: yaml_fixture
version: 1.0.0
title: YAML fixture
access: official_api
http: { base: 'https://fixture.invalid' }
capabilities:
  - id: read.get
    title: Read
    kind: query
    effect: read
    request: { method: GET, path: /read }
    output:
      code: { from: $.code, type: integer }
      script: { from: $.script, type: string }
`, 'manifest');
    expect(draft.operations[0]?.eligible).toBe(true);
  });
  it('keeps response-level privacy metadata rather than replacing it with a generic content classification', () => {
    const source = document(); Object.assign(source.components.schemas.Result, { 'x-sensitivity': 'pii', 'x-untrusted': true });
    const draft = compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension');
    const result = (draft.compiled.capabilities['account.get']?.output['properties'] as Record<string, Record<string, unknown>>)['result'];
    expect(result?.['x-sensitivity']).toBe('pii'); expect(result?.['x-untrusted']).toBe(true);
  });
  it('maps OpenAPI presentation to the wrapped result schema and retains display metadata', () => {
    const source = document();
    Object.assign(source.components.schemas.Result.properties.amount, { title: '可用额度', description: '当前额度', format: 'double' });
    const presentation = { type: 'stats', fields: [{ path: '$.result.amount', label: '可用额度', format: 'number', prominent: true }] };
    Object.assign(source.paths['/accounts/{id}'].get, { 'x-owngate-presentation': presentation });
    const draft = compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension');
    expect(draft.compiled.capabilities['account.get']?.presentation).toEqual(presentation);
    expect(draft.compiled.capabilities['account.get']?.output).toMatchObject({ properties: { result: { properties: {
      amount: { title: '可用额度', description: '当前额度', format: 'double', 'x-unit': 'USD' },
    } } } });
    const restored = compileExtension(JSON.stringify(draft.manifest), 'manifest');
    expect(restored.compiled.capabilities['account.get']?.presentation).toEqual(presentation);
    Object.assign(source.paths['/accounts/{id}'].get, { 'x-owngate-presentation': { type: 'stats', fields: [{ path: '$.amount' }] } });
    expect(() => compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension')).toThrow(/presentation.*declared output field/);
  });
  it('imports all x-owngate declarations without losing configuration, verification or presentation', () => {
    const source = document(), declarations = protocolDeclarations();
    for (const name of ['config', 'verification'] as const) Object.assign(source, { [`x-owngate-${name}`]: declarations[name] });
    Object.assign(source.paths['/accounts/{id}'].get, { 'x-owngate-presentation': declarations.presentation });
    const draft = compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension');
    expect(draft.compiled.config).toMatchObject(declarations.config);
    expect(draft.compiled.verification).toEqual(declarations.verification);
    expect(draft.compiled.capabilities['account.get']?.presentation).toEqual(declarations.presentation);
    const restored = compileExtension(JSON.stringify(draft.manifest), 'manifest');
    expect(restored.manifest).toEqual(draft.manifest);
  });
  it('applies the same strict presentation validator to native extensions', () => {
    const source = manifest();
    Object.assign(source.capabilities[0]!, { presentation: { type: 'stats', fields: [{ path: 'amount', format: 'number' }] } });
    expect(compileExtension(JSON.stringify(source), 'manifest').compiled.capabilities['account.get']?.presentation?.fields).toEqual([{ path: 'amount', format: 'number' }]);
    Object.assign(source.capabilities[0]!, { presentation: { type: 'table', items: 'amount' } });
    expect(() => compileExtension(JSON.stringify(source), 'manifest')).toThrow(/presentation.items.*array/);
  });
  it('rejects non-string request methods and paths instead of coercing them', () => {
    for (const field of ['method', 'path'] as const) {
      for (const value of [field === 'method' ? ['GET'] : ['/account'], null, true, 1, {}]) {
        const source = manifest();
        Object.assign(source.capabilities[0]!.request, { [field]: value });
        expect(() => compileExtension(JSON.stringify(source), 'manifest')).toThrow(/request.method.*request.path/);
      }
    }
    const source = manifest();
    source.capabilities[0]!.request.method = 'get';
    expect(compileExtension(JSON.stringify(source), 'manifest').operations[0]?.method).toBe('GET');
  });
  it('keeps POST and write-like GET operations disabled even when their source calls them queries', () => {
    for (const [method, path, id] of [['POST', '/accounts', 'create'], ['GET', '/accounts/update_balance', 'balance'], ['GET', '/accounts', 'resetPassword']]) {
      const source = manifest(); Object.assign(source.capabilities[0]!, { id, request: { method, path } });
      const draft = compileExtension(JSON.stringify(source), 'manifest');
      expect(draft.operations[0]?.eligible).toBe(false); expect(draft.compiled.capabilities[id!]?.support.status).toBe('disabled');
    }
  });
  it('keeps unknown browser adapters disabled rather than making them executable after import', () => {
    const source = { ...manifest(), access: 'browser' };
    const draft = compileExtension(JSON.stringify(source), 'manifest');
    expect(draft.operations[0]?.eligible).toBe(false); expect(draft.operations[0]?.reason).toContain('needs_adapter');
  });
  it('does not offer object query parameters or missing outputs as enabled reads', () => {
    const source = manifest(); Object.assign(source.capabilities[0]!, {
      input: { type: 'object', properties: { filter: { type: 'object', properties: { active: { type: 'boolean' } } } } },
      request: { method: 'GET', path: '/account', query: { filter: 'filter' } },
    });
    expect(compileExtension(JSON.stringify(source), 'manifest').operations[0]?.eligible).toBe(false);
    const empty = manifest(); Object.assign(empty.capabilities[0]!, { output: {} });
    expect(compileExtension(JSON.stringify(empty), 'manifest').operations[0]?.eligible).toBe(false);
  });
  it('rejects remote/file refs, cyclic refs, incompatible versions, scripts and credential literals', () => {
    for (const ref of ['https://fixture.invalid/schema.json', 'file:///etc/passwd', '#/components/schemas/Result']) {
      const source = document(); Object.assign(source.components.schemas.Result, { $ref: ref });
      expect(() => compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension')).toThrow(/引用/);
    }
    expect(() => compileExtension(JSON.stringify({ ...document(), openapi: '3.1.0' }), 'openapi', 'fixture_extension')).toThrow(/3.0/);
    expect(() => parseExtensionSource('test: !!js/function function() {}')).toThrow(/标签/);
    expect(() => parseExtensionSource('x-code: console.log(1)')).toThrow(/脚本/);
    const source = manifest(); Object.assign(source.http, { headers: { Authorization: 'Bearer pasted-credential' } });
    expect(() => compileExtension(JSON.stringify(source), 'manifest')).toThrow(/实际凭据/);
    const withValue = { ...manifest(), auth: { type: 'bearer', fields: { token: { type: 'string', default: 'pasted-credential' } } } };
    expect(() => compileExtension(JSON.stringify(withValue), 'manifest')).toThrow(/凭据值/);
  });
  it('rejects prototype keys, duplicate YAML keys, large input, excessive operations, aliases and deep structures', () => {
    expect(() => parseExtensionSource('{"__proto__":{"polluted":true}}')).toThrow(/对象键/);
    expect(() => parseExtensionSource('a: 1\na: 2')).toThrow(/重复/);
    expect(() => parseExtensionSource(' '.repeat(128 * 1024 + 1))).toThrow(/128/);
    const source = manifest(); source.capabilities = Array.from({ length: 51 }, (_, index) => ({ ...source.capabilities[0]!, id: `read.${index}` }));
    expect(() => compileExtension(JSON.stringify(source), 'manifest')).toThrow(/50/);
    expect(() => parseExtensionSource('a: &a [1, 2]\nb: &b [*a, *a, *a, *a, *a]\nc: [*b, *b, *b, *b, *b]')).toThrow(/别名/);
    let nested: unknown = 'leaf'; for (let index = 0; index < 26; index++) nested = { nested };
    expect(() => parseExtensionSource(JSON.stringify(nested))).toThrow(/24/);
  });
  it('rejects malformed OpenAPI versions and authentication declarations instead of coercing or ignoring them', () => {
    for (const openapi of [['3.0.3'], null, true, 3, {}]) {
      expect(() => compileExtension(JSON.stringify({ ...document(), openapi }), 'openapi', 'fixture_extension')).toThrow(/3.0/);
    }
    for (const security of [null, true, 1, 'bearer', {}]) {
      expect(() => compileExtension(JSON.stringify({ ...document(), security }), 'openapi', 'fixture_extension')).toThrow(/security/);
    }
    for (const scheme of [['bearer'], null, true, 1, {}]) {
      const source = document();
      Object.assign(source.components.securitySchemes.bearer, { scheme });
      expect(() => compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension')).toThrow(/认证/);
    }
    const source = document();
    source.components.securitySchemes.bearer.scheme = 'BEARER';
    expect(compileExtension(JSON.stringify(source), 'openapi', 'fixture_extension').compiled.auth?.type).toBe('bearer');
    for (const security of [undefined, []]) {
      expect(compileExtension(JSON.stringify({ ...document(), security }), 'openapi', 'fixture_extension').compiled.auth).toBeUndefined();
    }
  });
  it('rejects ambiguous auth and unsupported response constraints instead of silently changing their meaning', () => {
    const auth = document(); Object.assign(auth.paths['/accounts/{id}'].get, { security: [] });
    expect(() => compileExtension(JSON.stringify(auth), 'openapi', 'fixture_extension')).toThrow(/认证不同/);
    const constraint = document(); Object.assign(constraint.components.schemas.Result, { oneOf: [{ type: 'string' }] });
    expect(() => compileExtension(JSON.stringify(constraint), 'openapi', 'fixture_extension')).toThrow(/组合/);
  });
});
