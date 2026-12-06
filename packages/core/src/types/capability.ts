import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { durableExecutionJsonSchema, durableExecutionSchema } from './durable-execution.js';
import { runtimeIdSchema } from './runtime.js';

const fieldSchema = z.object({
  path: z.string(), label: z.string().optional(),
  format: z.enum(['text', 'number', 'datetime', 'link', 'badge']).optional(),
  prominent: z.boolean().optional(),
}).strict();
export const presentationSchema = z.object({
  type: z.enum(['auto', 'stats', 'table', 'list', 'feed', 'json']),
  items: z.string().optional(), fields: z.array(fieldSchema).optional(),
  columns: z.array(fieldSchema).optional(), max_rows: z.number().int().min(1).max(20).optional(),
}).strict();

// Preserve exact optional properties in public types while deriving their structure from Zod.
type ExactOptional<T> = T extends Array<infer Item> ? Array<ExactOptional<Item>>
  : T extends object ? { [Key in keyof T]: ExactOptional<Exclude<T[Key], undefined>> } : T;

// Preserve embedded schema keywords, including own __proto__ entries, in a fresh dictionary.
const embeddedSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform(value => Object.fromEntries(Object.entries(value)));

export const approvalPolicySchema = z.enum(['never', 'always', 'policy']);

/** Capability-level subscription declaration: any read query declaring this can feed RSS/Atom aggregation. */
export const capabilitySubscribableSchema = z.object({
  format: z.literal('feed-item/v1'),
  min_interval_seconds: z.number().int().min(10).max(86_400).optional(),
}).strict();
export type CapabilitySubscribable = ExactOptional<z.infer<typeof capabilitySubscribableSchema>>;

/** Compiled public capability; bindings and executable handlers require compiler checks. */
export const capabilitySchema = z.object({
  execution: durableExecutionSchema.optional(),
  id: z.string().min(1), kind: z.enum(['query', 'action']),
  title: z.string().min(1), description: z.string(),
  effect: z.enum(['read', 'write', 'destructive', 'external_send', 'financial']),
  approval: approvalPolicySchema,
  input: embeddedSchema, output: embeddedSchema,
  presentation: presentationSchema.optional(),
  subscribable: capabilitySubscribableSchema.optional(),
  cache: z.object({ ttl: z.number().finite().positive() }).strict().nullable(),
  long_running: z.boolean(), cancel: z.enum(['none', 'local_only', 'remote']),
  idempotency: z.enum(['native', 'verify', 'none']), verify: z.string().nullable(),
  transport: runtimeIdSchema,
  support: z.object({
    status: z.enum(['supported', 'partial', 'unverified', 'unavailable', 'needs_auth', 'needs_plan', 'needs_adapter', 'unsupported', 'disabled']),
    reason: z.string().optional(), probed_at: z.string().optional(),
  }).strict(),
}).strict().superRefine((value, context) => {
  if ((value.kind !== 'query' || value.effect !== 'read') && value.cache !== null)
    context.addIssue({ code: 'custom', path: ['cache'], message: 'Only read queries may be cached' });
  if (value.subscribable && (value.kind !== 'query' || value.effect !== 'read'))
    context.addIssue({ code: 'custom', path: ['subscribable'], message: 'Only read queries may be subscribable' });
  if (value.execution) {
    const read = value.execution.effect === 'read';
    if (value.kind !== (read ? 'query' : 'action'))
      context.addIssue({ code: 'custom', path: ['kind'], message: 'Capability kind must match durable execution effect' });
    if ((value.effect === 'read') !== read)
      context.addIssue({ code: 'custom', path: ['effect'], message: 'Capability effect must match durable execution effect' });
  }
}).transform(value => value as ExactOptional<typeof value>);
export type Capability = z.infer<typeof capabilitySchema>;

export const capabilityJsonSchema: Record<string, unknown> = (() => {
  const schema = zodToJsonSchema(capabilitySchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === embeddedSchema._def ? { type: 'object', additionalProperties: {} } : ignoreOverride,
  });
  const { $id: _id, $schema: _dialect, ...execution } = durableExecutionJsonSchema;
  return {
    ...schema, $id: 'owngate.capability/v1',
    properties: { ...('properties' in schema ? schema.properties : {}), execution },
    allOf: [{
      if: { required: ['execution'], properties: { execution: {
        type: 'object', properties: { effect: { const: 'read' } }, required: ['effect'],
      } } },
      then: { properties: { kind: { const: 'query' }, effect: { const: 'read' } } },
    }, {
      if: { required: ['execution'], properties: { execution: {
        type: 'object', properties: { effect: { const: 'remote_mutation' } }, required: ['effect'],
      } } },
      then: { properties: { kind: { const: 'action' }, effect: { enum: ['write', 'destructive', 'external_send', 'financial'] } } },
    }, {
      if: { anyOf: [
        { properties: { kind: { const: 'action' } }, required: ['kind'] },
        { properties: { effect: { enum: ['write', 'destructive', 'external_send', 'financial'] } }, required: ['effect'] },
      ] },
      then: { properties: { cache: { type: 'null' }, subscribable: false } },
    }],
  };
})();
