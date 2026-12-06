import { initialFields, inputFields, parseFields } from './schema-fields'

export interface CapabilityInputValue {
  fields: Record<string, string>
  json: string
}

/** Complex schemas use a whole JSON value so field forms cannot discard input. */
export function usesInputFields(schema: Record<string, unknown>): boolean {
  const fields = inputFields(schema)
  return schema['type'] === 'object' && (fields.length > 0 || schema['additionalProperties'] === false)
    && !['$ref', 'allOf', 'anyOf', 'oneOf', 'if', 'not', 'enum', 'const', 'default', 'patternProperties'].some(key => Object.hasOwn(schema, key))
    && (schema['additionalProperties'] === undefined || schema['additionalProperties'] === false)
    && fields.every(({ schema: field }) => typeof field.type === 'string'
      && ['string', 'number', 'integer', 'boolean'].includes(field.type)
      && !['$ref', 'allOf', 'anyOf', 'oneOf', 'if', 'not', 'const'].some(key => Object.hasOwn(field, key)))
}

export function initialCapabilityInput(schema: Record<string, unknown>): CapabilityInputValue {
  let value: unknown = {}
  if (Object.hasOwn(schema, 'default')) value = schema['default']
  else if (Object.hasOwn(schema, 'const')) value = schema['const']
  else if (Array.isArray(schema['enum']) && schema['enum'].length) value = schema['enum'][0]
  else {
    switch (schema['type']) {
      case 'null': value = null; break
      case 'string': value = ''; break
      case 'boolean': value = false; break
      case 'integer': case 'number': value = schema['minimum'] ?? 0; break
      case 'array': value = []; break
    }
  }
  return { fields: initialFields(inputFields(schema)), json: JSON.stringify(value, null, 2) ?? '{}' }
}

export function parseJsonInput(text: string): unknown {
  try {
    return JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite number')
      return value
    }) as unknown
  } catch {
    throw new Error('请输入有效的 JSON，数字必须为有限值；字符串需要双引号。')
  }
}

export function parseCapabilityInput(schema: Record<string, unknown>, value: CapabilityInputValue): unknown {
  return usesInputFields(schema) ? parseFields(inputFields(schema), value.fields) : parseJsonInput(value.json)
}
