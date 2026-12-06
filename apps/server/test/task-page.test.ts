import { describe, expect, it, vi } from 'vitest';
import type { TaskView } from '@owngate/core';
import { DomainError } from '../src/domains/contract.js';
import { clientTaskPage, taskPosition, type TaskCandidate } from '../src/tasks/page.js';
import type { TaskService } from '../src/tasks/service.js';

const caller = { kind: 'client' as const, client_id: 'owner' };
const at = '2026-11-17T10:00:00.000Z';
function fixture(count: number, prepare: (id: string, index: number) => Promise<() => TaskView>) {
  const candidates: TaskCandidate[] = Array.from({ length: count }, (_, i) => {
    const id = `tsk_${String(count - i).padStart(5, '0')}`;
    return { at, id, prepare: vi.fn(() => prepare(id, i)) };
  });
  const query = vi.fn(async (_caller, before) => candidates.filter(c => !before || c.id < before.id).slice(0, 100));
  const tasks = { authenticate: vi.fn(async () => {}), candidates: query } as unknown as TaskService;
  return { tasks, candidates, query };
}
const view = (id: string) => ({ id }) as TaskView;
const denied = () => { throw new DomainError('CAPABILITY_FORBIDDEN', 403); };

describe('client task pagination work and authorization', () => {
  it('refills after final authorization removes recent prepared tasks', async () => {
    let revoked = false;
    const f = fixture(5, async (id, index) => {
      if (index === 2) revoked = true;
      return () => { if (index < 3 && revoked) denied(); return view(id); };
    });
    const page = await clientTaskPage(f.tasks, undefined, caller, { limit: '2' });
    expect(page.tasks.map(t => t.id)).toEqual(['tsk_00002', 'tsk_00001']);
    expect(page.next_cursor).toBeNull();
    expect(f.candidates.every(c => vi.mocked(c.prepare).mock.calls.length === 1)).toBe(true);
  });

  it('bounds inaccessible history and resumes after the scanned position', async () => {
    const f = fixture(2501, async (id, index) => { if (index < 2500) denied(); return () => view(id); });
    let before: string | undefined;
    for (let batch = 0; batch < 5; batch++) {
      const page = await clientTaskPage(f.tasks, undefined, caller, { limit: '1', ...(before ? { before } : {}) });
      expect(page.tasks).toEqual([]);
      expect(page.next_cursor).toBeTypeOf('string');
      expect(taskPosition(page.next_cursor! )?.id).toBe(`tsk_${String(2002 - batch * 500).padStart(5, '0')}`);
      expect(f.query).toHaveBeenCalledTimes((batch + 1) * 5);
      before = page.next_cursor!;
    }
    const page = await clientTaskPage(f.tasks, undefined, caller, { limit: '1', before: before! });
    expect(page).toEqual({ tasks: [view('tsk_00001')], next_cursor: null });
  });

  it('reprojects retained candidates after later preparation awaits', async () => {
    let revoked = false;
    const f = fixture(102, async (id, index) => {
      if (index === 100) revoked = true;
      if (index > 0 && index < 101) denied();
      return () => { if (index === 0 && revoked) denied(); return view(id); };
    });
    const page = await clientTaskPage(f.tasks, undefined, caller, { limit: '2' });
    expect(page).toEqual({ tasks: [view('tsk_00001')], next_cursor: null });
  });

  it('propagates storage failures instead of skipping them as forbidden', async () => {
    const f = fixture(1, async () => { throw new Error('storage failed'); });
    await expect(clientTaskPage(f.tasks, undefined, caller, {})).rejects.toThrow('storage failed');
  });
});
