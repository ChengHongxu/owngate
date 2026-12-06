import { spawn, execFile } from 'node:child_process';
import { chmodSync, readdirSync, rmSync, type Dirent } from 'node:fs';
import { mkdtemp, mkdir, writeFile, chmod, rm, realpath, access, rename, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import type { VerifiedPluginPackage } from './plugin-package.js';
import { PluginError, PLUGIN_ERROR_CODES, type PluginErrorCode, type PluginHttpMethod, type PluginInvocationResult, type PluginExecutionIdentity } from './plugin-sdk.js';
import { invokeModule, cancelModule, reconcileModule, PluginModuleError } from './plugin-module.js';
import { assertJson } from './domains/json.js';
import { snapshotPluginExecutionIdentity } from './plugin-execution-identity.js';

export type PluginExecutorHttpMethod = PluginHttpMethod;

export interface PluginExecutorOptions {
  package: Pick<VerifiedPluginPackage, 'files'>;
  entrypoint: string;
  capabilityId: string;
  input: unknown;
  /** Optional 64-char hex release digest for read-only unpacked directory caching. */
  cacheKey?: string;
  /** Host-supplied identity, separate from untrusted capability input. */
  execution?: PluginExecutionIdentity;
  /** Host-resolved request targets; this list does not grant broker authority. */
  httpTargets?: readonly { readonly method: PluginExecutorHttpMethod; readonly url: string }[];
  /** Already selected and validated nonsecret settings; never pass connection.config directly. */
  config?: Readonly<Record<string, string | number | boolean>>;
  /** This callback MUST authorize every target, method, redirect and credential use.
   * It receives untrusted JSON, never grants plugins direct network access, and must honor abort. */
  httpRequest?: (request: unknown, signal: AbortSignal) => Promise<unknown>;
  browserRequest?: (request: unknown, signal: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
  requires?: readonly 'http'[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxInputBytes?: number;
  maxBrokerRequests?: number;
  /** Drop privileges to nobody (65534:65534) when the control process runs as uid 0. */
  dropPrivileges?: boolean;
}
const exec = promisify(execFile);
const HARD_BYTES = 1024 * 1024;
const HARD_INPUT_BYTES = 16 * 1024 * 1024;
const HARD_OUTPUT_BYTES = 4 * 1024 * 1024;
const HTTP_METHODS = new Set<string>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const CACHE_KEY_RE = /^[a-f0-9]{64}$/;
const MAX_CACHE_ENTRIES = 32;

const lddLibraryCache = new Map<string, Promise<readonly string[]>>();
async function resolveNodeLibraries(nodePath: string): Promise<readonly string[]> {
  const cached = lddLibraryCache.get(nodePath);
  if (cached) return cached;
  const promise = (async () => {
    // ldd is invoked only on the host's trusted Node executable, never a package file.
    const { stdout } = await exec('/usr/bin/ldd', [nodePath], { env: {}, timeout: 5000, maxBuffer: 64 * 1024 });
    const libraries = new Set<string>();
    for (const line of stdout.split('\n')) {
      const match = line.match(/(?:=>\s+|^\s*)(\/[^\s]+)\s+\(/);
      if (match) libraries.add(match[1]!);
      else if (line.trim() && !line.includes('linux-vdso')) throw new Error('Plugin isolation unavailable: unsupported Node library dependency');
    }
    if (!libraries.size) throw new Error('Plugin isolation unavailable: Node libraries not resolved');
    return Object.freeze([...libraries]);
  })();
  lddLibraryCache.set(nodePath, promise);
  promise.catch(() => { if (lddLibraryCache.get(nodePath) === promise) lddLibraryCache.delete(nodePath); });
  return promise;
}

async function makeWritableRecursive(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await makeWritableRecursive(full);
    else await chmod(full, 0o600).catch(() => undefined);
  }
}
async function removeReadOnlyDir(dir: string): Promise<void> {
  await makeWritableRecursive(dir);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
function makeWritableRecursiveSync(dir: string): void {
  try { chmodSync(dir, 0o700); } catch { return; }
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) makeWritableRecursiveSync(full);
    else { try { chmodSync(full, 0o600); } catch { /* ignore */ } }
  }
}
function removeReadOnlyDirSync(dir: string): void {
  makeWritableRecursiveSync(dir);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

interface CachedPackageEntry {
  readonly key: string;
  readonly dir: string;
  readonly packageDir: string;
  readonly runner: string;
  inUse: number;
  pendingDelete: boolean;
}
const cacheRoots = new Set<string>();
let activeCacheRootPromise: Promise<string> | undefined;
let exitHookRegistered = false;
const packageCache = new Map<string, CachedPackageEntry>();
const inFlightUnpacks = new Map<string, Promise<CachedPackageEntry>>();

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const root of cacheRoots) removeReadOnlyDirSync(root);
    cacheRoots.clear();
  });
}

async function getCacheRoot(allowNobodyTraverse = false): Promise<string> {
  registerExitHook();
  if (!activeCacheRootPromise) {
    const promise = mkdtemp(join(tmpdir(), 'owngate-executor-cache-')).then(async dir => {
      await chmod(dir, allowNobodyTraverse ? 0o755 : 0o700);
      cacheRoots.add(dir);
      return dir;
    });
    activeCacheRootPromise = promise;
    promise.catch(() => { if (activeCacheRootPromise === promise) activeCacheRootPromise = undefined; });
  }
  const root = await activeCacheRootPromise;
  if (allowNobodyTraverse) await chmod(root, 0o755);
  return root;
}

async function writeReadOnlyPackageTree(rootDir: string, packageDir: string, runnerPath: string, files: Map<string, Buffer>): Promise<void> {
  const dirs = new Set<string>([packageDir]);
  for (const [path, bytes] of files) {
    const target = join(packageDir, path);
    let current = dirname(target);
    while (current !== packageDir && current.startsWith(packageDir + '/')) {
      dirs.add(current);
      current = dirname(current);
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { flag: 'wx', mode: 0o444 });
    await chmod(target, 0o444);
  }
  await writeFile(runnerPath, RUNNER, { mode: 0o444, flag: 'wx' });
  await chmod(runnerPath, 0o444);
  const orderedDirs = [...dirs].sort((a, b) => b.length - a.length);
  for (const dir of orderedDirs) await chmod(dir, 0o555);
  await chmod(rootDir, 0o555);
}

function evictOverflowEntries(): void {
  while (packageCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = packageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = packageCache.get(oldestKey)!;
    packageCache.delete(oldestKey);
    oldest.pendingDelete = true;
    if (oldest.inUse === 0) void removeReadOnlyDir(oldest.dir);
  }
}

async function acquireCachedPackage(cacheKey: string, files: Map<string, Buffer>): Promise<CachedPackageEntry> {
  const existing = packageCache.get(cacheKey);
  if (existing) {
    packageCache.delete(cacheKey);
    packageCache.set(cacheKey, existing);
    existing.inUse++;
    return existing;
  }
  let pending = inFlightUnpacks.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const root = await getCacheRoot();
      const staging = await mkdtemp(join(root, 'stage-'));
      const finalDir = join(root, cacheKey);
      try {
        const packageDir = join(staging, 'package');
        const runner = join(staging, 'runner.mjs');
        await mkdir(packageDir, { mode: 0o700 });
        await writeReadOnlyPackageTree(staging, packageDir, runner, files);
        try {
          await rename(staging, finalDir);
        } catch {
          await removeReadOnlyDir(staging);
          const raced = packageCache.get(cacheKey);
          if (raced) return raced;
          await removeReadOnlyDir(finalDir);
          const retryStage = await mkdtemp(join(root, 'stage-'));
          const retryPackage = join(retryStage, 'package');
          const retryRunner = join(retryStage, 'runner.mjs');
          await mkdir(retryPackage, { mode: 0o700 });
          await writeReadOnlyPackageTree(retryStage, retryPackage, retryRunner, files);
          await rename(retryStage, finalDir);
        }
        const entry: CachedPackageEntry = {
          key: cacheKey,
          dir: finalDir,
          packageDir: join(finalDir, 'package'),
          runner: join(finalDir, 'runner.mjs'),
          inUse: 0,
          pendingDelete: false,
        };
        if (cacheRoots.has(root)) {
          packageCache.set(cacheKey, entry);
          evictOverflowEntries();
        } else {
          entry.pendingDelete = true;
        }
        return entry;
      } catch (error) {
        await removeReadOnlyDir(staging);
        throw error;
      }
    })();
    inFlightUnpacks.set(cacheKey, pending);
    void pending.finally(() => { if (inFlightUnpacks.get(cacheKey) === pending) inFlightUnpacks.delete(cacheKey); });
  }
  const entry = await pending;
  if (packageCache.get(cacheKey) === entry) {
    packageCache.delete(cacheKey);
    packageCache.set(cacheKey, entry);
  }
  entry.inUse++;
  return entry;
}

function releaseCachedPackage(entry: CachedPackageEntry): void {
  entry.inUse = Math.max(0, entry.inUse - 1);
  if (entry.pendingDelete && entry.inUse === 0) void removeReadOnlyDir(entry.dir);
}

/** Safely clears all cached unpacked read-only plugin directories and cached ldd entries. */
export async function clearPluginExecutorCache(): Promise<void> {
  await Promise.allSettled([...inFlightUnpacks.values()]);
  const entries = [...packageCache.values()];
  packageCache.clear();
  for (const entry of entries) entry.pendingDelete = true;
  const roots = [...cacheRoots];
  cacheRoots.clear();
  activeCacheRootPromise = undefined;
  lddLibraryCache.clear();
  if (!entries.some(entry => entry.inUse > 0)) {
    await Promise.all(roots.map(root => removeReadOnlyDir(root)));
  } else {
    await Promise.all(entries.filter(entry => entry.inUse === 0).map(entry => removeReadOnlyDir(entry.dir)));
    for (const root of roots) cacheRoots.add(root);
  }
}
function bound(value: number | undefined, fallback: number, ceiling: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > ceiling) throw new Error('Invalid executor limit');
  return result;
}
function pathCheck(path: string): void {
  if (!path || /[\\\x00-\x1f\x7f:]/.test(path) || path.startsWith('/') || path.normalize('NFC') !== path || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid executor package path');
}
function json(value: unknown, limit: number): string {
  const text = JSON.stringify(value);
  if (text === undefined || Buffer.byteLength(text) + 1 > limit) throw new Error('Executor JSON input size limit exceeded');
  return text + '\n';
}
function executionIdentity(value: unknown): PluginExecutionIdentity | undefined {
  if (value === undefined) return undefined;
  return snapshotPluginExecutionIdentity(value);
}
// This file is trusted runner code, separate from the read-only package mount.
const RUNNER = String.raw`
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
for (const key of Object.keys(process.env)) delete process.env[key];
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const codes = ${JSON.stringify(PLUGIN_ERROR_CODES)};
const assertJson = ${assertJson.toString()};
let started = false; let next = 0; const pending = new Map();
lines.on('line', async line => {
  try {
    const message = JSON.parse(line);
    if (started) {
      const resolve = pending.get(message.id);
      if (!resolve || !['httpResult', 'browserResult'].includes(message.type)) throw Error('Invalid broker response');
      pending.delete(message.id); resolve(message); return;
    }
    started = true;
    const adapter = (await import(pathToFileURL('/package/' + message.entrypoint).href)).default;
    if (!adapter || typeof adapter.invoke !== 'function') throw Error('Adapter must export default {invoke}');
    const request = type => async request => {
      const id = ++next;
      const reply = new Promise(resolve => pending.set(id, resolve));
      send({ type, id, request });
      const result = await reply;
      if (!result.ok) {
        if (typeof result.code === 'string' && codes.includes(result.code)) {
          throw { pluginError: 'owngate.plugin-error/v1', code: result.code };
        }
        throw Error(type === 'http' ? 'HTTP broker rejected request' : 'Browser broker rejected request');
      }
      return result.value;
    };
    const context = Object.freeze(message.browser
      ? { browser: Object.freeze({ request: request('browser') }) }
      : { ...(message.config === undefined ? {} : { config: Object.freeze(message.config) }), http: Object.freeze({ targets: Object.freeze(message.httpTargets.map(target => Object.freeze(target))), request: request('http') }) });
    if (!['invoke', 'cancel', 'reconcile'].includes(message.action)) throw Error('Invalid executor action');
    const operation = { capabilityId: message.capabilityId, input: message.input, ...(message.execution === undefined ? {} : { execution: Object.freeze(message.execution) }) };
    if (message.action === 'reconcile' && typeof adapter.reconcile !== 'function') {
      send({ type: 'unsupportedReconcile' }); return;
    }
    const value = message.action === 'cancel'
      ? (typeof adapter.cancel === 'function' ? (await adapter.cancel(operation, context)) === true : false)
      : await adapter[message.action](operation, context);
    try { assertJson(value); }
    catch { send({ type: 'invalidResult' }); return; }
    send({ type: 'result', value });
  } catch (error) {
    send(error && error.pluginError === 'owngate.plugin-error/v1' && codes.includes(error.code)
      ? { type: 'pluginError', code: error.code } : { type: 'error' });
  }
});
`;

/** OS-isolated one-shot execution. No extraction into caller-controlled directories.
 * Requires Linux bubblewrap and prlimit; absence or sandbox failure never falls back to host execution.
 * rlimits supplement namespaces; they are not cgroup aggregate memory/process accounting or a seccomp policy.
 * Callers needing multi-tenant quotas must also supply an external cgroup supervisor. */
export async function executePlugin(options: PluginExecutorOptions): Promise<PluginInvocationResult<unknown>> {
  return invokeModule({ async invoke() { return await executeIsolatedPlugin(options) as PluginInvocationResult<unknown>; } }, undefined, undefined, 'plugin-result');
}

/** Internal lifecycle entry points; callers must supply independently authorized brokers.
 * These do not enable lifecycle declarations or imply remote cancellation on local abort. */
export async function cancelPlugin(options: PluginExecutorOptions): Promise<boolean> {
  return cancelModule({ invoke: async () => { throw new Error('Unexpected invoke'); },
    cancel: async () => await executeIsolatedPlugin(options, 'cancel') === true }, undefined, undefined);
}

export async function reconcilePlugin(options: PluginExecutorOptions): Promise<PluginInvocationResult<unknown> | null> {
  return reconcileModule({ invoke: async () => { throw new Error('Unexpected invoke'); },
    reconcile: async () => await executeIsolatedPlugin(options, 'reconcile') as PluginInvocationResult<unknown> | null }, undefined, undefined, 'plugin-result');
}

async function executeIsolatedPlugin(options: PluginExecutorOptions, action: 'invoke' | 'cancel' | 'reconcile' = 'invoke'): Promise<unknown> {
  options.signal?.throwIfAborted();
  const execution = executionIdentity(options.execution);
  if (options.browserRequest && options.httpRequest) throw new Error('Browser plugins cannot receive HTTP authority');
  if (options.requires !== undefined && (!Array.isArray(options.requires) || options.requires.length > 1 || options.requires.some(value => value !== 'http'))) throw new Error('Unsupported executor runtime requirements');
  if (options.requires?.includes('http') && !options.httpRequest) throw new Error('Required HTTP broker unavailable');
  const timeoutMs = bound(options.timeoutMs, 5000, 60000);
  const outputLimit = bound(options.maxOutputBytes, 256 * 1024, HARD_OUTPUT_BYTES);
  const inputLimit = bound(options.maxInputBytes, 256 * 1024, HARD_INPUT_BYTES);
  const requestLimit = bound(options.maxBrokerRequests, 32, 256);
  if (options.cacheKey !== undefined && (typeof options.cacheKey !== 'string' || !CACHE_KEY_RE.test(options.cacheKey))) {
    throw new Error('Invalid executor cache key');
  }
  pathCheck(options.entrypoint);
  if (!/\.(mjs|js)$/.test(options.entrypoint)) throw new Error('Executor entrypoint must be JavaScript');
  if (options.httpTargets !== undefined && (!Array.isArray(options.httpTargets) || options.httpTargets.length > 11 || options.browserRequest)) throw new Error('Invalid executor HTTP targets');
  const httpTargets = (options.httpTargets ?? []).map(target => {
    if (!target || typeof target !== 'object' || Object.keys(target).some(key => key !== 'method' && key !== 'url') ||
        !HTTP_METHODS.has(target.method) || typeof target.url !== 'string') throw new Error('Invalid executor HTTP target');
    const url = new URL(target.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('Invalid executor HTTP target');
    return { method: target.method, url: url.href };
  });
  let config: Record<string, string | number | boolean> | undefined;
  if (options.config !== undefined) {
    if (options.browserRequest || !options.config || typeof options.config !== 'object' || Array.isArray(options.config)) throw new Error('Invalid executor configuration');
    const entries = Object.entries(options.config);
    if (entries.length > 32 || entries.some(([key, value]) => !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)
      || !(typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && Buffer.byteLength(value) <= 4096)))) throw new Error('Invalid executor configuration');
    config = Object.fromEntries(entries);
    if (Buffer.byteLength(JSON.stringify(config)) > 16384) throw new Error('Executor configuration exceeds limit');
  }
  const input = json({ action, entrypoint: options.entrypoint, capabilityId: options.capabilityId, input: options.input, ...(execution === undefined ? {} : { execution }), browser: !!options.browserRequest, httpTargets, ...(config === undefined ? {} : { config }) }, inputLimit);
  // Snapshot before any await; revalidate even when called with an allegedly verified map.
  const files = new Map<string, Buffer>(); let total = 0;
  for (const [path, bytes] of options.package.files) {
    pathCheck(path); total += bytes.byteLength;
    if (files.size >= 2000 || total > 100 * HARD_BYTES) throw new Error('Executor package size limit exceeded');
    files.set(path, Buffer.from(bytes));
  }
  if (!files.has(options.entrypoint)) throw new Error('Missing executor entrypoint');
  const bwrap = '/usr/bin/bwrap'; const prlimit = '/usr/bin/prlimit';
  await Promise.all([access(bwrap), access(prlimit)]).catch(() => { throw new Error('Plugin isolation unavailable: bubblewrap and prlimit required'); });
  const node = await realpath(process.execPath);
  const libraries = await resolveNodeLibraries(node);
  const drop = options.dropPrivileges === true;
  if (drop && process.getuid?.() !== 0) {
    throw new Error('Plugin executor privilege drop requires uid 0');
  }
  let cachedEntry: CachedPackageEntry | undefined;
  let ephemeralDirectory: string | undefined;
  let packageDir: string;
  let runner: string;
  if (options.cacheKey !== undefined) {
    if (drop) await getCacheRoot(true);
    cachedEntry = await acquireCachedPackage(options.cacheKey, files);
    packageDir = cachedEntry.packageDir;
    runner = cachedEntry.runner;
  } else {
    ephemeralDirectory = await mkdtemp(join(tmpdir(), 'owngate-executor-'));
    packageDir = join(ephemeralDirectory, 'package');
    runner = join(ephemeralDirectory, 'runner.mjs');
    try {
      await mkdir(packageDir, { mode: drop ? 0o755 : 0o700 });
      for (const [path, bytes] of files) {
        const target = join(packageDir, path);
        await mkdir(dirname(target), { recursive: true, mode: drop ? 0o755 : 0o700 });
        await writeFile(target, bytes, { flag: 'wx', mode: drop ? 0o444 : 0o400 });
        if (drop) await chmod(target, 0o444);
      }
      await writeFile(runner, RUNNER, { mode: drop ? 0o444 : 0o400, flag: 'wx' });
      if (drop) {
        await chmod(runner, 0o444);
        await chmod(packageDir, 0o555);
      }
      await chmod(ephemeralDirectory, drop ? 0o755 : 0o700);
    } catch (error) {
      await rm(ephemeralDirectory, { recursive: true, force: true });
      throw error;
    }
  }
  try {
    const sandboxArgs = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL', '--ro-bind', node, '/runtime/node'];
    for (const library of libraries) sandboxArgs.push('--ro-bind', library, library);
    sandboxArgs.push('--ro-bind', packageDir, '/package', '--ro-bind', runner, '/runner.mjs', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/package', '/runtime/node', '--max-old-space-size=64', '--max-semi-space-size=8', '--disable-wasm-trap-handler', '/runner.mjs');
    return await new Promise<unknown>((resolve, reject) => {
      const child = spawn(prlimit, ['--core=0', '--cpu=3', '--as=17179869184', '--nproc=4096', '--nofile=64', '--fsize=1048576', '--', bwrap, ...sandboxArgs], { env: {}, stdio: ['pipe', 'pipe', 'pipe'], detached: true, ...(drop ? { uid: 65534, gid: 65534 } : {}) });
      const controller = new AbortController();
      let stderr = ''; let settled = false; let outputBytes = 0; let responseBytes = Buffer.byteLength(input); let buffer = Buffer.alloc(0); let requests = 0; let active = false;
      const kill = (): void => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } } };
      const pending = new Set<Promise<void>>();
      let closed = false;
      const finish = (error?: Error, value?: unknown): void => {
        if (settled) return;
        settled = true; clearTimeout(timer); controller.abort(); kill();
        options.signal?.removeEventListener('abort', aborted);
        // A killed child cannot cancel a host DOM read. Drain it before the caller releases its lease.
        void (async () => {
          if (!closed) await new Promise<void>(done => child.once('close', () => done()));
          await Promise.allSettled([...pending]);
          error ? reject(error) : resolve(value);
        })();
      };
      const aborted = (): void => finish(new Error('Plugin execution aborted'));
      const timer = setTimeout(() => finish(new Error('Plugin execution timed out')), timeoutMs);
      options.signal?.addEventListener('abort', aborted, { once: true });
      if (options.signal?.aborted) aborted();
      child.on('error', error => finish(new Error(`Plugin isolation unavailable: ${error.message}`)));
      child.stdin.on('error', () => { if (!settled) finish(new Error('Plugin IPC closed')); });
      child.on('close', () => { closed = true; if (!settled) finish(new Error(`Plugin sandbox exited without a result: ${stderr}`)); });
      const account = (chunk: Buffer): boolean => {
        outputBytes += chunk.length;
        if (outputBytes > outputLimit) { finish(new Error('Plugin output size limit exceeded')); return false; }
        return !settled;
      };
      child.stderr.on('data', (chunk: Buffer) => { if (account(chunk)) stderr += chunk.toString(); });
      const message = async (line: Buffer): Promise<void> => {
        try {
          const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid plugin protocol');
          const packet = raw as Record<string, unknown>;
          if (packet['type'] === 'unsupportedReconcile') {
            if (action !== 'reconcile' || active || Object.keys(packet).length !== 1) throw new Error('Invalid plugin lifecycle protocol');
            finish(new PluginModuleError('MODULE_RECONCILE_UNSUPPORTED')); return;
          }
          if (packet['type'] === 'invalidResult') {
            if (active || Object.keys(packet).length !== 1) throw new Error('Invalid plugin result protocol');
            finish(new PluginModuleError('MODULE_RESULT_INVALID')); return;
          }
          if (packet['type'] === 'pluginError') {
            if (active || Object.keys(packet).some(key => key !== 'type' && key !== 'code') || !PLUGIN_ERROR_CODES.includes(packet['code'] as PluginErrorCode)) throw new Error('Invalid plugin error protocol');
            finish(new PluginError(packet['code'] as PluginErrorCode)); return;
          }
          if (packet['type'] === 'result') {
            if (active) throw new Error('Plugin completed during broker request');
            if (!Object.hasOwn(packet, 'value') || Object.keys(packet).some(key => key !== 'type' && key !== 'value')) throw new Error('Invalid plugin result protocol');
            finish(undefined, packet['value']); return;
          }
          if (!['http', 'browser'].includes(packet['type'] as string) || active || !Number.isSafeInteger(packet['id']) || packet['id'] !== requests + 1 || ++requests > requestLimit) throw new Error('Invalid plugin protocol or broker request limit exceeded');
          if (!Object.hasOwn(packet, 'request') || Object.keys(packet).some(key => key !== 'type' && key !== 'id' && key !== 'request')) throw new Error('Invalid plugin broker protocol');
          active = true;
          let response: object;
          try {
            const broker = packet['type'] === 'browser' ? options.browserRequest : options.httpRequest;
            if (!broker) throw new Error('Host broker unavailable');
            const value = await broker(packet['request'], controller.signal);
            response = { type: `${packet['type']}Result`, id: packet['id'], ok: true, value: value === undefined ? null : value };
          } catch (error) {
            response = error instanceof PluginError
              ? { type: `${packet['type']}Result`, id: packet['id'], ok: false, code: error.code }
              : { type: `${packet['type']}Result`, id: packet['id'], ok: false };
          }
          if (settled) return;
          const encoded = json(response, inputLimit); responseBytes += Buffer.byteLength(encoded);
          if (responseBytes > inputLimit) throw new Error('Executor broker response size limit exceeded');
          active = false; child.stdin.write(encoded);
        } catch (error) { finish(error instanceof Error ? error : new Error('Invalid plugin protocol')); }
      };
      child.stdout.on('data', (chunk: Buffer) => {
        if (!account(chunk)) return;
        buffer = Buffer.concat([buffer, chunk]);
        let newline: number;
        while (!settled && (newline = buffer.indexOf(10)) >= 0) {
          const line = buffer.subarray(0, newline); buffer = buffer.subarray(newline + 1);
          const task = message(line);
          pending.add(task);
          void task.finally(() => pending.delete(task));
        }
      });
      child.stdin.write(input);
    });
  } finally {
    if (cachedEntry) releaseCachedPackage(cachedEntry);
    if (ephemeralDirectory) await removeReadOnlyDir(ephemeralDirectory);
  }
}
