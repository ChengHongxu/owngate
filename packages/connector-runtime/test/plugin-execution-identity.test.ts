import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { pluginExecutionIdentitySchema, pluginExecutionIdentityJsonSchema, snapshotPluginExecutionIdentity } from '../src/plugin-execution-identity.js';
import type { PluginExecutionIdentity } from '@owngate/plugin-sdk';

const identity = (text: unknown = 'operation-1') => ({ operation_id: text, idempotency_key: text });

describe('public plugin execution identity contract', () => {
  it('agrees on JSON structure and control-character boundaries', () => {
    const validate = new Ajv({ strict: true }).compile(pluginExecutionIdentityJsonSchema);
    for (const value of [identity(), identity('x'.repeat(4096)), identity('😀'.repeat(1024)), identity('中'.repeat(1365))]) {
      expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
      expect(pluginExecutionIdentitySchema.safeParse(value).success).toBe(true);
      expect(snapshotPluginExecutionIdentity(value)).toEqual(value);
    }
    for (const value of [undefined, null, [], {}, identity(''), identity(2), identity('x'.repeat(4097)),
      { operation_id: 'x' }, { ...identity(), extra: true },
      ...Array.from({ length: 32 }, (_, index) => identity(`x${String.fromCharCode(index)}`)), identity('x\x7f')]) {
      expect(validate(value), JSON.stringify(value)).toBe(false);
      expect(pluginExecutionIdentitySchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
      expect(() => snapshotPluginExecutionIdentity(value)).toThrow('Invalid executor execution identity');
    }
  });

  it('enforces the additional host byte bound without misrepresenting JSON Schema character limits', () => {
    const validate = new Ajv({ strict: true }).compile(pluginExecutionIdentityJsonSchema);
    for (const text of ['😀'.repeat(1025), '中'.repeat(1366)]) {
      expect(validate(identity(text))).toBe(true);
      expect(pluginExecutionIdentitySchema.safeParse(identity(text)).success).toBe(false);
    }
  });

  it('rejects accessors and non-data objects before reading properties', () => {
    let reads = 0;
    const getter = Object.defineProperty({ idempotency_key: 'key' }, 'operation_id', {
      enumerable: true, get() { reads++; throw new Error('Getter must not execute'); },
    });
    const thenGetter = Object.defineProperty(identity(), 'then', {
      get() { reads++; throw new Error('Implicit getter must not execute'); },
    });
    for (const value of [getter, thenGetter, Object.create(identity()), Object.assign(Object.create({ extra: true }), identity()),
      { ...identity(), [Symbol('extra')]: true }, Object.defineProperty(identity(), 'operation_id', { enumerable: false })]) {
      expect(() => snapshotPluginExecutionIdentity(value)).toThrow('Invalid executor execution identity');
    }
    expect(reads).toBe(0);
  });

  it('returns a detached frozen SDK-compatible snapshot including null-prototype inputs', () => {
    for (const parse of [pluginExecutionIdentitySchema.parse.bind(pluginExecutionIdentitySchema), snapshotPluginExecutionIdentity]) {
      for (const source of [identity(), Object.assign(Object.create(null), identity())]) {
        const parsed: PluginExecutionIdentity = parse(source);
        expect(parsed).toEqual(identity());
        expect(parsed).not.toBe(source);
        expect(Object.isFrozen(parsed)).toBe(true);
        source.operation_id = 'changed';
        expect(parsed.operation_id).toBe('operation-1');
      }
    }
  });
});
