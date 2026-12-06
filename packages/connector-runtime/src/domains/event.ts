import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Persisted resource events; transient execution diagnostics use a separate contract. */
export const durableEventSchema = z.object({
  cursor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  resource_id: z.string(),
  operation_id: z.string().nullable(),
  type: z.string(),
  data: z.unknown(),
  at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict().superRefine((value, ctx) => {
  if (!Object.hasOwn(value, 'data'))
    ctx.addIssue({ code: 'custom', path: ['data'], message: 'Missing data' });
});
export const durableEventJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(durableEventSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.durable-event/v1',
  required: ['cursor', 'resource_id', 'operation_id', 'type', 'data', 'at'],
};
export type DurableEvent = z.infer<typeof durableEventSchema> & { data: unknown };
