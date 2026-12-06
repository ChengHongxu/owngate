import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { schemaForValidation } from '../src/schema.js';

it('isolates annotation identifiers while preserving literal validation data and the source', () => {
  const literal = { $id: 'urn:literal', $anchor: 'literal', $dynamicAnchor: 'literal' };
  const field = { type: 'string', minLength: 2, 'x-metadata': { ...literal, properties: { nested: literal }, allOf: [literal], default: literal } };
  const schema = { type: 'object', properties: { a: field, b: field, literal: { const: literal } }, required: ['a', 'b', 'literal'] };
  const before = structuredClone(schema);
  const validate = new Ajv({ strict: false }).compile(schemaForValidation(schema));
  expect(validate({ a: 'ab', b: 'cd', literal })).toBe(true);
  expect(validate({ a: 'a', b: 'cd', literal })).toBe(false);
  expect(validate({ a: 'ab', b: 'cd', literal: {} })).toBe(false);
  expect(schema).toEqual(before);
});

it('ignores literal reference data and dictionary names when isolating annotations', () => {
  const literal = { $ref: 'literal', $dynamicRef: 'literal', $recursiveRef: 'literal' };
  const field = { type: 'string', 'x-metadata': { $id: 'urn:fixture:duplicate' } };
  for (const constraint of [{ const: literal }, { enum: [literal] }, { default: literal }]) {
    const schema = { type: 'object', properties: {
      a: field, b: field, literal: constraint, $ref: { type: 'string' },
    } };
    const before = structuredClone(schema);
    const validate = new Ajv({ strict: false }).compile(schemaForValidation(schema));
    expect(validate({ a: 'a', b: 'b', literal, $ref: 'value' })).toBe(true);
    expect(validate({ a: 42 })).toBe(false);
    expect(schema).toEqual(before);
  }
});

it('ignores reference-shaped data in unknown annotations', () => {
  for (const reference of ['$ref', '$dynamicRef', '$recursiveRef']) {
    const metadata = { $id: 'https://fixture.invalid/metadata', [reference]: 'literal' };
    const field = { type: 'string', 'x-metadata': metadata };
    const schema = { type: 'object', properties: { a: field, b: field } };
    const before = structuredClone(schema);
    const validate = new Ajv({ strict: false }).compile(schemaForValidation(schema));
    expect(validate({ a: 'value', b: 'other' })).toBe(true);
    expect(validate({ a: 42 })).toBe(false);
    expect(schema).toEqual(before);
  }
});

it('preserves references into annotation scopes and anchors', () => {
  const schema = { $id: 'https://fixture.invalid/root',
    definitions: { scoped: { $id: 'scope/value', type: 'string' }, unscoped: { $id: 'value', type: 'number' } },
    'x-schema': { $id: 'scope/', $ref: 'value' }, $ref: '#/x-schema' };
  expect(schemaForValidation(schema)).toBe(schema);
  const validate = new Ajv({ strict: false }).compile(schemaForValidation(schema));
  expect(validate('value')).toBe(true);
  expect(validate(42)).toBe(false);
  const anchored = { 'x-schema': { $anchor: 'target', type: 'string' }, $ref: '#target' };
  const anchor = new Ajv({ strict: false }).compile(schemaForValidation(anchored));
  expect(anchor('value')).toBe(true);
  expect(anchor(42)).toBe(false);
});

it('isolates identifiers in unknown and prototype-named annotation containers', () => {
  for (const metadata of [
    { dependentSchemas: { $id: 'urn:fixture:duplicate' } },
    { constructor: [{ $anchor: 'invalid anchor' }] },
    { constructor: { const: { $anchor: 'invalid anchor' } } },
  ]) {
    const field = { type: 'string', 'x-metadata': metadata };
    const schema = { type: 'object', properties: { a: field, b: field } };
    const validate = new Ajv({ strict: false }).compile(schemaForValidation(schema));
    expect(validate({ a: 'value', b: 'other' })).toBe(true);
    expect(validate({ a: 42 })).toBe(false);
  }
});

it('preserves real schema scopes, local references and special property names', () => {
  const schema = { $id: 'https://fixture.invalid/root', type: 'object',
    definitions: { value: { $id: 'value', type: 'string', minLength: 2 } },
    properties: Object.fromEntries([['__proto__', { $ref: 'value' }], ['other', { $ref: '#/definitions/value' }]]),
    required: ['__proto__', 'other'] };
  const prepared = schemaForValidation(schema);
  expect(prepared).toEqual(schema);
  expect(Object.hasOwn(prepared.properties, '__proto__')).toBe(true);
  const validate = new Ajv({ strict: false }).compile(prepared);
  expect(validate(JSON.parse('{"__proto__":"ab","other":"cd"}'))).toBe(true);
  expect(validate(JSON.parse('{"__proto__":"ab","other":"c"}'))).toBe(false);
});
