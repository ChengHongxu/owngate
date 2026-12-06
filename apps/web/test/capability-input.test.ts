import { describe, expect, it } from 'vitest'
import { initialCapabilityInput, parseCapabilityInput, usesInputFields } from '../src/lib/capability-input'

describe('schema-driven capability input', () => {
  it.each([null, false, 0, '', [null, { nested: [false, 0] }], { constructor: 'ordinary' }])(
    'preserves a whole JSON value and its declared default: %j', input => {
      const schema = { const: input }
      const value = initialCapabilityInput(schema)
      expect(parseCapabilityInput(schema, value)).toEqual(input)
      expect(parseCapabilityInput({}, { ...value, json: JSON.stringify(input) })).toEqual(input)
      expect(parseCapabilityInput({ default: input }, initialCapabilityInput({ default: input }))).toEqual(input)
    },
  )

  it.each([
    { type: ['object', 'null'], properties: { text: { type: 'string' } } },
    { type: 'object', properties: { text: { type: 'string' } }, allOf: [{ required: ['text'] }] },
    { type: 'object', properties: { text: { type: 'string' } }, const: { text: '' } },
    { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: { type: 'array' } },
    { type: 'object', properties: { text: { type: ['string', 'null'] } } },
    { type: 'object', properties: { text: { anyOf: [{ type: 'string' }, { type: 'null' }] } } },
    { type: 'object', properties: { text: { type: 'string', const: '' } } },
    { type: 'object', properties: { text: { type: 'object' } } },
    { type: 'object', properties: { text: { type: 'string' } }, default: { text: '' } },
  ])('does not discard values from a complex root schema: %j', schema => {
    const input = { text: '', other: [false, 0] }
    expect(usesInputFields(schema)).toBe(false)
    expect(parseCapabilityInput(schema, { fields: {}, json: JSON.stringify(input) })).toEqual(input)
  })

  it('initializes a root object default without dropping empty strings or nullable fields', () => {
    const schema = { type: 'object', additionalProperties: false,
      properties: { text: { type: 'string' }, parent: { type: ['string', 'null'] } },
      default: { text: '', parent: null } }
    expect(parseCapabilityInput(schema, initialCapabilityInput(schema))).toEqual({ text: '', parent: null })
  })

  it('keeps typed field validation for plain objects and no-input closed objects', () => {
    const schema = { type: 'object', additionalProperties: false, required: ['count'],
      properties: { count: { type: 'integer', minimum: 0 }, enabled: { type: 'boolean', default: false } } }
    expect(usesInputFields(schema)).toBe(true)
    const value = initialCapabilityInput(schema)
    expect(() => parseCapabilityInput(schema, value)).toThrow('请填写count')
    expect(parseCapabilityInput(schema, { ...value, fields: { ...value.fields, count: '0' } })).toEqual({ count: 0, enabled: false })
    const empty = { type: 'object', additionalProperties: false }
    expect(usesInputFields(empty)).toBe(true)
    expect(parseCapabilityInput(empty, initialCapabilityInput(empty))).toEqual({})
  })

  it.each(['', '{', 'unquoted', '1e999', '{"nested":[1e999]}'])('rejects input that cannot be sent as the same JSON value: %j', json => {
    expect(() => parseCapabilityInput({}, { fields: {}, json })).toThrow('有效的 JSON')
  })
})
