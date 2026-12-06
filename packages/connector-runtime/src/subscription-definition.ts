import { capabilitySubscribableSchema, type CapabilitySubscribable } from '@owngate/core';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Capability-level subscription declaration; read-query semantics remain compiler checks. */
export const subscriptionDefinitionSchema = capabilitySubscribableSchema;

export type SubscriptionDefinition = CapabilitySubscribable;

/** Validate a capability-level subscribable declaration; metadata never grants invocation rights. */
export function compileCapabilitySubscribable(
  value: unknown,
  capability: { kind: string; effect: string },
  context = 'capability.subscribable',
): CapabilitySubscribable | undefined {
  if (value === undefined) return undefined;
  if (capability.kind !== 'query' || capability.effect !== 'read') {
    throw new Error(`${context}: only read queries may declare subscribable`);
  }
  const parsed = capabilitySubscribableSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${context}: expected { format: "feed-item/v1", min_interval_seconds?: 10..86400 }`);
  }
  return {
    format: parsed.data.format,
    ...(parsed.data.min_interval_seconds !== undefined
      ? { min_interval_seconds: parsed.data.min_interval_seconds }
      : {}),
  };
}

export const subscriptionDefinitionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(subscriptionDefinitionSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.subscription-definition/v2',
};
