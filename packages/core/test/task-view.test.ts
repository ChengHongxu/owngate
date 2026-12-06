import { expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { taskViewSchema, taskViewJsonSchema } from '../src/types/task-view.js';
import { ok } from '../src/envelope/index.js';

const validate = new Ajv({ strict: true }).compile(taskViewJsonSchema);
const base = {
  id: 'task', task_id: 'task', client_id: 'client', actor_kind: 'client', actor_id: 'client',
  connection_id: 'connection', capability_id: 'capability', input: null,
  status: 'pending', created_at: 'timestamp', result: null,
  attempts: 0, max_attempts: 3, cancellation: null,
};
const source = { connection_id: 'connection', connection_label: 'Connection', capability_id: 'capability',
  support: { status: 'supported' as const } };

it('preserves task views for all statuses, actors and nullable result declarations', () => {
  for (const status of ['pending', 'running', 'success', 'partial', 'failed', 'cancelled', 'unknown_outcome']) {
    for (const actor_kind of ['client', 'admin']) {
      for (const result of [null, ok({ value: 1 }, source)]) {
        const value = { ...base, status, actor_kind, result, input: { query: 'value' },
          started_at: 'started', finished_at: 'finished',
          cancellation: { state: 'cancelled_local', remote_confirmed: false, may_continue_remote: true } };
        const original = structuredClone(value);
        expect(taskViewSchema.parse(value)).toEqual(original);
        expect(validate(value)).toBe(true);
        expect(value).toEqual(original);
      }
    }
  }
  expect(taskViewSchema.parse(base)).toEqual(base);
  expect(validate(base)).toBe(true);
});

it('rejects missing projection fields, storage fields, invalid counters and malformed results', () => {
  const invalid: unknown[] = [null, [], { ...base, input_ciphertext: 'private' },
    { ...base, actor_kind: 'plugin' }, { ...base, attempts: -1 }, { ...base, attempts: 0.5 },
    { ...base, max_attempts: 0 }, { ...base, attempts: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, cancellation: { state: 'cancelled_local', remote_confirmed: true, may_continue_remote: false } },
    { ...base, result: {} }, { ...base, result: { ...ok({}, source), outcome: 'error' } },
    { ...base, result: { ...ok({}, source), source: { ...source, source_ciphertext: 'private' } } }];
  for (const key of Object.keys(base)) {
    const value: Record<string, unknown> = { ...base };
    delete value[key];
    invalid.push(value);
  }
  for (const value of invalid) {
    expect(taskViewSchema.safeParse(value).success).toBe(false);
    expect(validate(value)).toBe(false);
  }
});
