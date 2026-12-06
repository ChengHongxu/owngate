import { expect, it, vi } from 'vitest';
import type { RuntimeRequest, RuntimeResponse } from '../src/types.js';
import { job } from './fixtures.js';

vi.mock('../dist/adapters/paged-json-example/adapter.mjs', () => ({
  default: { run: async (_capability: string, input: unknown) => (input as { missing?: boolean }).missing ? {} : Object.fromEntries([['__proto__', null], ['constructor', 'available'], ['toString', 'available']]) },
}));

it('preserves adapter field metadata and classifies missing special fields as partial', async () => {
  const fixture = job('paged-json-example');
  fixture.definition.request = { method: 'ADAPTER', path: '/balance', readonly_paths: [] };
  const names = ['__proto__', 'constructor', 'toString'];
  fixture.capability.output = { type: 'object', properties: Object.fromEntries(names.map(name => [name, {
    type: ['string', 'null'], 'x-sensitivity': 'financial', 'x-unit': 'credits',
  }])) };
  const on = vi.spyOn(process, 'on').mockReturnValue(process);
  const send = vi.spyOn(process as unknown as { send: (message: unknown) => boolean }, 'send').mockImplementation(() => true);
  try {
    await import('../src/worker.js');
    const handler = on.mock.calls.find(([event]) => event === 'message')![1] as (message: RuntimeRequest) => void;
    handler({ id: 'special-fields', job: fixture });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const response = send.mock.calls[0]![0] as unknown as RuntimeResponse;
    expect(response).toMatchObject({ id: 'special-fields', result: { status: 'partial', outcome: 'partial' } });
    if (!('result' in response)) throw new Error('Expected adapter result');
    expect(Object.keys(response.result.fields!)).toEqual(names);
    for (const name of names) {
      expect(Object.hasOwn(response.result.fields!, name)).toBe(true);
      expect(response.result.fields![name]).toMatchObject({
        status: name === '__proto__' ? 'unknown' : 'ok', sensitivity: 'financial', unit: 'credits', untrusted: true,
      });
    }
    expect(Object.keys(JSON.parse(JSON.stringify(response)).result.fields)).toEqual(names);
    handler({ id: 'missing-fields', job: { ...fixture, input: { missing: true } } });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const missing = send.mock.calls[1]![0] as RuntimeResponse;
    expect(missing).toMatchObject({ id: 'missing-fields', result: { status: 'partial', outcome: 'partial', data: {} } });
    for (const name of names) expect(missing.result!.fields[name]).toMatchObject({ status: 'unknown', sensitivity: 'financial', unit: 'credits' });
  } finally {
    on.mockRestore();
    send.mockRestore();
  }
});
