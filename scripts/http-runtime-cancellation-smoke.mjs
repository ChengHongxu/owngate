#!/usr/bin/env node
// Actual runtime entrypoint in a disposable local container; build the image first.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createHmac } from 'node:crypto';

// Keep the socket smoke runnable after checkout without host workspace builds.
const signRuntime = (secret, method, path, body) => {
  const timestamp = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const signature = createHmac('sha256', secret).update(JSON.stringify([method, path, timestamp, nonce, body])).digest('hex');
  return { 'x-og-ts': timestamp, 'x-og-nonce': nonce, 'x-og-sig': signature };
};

const name = 'owngate-http-cancel-' + randomBytes(6).toString('hex');
const secret = randomBytes(32).toString('hex');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 20000 }).trim();
const waitFor = async (check, label) => {
  const until = Date.now() + 8000;
  while (!await check()) { if (Date.now() >= until) throw Error(label + ' timed out'); await delay(25); }
};
// The broker is a trusted test fixture in this disposable container. It holds reads
// until explicitly released so cancellation is tested while both calls are active.
const fixture = `
const {createServer}=require('node:http');
let entered=0, holdNext=false; const held=new Map();
createServer(async (req,res)=>{
  for await(const chunk of req) {}
  if(req.url==='/state') return res.end(JSON.stringify({entered}));
  if(req.url==='/hold-next') { holdNext=true; return res.end('{}'); }
  if(req.url==='/ready') { entered=2; return res.end('{}'); }
  if(req.url==='/release') { for(const [id,r] of held) if(id!==1) r.end(JSON.stringify({status:200,body:{value:42}})); held.clear(); return res.end('{}'); }
  entered++; if(entered<=2 || holdNext) { holdNext=false; held.set(entered,res); }
  else res.end(JSON.stringify({status:200,body:{value:42}}));
}).listen(5001,'0.0.0.0');`;
let pending, sibling;
try {
  docker('run', '-d', '--name', name, '--read-only', '--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'KILL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--memory', '256m',
    '-p', '127.0.0.1::5000', '-p', '127.0.0.1::5001',
    '-e', `HTTP_RUNTIME_SECRET=${secret}`, '-e', 'HTTP_BROKER_ORIGIN=http://127.0.0.1:5001',
    process.env.HTTP_RUNTIME_SMOKE_IMAGE ?? 'owngate/http-runtime:cancel-check');
  docker('exec', '-d', name, 'node', '-e', fixture);
  let origin = 'http://' + docker('port', name, '5000/tcp');
  let brokerOrigin = 'http://' + docker('port', name, '5001/tcp');
  await waitFor(async () => { try { return (await fetch(origin + '/health', { signal: AbortSignal.timeout(300) })).ok; } catch { return false; } }, 'runtime startup');
  await waitFor(async () => { try { return (await fetch(brokerOrigin + '/state')).ok; } catch { return false; } }, 'broker startup');
  const job = {
    connection: { id: 'fixture-connection', connector_id: 'fixture', label: 'Fixture', config: {}, capability_states: {}, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    capability: { id: 'fixture.read', title: 'Read', kind: 'query', effect: 'read', input: { type: 'object' }, output: { type: 'object' }, support: { status: 'supported' } },
    input: {}, definition: { http: { base: 'https://upstream.invalid', headers: {} }, request: { method: 'GET', path: '/value' }, output: { value: { from: '$.value', type: 'number' } } },
    broker_url: 'http://127.0.0.1:5001/internal/http-runtime/' + 'a'.repeat(64), timeout_ms: 30000,
  };
  const invoke = async signal => {
    const body = JSON.stringify(job);
    const response = await fetch(origin + '/v1/execute', { method: 'POST', headers: { 'content-type': 'application/json', ...signRuntime(secret, 'POST', '/v1/execute', body) }, body, signal });
    assert.equal(response.status, 200); return response.json();
  };
  const entered = async () => (await (await fetch(brokerOrigin + '/state')).json()).entered;
  const processes = () => docker('top', name, '-eo', 'pid,uid,args').split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(row => row.join(' ').includes('/worker.js'));
  const abort = new AbortController();
  pending = invoke(abort.signal).then(value => ({ value }), error => ({ error }));
  await waitFor(async () => await entered() === 1, 'actual worker broker entry');
  const workers = processes();
  assert.equal(workers.length, 1); assert.equal(workers[0][1], '65534');
  const pid = workers[0][0];
  sibling = invoke(AbortSignal.timeout(5000)).then(value => ({ value }), error => ({ error }));
  await waitFor(async () => await entered() === 2, 'concurrent sibling broker entry');
  assert.equal(processes().length, 2);
  abort.abort();
  assert((await pending).error, 'cancelled transport must reject');
  await waitFor(() => !processes().some(row => row[0] === pid), 'cancelled remote worker exit');
  await fetch(brokerOrigin + '/release');
  const second = await sibling;
  assert.ifError(second.error); assert.equal(second.value.data.value, 42);
  assert.equal((await invoke(AbortSignal.timeout(5000))).data.value, 42);
  await waitFor(() => processes().length === 0, 'idle worker eviction');
  await fetch(brokerOrigin + '/hold-next');
  pending = invoke(AbortSignal.timeout(5000)).then(value => ({ value }), error => ({ error }));
  await waitFor(async () => await entered() === 4, 'active shutdown broker entry');
  assert.equal(processes().length, 1);
  // Send both signals from one process inside the container so Docker round trips
  // cannot turn this into two unrelated shutdown attempts.
  docker('exec', name, 'node', '-e', "process.kill(1,'SIGTERM');process.kill(1,'SIGTERM')");
  await waitFor(() => docker('inspect', '-f', '{{.State.Running}}', name) === 'false', 'active runtime shutdown');
  assert.equal(docker('inspect', '-f', '{{.State.ExitCode}}', name), '0');
  assert((await pending).error, 'shutdown must reject the active transport');

  docker('start', name);
  origin = 'http://' + docker('port', name, '5000/tcp');
  brokerOrigin = 'http://' + docker('port', name, '5001/tcp');
  docker('exec', '-d', name, 'node', '-e', fixture);
  await waitFor(async () => { try { return (await fetch(origin + '/health', { signal: AbortSignal.timeout(300) })).ok; } catch { return false; } }, 'runtime restart');
  await waitFor(async () => { try { return (await fetch(brokerOrigin + '/state')).ok; } catch { return false; } }, 'broker restart');
  await fetch(brokerOrigin + '/ready');
  assert.equal((await invoke(AbortSignal.timeout(5000))).data.value, 42);
  docker('kill', '--signal', 'TERM', name);
  await waitFor(() => docker('inspect', '-f', '{{.State.Running}}', name) === 'false', 'restarted runtime shutdown');
  assert.equal(docker('inspect', '-f', '{{.State.ExitCode}}', name), '0');
  console.log('HTTP runtime cancellation smoke passed: real image entrypoint, signed RPC, uid 65534 workers, overlapping same-connector calls, transport cancellation, worker exit, sibling success, reuse, idle eviction, active shutdown with repeated SIGTERM, restart and clean shutdown. The in-container broker is a test fixture; production egress equivalence is not claimed.');
} catch (error) {
  try { console.error(docker('logs', name)); } catch { /* container may not exist */ }
  throw error;
} finally {
  try { docker('rm', '-f', name); } catch { /* startup may have failed */ }
  await Promise.allSettled([pending, sibling]);
}
