import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { durableEventJsonSchema, durableEventSchema, type DurableEvent } from '../src/domains/index.js';

it('shares durable event structure without changing payloads or limiting event names', () => {
  const validate = new Ajv({ strict: true }).compile(durableEventJsonSchema);
  expect(durableEventJsonSchema['$id']).toBe('owngate.durable-event/v1');
  const event: DurableEvent = { cursor: 1, resource_id: 'resource', operation_id: null,
    type: 'resource.created', data: {}, at: 0 };
  for (const value of [event, { ...event, operation_id: 'operation', type: 'extension.event', data: null },
    { ...event, cursor: Number.MAX_SAFE_INTEGER, at: Number.MAX_SAFE_INTEGER, data: ['text', 1, true] }]) {
    const before = structuredClone(value);
    expect(validate(value)).toBe(true);
    expect(durableEventSchema.parse(value)).toEqual(before);
    expect(value).toEqual(before);
  }
  for (const value of [null, [], {}, { ...event, extra: true }, { ...event, cursor: 0 },
    { ...event, cursor: 1.5 }, { ...event, cursor: Number.MAX_SAFE_INTEGER + 1 },
    { ...event, at: -1 }, { ...event, at: 1.5 }, { ...event, at: Number.MAX_SAFE_INTEGER + 1 },
    { ...event, resource_id: 1 }, { ...event, operation_id: 1 }, { ...event, type: 1 }]) {
    expect(validate(value), JSON.stringify(value)).toBe(false);
    expect(durableEventSchema.safeParse(value).success).toBe(false);
  }
  for (const key of Object.keys(event)) {
    const value: Record<string, unknown> = { ...event }; delete value[key];
    expect(validate(value), key).toBe(false);
    expect(durableEventSchema.safeParse(value).success, key).toBe(false);
  }
});
