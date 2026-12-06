import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { capabilitySubscribableSchema } from '@owngate/core';
import { outputFieldSchema, outputFieldJsonSchema } from './output-field.js';
import { requestDefinitionSchema, requestDefinitionJsonSchema } from './request-definition.js';
import { assertJson } from './domains/json.js';

// Zod records omit __proto__; output names must preserve every own dictionary key.
const outputSchema = z.custom<Record<string, unknown>>(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { assertJson(value); return true; } catch { return false; }
}, 'Expected a static JSON output dictionary').transform((value, context) => Object.fromEntries(Object.entries(value).map(([key, field]) => {
  const parsed = outputFieldSchema.safeParse(field);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [key, ...issue.path] });
    return [key, {} as z.infer<typeof outputFieldSchema>];
  }
  return [key, parsed.data];
})));
const conditionSchema = z.string().refine(value => value.trim().length > 0, 'Expected a non-blank expression');

/** Compiled declarations only; expression semantics and execution authority remain host checks. */
export const compiledCapabilityDefinitionSchema = z.object({
  subscribable: capabilitySubscribableSchema.optional(),
  request: requestDefinitionSchema,
  output: outputSchema.optional(),
  success_when: conditionSchema.optional(),
  auth_failed_when: conditionSchema.optional(),
  data_time: z.object({ now: z.literal(true) }).strict().optional(),
}).strict();

export type CompiledCapabilityDefinition = z.infer<typeof compiledCapabilityDefinitionSchema>;

export const compiledCapabilityDefinitionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(compiledCapabilityDefinitionSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === outputSchema._def ? {
      type: 'object', additionalProperties: Object.fromEntries(
        Object.entries(outputFieldJsonSchema).filter(([key]) => key !== '$id' && key !== '$schema'),
      ),
    } : def === requestDefinitionSchema._def ? Object.fromEntries(
      Object.entries(requestDefinitionJsonSchema).filter(([key]) => key !== '$id' && key !== '$schema'),
    ) : def === conditionSchema._def ? { type: 'string', pattern: '\\S' } : ignoreOverride,
  }),
  $id: 'owngate.compiled-capability-definition/v1',
};
