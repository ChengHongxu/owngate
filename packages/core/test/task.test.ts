import { expect, it } from 'vitest';
import { Ajv } from 'ajv';
import {
  taskStatusSchema, taskStatusJsonSchema,
  taskCancellationSchema, taskCancellationJsonSchema,
  taskEventSchema, taskEventJsonSchema,
} from '../src/types/task.js';

const ajv = new Ajv({ strict: true });
const status = ajv.compile(taskStatusJsonSchema);
const cancellation = ajv.compile(taskCancellationJsonSchema);
const event = ajv.compile(taskEventJsonSchema);

it('preserves public task events with arbitrary detail and optional release attribution', () => {
  for (const detail of [null, false, 3, 'detail', [], { attempt: 1 }]) {
    for (const source of [undefined, {}, { plugin: { plugin_id: 'example', release_digest: 'digest' } }]) {
      const value = { id: 1, task_id: 'task', event: 'attempt_returned', detail,
        at: 'timestamp', ...(source ? { source } : {}) };
      const original = structuredClone(value);
      expect(taskEventSchema.parse(value)).toEqual(original);
      expect(event(value)).toBe(true);
      expect(value).toEqual(original);
    }
  }
});

it('rejects incomplete task events, unsafe IDs and private storage fields', () => {
  const valid = { id: 1, task_id: 'task', event: 'created', detail: null, at: 'timestamp' };
  const invalid: unknown[] = [null, [],
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1'].map(id => ({ ...valid, id })),
    { ...valid, source_ciphertext: 'private' },
    { ...valid, source: { plugin: { plugin_id: 'example' } } },
    { ...valid, source: { plugin: { plugin_id: 'example', release_digest: 'digest', private: true } } },
    { ...valid, source: { connection_id: 'unexpected' } },
  ];
  for (const key of Object.keys(valid)) {
    const incomplete: Record<string, unknown> = { ...valid };
    delete incomplete[key];
    invalid.push(incomplete);
  }
  for (const value of invalid) {
    expect(taskEventSchema.safeParse(value).success).toBe(false);
    expect(event(value)).toBe(false);
  }
});

it('accepts every existing task status without adding new wire values', () => {
  for (const value of ['pending', 'running', 'success', 'partial', 'failed', 'cancelled', 'unknown_outcome']) {
    expect(taskStatusSchema.parse(value)).toBe(value);
    expect(status(value)).toBe(true);
  }
  for (const value of ['succeeded', '', null, 1, {}]) {
    expect(taskStatusSchema.safeParse(value).success).toBe(false);
    expect(status(value)).toBe(false);
  }
});

it('preserves local cancellation declarations without claiming remote confirmation', () => {
  for (const state of ['cancelled_before_send', 'cancelled_local']) {
    for (const may_continue_remote of [false, true]) {
      const value = { state, remote_confirmed: false, may_continue_remote };
      const original = structuredClone(value);
      expect(taskCancellationSchema.parse(value)).toEqual(original);
      expect(cancellation(value)).toBe(true);
      expect(value).toEqual(original);
    }
  }
});

it('rejects unsupported cancellation claims and incomplete declarations in both contracts', () => {
  const valid = { state: 'cancelled_local', remote_confirmed: false, may_continue_remote: true };
  const invalid: unknown[] = [null, [], { ...valid, state: 'remote_cancelled' },
    { ...valid, remote_confirmed: true }, { ...valid, may_continue_remote: 'false' },
    { ...valid, source_ciphertext: 'private' }];
  for (const key of Object.keys(valid)) {
    const incomplete: Record<string, unknown> = { ...valid };
    delete incomplete[key];
    invalid.push(incomplete);
  }
  for (const value of invalid) {
    expect(taskCancellationSchema.safeParse(value).success).toBe(false);
    expect(cancellation(value)).toBe(false);
  }
});
