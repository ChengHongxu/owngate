import { describe, expect, it } from 'vitest';
import { ConnectionAdmission } from '../src/invoke/admission.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('connection admission', () => {
  it('closes admission immediately and drains every active caller independently', async () => {
    const admission = new ConnectionAdmission();
    const first = admission.enter('one')!, second = admission.enter('one')!;
    let entered = false;
    const maintenance = admission.exclusive('one', async () => { entered = true; });
    expect(admission.enter('one')).toBeUndefined();
    const unrelated = admission.enter('two');
    expect(unrelated).toBeTypeOf('function');
    first(); first();
    await Promise.resolve();
    expect(entered).toBe(false);
    second();
    await maintenance;
    expect(entered).toBe(true);
    admission.enter('one')!();
    unrelated!();
  });

  it('reserves overlapping groups before draining and releases them after failure', async () => {
    const admission = new ConnectionAdmission();
    const release = admission.enter('a')!;
    const started = deferred(), finish = deferred();
    const order: string[] = [];
    const first = admission.exclusiveMany(['b', 'a'], async () => {
      order.push('first'); started.resolve(); await finish.promise; throw new Error('failed');
    });
    const rejected = expect(first).rejects.toThrow('failed');
    expect(admission.enter('a')).toBeUndefined();
    expect(admission.enter('b')).toBeUndefined();
    const second = admission.exclusiveMany(['c', 'b'], async () => { order.push('second'); });
    expect(admission.enter('c')).toBeUndefined();
    release(); await started.promise;
    expect(order).toEqual(['first']);
    finish.resolve(); await rejected; await second;
    expect(order).toEqual(['first', 'second']);
    for (const id of ['a', 'b', 'c']) admission.enter(id)!();
  });

  it('keeps admission closed between queued maintenance calls, including failures', async () => {
    const admission = new ConnectionAdmission();
    const started = deferred(), finish = deferred();
    const order: number[] = [];
    const first = admission.exclusive('one', async () => {
      order.push(1); started.resolve(); await finish.promise; throw new Error('failed');
    });
    const rejected = expect(first).rejects.toThrow('failed');
    await started.promise;
    const second = admission.exclusive('one', async () => {
      expect(admission.enter('one')).toBeUndefined(); order.push(2);
    });
    expect(admission.enter('one')).toBeUndefined();
    finish.resolve();
    await rejected; await second;
    expect(order).toEqual([1, 2]);
    admission.enter('one')!();
  });
});
