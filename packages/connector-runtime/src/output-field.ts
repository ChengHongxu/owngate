import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { assertJson } from './domains/json.js';

// Embedded schemas are JSON objects, not Zod records: retain every own key.
const embeddedSchema = z.custom<Record<string, unknown>>(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { assertJson(value); return true; } catch { return false; }
}, 'Expected a JSON schema object').transform(value => structuredClone(value));

/** Compiled field structure; transform names and schema semantics remain compiler checks. */
export const outputFieldSchema = z.object({
  from: z.string().min(1),
  type: z.string().optional(),
  schema: embeddedSchema.optional(),
  transform: z.string().min(1).optional(),
  unit: z.string().optional(),
  scope: z.string().optional(),
  sensitivity: z.enum(['pii', 'financial', 'content']).optional(),
}).strict();

export type OutputFieldDef = z.infer<typeof outputFieldSchema>;

export const outputFieldJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(outputFieldSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === embeddedSchema._def
      ? { type: 'object', additionalProperties: {} } : ignoreOverride,
  }),
  $id: 'owngate.output-field/v1',
};
