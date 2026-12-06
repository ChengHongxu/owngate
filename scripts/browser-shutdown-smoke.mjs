#!/usr/bin/env node
// Actual browser entrypoint, signed package RPC, real Chromium and OS sandbox.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { compilePluginBundle, createPluginPackage, pluginDigest } from '../packages/connector-runtime/dist/index.js';
import { createBrowserClient } from '../apps/server/dist/browser-client.js';

const temp = await mkdtemp(join(tmpdir(), 'owngate-browser-shutdown-'));
const secret = randomBytes(32).toString('hex');
const identities = new Map();
let child, exited, output = '', exitResult;
const identity = pid => {
  try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19]; }
  catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return undefined; throw error; }
};
const waitFor = async (check, label, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw Error(`${label} timed out\n${output}`);
    await delay(25);
  }
};
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
let navigationEntered;
const page = createServer((request, response) => {
  if (request.url === '/stalled-login') { navigationEntered?.(); return; }
  response.end('<html><body>Shutdown fixture</body></html>');
});
let pending, pendingProbe;
try {
  const targetOrigin = `http://127.0.0.1:${await listen(page)}`;
  const reservation = createServer(); const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const launch = async () => {
    exitResult = undefined;
    child = spawn(process.execPath, [fileURLToPath(new URL('../apps/browser/dist/main.js', import.meta.url))], {
      env: { ...process.env, BROWSER_RPC_PORT: String(port), BROWSER_RPC_SECRET: secret,
        BROWSER_PROFILES_DIR: join(temp, 'profiles'), BROWSER_EGRESS_PROXY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', value => { output += value; });
    child.stderr.on('data', value => { output += value; });
    exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => { exitResult = { code, signal }; resolve(exitResult); });
    });
    await waitFor(async () => {
      if (exitResult) throw Error(`Browser exited during startup: ${JSON.stringify(exitResult)}\n${output}`);
      try { return (await fetch(baseUrl + '/v1/health', { signal: AbortSignal.timeout(500) })).ok; } catch { return false; }
    }, 'browser startup');
  };
  const baseUrl = `http://127.0.0.1:${port}`;
  await launch();
  const keys = generateKeyPairSync('ed25519');
  const grant = { origins: [targetOrigin], selectors: ['.never-present'], target: targetOrigin + '/account' };
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/shutdown-browser', name: 'Shutdown browser', version: '1.0.0',
    connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'browser', entrypoint: 'dist/adapter.mjs', browser: { 'account.read': grant } } }] };
  const definition = { connector: 'fixture', title: 'Shutdown browser', version: '1.0.0', access: 'browser',
    capabilities: [{ id: 'account.read', title: 'Read account', kind: 'query', effect: 'read', cache: null,
      request: { method: 'ADAPTER', path: '/account' }, output: { value: { from: '$.value', type: 'string' } } }] };
  const code = `export default {async invoke(_input,context){const value=await context.browser.request({operation:'text',selector:'.never-present'});return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:value}}}}`;
  const files = new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))], ['connector.json', Buffer.from(JSON.stringify(definition))], ['dist/adapter.mjs', Buffer.from(code)]]);
  const compiled = compilePluginBundle(createPluginPackage(files, { signingKey: keys.privateKey }), { trustedKeys: { example: [keys.publicKey] } });
  const content = { version: 1, connector_id: compiled.connectors[0].id, capability_id: 'account.read', release_digest: compiled.digest,
    entrypoint: 'dist/adapter.mjs', grant, files: Object.fromEntries([...compiled.package.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')])) };
  const client = createBrowserClient({ baseUrl, secret });
  await client.importCookies('shutdown-browser', [{ name: 'fixture_session', value: 'retained', domain: '127.0.0.1', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 }]);
  const loginProbe = { connection_id: 'shutdown-browser', login_url: targetOrigin + '/login',
    success_when: [{ type: 'cookie', name: 'fixture_session', domain: '127.0.0.1' }], deadline_ms: 5000 };
  assert.equal((await client.probe(loginProbe)).status, 'supported');
  pending = client.check({ connection_id: 'shutdown-browser', connector_id: content.connector_id, exec_id: 'shutdown-execution',
    capability: 'account.read', params: {}, deadline_ms: 30000, plugin_runtime: { ...content, digest: pluginDigest(content) } });
  // Attach rejection handling immediately, including on assertion failure.
  let invocationResult, invocationError;
  pending.then(value => { invocationResult = value; }, error => { invocationError = error; });
  let sandbox;
  await waitFor(async () => {
    if (invocationError) throw invocationError;
    if (invocationResult) throw Error(`Invocation completed before sandbox observation: ${JSON.stringify(invocationResult)}\n${output}`);
    const children = (await readFile(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number);
    for (const pid of children) {
      const start = identity(pid); if (start) identities.set(pid, start);
      try {
        const command = await readFile(`/proc/${pid}/cmdline`, 'utf8');
        if (command.includes('/runner.mjs')) sandbox = pid;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return sandbox !== undefined;
  }, 'active browser adapter sandbox');
  // Allow the adapter to enter its bounded missing-selector DOM read.
  await delay(150);
  child.kill('SIGTERM');
  await delay(75);
  assert.equal(exitResult, undefined, 'DOM cleanup should still be draining before the repeated signal');
  child.kill('SIGTERM');
  await waitFor(() => exitResult !== undefined, 'browser SIGTERM exit', 5000);
  assert.deepEqual(await exited, { code: 0, signal: null });
  const result = await pending;
  assert.equal(result.status, 'error', 'Cancelled execution must not report success');
  await waitFor(() => [...identities].every(([pid, start]) => identity(pid) !== start), 'captured browser child cleanup', 5000);
  assert.notEqual(identity(sandbox), identities.get(sandbox), 'Adapter sandbox must disappear');
  await launch();
  assert.equal((await client.probe(loginProbe)).status, 'supported', 'Restart must recover the same profile cookie');
  const restartedChildren = (await readFile(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number);
  assert.ok(restartedChildren.length > 0, 'Restart probe must launch browser children');
  for (const pid of restartedChildren) {
    const start = identity(pid); if (start) identities.set(pid, start);
  }
  const navigationStarted = new Promise(resolve => { navigationEntered = resolve; });
  pendingProbe = client.probe({ connection_id: 'shutdown-browser', login_url: targetOrigin + '/stalled-login',
    success_when: [{ type: 'url_not_contains', pattern: '/stalled-login' }], deadline_ms: 60000 });
  pendingProbe.catch(() => {});
  await Promise.race([navigationStarted, delay(5000).then(() => { throw Error('Stalled probe did not reach upstream'); })]);
  child.kill('SIGTERM');
  await waitFor(() => exitResult !== undefined, 'restarted browser SIGTERM exit', 5000);
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.equal((await pendingProbe).status, 'error', 'Interrupted navigation must not report supported');
  await waitFor(() => [...identities].every(([pid, start]) => identity(pid) !== start), 'restarted browser child cleanup', 5000);
  console.log('Browser entrypoint shutdown smoke passed: signed package RPC, real Chromium, active sandbox cancellation, repeated SIGTERM, captured child identity cleanup, immediate same-port restart, retained profile cookie and stalled probe navigation interruption.');
} finally {
  if (child && !exitResult) { child.kill('SIGKILL'); await exited; }
  for (const [pid, start] of identities) if (identity(pid) === start) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  await Promise.allSettled([pending, pendingProbe].filter(Boolean));
  page.closeAllConnections(); await new Promise(resolve => page.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
