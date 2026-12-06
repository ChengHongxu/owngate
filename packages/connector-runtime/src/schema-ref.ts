import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { assertJson } from './domains/json.js';

const prefix = '#/components/schemas/';
const namePattern = /^[A-Za-z0-9_.-]{1,128}$/;
const sharedSchemasSchema = z.custom<Record<string, Record<string, unknown>>>(value =>
  object(value) && Object.entries(value).every(([name, schema]) => namePattern.test(name) && object(schema)),
).transform(value => Object.fromEntries(Object.entries(value)));
export const schemaComponentsSchema = z.object({ schemas: sharedSchemasSchema }).strict();
export type SchemaComponents = z.infer<typeof schemaComponentsSchema>;
export const schemaComponentsJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(schemaComponentsSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === sharedSchemasSchema._def ? {
      type: 'object', propertyNames: { pattern: namePattern.source }, additionalProperties: { type: 'object' },
    } : ignoreOverride,
  }),
  $id: 'owngate.schema-components/v1',
};
export const schemaRefSchema = z.object({
  $ref: z.string().regex(/^#\/components\/schemas\/[A-Za-z0-9_.-]{1,128}$/),
}).strict();
export type SchemaRef = z.infer<typeof schemaRefSchema>;
export const schemaRefJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(schemaRefSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.schema-ref/v1',
};
export const SCHEMA_REF_LIMITS = Object.freeze({ depth: 24, nodes: 10000, bytes: 128 * 1024 });

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export type SchemaLocation = 'schema' | 'map' | 'array' | 'dependencies' | 'data';
/** Draft-07 schema positions, excluding annotations and business data. */
export function schemaChildLocation(key: string, value: unknown): SchemaLocation {
  if (['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas'].includes(key)) return 'map';
  if (['additionalProperties', 'additionalItems', 'contains', 'not', 'propertyNames', 'if', 'then', 'else'].includes(key)) return 'schema';
  if (['allOf', 'anyOf', 'oneOf'].includes(key)) return 'array';
  if (key === 'items') return Array.isArray(value) ? 'array' : 'schema';
  return key === 'dependencies' ? 'dependencies' : 'data';
}

/** Native manifests declare only schemas here; OpenAPI components are parsed separately. */
export function readSchemaComponents(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  const parsed = schemaComponentsSchema.safeParse(value);
  if (!parsed.success) throw new Error('schema 引用的 components 仅支持 schemas 对象；名称需要 1–128 个字母、数字、点、下划线或短横线，定义必须为对象');
  return parsed.data.schemas;
}

/** Expands explicit manifest-local dependencies; no I/O or process-global schema registry. */
export function resolveSchemaRefs(schema: Record<string, unknown>, schemas: Readonly<Record<string, unknown>> = {}, consumeBytes?: (bytes: number) => void): Record<string, unknown> {
  assertJson(schema);
  assertJson(schemas);
  let nodes = 0, bytes = 0;
  const take = (size: number) => {
    consumeBytes?.(size);
    bytes += size;
    if (bytes > SCHEMA_REF_LIMITS.bytes) throw new Error('schema 引用展开超过 128 KiB');
  };
  const stringSize = (value: string) => {
    // Check the lower bound before allocating the escaped JSON spelling.
    if (Buffer.byteLength(value, 'utf8') > SCHEMA_REF_LIMITS.bytes - bytes)
      throw new Error('schema 引用展开超过 128 KiB');
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  };
  const keySize = (key: string, index: number) => take((index ? 1 : 0) + stringSize(key) + 1);
  const visit = (value: unknown, depth: number, stack: ReadonlySet<string>, shared: boolean, location: SchemaLocation): unknown => {
    if (++nodes > SCHEMA_REF_LIMITS.nodes || depth > SCHEMA_REF_LIMITS.depth)
      throw new Error('schema 引用展开超过结构限制');
    if (location === 'schema') {
      if (typeof value !== 'boolean' && !object(value)) throw new Error('schema 引用位置必须是 schema 对象或布尔值');
      if (object(value)) {
        if (shared && Object.hasOwn(value, '$id')) throw new Error('共享 schema 引用不支持 $id 作用域');
        if (Object.hasOwn(value, '$ref')) {
          const ref = value['$ref'];
          if (typeof ref === 'string' && ref.startsWith(prefix)) {
            const parsed = schemaRefSchema.safeParse(value);
            if (!parsed.success) throw new Error('schema 引用必须仅包含合法的本地 $ref');
            const name = parsed.data.$ref.slice(prefix.length);
            if (!Object.hasOwn(schemas, name)) throw new Error('schema 引用不存在: ' + name);
            if (stack.has(name)) throw new Error('schema 引用存在循环: ' + name);
            if (!object(schemas[name])) throw new Error('共享 schema 引用目标必须为对象');
            return visit(schemas[name], depth + 1, new Set([...stack, name]), true, 'schema');
          }
          if (shared) throw new Error('共享 schema 引用仅支持 #/components/schemas/名称');
        }
      }
    }
    if (Array.isArray(value)) {
      if (location !== 'array' && location !== 'data') throw new Error('schema 引用位置必须为对象');
      take(2);
      return value.map((child, index) => {
        if (index) take(1);
        return visit(child, depth + 1, stack, shared, location === 'array' ? 'schema' : 'data');
      });
    }
    if (object(value)) {
      if (location === 'array') throw new Error('schema 引用位置必须为数组');
      take(2);
      return Object.fromEntries(Object.entries(value).map(([key, child], index) => {
        keySize(key, index);
        const next = location === 'schema' ? schemaChildLocation(key, child)
          : location === 'map' ? 'schema'
          : location === 'dependencies' && !Array.isArray(child) ? 'schema' : 'data';
        return [key, visit(child, depth + 1, stack, shared, next)];
      }));
    }
    if (location !== 'schema' && location !== 'data') throw new Error('schema 引用位置必须为对象或数组');
    take(typeof value === 'string' ? stringSize(value) : Buffer.byteLength(JSON.stringify(value), 'utf8'));
    return value;
  };
  return visit(schema, 0, new Set(), false, 'schema') as Record<string, unknown>;
}
