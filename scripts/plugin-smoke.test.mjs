import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');

// Run the actual smoke programs; only app imports and display prerequisites are controlled.
// These checks prove failure reporting and cleanup, not plugin or browser execution.
async function fixture(t, runtime, scenario) {
  const directory = await mkdtemp(join(tmpdir(), 'owngate-plugin-smoke-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const temporary = join(directory, 'temporary'), events = join(directory, 'events.jsonl');
  await mkdir(temporary);
  const stub = join(directory, 'app.mjs'), hook = join(directory, 'hook.mjs');
  await writeFile(stub, String.raw`
import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
const record = (event, detail = {}) => appendFileSync(process.env.CONTROL_EVENTS, JSON.stringify({event, ...detail}) + '\n');
function created(path) {
  assert(existsSync(path), 'Smoke fixture directory must already exist');
  record('fixture.created', {path});
}
function app(role) {
  const server = createServer((_request, response) => {
    record(role + '.request');
    response.writeHead(500, {'content-type': 'application/json'});
    response.end('{"code":"CONTROLLED_SMOKE_FAILURE"}');
  });
  return {
    async listen(options) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.host, resolve);
      });
      record(role + '.listen');
      return 'http://127.0.0.1:' + server.address().port;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      record(role + '.close');
      if (role === 'server' && ['cleanup', 'assertion_cleanup'].includes(process.env.CONTROL_SCENARIO)) throw Error('CONTROLLED_SMOKE_CLOSE_FAILURE');
    },
  };
}
export async function buildServer(options) {
  if (process.env.CONTROL_RUNTIME === 'grant') created(dirname(options.dbPath));
  record('server.build');
  if (process.env.CONTROL_RUNTIME === 'grant' && process.env.CONTROL_SCENARIO === 'startup') throw Error('CONTROLLED_SMOKE_STARTUP_FAILURE');
  return {app: app('server'), taskService: {async start() { record('tasks.start'); }}, domainService: {start() { record('domains.start'); }}};
}
export async function buildBrowserServer() {
  record('worker.build');
  if (process.env.CONTROL_SCENARIO === 'startup') throw Error('CONTROLLED_SMOKE_STARTUP_FAILURE');
  return {app: app('worker')};
}
export async function successfulMain(path) {
  created(path);
  const backend = {app: app('server')};
  await backend.app.listen({host: '127.0.0.1', port: 0});
  let worker;
  if (process.env.CONTROL_RUNTIME === 'browser') {
    worker = app('worker');
    await worker.listen({host: '127.0.0.1', port: 0});
  }
  record('main.success');
  return {backend, worker};
}
export class SessionManager { constructor(profiles) { created(dirname(profiles)); } }
export class BrowserPool {}
export function createBrowserClient() { return {async runtimeStatus() { record('worker.status'); return {browser_plugins: true}; }}; }
export function totpAt() { throw Error('Unexpected TOTP execution in failure control'); }
export function createPluginPackage() { throw Error('Unexpected package execution in failure control'); }
`);
  await writeFile(hook, String.raw`
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const base = pathToFileURL(process.env.CONTROL_ROOT + '/');
const targets = new Set([
  'apps/server/dist/main.js', 'apps/server/dist/browser-client.js', 'apps/server/dist/auth/totp.js',
  'apps/browser/dist/main.js', 'apps/browser/dist/session.js',
  'packages/browser-runtime/dist/index.js', 'packages/connector-runtime/dist/index.js',
].map(path => new URL(path, base).href));
const smokes = new Set(['scripts/plugin-grant-smoke.mjs', 'scripts/plugin-browser-lifecycle-smoke.mjs'].map(path => new URL(path, base).href));
registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = new URL(specifier, context.parentURL ?? base).href;
    return targets.has(target) ? {url: new URL('./app.mjs', import.meta.url).href, shortCircuit: true} : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!smokes.has(url) || !['success', 'cleanup'].includes(process.env.CONTROL_SCENARIO)) return result;
    const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
    const start = source.indexOf('\ntry {\n'), end = source.indexOf('\n} catch (error) {', start);
    if (start < 0 || end <= start) throw Error('Smoke main/cleanup boundary changed');
    // Retain success reporting even if it incorrectly precedes catch/finally.
    const reporting = source.indexOf('\n  console.log(', start);
    const workflowEnd = reporting >= 0 && reporting < end ? reporting : end;
    const assignment = process.env.CONTROL_RUNTIME === 'grant' ? '{backend}' : '{backend, worker}';
    const controlled = '\ntry {\n  const control = await import(' + JSON.stringify(new URL('./app.mjs', import.meta.url).href) + ');\n  (' + assignment + ' = await control.successfulMain(temp));\n';
    return {...result, source: source.slice(0, start) + controlled + source.slice(workflowEnd)};
  },
});
if (process.env.CONTROL_RUNTIME === 'browser') {
  childProcess.spawnSync = (command, args) => {
    if ((command === 'Xvfb' && args?.join() === '-help') || (command === 'xdpyinfo' && args?.join() === '-version')) {
      appendFileSync(process.env.CONTROL_EVENTS, JSON.stringify({event: 'prerequisite', command}) + '\n');
      return {status: 0};
    }
    throw Error('Unexpected process execution in failure control');
  };
  syncBuiltinESMExports();
}
`);
  let result;
  try {
    result = await exec(process.execPath, ['--import', hook, join(root, 'scripts', runtime === 'grant' ? 'plugin-grant-smoke.mjs' : 'plugin-browser-lifecycle-smoke.mjs')], {
      cwd: root, timeout: 15000, env: {...process.env, NODE_OPTIONS: '', TMPDIR: temporary, TMP: temporary, TEMP: temporary,
        CONTROL_ROOT: root, CONTROL_EVENTS: events, CONTROL_RUNTIME: runtime, CONTROL_SCENARIO: scenario},
    });
    result.code = 0;
  } catch (error) { result = error; }
  assert.equal(result.code, scenario === 'success' ? 0 : 1, result.stderr);
  assert.notEqual(result.killed, true, 'Smoke must exit on its own, not hit the subprocess timeout');
  if (scenario === 'success') {
    assert.match(result.stdout, /smoke passed/i);
    assert.equal(result.stderr, '');
  } else {
    assert.doesNotMatch(result.stdout, /smoke passed/i);
    if (scenario === 'startup') assert.match(result.stderr, /CONTROLLED_SMOKE_STARTUP_FAILURE/);
    else if (scenario !== 'cleanup') assert.match(result.stderr, /\/auth\/bootstrap: HTTP 500/);
    if (['cleanup', 'assertion_cleanup'].includes(scenario)) assert.match(result.stderr, /CONTROLLED_SMOKE_CLOSE_FAILURE/);
    if (scenario === 'cleanup') assert.doesNotMatch(result.stderr, /CONTROLLED_SMOKE_FAILURE|HTTP 500/);
  }
  const recorded = (await readFile(events, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const created = recorded.filter(value => value.event === 'fixture.created');
  assert.equal(created.length, 1, 'The actual smoke must reach fixture setup before the injected failure');
  assert.equal(resolve(created[0].path, '..'), temporary);
  assert.deepEqual(await readdir(temporary), [], 'Smoke must remove its fixture even when app cleanup throws');
  const eventNames = recorded.map(value => value.event);
  if (['success', 'cleanup'].includes(scenario)) {
    assert.equal(eventNames.filter(value => value === 'main.success').length, 1);
    assert(!eventNames.some(value => value.endsWith('.request')), 'Isolated cleanup controls must not fail an HTTP assertion first');
    assert(eventNames.indexOf('main.success') < eventNames.indexOf('server.close'));
  }
  assert.equal(eventNames.filter(value => value === 'server.close').length, scenario === 'startup' ? 0 : 1);
  if (runtime === 'browser') {
    assert.deepEqual(recorded.filter(value => value.event === 'prerequisite').map(value => value.command), ['Xvfb', 'xdpyinfo']);
    assert.equal(eventNames.filter(value => value === 'worker.close').length, scenario === 'startup' ? 0 : 1);
    if (scenario !== 'startup') assert(eventNames.indexOf('worker.close') > eventNames.indexOf('server.close'));
  }
}

for (const runtime of ['grant', 'browser']) {
  for (const scenario of ['startup', 'assertion', 'assertion_cleanup', 'cleanup', 'success']) {
    test(`${runtime} socket smoke reports ${scenario} outcome and removes fixtures`, async t => {
      await fixture(t, runtime, scenario);
    });
  }
}
