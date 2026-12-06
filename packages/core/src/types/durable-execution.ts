import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';

// Embedded schemas retain all own keywords, including dictionary keys such as __proto__.
const embeddedSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform(value => Object.fromEntries(Object.entries(value)));
const schemaOverride = (def: unknown) => def === embeddedSchema._def
  ? { type: 'object' as const, additionalProperties: {} } : ignoreOverride;

/** Each declaration describes the actual whole channel, independently of operation output. */
export const materializedOutputPolicySchema = z.object({
  items: embeddedSchema.optional(),
  cursor: embeddedSchema.optional(),
  remote: embeddedSchema.optional(),
  mapping: embeddedSchema.optional(),
}).strict();
export type MaterializedChannel = keyof z.infer<typeof materializedOutputPolicySchema>;
export const materializedOutputPolicyJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(materializedOutputPolicySchema, {
    target: 'jsonSchema7', $refStrategy: 'none', override: schemaOverride,
  }),
  $id: 'owngate.materialized-output-policy/v1',
};

/** Shared policy for registered operations and their public capability projection. */
export const durableExecutionPolicySchema = z.object({
  domain: z.enum(['query', 'sync']),
  interaction: z.enum(['request', 'stream', 'receive']),
  effect: z.enum(['read', 'remote_mutation']),
  idempotency: z.enum(['none', 'native', 'reconcile']),
  cancel: z.enum(['local', 'remote']),
  concurrency: z.enum(['resource', 'connection']),
  runtime: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  cache: z.object({ ttl_ms: z.number().int().min(0).max(86400000), coalesce: z.boolean() }).strict().nullable().default(null),
  retry: z.object({
    max_attempts: z.number().int().min(1).max(5),
    delay_ms: z.number().int().min(100).max(86400000),
  }).strict(),
  features: z.array(z.enum(['revision', 'backfill', 'push'])).default([]),
  materialized: materializedOutputPolicySchema.optional(),
}).strict();

export function validateDurableExecutionPolicy(
  value: Pick<z.infer<typeof durableExecutionPolicySchema>, 'effect' | 'cache' | 'retry'>,
  context: z.RefinementCtx,
): void {
  if (value.effect !== 'read' && value.cache)
    context.addIssue({ code: 'custom', message: 'Mutations cannot be cached or coalesced' });
  if (value.effect !== 'read' && value.retry.max_attempts !== 1)
    context.addIssue({ code: 'custom', message: 'Mutations cannot be automatically resent' });
}

export const durableExecutionSchema = durableExecutionPolicySchema.extend({ mode: z.literal('durable') })
  .superRefine(validateDurableExecutionPolicy);
export type DurableExecution = z.infer<typeof durableExecutionSchema>;

/** Public wire contract; JSON Schema cannot infer Zod's custom refinement. */
export const durableExecutionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(durableExecutionPolicySchema.extend({ mode: z.literal('durable') }), {
    target: 'jsonSchema7', $refStrategy: 'none', override: schemaOverride,
  }),
  $id: 'owngate.durable-execution/v1',
  allOf: [{
    if: { properties: { effect: { const: 'remote_mutation' } }, required: ['effect'] },
    then: { properties: { cache: { type: 'null' }, retry: { type: 'object', properties: { max_attempts: { const: 1 } } } } },
  }],
};
