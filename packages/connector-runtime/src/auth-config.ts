import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { assertJson } from './domains/json.js';

// Form declarations are JSON objects; preserve special own keys and nested metadata.
const fieldsSchema = z.custom<Record<string, Record<string, unknown>>>(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { assertJson(value); } catch { return false; }
  return Object.values(value).every(field => field !== null && typeof field === 'object' && !Array.isArray(field));
}, 'Expected a dictionary of JSON field objects').transform(value => structuredClone(value));

/** Compiled credential form; supported authentication and secret handling remain host checks. */
export const authConfigSchema = z.object({
  type: z.string().min(1),
  fields: fieldsSchema.optional(),
}).strict();

export type AuthConfig = z.infer<typeof authConfigSchema>;

export const authConfigJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(authConfigSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === fieldsSchema._def
      ? { type: 'object', additionalProperties: { type: 'object', additionalProperties: {} } } : ignoreOverride,
  }),
  $id: 'owngate.auth-config/v1',
};
