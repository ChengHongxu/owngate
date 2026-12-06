import type { FieldMeta, JSONSchema } from '@owngate/core';
import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';

const annotationTextSchema = z.string().refine(value => [...value].length <= 500, 'Must contain at most 500 characters');
const annotationSchema = z.object({ unit: z.string().optional(), reason: annotationTextSchema.optional() }).strict();
const fieldsSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform((value, context) => {
  const entries = Object.entries(value).map(([key, annotation]) => {
    const parsed = annotationSchema.safeParse(annotation);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [key, ...issue.path] });
      return [key, {}] as const;
    }
    return [key, parsed.data] as const;
  });
  return Object.fromEntries(entries);
});

/** Adapter-owned annotations only; output bindings and units require host checks. */
export const pluginResultSchema = z.object({
  pluginResult: z.literal('owngate.plugin-result/v1'),
  data: z.unknown(),
  fields: fieldsSchema.optional(),
  warnings: z.array(annotationTextSchema).max(20).optional(),
}).strict().superRefine((value, context) => {
  if (!Object.hasOwn(value, 'data')) context.addIssue({ code: 'custom', path: ['data'], message: 'Required' });
});
export const pluginResultJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginResultSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === annotationTextSchema._def ? { type: 'string', maxLength: 500 }
      : def === fieldsSchema._def ? { type: 'object', additionalProperties: zodToJsonSchema(annotationSchema, {
        target: 'jsonSchema7', $refStrategy: 'none',
        override: field => field === annotationTextSchema._def ? { type: 'string', maxLength: 500 } : ignoreOverride,
      }) } : ignoreOverride,
  }),
  $id: 'owngate.plugin-result/v1', required: ['pluginResult', 'data'],
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid plugin result metadata');
  return value as Record<string, unknown>;
}

/** Decode adapter annotations without accepting host-owned envelope or policy fields. */
export function decodePluginResult(value: unknown, schema: JSONSchema): {
  data: unknown;
  fields: Record<string, Pick<FieldMeta, 'unit' | 'reason'>>;
  warnings: string[];
} {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'pluginResult'))
    return { data: value, fields: {}, warnings: [] };
  const result = object(value);
  if (!Object.hasOwn(result, 'data') || !pluginResultSchema.safeParse(result).success)
    throw new Error('Invalid plugin result');
  const properties = object(schema['properties'] ?? {});
  const fields: Record<string, Pick<FieldMeta, 'unit' | 'reason'>> = Object.create(null);
  for (const [key, annotation] of Object.entries(object(result['fields'] === undefined ? {} : result['fields']))) {
    if (!Object.hasOwn(properties, key)) throw new Error('Undeclared plugin result field');
    const field = object(annotation), definition = object(properties[key]);
    if (field['unit'] !== undefined) {
      const allowed = definition['x-units'];
      if (typeof field['unit'] !== 'string' || !Array.isArray(allowed) || !allowed.includes(field['unit']))
        throw new Error('Undeclared plugin result unit');
    }
    fields[key] = { ...(field['unit'] !== undefined ? { unit: field['unit'] as string } : {}),
      ...(field['reason'] !== undefined ? { reason: field['reason'] as string } : {}) };
  }
  const warnings = (result['warnings'] ?? []) as string[];
  return { data: result['data'], fields, warnings };
}
