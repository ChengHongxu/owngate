import type { TaskEvent, TaskView } from '@owngate/core';
import { err } from '@owngate/core';
import { TaskServiceError, type TaskCaller, type TaskService } from './service.js';
import { DomainError } from '../domains/contract.js';

export interface TaskPosition { at: string; id: string }
export interface TaskCandidate extends TaskPosition { prepare(): Promise<() => TaskView> }

export interface DomainOperationEvent {
  cursor: number;
  type: string;
  data: unknown;
  at: number;
}

/** Structural bridge to DomainService for unified task & overview queries. */
export interface DomainTaskBridge {
  hasOperation?: ((id: string) => Promise<boolean> | boolean) | ((connectorId: string, operationId: string) => boolean);
  taskCandidates(owner: string, before?: TaskPosition): Promise<TaskCandidate[]>;
  task(owner: string, id: string): Promise<TaskView>;
  operationEvents(owner: string, id: string, after?: number): Promise<DomainOperationEvent[]>;
  cancel(owner: string, id: string): Promise<unknown>;
  adminTaskCandidates?: (before?: TaskPosition) => Promise<TaskCandidate[]>;
  adminTask?: (id: string) => Promise<TaskView>;
  adminOperationEvents?: (id: string, after?: number) => Promise<Array<TaskEvent | DomainOperationEvent>>;
  adminCancel?: (id: string) => Promise<unknown>;
  countSubscriptions?: () => Promise<number>;
}

interface DomainBridgeWithStore extends DomainTaskBridge {
  store?: { db?: { rawQuery(sql: string, params?: unknown[]): Promise<unknown[]> } };
}

/** Exact existence check against og_operations without any ID prefix heuristic. */
export async function isDomainOperation(domains: DomainTaskBridge | undefined, id: string): Promise<boolean> {
  if (!domains || !id) return false;
  if (typeof domains.hasOperation === 'function') {
    const result = (domains.hasOperation as (value: string) => Promise<boolean> | boolean).call(domains, id);
    if (result && typeof (result as PromiseLike<boolean>).then === 'function') {
      return Boolean(await result);
    }
    if (result === true) return true;
  }
  const db = (domains as DomainBridgeWithStore).store?.db;
  if (db) {
    try {
      const rows = await db.rawQuery('SELECT 1 FROM og_operations WHERE id = ? LIMIT 1', [id]);
      return rows.length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

export function normalizeDomainTaskEvent(taskId: string, event: TaskEvent | DomainOperationEvent): TaskEvent {
  if ('event' in event && typeof event.id === 'number' && typeof event.at === 'string') {
    return event;
  }
  const durable = event as DomainOperationEvent;
  return {
    id: durable.cursor,
    task_id: taskId,
    event: durable.type,
    detail: durable.data,
    at: new Date(durable.at).toISOString(),
  };
}

function invalid(): never { throw new TaskServiceError(400, err('INVALID_PARAMS', 'Invalid task list pagination')); }
export function taskPosition(before?: string): TaskPosition | undefined {
  if (before === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(before, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' ||
        typeof value[1] !== 'string' || !value[1] || !Number.isFinite(Date.parse(value[0])) ||
        new Date(value[0]).toISOString() !== value[0]) return invalid();
    return { at: value[0], id: value[1] };
  } catch { return invalid(); }
}
const cursor = (position: TaskPosition) => Buffer.from(JSON.stringify([position.at, position.id])).toString('base64url');
const forbidden = (error: unknown) => error instanceof DomainError && error.status === 403 ||
  error instanceof TaskServiceError && error.statusCode === 403;
const SCAN_LIMIT = 500;

/** Collect tasks + og_operations with bounded work and project under current authorization. */
export async function unifiedTaskPage(
  tasks: TaskService | undefined,
  domains: DomainTaskBridge | undefined,
  caller: TaskCaller,
  options: { limit?: string; before?: string },
) {
  const limit = options.limit === undefined ? 50 : Number(options.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || options.limit !== undefined && !/^\d+$/.test(options.limit)) invalid();
  let position = taskPosition(options.before);
  let prepared: Array<{ candidate: TaskCandidate; project: () => TaskView }> = [];
  let scanned = 0;
  let exhausted = false;
  while (true) {
    const candidates = (await Promise.all([
      caller.kind === 'admin'
        ? (tasks?.adminCandidates(position, caller) ?? [])
        : (tasks?.candidates(caller, position) ?? []),
      caller.kind === 'admin'
        ? (domains?.adminTaskCandidates?.(position) ?? [])
        : (domains?.taskCandidates(caller.client_id, position) ?? []),
    ])).flat().sort((a, b) => a.at === b.at ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.at < b.at ? 1 : -1).slice(0, 100);
    exhausted = candidates.length === 0;
    for (const candidate of candidates) {
      position = candidate;
      scanned++;
      try { prepared.push({ candidate, project: await candidate.prepare() }); }
      catch (error) { if (!forbidden(error)) throw error; }
      if (prepared.length > limit || scanned >= SCAN_LIMIT) break;
    }
    if (tasks) await tasks.authenticate(caller);
    const visible: Array<{ candidate: TaskCandidate; task: TaskView }> = [];
    prepared = prepared.filter(item => {
      try { visible.push({ candidate: item.candidate, task: item.project() }); return true; }
      catch (error) { if (!forbidden(error)) throw error; return false; }
    });
    // No awaits between these final projections and delivery. If authorization removed
    // candidates, refill within the same request until the scan budget is consumed.
    if (visible.length > limit || exhausted || scanned >= SCAN_LIMIT) {
      const page = visible.slice(0, limit);
      const continuation = page[page.length - 1]?.candidate ?? position;
      return { tasks: page.map(item => item.task), next_cursor: (!exhausted || visible.length > limit) && continuation ? cursor(continuation) : null };
    }
  }
}

/** Collect client-owned candidates with bounded work and project under current authorization. */
export async function clientTaskPage(
  tasks: TaskService,
  domains: DomainTaskBridge | undefined,
  caller: Extract<TaskCaller, { kind: 'client' }>,
  options: { limit?: string; before?: string },
) {
  return unifiedTaskPage(tasks, domains, caller, options);
}
