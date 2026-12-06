import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..');

// Simulate only the Docker boundary. Real isolation remains covered by image smokes.
async function fixture(t, runtime, strict = false, status = 'unavailable') {
  const directory = await mkdtemp(join(tmpdir(), 'owngate-runtime-smoke-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin'), calls = join(directory, 'calls.jsonl');
  await mkdir(bin);
  await writeFile(join(bin, 'docker'), String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.SMOKE_CALLS, JSON.stringify(args) + '\n');
const runtime = process.env.SMOKE_RUNTIME, status = process.env.SMOKE_STATUS;
const unavailable = status !== 'available';
const name = args[1] || '';
if (args[0] === 'run') {
  const index = args.indexOf('--eval');
  const code = index < 0 ? '' : args[index + 1];
  if (code.includes('browserPluginRuntimeAvailable') && unavailable && code.includes('if (true && !pluginRuntimeAvailable)'))
    fs.writeFileSync(process.env.SMOKE_FAILED, 'Browser plugin isolation is unavailable in the final image');
} else if (args[0] === 'exec') {
  if (args.includes('apps/cli/dist/bin.js') && args.includes('--help')) {
    console.log('admin vault');
    process.exit(0);
  }
  const input = fs.readFileSync(0, 'utf8');
  if (runtime === 'server' && input.includes('const codeReady =')) {
    if (status !== 'missing') console.log('CODE_PLUGIN_RUNTIME:' + (unavailable ? 'unavailable (activation denied)' : 'available'));
  }
} else if (args[0] === 'logs') {
  if (fs.existsSync(process.env.SMOKE_FAILED)) console.log(fs.readFileSync(process.env.SMOKE_FAILED, 'utf8'));
  else if (name.startsWith('owngate-egress-smoke-')) console.log('FIXTURE_REVOKED:shutdown-smoke');
  else {
    console.log('BROWSER_RENDERING_READY');
    if (status !== 'missing') console.log('BROWSER_PLUGIN_RUNTIME:' + (unavailable ? 'unavailable (failed closed)' : 'available'));
  }
} else if (args[0] === 'inspect') {
  const field = args[args.indexOf('--format') + 1];
  console.log(field.includes('Running') ? String(!fs.existsSync(process.env.SMOKE_FAILED)) : '0');
} else if (args[0] === 'top') {
  console.log('PID UID COMMAND\n123 1000 chromium --type=renderer');
} else if (args[0] === 'wait') console.log('0');
`, { mode: 0o755 });
  let result;
  try {
    result = await exec(process.execPath, [join(root, 'scripts', runtime === 'server' ? 'deploy-smoke.mjs' : 'browser-smoke.mjs'),
      ...(strict ? ['--require-plugin-runtime'] : [])], { cwd: root, timeout: 15000, env: { ...process.env,
      PATH: `${bin}:${process.env.PATH}`, SMOKE_CALLS: calls, SMOKE_FAILED: join(directory, 'failed'), SMOKE_RUNTIME: runtime, SMOKE_STATUS: status } });
    result.code = 0;
  } catch (error) { result = error; }
  const invocations = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const runs = invocations.filter(args => args[0] === 'run' && args.includes('--name'));
  const removed = invocations.filter(args => args[0] === 'rm' && args[1] === '--force').map(args => args[2]);
  for (const args of runs) assert(removed.includes(args[args.indexOf('--name') + 1]), 'Every named fixture container must be removed');
  for (const kind of ['volume', 'network']) {
    for (const args of invocations.filter(args => args[0] === kind && args[1] === 'create'))
      assert(invocations.some(removed => removed[0] === kind && removed[1] === 'rm' && removed[2] === args.at(-1)), 'Every fixture ' + kind + ' must be removed');
  }
  const primary = runs.find(args => args[args.indexOf('--name') + 1].startsWith(runtime === 'server' ? 'owngate-smoke-' : 'owngate-browser-smoke-'));
  assert(primary.includes('--read-only'));
  assert.equal(primary[primary.indexOf('--tmpfs') + 1], '/tmp');
  assert(!invocations.some(args => args[0] === 'build' || args[0] === 'push'), 'Control-flow tests must never build or publish');
  return { result, invocations };
}

for (const runtime of ['server', 'browser']) {
  test(`${runtime} smoke reports fail-closed runtime separately and cleans fixtures`, async t => {
    const { result } = await fixture(t, runtime);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, runtime === 'server' ? /CODE_PLUGIN_RUNTIME:unavailable \(activation denied\)/ : /BROWSER_PLUGIN_RUNTIME:unavailable \(failed closed\)/);
    assert.match(result.stdout, /smoke passed/);
  });
  test(`${runtime} strict smoke rejects unavailable isolation and cleans fixtures`, async t => {
    const { result } = await fixture(t, runtime, true);
    assert.equal(result.code, 1);
    assert.match(result.stdout + result.stderr, /plugin isolation is unavailable/);
    assert.doesNotMatch(result.stdout, /smoke passed/);
  });
  test(`${runtime} strict smoke accepts an explicitly available runtime`, async t => {
    const { result } = await fixture(t, runtime, true, 'available');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /PLUGIN_RUNTIME:available/);
  });
  test(`${runtime} smoke rejects a missing runtime outcome and cleans fixtures`, async t => {
    const { result } = await fixture(t, runtime, false, 'missing');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /runtime verification did not report an outcome/);
    assert.doesNotMatch(result.stdout, /smoke passed/);
  });
}
