import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { PluginExecutionIdentity } from './plugin-sdk.js';

const identityTextSchema = z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]*(?![\s\S])/)
  .refine(value => Buffer.byteLength(value, 'utf8') <= 4096, 'Must contain at most 4096 UTF-8 bytes');
const identityObjectSchema = z.object({
  operation_id: identityTextSchema,
  idempotency_key: identityTextSchema,
}).strict();

/** JSON data contract; use snapshotPluginExecutionIdentity for arbitrary JavaScript objects. */
export const pluginExecutionIdentitySchema = identityObjectSchema
  .transform((value): PluginExecutionIdentity => Object.freeze(value));

/** Inspect descriptors before Zod's type detection can read implicit `then` accessors. */
export function snapshotPluginExecutionIdentity(value: unknown): PluginExecutionIdentity {
  const invalid = (): never => { throw new Error('Invalid executor execution identity'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 2 || !keys.includes('operation_id') || !keys.includes('idempotency_key')) return invalid();
  const snapshot: Record<string, string> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable || typeof descriptor.value !== 'string') return invalid();
    snapshot[key as string] = descriptor.value;
  }
  const parsed = pluginExecutionIdentitySchema.safeParse(snapshot);
  if (!parsed.success) return invalid();
  return parsed.data;
}

/** JSON structure only: the host additionally checks UTF-8 bytes and JavaScript property descriptors. */
export const pluginExecutionIdentityJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(identityObjectSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.plugin-execution-identity/v1',
  description: 'Host-supplied execution identity. Each string is limited to 4096 UTF-8 bytes by the host; maxLength is only a character bound. This structure grants no authority or idempotency guarantee.',
};
