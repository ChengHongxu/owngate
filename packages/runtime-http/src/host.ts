import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isResultEnvelope, type ResultEnvelope } from '@owngate/core';
import type { HttpJob, RuntimeResponse } from './types.js';

interface Pending {
  id: string;
  resolve: (result: ResultEnvelope) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}
interface Child {
  process: ChildProcess;
  pending?: Pending;
  terminating: boolean;
  exited: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
}
export class HttpRuntimeHost {
  private children = new Map<string, Set<Child>>();
  private next = 0;
  private closed = false;
  private closing?: Promise<void>;
  constructor(private readonly options: { childPath?: string; maxConnectors?: number; maxWorkers?: number; idleTimeoutMs?: number; dropPrivileges?: boolean } = {}) {
    if (options.dropPrivileges && process.getuid?.() !== 0) throw new Error('HTTP runtime must start as uid 0 to drop adapter privileges');
  }
  private child(connectorId: string): Child {
    const pool = this.children.get(connectorId);
    const existing = pool && [...pool].find(child => !child.pending && !child.terminating);
    if (existing) { clearTimeout(existing.idleTimer); delete existing.idleTimer; return existing; }
    // Count terminating workers until close: replacement must not oversubscribe the container.
    const workers = [...this.children.values()].reduce((count, children) => count + children.size, 0);
    if (workers >= (this.options.maxWorkers ?? 4) || (!pool && this.children.size >= (this.options.maxConnectors ?? 32))) throw new Error('CONNECTOR_CRASHED');
    const drop = this.options.dropPrivileges && process.getuid?.() === 0;
    const childProcess = fork(this.options.childPath ?? fileURLToPath(new URL('./worker.js', import.meta.url)), [], {
      env: { NODE_ENV: 'production', LANG: 'C.UTF-8' }, execArgv: ['--max-old-space-size=128'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], ...(drop ? { uid: 65534, gid: 65534 } : {}), serialization: 'json',
    });
    let exited!: () => void;
    const child: Child = { process: childProcess, terminating: false, exited: new Promise(resolve => { exited = resolve; }) };
    const children = pool ?? new Set<Child>();
    children.add(child); this.children.set(connectorId, children);
    // close follows process exit and IPC cleanup, including failed spawn.
    childProcess.once('close', () => {
      children.delete(child);
      if (!children.size && this.children.get(connectorId) === children) this.children.delete(connectorId);
      const pending = child.pending;
      delete child.pending;
      pending?.cleanup();
      pending?.reject(new Error('CONNECTOR_CRASHED'));
      exited();
    });
    childProcess.on('error', () => { void this.terminate(child); });
    childProcess.on('message', (message: RuntimeResponse | null) => {
      const pending = child.pending;
      if (child.terminating || !message || message.id !== pending?.id) return;
      if (JSON.stringify(message).length > 4 * 1024 * 1024) { void this.terminate(child); return; }
      delete child.pending; pending.cleanup();
      child.idleTimer = setTimeout(() => { void this.terminate(child); }, this.options.idleTimeoutMs ?? 1000);
      child.idleTimer.unref();
      if (isResultEnvelope(message.result)) pending.resolve(message.result);
      else pending.reject(new Error(message.error === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'CONNECTOR_CRASHED'));
    });
    return child;
  }
  private terminate(child: Child): Promise<void> {
    if (child.terminating) return child.exited;
    clearTimeout(child.idleTimer); delete child.idleTimer;
    child.terminating = true;
    if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill('SIGKILL');
    return child.exited;
  }
  execute(job: HttpJob, signal?: AbortSignal): Promise<ResultEnvelope> {
    if (this.closed) return Promise.reject(new Error('CONNECTOR_CRASHED'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const child = this.child(job.connection.connector_id);
    const id = String(++this.next);
    return new Promise((resolve, reject) => {
      let stopping = false;
      const stop = (reason: unknown) => {
        if (stopping || child.pending?.id !== id) return;
        stopping = true;
        child.pending.cleanup();
        // Detach completion before killing: late output must not win cancellation.
        delete child.pending;
        void this.terminate(child).then(() => reject(reason));
      };
      const cancel = () => stop(signal!.reason);
      const timer = setTimeout(() => stop(new Error('UPSTREAM_TIMEOUT')), Math.max(100, Math.min(60_000, job.timeout_ms)));
      child.pending = { id, resolve, reject, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); } };
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) { cancel(); return; }
      child.process.send({ id, job }, error => { if (error) stop(new Error('CONNECTOR_CRASHED')); });
    });
  }
  close(): Promise<void> {
    this.closed = true;
    return this.closing ??= Promise.all([...this.children.values()].flatMap(children => [...children].map(child => this.terminate(child)))).then(() => {});
  }
}
