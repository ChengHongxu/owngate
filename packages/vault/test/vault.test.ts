import { describe, it, expect } from 'vitest';
import { Vault } from '../src/vault.js';
import { redact, canReadUnstructuredOutput, canReadMaterializedOutput, SecretRedactor } from '../src/redact.js';
import type { JSONSchema } from '@owngate/core';

const CONTEXT = ['test', 'record', 'value'] as const;
const TEST_KEY = 'a'.repeat(64); // 32 bytes hex

describe('Vault encrypt/decrypt', () => {
  it('round-trips a string', () => {
    const v = new Vault(TEST_KEY);
    const enc = v.encrypt('hello world', CONTEXT);
    expect(enc.ciphertext).not.toBe('hello world');
    expect(v.decrypt(enc, CONTEXT)).toBe('hello world');
  });

  it('round-trips JSON', () => {
    const v = new Vault(TEST_KEY);
    const enc = v.encryptJSON({ token: 'abc123', scopes: ['read', 'write'] }, CONTEXT);
    const out = v.decryptJSON(enc, CONTEXT);
    expect(out).toEqual({ token: 'abc123', scopes: ['read', 'write'] });
  });

  it('produces unique IVs for each encryption', () => {
    const v = new Vault(TEST_KEY);
    const a = v.encrypt('same', CONTEXT);
    const b = v.encrypt('same', CONTEXT);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('fails on tampered ciphertext', () => {
    const v = new Vault(TEST_KEY);
    const enc = v.encrypt('secret', CONTEXT);
    const tampered = { ...enc, ciphertext: 'AAAA' + enc.ciphertext.slice(4) };
    expect(() => v.decrypt(tampered, CONTEXT)).toThrow();
  });

  it('rejects wrong key length', () => {
    expect(() => new Vault('short')).toThrow(/Master key must be/);
  });

  it('hashToken is deterministic and one-way', () => {
    const h1 = Vault.hashToken('my-token');
    const h2 = Vault.hashToken('my-token');
    const h3 = Vault.hashToken('other-token');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(64);
  });
});

describe('redact', () => {
  const schema: JSONSchema = {
    type: 'object',
    properties: {
      balance: { type: 'number', 'x-sensitivity': 'financial', 'x-unit': 'USD' },
      email: { type: 'string', 'x-sensitivity': 'pii' },
      title: { type: 'string', 'x-untrusted': true },
      count: { type: 'number' },
    },
  };

  it('shows personal information only when explicitly allowed', () => {
    const data = { balance: 42, email: 'a@b.com', title: 'hi', count: 3 };
    const { data: out, redacted } = redact(data, schema, { includePii: true });
    expect(redacted).toEqual([]);
    expect((out as Record<string, unknown>)['balance']).toBe(42);
    expect((out as Record<string, unknown>)['email']).toBe('a@b.com');
    expect((out as Record<string, unknown>)['title']).toBe('hi');
    expect((out as Record<string, unknown>)['count']).toBe(3);
  });

  it('keeps administrator business fields with explicit personal information access', () => {
    const data = { balance: 42, email: 'a@b.com', title: 'hi', count: 3 };
    const { data: out, redacted } = redact(data, schema, { includePii: true });
    expect(redacted).toEqual([]);
    expect((out as Record<string, unknown>)['balance']).toBe(42);
    expect((out as Record<string, unknown>)['email']).toBe('a@b.com');
  });

  it('respects includePii flag', () => {
    const data = { balance: 42, email: 'a@b.com', title: 'hi', count: 3 };
    const { data: out, redacted } = redact(data, schema, { includePii: true });
    expect(redacted).not.toContain('email');
    expect((out as Record<string, unknown>)['email']).toBe('a@b.com');
    expect((out as Record<string, unknown>)['balance']).toBe(42);
  });

  it('handles nested objects', () => {
    const nestedSchema: JSONSchema = {
      type: 'object',
      properties: {
        user: {
          type: 'object',
          properties: {
            name: { type: 'string', 'x-sensitivity': 'pii' },
            id: { type: 'number' },
          },
        },
      },
    };
    const data = { user: { name: 'Alice', id: 1 } };
    const { data: out, redacted } = redact(data, nestedSchema, {});
    expect(redacted).toContain('user.name');
    expect((out as { user: Record<string, unknown> }).user['name']).toBeNull();
    expect((out as { user: Record<string, unknown> }).user['id']).toBe(1);
  });

  it('hides PII by default while retaining financial and content fields', () => {
    const { data: out, redacted } = redact({ balance: 42, email: 'a@b.com', title: 'hi', count: 3 }, schema);
    expect(out).toEqual({ balance: 42, email: null, title: 'hi', count: 3 });
    expect(redacted).toEqual(['email']);
  });

  it('supports a stricter visibility policy for any caller', () => {
    const { data: out } = redact({ balance: 42, email: 'a@b.com', title: 'hi', count: 3 }, schema, {
      includePii: false, includeFinancial: false, includeUntrusted: false,
    });
    expect(out).toEqual({ balance: null, email: null, title: null, count: 3 });
  });

  it('removes undeclared fields and masks declared secret fields even for admins', () => {
    const { data: out, redacted } = redact({ balance: 42, unexpected: 'secret', access_token: 'secret-token' }, {
      type: 'object', properties: { balance: { type: 'number' }, access_token: { type: 'string', 'x-secret': true } },
    }, { includePii: true });
    expect(out).toEqual({ balance: 42, access_token: null });
    expect(redacted).toEqual(['unexpected', 'access_token']);
  });

  it('filters nested array entries according to the item schema', () => {
    const { data: out, redacted } = redact([{ name: 'Alice', balance: 2, extra: 'secret' }], {
      type: 'array', items: { type: 'object', properties: { name: { type: 'string', 'x-sensitivity': 'pii' }, balance: { type: 'number' } } },
    });
    expect(out).toEqual([{ name: null, balance: 2 }]);
    expect(redacted).toContain('[0].name');
    expect(redacted).toContain('[0].extra');
  });

  it('preserves explicitly classified arbitrary JSON and masks secret keys at every depth', () => {
    const declared: JSONSchema = { type: 'object', additionalProperties: { 'x-sensitivity': 'content' } };
    const raw = {
      scalar: 'hello', number: 4, flag: false, empty: null,
      object: { nested: [{ token: 'private', text: 'kept' }, ['value', null, 0]], api_key: 'private' },
    };
    const result = redact(raw, declared);
    expect(result).toEqual({
      data: {
        scalar: 'hello', number: 4, flag: false, empty: null,
        object: { nested: [{ token: null, text: 'kept' }, ['value', null, 0]], api_key: null },
      },
      redacted: ['object.nested[0].token', 'object.api_key'],
    });
    expect(raw.object.nested[0]).toEqual({ token: 'private', text: 'kept' });
    expect(redact(raw, declared, { includeContent: false }).data).toEqual({
      scalar: null, number: null, flag: null, empty: null, object: null,
    });
  });

  it('applies classified JSON policy to dynamic values, array items and root values', () => {
    const values = [null, 'value', 2, false, { child: ['value', { secret: 'private', text: 'kept' }] }];
    const classified = { 'x-sensitivity': 'pii', description: 'An arbitrary private JSON value' };
    expect(redact(values, { type: 'array', items: classified }).data).toEqual(values.map(() => null));
    expect(redact(values, classified).data).toBeNull();
    expect(redact(values, classified, { includePii: true }).data).toEqual([
      null, 'value', 2, false, { child: ['value', { secret: null, text: 'kept' }] },
    ]);
    expect(redact({ a: values }, { type: 'object', additionalProperties: classified }).data).toEqual({ a: null });
    for (const flags of [{ 'x-secret': true }, { writeOnly: true }, { 'x-sensitivity': 'secret' }, { 'x-sensitivity': 'unknown' }]) {
      expect(redact(values, { ...classified, ...flags }, { includePii: true }).data).toBeNull();
    }
    expect(redact(values, { ...classified, 'x-untrusted': true }, { includePii: true, includeUntrusted: false }).data).toBeNull();
  });

  it('keeps structural schemas strict even when explicitly classified', () => {
    const strict: JSONSchema = {
      type: 'object', 'x-sensitivity': 'content', additionalProperties: true,
      properties: { kept: { type: 'string' } },
    };
    expect(redact({ kept: 'yes', extra: { hidden: 'private' } }, strict).data).toEqual({ kept: 'yes' });
    expect(redact({ value: { hidden: 'private' } }, { type: 'object', additionalProperties: true }).data).toEqual({});
    expect(redact({ value: { hidden: 'private' } }, { type: 'object', additionalProperties: {} }).data).toEqual({ value: {} });
    const structured: JSONSchema = {
      type: 'object', additionalProperties: {
        type: 'object', 'x-sensitivity': 'content', additionalProperties: false,
        properties: { kept: { type: 'string' } },
      },
    };
    expect(redact({ value: { kept: 'yes', hidden: 'private' } }, structured).data).toEqual({ value: { kept: 'yes' } });
  });

  it.each([
    { type: 'object' }, { properties: { visible: { type: 'string' } } }, { additionalProperties: false },
    { items: { type: 'string' } }, { enum: [{ visible: 'yes', hidden: 'private' }] },
    { allOf: [{ properties: { hidden: { 'x-secret': true } } }] },
    { anyOf: [{ properties: { hidden: { 'x-sensitivity': 'pii' } } }] },
    { oneOf: [{ type: 'object' }] }, { not: { type: 'string' } },
    { if: { type: 'object' }, then: { properties: { hidden: { 'x-secret': true } } } },
    { $ref: '#/definitions/private' }, { patternProperties: { '^hidden$': { 'x-secret': true } } },
  ])('does not treat a structural or combinator restriction as an annotation-only declaration: %j', restriction => {
    const value = { visible: 'yes', hidden: 'private' };
    const declared = { type: 'object', additionalProperties: { 'x-sensitivity': 'content', ...restriction } };
    expect(JSON.stringify(redact({ value }, declared).data)).not.toContain('private');
  });

  it('does not interpret annotation business values as subtree policy', () => {
    const declared: JSONSchema = {
      'x-sensitivity': 'content', default: { 'x-sensitivity': 'secret', $ref: '#/missing' },
      examples: [{ writeOnly: true }], description: 'Arbitrary JSON, classified as content',
    };
    expect(redact({ value: ['kept', null] }, declared)).toEqual({ data: { value: ['kept', null] }, redacted: [] });
  });

  it('honors explicit root policy while preserving independent child sensitivity defaults', () => {
    const root: JSONSchema = {
      type: 'object', properties: {
        content: { type: 'string' }, pii: { type: 'string', 'x-sensitivity': 'pii' },
        financial: { type: 'number', 'x-sensitivity': 'financial' },
      },
    };
    const value = { content: 'text', pii: 'private', financial: 2 };
    expect(redact(value, root, { includeContent: false, includePii: true }).data).toEqual({
      content: null, pii: 'private', financial: 2,
    });
    for (const flags of [{ 'x-sensitivity': 'content' }, { 'x-sensitivity': 'pii' }, { 'x-secret': true }, { writeOnly: true }]) {
      expect(redact(value, { ...root, ...flags }, { includeContent: false }).data).toBeNull();
    }
    expect(redact(value, { ...root, 'x-untrusted': true }, { includeUntrusted: false }).data).toBeNull();
    expect(redact('text', { type: 'string' }, { includeContent: false })).toEqual({ data: null, redacted: [''] });
    expect(redact([{ kept: 'yes' }], {
      type: 'array', 'x-sensitivity': 'pii', items: { type: 'object', properties: { kept: { type: 'string' } } },
    }).data).toBeNull();
  });

  it('uses only own declared properties and safely preserves explicit special JSON keys', () => {
    const raw = JSON.parse('{"__proto__":{"text":"kept","token":"private"},"constructor":"kept","toString":"kept"}');
    expect(redact(raw, { type: 'object', properties: {} }).data).toEqual({});
    const out = redact(raw, { type: 'object', additionalProperties: { 'x-sensitivity': 'content' } }).data as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(out['__proto__']).toEqual({ text: 'kept', token: null });
    expect(out['constructor']).toBe('kept');
  });
});

describe('canReadUnstructuredOutput', () => {
  const fixed: JSONSchema = {
    type: 'object', additionalProperties: false,
    properties: { text: { type: 'string' }, model: { type: 'string' } },
  };

  it('accepts fixed readable shapes, nullable scalar types and homogeneous arrays', () => {
    expect(canReadUnstructuredOutput(fixed)).toBe(true);
    expect(canReadUnstructuredOutput({ type: ['string', 'null'] })).toBe(true);
    expect(canReadUnstructuredOutput({ type: 'array', items: fixed })).toBe(true);
    expect(canReadUnstructuredOutput({ type: 'object', additionalProperties: false })).toBe(true);
    expect(canReadUnstructuredOutput({ type: 'string' }, { includeContent: false })).toBe(false);
    expect(canReadUnstructuredOutput({ type: 'array', items: { type: 'string' } }, { includeContent: false })).toBe(false);
  });

  it('requires every possible field to be readable, including optional nested fields', () => {
    const schema: JSONSchema = {
      type: 'object', additionalProperties: false,
      properties: {
        records: { type: 'array', items: {
          type: 'object', additionalProperties: false,
          properties: { email: { type: 'string', 'x-sensitivity': 'pii' }, balance: { type: 'number', 'x-sensitivity': 'financial' } },
        } },
      },
    };
    expect(canReadUnstructuredOutput(schema)).toBe(false);
    expect(canReadUnstructuredOutput(schema, { includePii: false })).toBe(false);
    expect(canReadUnstructuredOutput(schema, { includePii: true })).toBe(true);
    expect(canReadUnstructuredOutput(schema, { includePii: true, includeFinancial: false })).toBe(false);
    expect(canReadUnstructuredOutput({ ...schema, 'x-sensitivity': 'content' }, { includePii: true, includeContent: false })).toBe(false);
    const independent = { type: 'object', additionalProperties: false, properties: {
      email: { type: 'string', 'x-sensitivity': 'pii' }, balance: { type: 'number', 'x-sensitivity': 'financial' },
    } };
    expect(canReadUnstructuredOutput(independent, { includePii: true, includeContent: false })).toBe(true);
    expect(canReadUnstructuredOutput({ ...independent, 'x-sensitivity': 'content' }, { includePii: true, includeContent: false })).toBe(false);
  });

  it.each([{ 'x-secret': true }, { writeOnly: true }, { 'x-sensitivity': 'secret' }, { 'x-sensitivity': 'unknown' }])(
    'never allows secret or unknown policy at the root or a nested field: %j', flags => {
      const ctx = { includePii: true, includeFinancial: true, includeContent: true, includeUntrusted: true };
      expect(canReadUnstructuredOutput({ ...fixed, ...flags }, ctx)).toBe(false);
      expect(canReadUnstructuredOutput({ ...fixed, properties: { text: { type: 'string', ...flags } } }, ctx)).toBe(false);
    },
  );

  it('enforces secret names and untrusted policy at every declared depth', () => {
    for (const name of ['password', 'token', 'access_token', 'API-Key', 'authorization', 'cookie', 'set-cookie']) {
      expect(canReadUnstructuredOutput({ ...fixed, properties: { [name]: { type: 'string' } } }, { includePii: true })).toBe(false);
    }
    const untrusted = { ...fixed, properties: { text: { type: 'string', 'x-untrusted': true } } };
    expect(canReadUnstructuredOutput(untrusted)).toBe(true);
    expect(canReadUnstructuredOutput(untrusted, { includeUntrusted: false })).toBe(false);
    expect(canReadUnstructuredOutput({ ...fixed, 'x-untrusted': true }, { includeUntrusted: false })).toBe(false);
    expect(canReadUnstructuredOutput({ type: 'array', items: { type: 'string', 'x-sensitivity': 'pii' } })).toBe(false);
  });

  it('ignores schema-looking business values and unused definitions', () => {
    const business = { 'x-sensitivity': 'secret', writeOnly: true, $ref: '#/missing', properties: { token: { type: 'string' } } };
    const annotated: JSONSchema = {
      ...fixed, enum: [business], default: business, examples: [business],
      'x-business': business, definitions: { unused: business }, $defs: { unused: business },
      properties: { text: { type: 'string', default: business, examples: [business], enum: ['ok'] } },
    };
    expect(canReadUnstructuredOutput(annotated)).toBe(true);
  });

  it.each([
    {}, { 'x-sensitivity': 'content' }, { type: 'object' }, { type: 'object', additionalProperties: true },
    { type: 'object', additionalProperties: { type: 'string' } },
    { type: 'object', additionalProperties: { 'x-sensitivity': 'content' } },
    { type: 'array' }, { type: 'array', items: true }, { type: 'array', items: [{ type: 'string' }] },
    { type: 'invalid' }, { type: [] }, { type: ['string', 'invalid'] },
    { type: 'string', 'x-secret': 'true' }, { type: 'string', 'x-sensitivity': null },
    { type: 'object', additionalProperties: false, properties: { value: true } },
  ])('fails closed when an opaque copy has no proven closed shape: %j', schema => {
    expect(canReadUnstructuredOutput(schema, { includePii: true })).toBe(false);
  });

  it.each([
    { $ref: '#/definitions/value' }, { $dynamicRef: '#value' }, { $recursiveRef: '#' },
    { allOf: [{ 'x-sensitivity': 'pii' }] }, { anyOf: [{ 'x-secret': true }] }, { oneOf: [{ type: 'string' }] },
    { not: { 'x-sensitivity': 'pii' } }, { if: { type: 'string' }, then: { 'x-secret': true } },
    { patternProperties: { '^token$': { type: 'string' } } }, { propertyNames: { pattern: '^token$' } },
    { dependencies: { text: { 'x-secret': true } } }, { dependentSchemas: { text: { 'x-secret': true } } },
    { unevaluatedProperties: false },
  ])('fails closed for unresolved references or unsupported policy combinations: %j', restriction => {
    expect(canReadUnstructuredOutput({ ...fixed, ...restriction }, { includePii: true })).toBe(false);
    expect(canReadUnstructuredOutput({ ...fixed, properties: { text: { type: 'object', additionalProperties: false, ...restriction } } })).toBe(false);
  });

  it('fails closed for unsupported array applicators and cyclic schema graphs', () => {
    for (const restriction of [{ prefixItems: [{ type: 'string' }] }, { additionalItems: false }, { contains: { 'x-secret': true } }, { unevaluatedItems: false }]) {
      expect(canReadUnstructuredOutput({ type: 'array', items: { type: 'string' }, ...restriction })).toBe(false);
    }
    const cyclic: JSONSchema = { type: 'array' };
    cyclic['items'] = cyclic;
    expect(canReadUnstructuredOutput(cyclic)).toBe(false);
  });
});

describe('canReadMaterializedOutput', () => {
  const allowed = { includePii: true, includeFinancial: true, includeContent: true, includeUntrusted: true };
  const dictionary: JSONSchema = {
    type: 'object', 'x-sensitivity': 'content',
    additionalProperties: { 'x-sensitivity': 'pii' },
  };

  it('reads an explicitly classified whole arbitrary JSON value only with its current grant', () => {
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'content' })).toBe(true);
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'content' }, { includeContent: false })).toBe(false);
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'pii' })).toBe(false);
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'pii' }, { includePii: true, includeContent: false })).toBe(true);
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'financial' }, { includeFinancial: false })).toBe(false);
    expect(canReadUnstructuredOutput({ 'x-sensitivity': 'content' }, allowed)).toBe(false);
  });

  it('checks every declared property and dynamic value, including optional nested fields', () => {
    expect(canReadMaterializedOutput(dictionary)).toBe(false);
    expect(canReadMaterializedOutput(dictionary, allowed)).toBe(true);
    expect(canReadMaterializedOutput(dictionary, { ...allowed, includeContent: false })).toBe(false);
    expect(canReadUnstructuredOutput(dictionary, allowed)).toBe(false);
    const schema = {
      type: 'array', items: { type: 'object', additionalProperties: { type: 'string', 'x-sensitivity': 'financial' },
        properties: { email: { type: 'string', 'x-sensitivity': 'pii' } } },
    };
    expect(canReadMaterializedOutput(schema, allowed)).toBe(true);
    expect(canReadMaterializedOutput(schema, { ...allowed, includePii: false })).toBe(false);
    expect(canReadMaterializedOutput(schema, { ...allowed, includeFinancial: false })).toBe(false);
    expect(canReadMaterializedOutput({ type: 'object', additionalProperties: false,
      properties: { email: { type: 'string', 'x-sensitivity': 'pii' } } }, { includePii: true, includeContent: false })).toBe(true);
  });

  it('ignores schema-looking business objects in annotations and unused definitions', () => {
    const business = { 'x-sensitivity': 'secret', writeOnly: true, $ref: '#/missing', properties: { token: {} } };
    const annotations = { default: business, examples: [business], description: 'Arbitrary JSON' };
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'content', ...annotations })).toBe(true);
    expect(canReadMaterializedOutput({ type: 'object', additionalProperties: false,
      ...annotations, enum: [business], const: business, 'x-business': business,
      definitions: { unused: business }, $defs: { unused: business } })).toBe(true);
  });

  it.each([
    {}, { type: 'object' }, { type: 'object', additionalProperties: true },
    { type: 'object', additionalProperties: {} }, { type: 'object', additionalProperties: { type: 'object' } },
    { type: 'array' }, { type: 'array', items: true }, { type: 'array', items: [{ type: 'string' }] },
    { type: 'invalid' }, { type: [] }, { type: ['string', 'invalid'] },
    { 'x-sensitivity': 'content', 'x-secret': 'false' }, { 'x-sensitivity': 'content', writeOnly: 'false' },
    { 'x-sensitivity': 'content', 'x-untrusted': 'false' },
    { 'x-sensitivity': null }, { 'x-sensitivity': 'unknown' },
  ])('fails closed for undeclared shapes and invalid policies: %j', schema => {
    expect(canReadMaterializedOutput(schema, allowed)).toBe(false);
  });

  it.each([{ 'x-secret': true }, { writeOnly: true }, { 'x-sensitivity': 'secret' }])(
    'denies secrets even with all visibility enabled: %j', flags => {
      const schema = { 'x-sensitivity': 'content', ...flags };
      expect(canReadMaterializedOutput(schema, allowed)).toBe(false);
      expect(canReadMaterializedOutput({ type: 'object', additionalProperties: schema }, allowed)).toBe(false);
      expect(canReadMaterializedOutput({ type: 'array', items: schema }, allowed)).toBe(false);
    },
  );

  it('denies declared secret keys and untrusted classified values', () => {
    for (const name of ['password', 'token', 'access_token', 'API-Key', 'authorization', 'cookie', 'set-cookie'])
      expect(canReadMaterializedOutput({ type: 'object', additionalProperties: false,
        properties: { [name]: { 'x-sensitivity': 'content' } } }, allowed)).toBe(false);
    const schema = { 'x-sensitivity': 'content', 'x-untrusted': true };
    expect(canReadMaterializedOutput(schema, allowed)).toBe(true);
    expect(canReadMaterializedOutput(schema, { includeUntrusted: false })).toBe(false);
  });

  it.each([
    { $ref: '#/definitions/value' }, { $dynamicRef: '#value' }, { $recursiveRef: '#' },
    { allOf: [{ 'x-secret': true }] }, { anyOf: [{}] }, { oneOf: [{}] }, { not: {} },
    { if: {}, then: { 'x-secret': true } }, { contentSchema: {} },
    { patternProperties: { '^token$': { type: 'string' } } }, { propertyNames: { pattern: '^token$' } },
    { dependencies: { text: { 'x-secret': true } } }, { dependentSchemas: { text: { 'x-secret': true } } },
    { unevaluatedProperties: false },
  ])('denies unsupported references and policy combinations: %j', restriction => {
    expect(canReadMaterializedOutput({ ...dictionary, ...restriction }, allowed)).toBe(false);
    expect(canReadMaterializedOutput({ 'x-sensitivity': 'content', ...restriction }, allowed)).toBe(false);
  });

  it('denies unsupported array applicators and recursive dynamic schemas', () => {
    for (const restriction of [{ prefixItems: [{}] }, { additionalItems: false }, { contains: {} }, { unevaluatedItems: false }])
      expect(canReadMaterializedOutput({ type: 'array', items: { 'x-sensitivity': 'content' }, ...restriction })).toBe(false);
    const schema: JSONSchema = { type: 'object' };
    schema['additionalProperties'] = schema;
    expect(canReadMaterializedOutput(schema)).toBe(false);
  });

  it('uses runtime secret scrubbing for the actual keys of a classified dynamic value', () => {
    expect(canReadMaterializedOutput(dictionary, allowed)).toBe(true);
    const value = { entry: { text: 'visible', token: 'never copied', nested: [{ authorization: 'never copied', text: 'visible' }] } };
    expect(new SecretRedactor().redact(value)).toEqual({ entry: {
      text: 'visible', token: '[REDACTED]', nested: [{ authorization: '[REDACTED]', text: 'visible' }],
    } });
    expect(value.entry.token).toBe('never copied');
  });
});

describe('SecretRedactor', () => {
  it('scrubs registered values from nested results and errors without mutating raw data', () => {
    const redactor = new SecretRedactor();
    redactor.register('conn-1', ['fixture-sensitive-value']);
    const raw = { message: 'upstream echoed fixture-sensitive-value', nested: ['fixture-sensitive-value'] };
    expect(redactor.redact(raw)).toEqual({ message: 'upstream echoed [REDACTED]', nested: ['[REDACTED]'] });
    expect(raw.message).toContain('fixture-sensitive-value');
  });

  it('updates and unregisters secrets by connection', () => {
    const redactor = new SecretRedactor();
    redactor.register('conn-1', ['old-secret']);
    redactor.register('conn-1', ['new-secret']);
    expect(redactor.redact('old-secret new-secret')).toBe('old-secret [REDACTED]');
    redactor.unregister('conn-1');
    expect(redactor.redact('new-secret')).toBe('new-secret');
  });

  it('masks common token patterns and credential field names', () => {
    const redactor = new SecretRedactor();
    const out = redactor.redact({
      token: 'short-fixture',
      message: 'Authorization: Bearer fixture-token\nCookie: session=fixture-cookie',
      another: 'sk-fixture12345678',
      admin: `admin-${'a'.repeat(64)}`,
    });
    expect(out.token).toBe('[REDACTED]');
    expect(JSON.stringify(out)).not.toContain('fixture-token');
    expect(JSON.stringify(out)).not.toContain('fixture-cookie');
    expect(JSON.stringify(out)).not.toContain('sk-fixture');
    expect(out.admin).toBe('[REDACTED]');
  });
});

describe('per-record envelope encryption and AAD', () => {
  it('rejects a ciphertext moved to a different credential field, connection or namespace', () => {
    const vault = new Vault(TEST_KEY);
    const context = ['credential', 'connection-a', 'access_token'] as const;
    const blob = vault.encrypt('private credential', context);
    expect(blob.ciphertext.startsWith('og2:')).toBe(true);
    for (const moved of [
      ['credential', 'connection-b', 'access_token'],
      ['credential', 'connection-a', 'refresh_token'],
      ['task', 'connection-a', 'access_token'],
    ] as const) expect(() => vault.decrypt(blob, moved)).toThrow('wrong key, context, or corrupted');
    expect(vault.decrypt(blob, context)).toBe('private credential');
  });

  it('rejects v2 reads without an explicit record context and rejects invalid key encodings', () => {
    const vault = new Vault(TEST_KEY);
    const blob = vault.encrypt('secret', CONTEXT);
    expect(() => vault.decrypt(blob, undefined as unknown as typeof CONTEXT)).toThrow();
    expect(() => new Vault(`${TEST_KEY}invalid`)).toThrow('64 hexadecimal');
    expect(() => new Vault('z'.repeat(64))).toThrow('64 hexadecimal');
  });

  it('authenticates the wrapped key and payload independently', () => {
    const vault = new Vault(TEST_KEY);
    const blob = vault.encrypt('secret', CONTEXT);
    const envelope = JSON.parse(Buffer.from(blob.ciphertext.slice(4), 'base64url').toString('utf8'));
    const corrupted = { ...envelope, wrapped_key: { ...envelope.wrapped_key, auth_tag: Buffer.alloc(16).toString('base64') } };
    const tampered = { ...blob, ciphertext: 'og2:' + Buffer.from(JSON.stringify(corrupted)).toString('base64url') };
    expect(() => vault.decrypt(tampered, CONTEXT)).toThrow();
    expect(() => vault.decrypt({ ...blob, iv: Buffer.alloc(12).toString('base64') }, CONTEXT)).toThrow();
    expect(() => new Vault('b'.repeat(64)).decrypt(blob, CONTEXT)).toThrow();
  });

  it('supports empty text and Unicode without changing the bound context', () => {
    const vault = new Vault(TEST_KEY);
    for (const text of ['', '凭据与任务🔐']) expect(vault.decrypt(vault.encrypt(text, CONTEXT), CONTEXT)).toBe(text);
  });
});
