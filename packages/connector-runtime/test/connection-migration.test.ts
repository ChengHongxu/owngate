import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { connectionMigrationPlanSchema, connectionMigrationPlanJsonSchema, connectionMigrationResultSchema, connectionMigrationResultJsonSchema } from '../src/index.js';

it('shares strict, non-mutating migration plan and result structures', () => {
  const plan = { planId: 'plan', digest: 'a'.repeat(64), expires_at: '2026-11-14T00:00:00.000Z',
    connection_id: 'connection', source_connector_id: 'source', target_connector_id: 'example/service:target',
    plugin_id: 'example/service', release_digest: 'b'.repeat(64) };
  const result = { connection_id: 'connection', source_connector_id: 'source', target_connector_id: 'example/service:target',
    updated_at: '2026-11-14T00:00:00.000Z', paused: true };
  for (const [schema, jsonSchema, record] of [
    [connectionMigrationPlanSchema, connectionMigrationPlanJsonSchema, plan],
    [connectionMigrationResultSchema, connectionMigrationResultJsonSchema, result],
  ] as const) {
    const validate = new Ajv({ strict: true }).compile(jsonSchema);
    const check = (value: unknown, valid: boolean) => {
      const before = structuredClone(value);
      expect(validate(value), JSON.stringify(validate.errors)).toBe(valid);
      expect(schema.safeParse(value).success).toBe(valid);
      expect(value).toEqual(before);
    };
    check(record, true);
    for (const key of Object.keys(record)) {
      const missing: Record<string, unknown> = { ...record }; delete missing[key]; check(missing, false);
      check({ ...record, [key]: null }, false);
      check({ ...record, [key]: 1 }, false);
    }
    for (const value of [null, {}, { ...record, extra: true }]) check(value, false);
    if ('digest' in record) {
      for (const key of ['digest', 'release_digest'])
        for (const value of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(64)}\n`])
          check({ ...record, [key]: value }, false);
    } else check({ ...record, paused: false }, false);
  }
});
