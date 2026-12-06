import { expect, it } from 'vitest';
import { snapshotConnectorResult } from '../src/domains/result.js';
import { Ajv } from 'ajv';
import { connectorResultJsonSchema, connectorResultSchema } from '../src/domains/contract.js';

it('shares result structure and required output with public JSON Schema', () => {
  const validate = new Ajv({ strict: true }).compile(connectorResultJsonSchema);
  expect(connectorResultJsonSchema['$id']).toBe('owngate.connector-result/v1');
  const value = {
    output: null, cursor: null,
    items: [{ id: 'entry', title: '', text: '', url: '', author: '', published_at: '', deleted: false, revision: '' }],
    remote: { id: 'remote' },
  };
  const before = structuredClone(value);
  expect(validate(value)).toBe(true);
  expect(connectorResultSchema.parse(value)).toEqual(value);
  expect(snapshotConnectorResult(value)).toEqual(value);
  expect(value).toEqual(before);
  for (const output of [null, false, 0, '', [], {}]) {
    expect(validate({ output })).toBe(true);
    expect(connectorResultSchema.safeParse({ output }).success).toBe(true);
  }
  for (const bad of [null, [], {}, { output: {}, extra: true },
    { output: {}, reply: '' }, { output: {}, messages: [] }, { output: {}, remote: { id: 1 } },
    { output: {}, items: [{ id: '', title: '', text: '' }] },
    { output: {}, items: [{ id: 'entry', title: '', text: '', extra: true }] },
  ]) {
    expect(validate(bad), JSON.stringify(bad)).toBe(false);
    expect(connectorResultSchema.safeParse(bad).success).toBe(false);
  }
});

it('keeps duplicate identities and JSON safety in snapshot validation', () => {
  const validate = new Ajv({ strict: true }).compile(connectorResultJsonSchema);
  const item = { id: 'entry', title: '', text: '' };
  const value = { output: {}, items: [item, item] };
  expect(validate(value)).toBe(true);
  expect(connectorResultSchema.safeParse(value).success).toBe(true);
  expect(() => snapshotConnectorResult(value)).toThrow('CONNECTOR_RESULT_INVALID');
  expect(connectorResultSchema.safeParse({ output: undefined }).success).toBe(true);
  expect(() => snapshotConnectorResult({ output: undefined })).toThrow('CONNECTOR_RESULT_INVALID');
});

const cyclic: Record<string, unknown> = {};
cyclic['self'] = cyclic;

it.each([
  null, {}, { output: undefined }, Object.create({ output: {} }),
  { output: NaN }, { output: 1n }, { output: new Date(0) }, { output: cyclic },
  { output: () => {} }, { output: new Array(1) },
  { output: {}, cursor: undefined }, { output: {}, remote: { id: 123 } },
  { output: {}, messages: [{ id: 'a', role: 'tool', text: '', at: '' }] },
  { output: {}, items: [{ id: 'a', title: '', text: '', deleted: 'yes' }] },
  { output: {}, items: [{ id: 'a', title: '', text: '' }, { id: 'a', title: '', text: '' }] },
  { output: {}, messages: [{ id: 'a', role: 'user', text: '', at: '' }, { id: 'a', role: 'assistant', text: '', at: '' }] },
  { output: {}, extra: true },
])('rejects malformed or lossy persisted results %#', value => {
  expect(() => snapshotConnectorResult(value)).toThrow('CONNECTOR_RESULT_INVALID');
});

it('rejects accessors without invoking them and rejects hidden or symbol properties', () => {
  let reads = 0;
  const value = Object.defineProperty({}, 'output', { enumerable: true, get() { reads++; return {}; } });
  expect(() => snapshotConnectorResult(value)).toThrow('CONNECTOR_RESULT_INVALID');
  expect(reads).toBe(0);
  for (const key of ['hidden', Symbol('hidden')]) {
    const hidden = Object.defineProperty({ output: {} }, key, { value: 'lost' });
    expect(() => snapshotConnectorResult(hidden)).toThrow('CONNECTOR_RESULT_INVALID');
  }
  expect(() => snapshotConnectorResult({ output: Object.assign([], { extra: true }) }))
    .toThrow('CONNECTOR_RESULT_INVALID');
});

it('rejects custom array prototypes without invoking inherited serialization hooks', () => {
  let calls = 0;
  class Cursor extends Array<string> {
    toJSON() { calls++; return null; }
  }
  expect(() => snapshotConnectorResult({ output: {}, cursor: new Cursor('next-page') }))
    .toThrow('CONNECTOR_RESULT_INVALID');
  expect(calls).toBe(0);
  expect(() => snapshotConnectorResult({ output: Object.setPrototypeOf([], null) }))
    .toThrow('CONNECTOR_RESULT_INVALID');
});

it('preserves all valid remote dictionary keys in the detached snapshot', () => {
  const value = JSON.parse('{"output":{},"remote":{"__proto__":"remote-123","normal":"remote-456"}}');
  const result = snapshotConnectorResult(value);
  expect(Object.hasOwn(result.remote!, '__proto__')).toBe(true);
  expect(result.remote!['__proto__']).toBe('remote-123');
  expect(result.remote!['normal']).toBe('remote-456');
  value.remote['__proto__'] = 'changed';
  expect(result.remote!['__proto__']).toBe('remote-123');
});

it('detaches optional state and preserves null cursors and shared JSON values', () => {
  const shared = { value: ['original'] };
  const value = {
    output: { first: shared, second: shared }, cursor: null,
    items: [{ id: 'item', title: '', text: '', deleted: false }],
    remote: { operation: 'remote-id' },
  };
  const snapshot = snapshotConnectorResult(value);
  expect(snapshot).toEqual(value);
  shared.value[0] = 'changed';
  value.items[0]!.text = 'changed';
  value.remote.operation = 'changed';
  expect(snapshot.output).toEqual({ first: { value: ['original'] }, second: { value: ['original'] } });
  expect(snapshot.items?.[0]?.text).toBe('');
  expect(snapshot.remote?.['operation']).toBe('remote-id');
  expect(Object.hasOwn(snapshot, 'cursor')).toBe(true);
  expect(snapshot.cursor).toBeNull();
  expect(snapshotConnectorResult({ output: null })).toEqual({ output: null });
});

it('validates extended content item media, tags, and kind bounds in both Zod and JSON Schema', () => {
  const validate = new Ajv({ strict: true }).compile(connectorResultJsonSchema);
  const rich = {
    output: {},
    items: [{
      id: 'item-1', title: 'Rich item', text: 'Body', kind: 'video',
      tags: ['tech', 'video'],
      media: [{ url: 'https://cdn.example/cover.jpg', type: 'image' as const, mime: 'image/jpeg', alt: 'Cover' }],
    }],
  };
  expect(validate(rich)).toBe(true);
  expect(connectorResultSchema.parse(rich)).toEqual(rich);
  expect(snapshotConnectorResult(rich)).toEqual(rich);
  for (const badItem of [
    { id: 'i', title: '', text: '', kind: '' },
    { id: 'i', title: '', text: '', kind: 'a'.repeat(41) },
    { id: 'i', title: '', text: '', tags: Array.from({ length: 33 }, (_, i) => `t${i}`) },
    { id: 'i', title: '', text: '', tags: [''] },
    { id: 'i', title: '', text: '', media: [{ url: '', type: 'image' }] },
    { id: 'i', title: '', text: '', media: [{ url: 'https://cdn.example/a.jpg', type: 'gif' }] },
    { id: 'i', title: '', text: '', media: [{ url: 'https://cdn.example/a.jpg', extra: true }] },
    { id: 'i', title: '', text: '', media: Array.from({ length: 17 }, (_, i) => ({ url: `https://cdn.example/${i}.jpg` })) },
  ]) {
    expect(validate({ output: {}, items: [badItem] }), JSON.stringify(badItem)).toBe(false);
    expect(connectorResultSchema.safeParse({ output: {}, items: [badItem] }).success).toBe(false);
  }
});
