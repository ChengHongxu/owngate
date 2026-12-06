const schemaKeywords = new Set(['additionalProperties', 'additionalItems', 'contains', 'not', 'propertyNames', 'if', 'then', 'else']);
const mapKeywords = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependencies']);
const arrayKeywords = new Set(['allOf', 'anyOf', 'oneOf', 'items']);
const literalKeywords = new Set(['const', 'enum', 'default', 'required', 'maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum', 'multipleOf', 'maxLength', 'minLength', 'pattern', 'format', 'maxItems', 'minItems', 'uniqueItems', 'maxProperties', 'minProperties']);
const identifiers = new Set(['$id', '$anchor', '$dynamicAnchor']);
const references = new Set(['$ref', '$dynamicRef', '$recursiveRef']);
// json-schema-traverse uses `in` on its keyword tables, including inherited keys.
const inheritedKeywords = new Set(Object.getOwnPropertyNames(Object.prototype));

/** Prepare a schema for an isolated Ajv registry; clear user schemas before reusing it. */
export function schemaForValidation<T extends Record<string, unknown>>(schema: T): T {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const hasReferences = (value: unknown): boolean => object(value) && Object.entries(value).some(([key, child]) => {
    if (references.has(key)) return true;
    if (mapKeywords.has(key) && object(child)) return Object.values(child).some(hasReferences);
    if (arrayKeywords.has(key) && Array.isArray(child)) return child.some(hasReferences);
    if (schemaKeywords.has(key) || key === 'items') return hasReferences(child);
    return false;
  });
  // A local pointer can turn any annotation object into a schema. Preserve Ajv's
  // original resolution and errors rather than removing a potentially active scope.
  if (hasReferences(schema)) return schema;
  const visit = (value: unknown, location: 'schema' | 'data'): unknown => {
    if (!object(value)) return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => location === 'schema' || !identifiers.has(key)).map(([key, child]) => {
      if (literalKeywords.has(key)) return [key, child];
      if ((mapKeywords.has(key) || inheritedKeywords.has(key)) && object(child)) return [key, Object.fromEntries(Object.entries(child).map(([name, entry]) => [name, visit(entry, location === 'schema' && mapKeywords.has(key) ? 'schema' : 'data')]))];
      if ((arrayKeywords.has(key) || inheritedKeywords.has(key)) && Array.isArray(child)) return [key, child.map(entry => visit(entry, location === 'schema' && arrayKeywords.has(key) ? 'schema' : 'data'))];
      if (location === 'schema' && (schemaKeywords.has(key) || key === 'items')) return [key, visit(child, 'schema')];
      return [key, visit(child, 'data')];
    }));
  };
  return visit(schema, 'schema') as T;
}
