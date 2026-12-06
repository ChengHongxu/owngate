import type { JSONSchema, PresentationField, ResultPresentation } from '@owngate/core';

const TYPES = new Set(['auto', 'stats', 'table', 'list', 'feed', 'json']);
const FORMATS = new Set(['text', 'number', 'datetime', 'link', 'badge']);
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_VIEWS = new Set(['table', 'list', 'feed']);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function object(value: unknown, context: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`${context}: expected an object`);
  return value;
}

function keys(value: Record<string, unknown>, allowed: string[], context: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${context}: unsupported property`);
}

function pathParts(value: unknown, context: string): string[] {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error(`${context}: path needs 1–128 characters`);
  if (value === '$') return [];
  const parts = value.replace(/^\$\./, '').split('.');
  if (parts.length > 8 || parts.some(part => !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(part) || BAD_KEYS.has(part))) {
    throw new Error(`${context}: only static property paths are supported`);
  }
  return parts;
}

/** Mark nodes inside nested resources so document-local resolution cannot misbind them. */
function nestedResourceNodes(document: JSONSchema): WeakSet<object> {
  const scoped = new WeakSet<object>();
  const visited = new WeakSet<object>();
  function visit(value: unknown, nested: boolean): void {
    if (value === null || typeof value !== 'object') return;
    const inResource = nested || (value !== document && Object.hasOwn(value, '$id'));
    if (inResource ? scoped.has(value) : visited.has(value)) return;
    if (!inResource) visited.add(value);
    if (inResource) scoped.add(value);
    if (!isObject(value)) return;
    for (const keyword of ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas']) {
      const map = value[keyword];
      if (isObject(map)) for (const child of Object.values(map)) visit(child, inResource);
    }
    const dependencies = value['dependencies'];
    if (isObject(dependencies)) for (const child of Object.values(dependencies)) {
      if (!Array.isArray(child)) visit(child, inResource);
    }
    for (const keyword of ['items', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'unevaluatedProperties', 'unevaluatedItems']) {
      const child = value[keyword];
      if (Array.isArray(child)) for (const item of child) visit(item, inResource);
      else visit(child, inResource);
    }
    for (const keyword of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
      const children = value[keyword];
      if (Array.isArray(children)) for (const child of children) visit(child, inResource);
    }
  }
  visit(document, false);
  return scoped;
}

/** Resolve document-local JSON pointers; nested resource scopes are unsupported. */
function resolveSchema(schema: JSONSchema, document: JSONSchema, context: string, scoped: WeakSet<object>): JSONSchema {
  let current = schema;
  if (scoped.has(current)) throw new Error(`${context}: nested $id schema scopes are unsupported`);
  const seen = new Set<JSONSchema>();
  while (Object.hasOwn(current, '$ref')) {
    if (seen.has(current) || seen.size >= 64) throw new Error(`${context}: cyclic or excessive schema references`);
    seen.add(current);
    const ref = current['$ref'];
    if (typeof ref !== 'string' || (ref !== '#' && !ref.startsWith('#/'))) throw new Error(`${context}: only root-local schema references are supported`);
    let target: unknown = document;
    let pointer: string;
    try { pointer = decodeURIComponent(ref.slice(1)); }
    catch { throw new Error(`${context}: invalid schema reference`); }
    for (const token of pointer === '' ? [] : pointer.slice(1).split('/')) {
      if (/~(?:[^01]|$)/.test(token)) throw new Error(`${context}: invalid schema reference`);
      const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
      if (Array.isArray(target)) {
        if (!/^(0|[1-9][0-9]*)$/.test(key) || !Object.hasOwn(target, key)) throw new Error(`${context}: unresolved schema reference`);
        target = target[Number(key)];
      } else {
        if (!isObject(target) || !Object.hasOwn(target, key)) throw new Error(`${context}: unresolved schema reference`);
        target = target[key];
      }
    }
    if (!isObject(target)) throw new Error(`${context}: reference must resolve to an object schema`);
    current = target;
    if (scoped.has(current)) throw new Error(`${context}: nested $id schema scopes are unsupported`);
  }
  return current;
}

function atSchema(root: JSONSchema, path: unknown, context: string, document: JSONSchema, scoped: WeakSet<object>): JSONSchema {
  let current = resolveSchema(root, document, context, scoped);
  for (const part of pathParts(path, context)) {
    const properties = current['properties'];
    if (!isObject(properties) || !Object.hasOwn(properties, part) || !isObject(properties[part])) {
      throw new Error(`${context}: path must reference a declared output field`);
    }
    current = resolveSchema(properties[part], document, context, scoped);
  }
  return current;
}

function schemaTypes(schema: JSONSchema): unknown[] {
  const value = schema['type'];
  const types = Array.isArray(value) ? value.filter(type => type !== 'null') : [value];
  return types.length ? types : [undefined];
}

function fields(value: unknown, root: JSONSchema, context: string, document: JSONSchema, scoped: WeakSet<object>): PresentationField[] {
  if (!Array.isArray(value) || !value.length || value.length > 12) throw new Error(`${context}: needs 1–12 fields`);
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const name = `${context}[${index}]`, field = object(raw, name);
    keys(field, ['path', 'label', 'format', 'prominent'], name);
    const schema = atSchema(root, field['path'], name, document, scoped);
    const path = field['path'] as string;
    const canonical = pathParts(path, name).join('.');
    if (seen.has(canonical)) throw new Error(`${name}: duplicate field binding`);
    seen.add(canonical);
    if (field['label'] !== undefined && (typeof field['label'] !== 'string' || !field['label'].trim() || field['label'].length > 80 || /[\r\n\0]/.test(field['label']))) throw new Error(`${name}: label needs 1–80 characters`);
    const format = field['format'];
    if (format !== undefined && (typeof format !== 'string' || !FORMATS.has(format))) throw new Error(`${name}: unsupported format`);
    if (field['prominent'] !== undefined && typeof field['prominent'] !== 'boolean') throw new Error(`${name}: prominent must be boolean`);
    const types = schemaTypes(schema);
    if (format === 'number' && !types.every(type => type === 'number' || type === 'integer')) throw new Error(`${name}: number format requires a numeric output`);
    if (format === 'link' && !types.every(type => type === 'string')) throw new Error(`${name}: link format requires a string output`);
    if (format === 'datetime' && !types.every(type => ['string', 'number', 'integer'].includes(String(type)))) throw new Error(`${name}: datetime format requires a string or numeric output`);
    return { path, ...(typeof field['label'] === 'string' ? { label: field['label'] } : {}),
      ...(typeof format === 'string' ? { format: format as NonNullable<PresentationField['format']> } : {}),
      ...(typeof field['prominent'] === 'boolean' ? { prominent: field['prominent'] } : {}) };
  });
}

/** Validate display metadata once at compilation. Bindings are resolved only
 * against the declared result schema, never against upstream responses. */
export function compilePresentation(value: unknown, output: JSONSchema, context = 'presentation'): ResultPresentation | undefined {
  if (value === undefined) return undefined;
  const input = object(value, context);
  keys(input, ['type', 'items', 'fields', 'columns', 'max_rows'], context);
  if (typeof input['type'] !== 'string' || !TYPES.has(input['type'])) throw new Error(`${context}: unsupported type`);
  const type = input['type'] as ResultPresentation['type'];
  const maxRows = input['max_rows'];
  if (maxRows !== undefined && (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 20)) throw new Error(`${context}: max_rows must be an integer from 1 to 20`);
  const scoped = nestedResourceNodes(output);
  let itemSchema: JSONSchema | undefined;
  if (ARRAY_VIEWS.has(type)) {
    const array = atSchema(output, input['items'], `${context}.items`, output, scoped);
    if (!schemaTypes(array).includes('array') || !isObject(array['items'])) throw new Error(`${context}.items: binding must be an array with a declared item schema`);
    itemSchema = resolveSchema(array['items'], output, `${context}.items`, scoped);
  } else if (input['items'] !== undefined) throw new Error(`${context}: items is only supported by table, list and feed`);
  if (input['fields'] !== undefined && type !== 'stats' && type !== 'list') throw new Error(`${context}: fields is only supported by stats and list`);
  if (input['columns'] !== undefined && type !== 'table') throw new Error(`${context}: columns is only supported by table`);
  const boundFields = input['fields'] === undefined ? undefined : fields(input['fields'], type === 'list' ? itemSchema! : output, `${context}.fields`, output, scoped);
  const boundColumns = input['columns'] === undefined ? undefined : fields(input['columns'], itemSchema!, `${context}.columns`, output, scoped);
  return { type, ...(ARRAY_VIEWS.has(type) ? { items: input['items'] as string } : {}),
    ...(boundFields ? { fields: boundFields } : {}), ...(boundColumns ? { columns: boundColumns } : {}),
    ...(maxRows !== undefined ? { max_rows: maxRows as number } : {}) };
}
