#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ok } from '../packages/core/dist/index.js';
import { RuntimeAuth } from '../packages/runtime-http/dist/index.js';
import { createPluginPackage } from '../packages/connector-runtime/dist/index.js';
import { totpAt } from '../apps/server/dist/auth/totp.js';

// Real server entrypoint and inbound socket, with a signed remote RPC fixture.
// The fixture holds execution until cancellation, then completes restarted work.
// It is not an executor isolation test and cannot prove remote process termination.
const temp = await mkdtemp(join(tmpdir(), 'owngate-runtime-shutdown-'));
const secret = randomBytes(32).toString('hex');
const key = randomBytes(32).toString('hex');
const password = randomBytes(24).toString('hex');
const auth = new RuntimeAuth(secret);
let child, childExit, output = '', cookie = '', origin, remote, probeRemote, slowSocket;
const workers = new Map();
const processIdentity = pid => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm can contain spaces and parentheses; starttime is field 22.
    return stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19];
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return undefined;
    throw error;
  }
};
let entered, sawRequest = false, disconnected = false, runtimeRequests = 0, completeRuntime = false;
const requestStarted = new Promise(resolve => { entered = resolve; });
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const waitFor = async (check, label, timeout = 10000) => {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out\n${output}`);
    await delay(25);
  }
};
const call = async (path, body, headers = {}, method = 'POST', allowError = false) => {
  const response = await fetch(origin + path, {
    method, signal: AbortSignal.timeout(10000),
    headers: { origin, ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const session = response.headers.getSetCookie().find(value => value.startsWith('og_session='));
  if (session) cookie = session.split(';')[0];
  const value = await response.json();
  assert(allowError || response.ok, `${path}: HTTP ${response.status}: ${JSON.stringify(value)}`);
  return value;
};
const start = async env => {
  output = '';
  child = spawn(process.execPath, [fileURLToPath(new URL('../apps/server/dist/main.js', import.meta.url))], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', value => { output += value; });
  child.stderr.on('data', value => { output += value; });
  let exit;
  childExit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => { exit = { code, signal }; resolve(exit); });
  });
  await waitFor(() => {
    if (exit) throw new Error(`Server exited during startup: ${JSON.stringify(exit)}\n${output}`);
    return output.includes('owngate-server listening on port');
  }, 'server startup');
  assert.equal((await call('/health', undefined, {}, 'GET')).ok, true);
};
try {
  remote = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString();
      if (!auth.verify(request.headers, 'POST', '/v1/execute', body)) {
        response.writeHead(401).end(); return;
      }
      const job = JSON.parse(body);
      assert.equal(job.connection.connector_id, 'shutdown-fixture');
      assert.equal(job.capability.id, 'items.read');
      sawRequest = true;
      runtimeRequests++;
      response.once('close', () => { disconnected = true; });
      entered();
      if (completeRuntime) {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(ok({ count: 7 }, {
          connection_id: job.connection.id, connection_label: 'Shutdown fixture',
          capability_id: job.capability.id, support: { status: 'supported' },
        })));
      }
      // Otherwise keep the response pending until cancellation closes this socket.
    } catch (error) { response.writeHead(500).end(String(error)); }
  });
  const runtimePort = await listen(remote);
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  const connectors = join(temp, 'connectors');
  await mkdir(join(connectors, 'shutdown-fixture'), { recursive: true });
  await writeFile(join(connectors, 'shutdown-fixture', 'manifest.yaml'), JSON.stringify({
    connector: 'shutdown-fixture', title: 'Shutdown fixture', version: '1.0.0', access: 'official_api',
    http: { base: 'https://example.invalid', timeout_ms: 30000 },
    capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', cache: null,
      request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }],
  }));
  const env = { ...process.env, NODE_ENV: 'production', DEV_SKIP_AUTH: '0', LOG_LEVEL: 'silent',
    PORT: String(port), DB_PATH: join(temp, 'smoke.db'), MASTER_KEY_HEX: key, MASTER_KEY_HEX_FILE: '',
    CONNECTORS_DIR: connectors, OWNGATE_ORIGIN: origin, OWNGATE_REQUIRE_MFA: 'true',
    HTTP_RUNTIME_URL: `http://127.0.0.1:${runtimePort}`, HTTP_RUNTIME_SECRET: secret, HTTP_RUNTIME_SECRET_FILE: '',
    HTTP_BROKER_ORIGIN: origin, BROWSER_RPC_URL: 'http://127.0.0.1:1',
    OWNGATE_DOMAIN_CONNECTORS_DIR: '', OWNGATE_PLUGIN_TRUST_FILE: '' };
  // Do not inherit Vitest's scheduler suppression when invoked by a test runner.
  delete env.VITEST;
  await start(env);
  await call('/auth/bootstrap', { username: 'shutdown-smoke', password });
  await call('/auth/mfa/setup', { password });
  const { secretBase32 } = await call('/auth/totp/enroll', {});
  const code = () => totpAt(secretBase32, Math.floor(Date.now() / 1000));
  await call('/auth/totp/confirm', { code: code() });
  await call('/auth/step-up/totp', { code: code(), password });
  const connection = await call('/admin/connections', { connector_id: 'shutdown-fixture', label: 'Shutdown fixture', config: {} });
  const client = await call('/admin/clients', { label: 'Shutdown smoke client' });
  await call('/admin/grants', { client_id: client.id, connection_id: connection.id, capabilities: ['items.read'] });
  // Observe rejection immediately so cleanup cannot produce an unhandled promise.
  const pending = call('/api/invoke', { connection_id: connection.id, capability_id: 'items.read', input: {}, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' }, 'POST', true).then(value => ({ value }), error => ({ error: String(error) }));
  await Promise.race([requestStarted, delay(5000).then(() => { throw new Error(`Invocation did not reach runtime\n${output}`); })]);
  assert(sawRequest);
  const shutdownAt = Date.now();
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'SIGTERM exit', 5000).catch(async error => {
    const status = await Promise.race([pending, delay(50).then(() => 'still pending')]);
    throw new Error(`${error.message}\nRPC disconnected: ${disconnected}; inbound: ${JSON.stringify(status)}`);
  });
  const exit = await childExit;
  assert.deepEqual(exit, { code: 0, signal: null });
  assert(Date.now() - shutdownAt < 5000, 'shutdown waited for the remote execution deadline');
  const outcome = await pending;
  assert(!outcome.error, `Inbound invocation failed: ${outcome.error}`);
  assert.equal(outcome.value.error.code, 'CONNECTOR_CRASHED');
  await waitFor(() => disconnected, 'remote RPC disconnect');
  // Immediate reacquisition proves the real entrypoint released its DB lease.
  cookie = '';
  await start(env);
  const connections = await call('/api/connections', undefined, { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  assert(JSON.stringify(connections).includes(connection.id), 'ordinary connection/client grant did not survive restart');
  // Exercise the onReady task scheduler through the public connection API.
  // No test-only tick or service reference can dispatch this accepted task.
  const requestsBeforeTask = runtimeRequests;
  const ticket = await call('/api/tasks', { connection_id: connection.id, capability_id: 'items.read', input: {}, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' });
  assert.equal(ticket.status, 'pending');
  assert.match(ticket.task_id, /^tsk_/);
  await waitFor(() => runtimeRequests > requestsBeforeTask, 'automatic task dispatch', 5000);
  const running = await call(`/api/tasks/${ticket.task_id}`, undefined, { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  assert.equal(running.status, 'running');
  const scheduledShutdownAt = Date.now();
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'scheduled task shutdown', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  assert(Date.now() - scheduledShutdownAt < 5000, 'scheduled task waited for remote deadline');
  cookie = '';
  completeRuntime = true;
  const requestsBeforeRecovery = runtimeRequests;
  await start(env);
  const persistedTask = await call(`/api/tasks/${ticket.task_id}`, undefined, { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  assert.equal(persistedTask.task_id, ticket.task_id);
  assert(['running', 'pending', 'success'].includes(persistedTask.status), 'interrupted task lost its recovery state');
  // Shutdown may persist a retry before TaskService stops, or leave a running
  // lease. Allow the production 30-second lease to expire when needed; do not
  // edit the database or trigger recovery through internal services.
  let recoveredTask = persistedTask;
  const recoveryDeadline = Date.now() + 40000;
  while (recoveredTask.status !== 'success') {
    assert(['running', 'pending'].includes(recoveredTask.status),
      `Recovery ended unexpectedly: ${JSON.stringify(recoveredTask)}`);
    assert(Date.now() < recoveryDeadline, `Automatic task recovery timed out\n${output}`);
    await delay(250);
    recoveredTask = await call(`/api/tasks/${ticket.task_id}`, undefined,
      { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  }
  assert.equal(runtimeRequests, requestsBeforeRecovery + 1, 'expected one recovered runtime dispatch');
  assert.equal(recoveredTask.attempts, 2);
  assert.equal(recoveredTask.result.outcome, 'success');
  assert.deepEqual(recoveredTask.result.data, { count: 7 });
  const recoveryEvents = await call(`/api/tasks/${ticket.task_id}/events`, undefined,
    { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  const restartTransitions = recoveryEvents.events.filter(event =>
    event.event === 'recovered' || event.event === 'retry_scheduled');
  assert.equal(restartTransitions.length, 1, 'expected one lease recovery or shutdown retry');
  assert(recoveryEvents.events.some(event => event.event === 'finished'));
  // Keep an inbound request body incomplete while shutdown starts. Waiting for
  // the raw HTTP 100 response proves Node accepted its headers before SIGTERM.
  slowSocket = connect({ host: '127.0.0.1', port });
  slowSocket.on('error', () => {});
  slowSocket.resume();
  const accepted = new Promise((resolve, reject) => {
    let received = '';
    slowSocket.on('data', data => {
      received += data.toString();
      if (received.includes('100 Continue')) resolve();
    });
    slowSocket.once('error', reject);
    slowSocket.once('connect', () => slowSocket.write(
      `POST /api/invoke HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n{`,
    ));
  });
  await Promise.race([accepted, delay(5000).then(() => { throw new Error('Incomplete request was not accepted'); })]);
  const drainAt = Date.now();
  assert(child.kill('SIGTERM'));
  await delay(150);
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'bounded incomplete request drain', 15000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  assert(Date.now() - drainAt >= 9000, 'incomplete request did not exercise the drain deadline');
  cookie = '';
  await start(env);
  const restored = await call('/api/connections', undefined, { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  assert(JSON.stringify(restored).includes(connection.id), 'connection access lost after bounded drain');
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'final SIGTERM exit', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  // Exercise the actual local HTTP worker and its in-flight host broker, using
  // only an explicitly permitted disposable loopback upstream.
  let localEntered, localDisconnected = false;
  const localStarted = new Promise(resolve => { localEntered = resolve; });
  await new Promise(resolve => remote.close(resolve));
  remote = createServer((request, response) => {
    assert.equal(request.url, '/items');
    response.once('close', () => { localDisconnected = true; });
    localEntered();
  });
  const upstreamOrigin = `http://127.0.0.1:${await listen(remote)}`;
  const manifestPath = join(connectors, 'shutdown-fixture', 'manifest.yaml');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.http.base = upstreamOrigin;
  await writeFile(manifestPath, JSON.stringify(manifest));
  cookie = '';
  await start({ ...env, HTTP_RUNTIME_URL: '', HTTP_PRIVATE_ORIGINS: upstreamOrigin });
  const localPending = call('/api/invoke', { connection_id: connection.id, capability_id: 'items.read', input: {}, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' }, 'POST', true).then(value => ({ value }), error => ({ error: String(error) }));
  await Promise.race([localStarted, delay(5000).then(() => { throw new Error(`Local worker did not reach upstream\n${output}`); })]);
  // Linux exposes the direct worker identities; wait for actual process exit,
  // not just closure of its IPC channel or the inbound response.
  const workerPids = (await readFile(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number);
  for (const pid of workerPids) {
    const identity = processIdentity(pid);
    if (identity !== undefined) workers.set(pid, identity);
  }
  assert(workers.size >= 1, 'expected a local HTTP worker subprocess');
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'local worker SIGTERM exit', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  const localOutcome = await localPending;
  assert(!localOutcome.error, `Local inbound invocation failed: ${localOutcome.error}`);
  assert.equal(localOutcome.value.error.code, 'CONNECTOR_CRASHED');
  await waitFor(() => localDisconnected, 'local broker upstream disconnect');
  await waitFor(() => [...workers].every(([pid, identity]) => processIdentity(pid) !== identity), 'local worker process exit');
  // Install a signed code package through the ordinary administration flow.
  // Reaching the broker upstream proves its adapter entered the OS sandbox.
  workers.clear();
  const keys = generateKeyPairSync('ed25519');
  const trustPath = join(temp, 'trust.json');
  await writeFile(trustPath, JSON.stringify({ example: [keys.publicKey.export({ type: 'spki', format: 'pem' })] }));
  const codeEnv = { ...env, HTTP_RUNTIME_URL: '', HTTP_PRIVATE_ORIGINS: upstreamOrigin, OWNGATE_PLUGIN_TRUST_FILE: trustPath };
  cookie = '';
  await start(codeEnv);
  await call('/auth/login', { username: 'shutdown-smoke', password, totp: code() });
  await call('/auth/step-up/totp', { code: code(), password });
  const archive = createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/shutdown', name: 'Shutdown code fixture', version: '1.0.0',
      connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs', requires: ['http'] } }] }))],
    ['connector.json', Buffer.from(JSON.stringify({ connector: 'fixture', title: 'Shutdown code fixture', version: '1.0.0', access: 'official_api',
      http: { base: upstreamOrigin, timeout_ms: 30000 }, capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', cache: null,
        request: { method: 'ADAPTER', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } }] }))],
    ['dist/adapter.mjs', Buffer.from('export default {async invoke(request,context){await context.http.request(context.http.targets[0]);return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{count:1}}}}}')],
  ]), { signingKey: keys.privateKey }).toString('base64');
  const plan = await call('/admin/plugin-plans', { archive_base64: archive, enabled_capabilities: ['items.read'] });
  await call(`/admin/plugin-plans/${plan.planId}/apply`, { digest: plan.digest });
  const codeConnection = await call('/admin/connections', { connector_id: 'example/shutdown:fixture', label: 'Shutdown code fixture', config: {} });
  await call('/admin/grants', { client_id: client.id, connection_id: codeConnection.id, capabilities: ['items.read'] });
  localDisconnected = false;
  const codeStarted = new Promise(resolve => { localEntered = resolve; });
  const codePending = call('/api/invoke', { connection_id: codeConnection.id, capability_id: 'items.read', input: {}, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' }, 'POST', true).then(value => ({ value }), error => ({ error: String(error) }));
  await Promise.race([codeStarted, delay(5000).then(() => { throw new Error(`Code sandbox did not reach upstream\n${output}`); })]);
  const codePids = (await readFile(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number);
  for (const pid of codePids) {
    const identity = processIdentity(pid);
    if (identity !== undefined) workers.set(pid, identity);
  }
  assert(workers.size >= 1, 'expected an isolated code subprocess');
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'code sandbox SIGTERM exit', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  const codeOutcome = await codePending;
  assert(!codeOutcome.error, `Code inbound invocation failed: ${codeOutcome.error}`);
  assert.equal(codeOutcome.value.error.code, 'CONNECTOR_CRASHED');
  await waitFor(() => localDisconnected, 'code broker upstream disconnect');
  await waitFor(() => [...workers].every(([pid, identity]) => processIdentity(pid) !== identity), 'code sandbox process exit');
  cookie = '';
  await start(codeEnv);
  const codeRestored = await call('/api/connections', undefined, { authorization: `Bearer ${client.token}`, cookie: '' }, 'GET');
  assert(JSON.stringify(codeRestored).includes(codeConnection.id), 'installed code connection access lost after shutdown');
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'code restart SIGTERM exit', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  // A declared login target on an ordinary connection participates in the
  // production startup probe; no manual probe endpoint or internal tick is used.
  await mkdir(join(connectors, 'probe-fixture'));
  await writeFile(join(connectors, 'probe-fixture', 'manifest.yaml'), JSON.stringify({
    connector: 'probe-fixture', title: 'Probe fixture', version: '1.0.0', access: 'official_api',
    http: { base: 'https://example.invalid', timeout_ms: 30000 },
    login: { url: 'https://example.invalid/login', success_when: { any: [{ cookie: { name: 'session', domain: 'example.invalid' } }] }, whoami: 'identity.read' },
    capabilities: [{ id: 'identity.read', title: 'Identity', kind: 'query', effect: 'read', cache: null,
      request: { method: 'GET', path: '/identity' }, output: { count: { from: '$.count', type: 'number' } } }],
  }));
  cookie = '';
  await start(env);
  await call('/auth/login', { username: 'shutdown-smoke', password, totp: code() });
  await call('/auth/step-up/totp', { code: code(), password });
  const probeConnection = await call('/admin/connections', { connector_id: 'probe-fixture', label: 'Probe fixture', config: {} });
  const initialProbeConnections = await call('/admin/connections', undefined, {}, 'GET');
  const initialProbeState = initialProbeConnections.connections.find(item => item.id === probeConnection.id).capability_states;
  assert.deepEqual(initialProbeState, { 'identity.read': { status: 'unverified' } });
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'probe preparation shutdown', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  let probeRequests = 0, probeDisconnects = 0, seedProbe = true;
  const probeFailures = [];
  probeRemote = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString();
      assert(['GET /v1/runtime', 'POST /v1/probe'].includes(`${request.method} ${request.url}`));
      const payload = JSON.stringify([request.method, request.url, request.headers['x-og-ts'], request.headers['x-og-nonce'], body]);
      assert.equal(request.headers['x-og-sig'], createHmac('sha256', secret).update(payload).digest('hex'));
      if (request.url === '/v1/runtime') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ browser_plugins: false }));
        return;
      }
      const job = JSON.parse(body);
      assert.equal(job.connection_id, probeConnection.id);
      assert.equal(job.connector_id, 'probe-fixture');
      probeRequests++;
      if (seedProbe) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'supported', reason: 'shutdown persistence sentinel' }));
        return;
      }
      response.once('close', () => { probeDisconnects++; });
      // Hold the signed request until the production scheduler cancels it.
    } catch (error) {
      probeFailures.push(String(error));
      response.writeHead(500).end();
    }
  });
  const probePort = await listen(probeRemote);
  const probeEnv = { ...env, BROWSER_RPC_URL: `http://127.0.0.1:${probePort}`, BROWSER_RPC_SECRET: secret, BROWSER_RPC_SECRET_FILE: '' };
  cookie = '';
  await start(probeEnv);
  await call('/auth/login', { username: 'shutdown-smoke', password, totp: code() });
  let persistedProbeState;
  await waitFor(async () => {
    assert.deepEqual(probeFailures, []);
    const connections = await call('/admin/connections', undefined, {}, 'GET');
    persistedProbeState = connections.connections.find(item => item.id === probeConnection.id).capability_states;
    return persistedProbeState['identity.read'].status === 'supported';
  }, 'automatic probe persistence sentinel');
  assert.equal(persistedProbeState['identity.read'].reason, 'shutdown persistence sentinel');
  assert(Number.isFinite(Date.parse(persistedProbeState['identity.read'].probed_at)), 'probe sentinel has no timestamp');
  assert.equal(probeRequests, 1);
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'probe sentinel shutdown', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  seedProbe = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    cookie = '';
    await start(probeEnv);
    await waitFor(() => {
      assert.deepEqual(probeFailures, []);
      return probeRequests >= attempt + 1;
    }, 'automatic startup probe', 5000);
    await call('/auth/login', { username: 'shutdown-smoke', password, totp: code() });
    const probeConnections = await call('/admin/connections', undefined, {}, 'GET');
    assert.deepEqual(probeConnections.connections.find(item => item.id === probeConnection.id).capability_states, persistedProbeState,
      'cancelled or pending startup probe changed persisted capability state');
    assert.equal(probeRequests, attempt + 1, 'unexpected duplicate startup probe');
    // The third startup reads persisted state after both cancellation cycles.
    // Keep an accepted request incomplete so process exit cannot masquerade
    // as cancellation of the outgoing probe RPC.
    slowSocket?.destroy();
    slowSocket = connect({ host: '127.0.0.1', port });
    slowSocket.on('error', () => {});
    slowSocket.resume();
    let accepted = false;
    let received = '';
    slowSocket.on('data', data => {
      received += data.toString();
      if (received.includes('100 Continue')) accepted = true;
    });
    slowSocket.once('connect', () => slowSocket.write(
      `POST /api/invoke HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n{`,
    ));
    await waitFor(() => accepted, 'probe shutdown drain barrier', 5000);
    assert(child.kill('SIGTERM'));
    await waitFor(() => {
      assert.equal(child.exitCode, null, 'server exited before probe cancellation was observed');
      assert.equal(child.signalCode, null, 'server was killed before probe cancellation was observed');
      return probeDisconnects === attempt;
    }, 'automatic probe RPC cancellation before exit', 5000);
    slowSocket.destroy();
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'automatic probe SIGTERM exit', 5000);
    assert.deepEqual(await childExit, { code: 0, signal: null });
  }
  assert.deepEqual(probeFailures, []);
  // Trusted operator-owned domain fixture; this is not uploaded plugin execution.
  // Submit through the same ordinary connection capability API as other executors.
  remote.closeAllConnections();
  await new Promise(resolve => remote.close(resolve));
  let domainRequests = 0, domainDisconnects = 0, completeDomain = false;
  const domainFailures = [];
  remote = createServer((request, response) => {
    try {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, '/domain');
      domainRequests++;
      if (completeDomain) {
        response.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ count: 11 }));
      } else response.once('close', () => { domainDisconnects++; });
    } catch (error) { domainFailures.push(String(error)); response.writeHead(500).end(); }
  });
  const domainOrigin = `http://127.0.0.1:${await listen(remote)}`;
  const domainDirectory = join(temp, 'domains');
  await mkdir(domainDirectory);
  const domainDefinition = {
    contract: 2, id: 'domain-shutdown-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' },
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }], extensions: {},
    config: { type: 'object', required: ['endpoint'], properties: { endpoint: { type: 'string' } } },
    operations: [{ id: 'entries.read', domain: 'query', execution: 'request', effect: 'read',
      idempotency: 'none', cancel: 'local', concurrency: 'connection', runtime: 'http',
      input: { type: 'object', additionalProperties: false },
      output: { type: 'object', required: ['count'], additionalProperties: false,
        properties: { count: { type: 'number' } } },
      cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [] }],
  };
  await writeFile(join(domainDirectory, 'shutdown.mjs'), `export default {definition:${JSON.stringify(domainDefinition)},
    async execute(operation, context) {
      try {
        const response = await context.request(context.state.config.endpoint, {method:'GET',signal:context.signal});
        return {output:await response.json()};
      } catch (error) {
        if (context.signal.aborted) console.log('domain-shutdown-fixture: aborted request settled');
        throw error;
      }
    }};`);
  const domainEnv = { ...env, OWNGATE_DOMAIN_CONNECTORS_DIR: domainDirectory };
  const clientHeaders = { authorization: `Bearer ${client.token}`, cookie: '' };
  cookie = '';
  await start(domainEnv);
  await call('/auth/login', { username: 'shutdown-smoke', password, totp: code() });
  await call('/auth/step-up/totp', { code: code(), password });
  const domainConnection = await call('/admin/connections', { connector_id: domainDefinition.id,
    label: 'Domain shutdown fixture', config: { endpoint: domainOrigin + '/domain', allow_private: true } });
  await call('/admin/grants', { client_id: client.id, connection_id: domainConnection.id, capabilities: ['entries.read'] });
  const domainTicket = await call('/api/tasks', { connection_id: domainConnection.id,
    capability_id: 'entries.read', input: {} }, clientHeaders);
  assert.equal(domainTicket.status, 'pending');
  await waitFor(() => domainRequests === 1, 'production domain dispatch', 5000);
  const domainTaskPath = `/api/tasks/${domainTicket.task_id}`;
  assert.equal((await call(domainTaskPath, undefined, clientHeaders, 'GET')).status, 'running');
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'active domain shutdown', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  const domainExitedAt = Date.now();
  await waitFor(() => output.includes('domain-shutdown-fixture: aborted request settled'),
    'domain request cancellation settled', 1000);
  await waitFor(() => domainDisconnects === 1, 'domain upstream disconnect', 5000);
  completeDomain = true;
  cookie = '';
  await start(domainEnv);
  const domainStopped = await call(domainTaskPath, undefined, clientHeaders, 'GET');
  assert.equal(domainStopped.status, 'failed', JSON.stringify(domainStopped));
  const domainFinishedAt = Date.parse(domainStopped.finished_at);
  assert(Number.isFinite(domainFinishedAt), 'domain shutdown has no persisted completion time');
  assert(domainFinishedAt <= domainExitedAt, 'domain terminal state was written only after restart');
  assert.notEqual(domainStopped.result?.error?.details?.operation_code, 'ATTEMPTS_EXHAUSTED',
    'restart exhausted attempts instead of preserving shutdown completion');
  assert.equal(domainRequests, 1, 'terminal interrupted domain read was redispatched');
  const nextDomain = await call('/api/tasks', { connection_id: domainConnection.id,
    capability_id: 'entries.read', input: {} }, clientHeaders);
  let domainCompleted;
  await waitFor(async () => {
    domainCompleted = await call(`/api/tasks/${nextDomain.task_id}`, undefined, clientHeaders, 'GET');
    return domainCompleted.status === 'success';
  }, 'restarted domain dispatch', 5000);
  assert.deepEqual(domainCompleted.result.data, { count: 11 });
  assert.equal(domainRequests, 2);
  const domainAfter = await call(domainTaskPath, undefined, clientHeaders, 'GET');
  const expectedDomainStopped = structuredClone(domainStopped);
  if (domainAfter.result?.source?.support && domainCompleted.result?.source?.support) {
    assert.deepEqual(domainAfter.result.source.support, domainCompleted.result.source.support,
      'terminal domain task delivery uses current connection support');
    expectedDomainStopped.result.source.support = structuredClone(domainAfter.result.source.support);
  }
  assert.deepEqual(domainAfter, expectedDomainStopped,
    'original terminal domain task changed after new work');
  assert.deepEqual(domainFailures, []);
  assert(child.kill('SIGTERM'));
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'domain restart shutdown', 5000);
  assert.deepEqual(await childExit, { code: 0, signal: null });
  console.log('Runtime shutdown smoke passed: remote RPC cancellation, production task scheduling and persisted recovery state, automatic startup probe cancellation and preserved state, production domain scheduling and terminal restart state, bounded incomplete-request draining, repeated SIGTERM, immediate lease reacquisition, local HTTP worker shutdown, and signed isolated code package shutdown.');
} finally {
  slowSocket?.destroy();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await childExit?.catch(() => undefined);
  }
  for (const [pid, identity] of workers) {
    if (processIdentity(pid) !== identity) continue;
    try { process.kill(pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  if (probeRemote) {
    probeRemote.closeAllConnections();
    await new Promise(resolve => probeRemote.close(resolve));
  }
  if (remote) {
    remote.closeAllConnections();
    await new Promise(resolve => remote.close(resolve));
  }
  await rm(temp, { recursive: true, force: true });
}
