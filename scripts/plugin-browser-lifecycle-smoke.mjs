#!/usr/bin/env node
// Local socket + real Chromium + OS sandbox verification, not container acceptance.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

for (const [tool, args] of [['Xvfb', ['-help']], ['xdpyinfo', ['-version']]]) {
  const result = spawnSync(tool, args, { encoding: 'utf8', timeout: 5000 });
  if (result.error || result.status !== 0) throw new Error(`Browser lifecycle smoke requires working ${tool}; install xvfb and x11-utils before running`);
}

const temp = await mkdtemp(join(tmpdir(), 'owngate-browser-lifecycle-'));
const secret = randomBytes(32).toString('hex'), password = randomBytes(24).toString('hex');
const keys = generateKeyPairSync('ed25519');
const fixtureOrigin = 'https://browser-lifecycle.invalid', target = fixtureOrigin + '/account';
const loginUrl = fixtureOrigin + '/login';
const loginConditions = [{ url_not_contains: '/login' }, ...Array.from({ length: 19 }, (_, index) => ({
  cookie: { name: index === 18 ? 'fixture-session' : `missing-${index}`, domain: 'browser-lifecycle.invalid' },
}))];
const pluginId = 'example/browser-lifecycle', capabilityId = 'account.read';
let backend, worker, origin, cookie = '', sessions, browserClient;
let reads = 0, holdRead = false, onHeld, releaseRead;
Object.assign(process.env, { NODE_ENV: 'test', VITEST: '1', DEV_SKIP_AUTH: '0', LOG_LEVEL: 'silent',
  MASTER_KEY_HEX: randomBytes(32).toString('hex'), BROWSER_RPC_SECRET: secret, BROWSER_EGRESS_PROXY: '',
  HTTP_RUNTIME_URL: '', HTTP_BROKER_ORIGIN: '', OWNGATE_DOMAIN_CONNECTORS_DIR: '' });

try {
  await mkdir(join(temp, 'connectors'));
  const { buildServer } = await import('../apps/server/dist/main.js');
  const { createBrowserClient } = await import('../apps/server/dist/browser-client.js');
  const { totpAt } = await import('../apps/server/dist/auth/totp.js');
  const { buildBrowserServer } = await import('../apps/browser/dist/main.js');
  const { SessionManager } = await import('../apps/browser/dist/session.js');
  const { BrowserPool } = await import('../packages/browser-runtime/dist/index.js');
  const { createPluginPackage } = await import('../packages/connector-runtime/dist/index.js');

  class FixturePool extends BrowserPool {
    async launchContext(connectionId, display) {
      const context = await super.launchContext(connectionId, display);
      try {
        await context.route('**/*', route => {
          if (route.request().url() === target)
            return route.fulfill({ contentType: 'text/html', body: '<div class=account>Fixture account</div>' });
          if (route.request().url() === loginUrl)
            return route.fulfill({ contentType: 'text/html', body: '<button id=complete-login onclick="location.href=\'/account\'">Finish fixture login</button>' });
          return route.abort();
        });
        const page = context.pages()[0] ?? await context.newPage();
        const locator = page.locator.bind(page);
        page.locator = (selector, options) => {
          const result = locator(selector, options);
          const innerText = result.innerText.bind(result);
          result.innerText = async options => {
            reads++;
            if (holdRead) {
              holdRead = false;
              await new Promise(resolve => { releaseRead = resolve; onHeld(); });
            }
            return innerText(options);
          };
          return result;
        };
        return context;
      } catch (error) { await context.close(); throw error; }
    }
  }
  class FixtureSessions extends SessionManager {
    createPool(xvfb, profilesDir, options) { return new FixturePool(xvfb, profilesDir, options); }
  }
  const startWorker = async () => {
    sessions = new FixtureSessions(join(temp, 'profiles'));
    ({ app: worker } = await buildBrowserServer({ sessionManager: sessions, exec: async () => { throw Error('Legacy executor reached'); } }));
    const baseUrl = await worker.listen({ host: '127.0.0.1', port: 0 });
    process.env.BROWSER_RPC_URL = baseUrl;
    browserClient = createBrowserClient({ baseUrl, secret });
    assert.deepEqual(await browserClient.runtimeStatus(), { browser_plugins: true });
  };
  const startServer = async () => {
    backend = await buildServer({ dbPath: join(temp, 'smoke.db'), connectorsDir: join(temp, 'connectors'),
      pluginTrustedKeys: { example: [keys.publicKey] } });
    origin = await backend.app.listen({ host: '127.0.0.1', port: 0 });
    process.env.OWNGATE_ORIGIN = origin;
  };
  const restart = async () => {
    await backend.app.close(); backend = undefined; cookie = '';
    await worker.close(); worker = undefined;
    await startWorker(); await startServer();
  };
  const call = async (path, body, headers = {}, method = 'POST') => {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(20000),
      headers: { origin, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const session = response.headers.getSetCookie().find(value => value.startsWith('og_session='));
    if (session) cookie = session.split(';')[0];
    return { response, value: await response.json() };
  };
  const post = async (path, body) => {
    const result = await call(path, body);
    assert(result.response.ok, `${path}: HTTP ${result.response.status}: ${JSON.stringify(result.value)}`);
    return result.value;
  };
  const packageFiles = (version, suffix) => {
    const manifest = { apiVersion: 'owngate.plugin/v1', id: pluginId, name: 'Browser lifecycle fixture', version,
      connectors: [{ id: 'fixture', manifest: 'connector.json', runtime: { name: 'browser', entrypoint: 'dist/adapter.mjs',
        browser: { [capabilityId]: { origins: [fixtureOrigin], selectors: ['.account'], target } } } }] };
    const definition = { connector: 'fixture', title: 'Browser fixture', version, access: 'browser',
      login: { url: loginUrl, success_when: { any: loginConditions }, allowed_domains: ['browser-lifecycle.invalid'] },
      capabilities: [{ id: capabilityId, title: 'Read account', kind: 'query', effect: 'read', cache: { ttl: 60 },
        input: { type: 'object', properties: { selector: { type: 'string', maxLength: 512 }, annotated: { type: 'boolean' } }, additionalProperties: false },
        request: { method: 'ADAPTER', path: '/account' }, output: { value: { from: '$.value', type: 'string' } } }] };
    const code = `export default { async invoke({capabilityId,input},context) {
        if(Object.keys(context).join()!=="browser"||Object.keys(process.env).length) throw Error("Authority leak");
        const data={value:(await context.browser.request({operation:"text",selector:input.selector||".account"})).text+${JSON.stringify(suffix)}};
        return {kind:"plugin-result",value:input.annotated ? {pluginResult:"owngate.plugin-result/v1",data,fields:{value:{reason:"Read from declared selector"}},warnings:["Fixture annotation"]} : {pluginResult:"owngate.plugin-result/v1",data}};
    } }`;
    const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: code, encoding: 'utf8', timeout: 5000 });
    assert.equal(syntax.status, 0, syntax.stderr);
    return new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))],
      ['connector.json', Buffer.from(JSON.stringify(definition))], ['dist/adapter.mjs', Buffer.from(code)]]);
  };
  const archive = (version, suffix) => createPluginPackage(packageFiles(version, suffix),
    { signingKey: keys.privateKey }).toString('base64');
  await startWorker(); await startServer();
  await post('/auth/bootstrap', { username: 'browser-smoke', password });
  await post('/auth/mfa/setup', { password });
  const { secretBase32 } = await post('/auth/totp/enroll', {});
  const code = () => totpAt(secretBase32, Math.floor(Date.now() / 1000));
  await post('/auth/totp/confirm', { code: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const initial = await post('/admin/plugin-plans', { archive_base64: archive('1.0.0', ':v1'), enabled_capabilities: [capabilityId] });
  await post(`/admin/plugin-plans/${initial.planId}/apply`, { digest: initial.digest });
  const connection = await post('/admin/connections', { connector_id: `${pluginId}:fixture`, label: 'Browser lifecycle', config: {} });
  const client = await post('/admin/clients', { label: 'Browser fixture client' });
  await post('/admin/grants', { client_id: client.id, connection_id: connection.id, capabilities: ['*'] });
  // Exercise the declared login through ordinary admin routes and signed worker RPC.
  for (const success_when of [
    Array.from({ length: 21 }, () => ({ type: 'url_not_contains', pattern: '/login' })),
    [{ type: 'cookie', name: ' ', domain: 'browser-lifecycle.invalid' }],
    [{ type: 'cookie', name: 'sid', domain: '\t ' }],
    [{ type: 'url_not_contains', pattern: '\n ' }],
    [{ type: 'url_not_contains', pattern: '/login', extra: true }],
  ]) {
    await assert.rejects(browserClient.startLogin({ connection_id: connection.id, url: loginUrl, success_when }));
    assert.equal(sessions.getEntry(connection.id), undefined, 'Invalid conditions must not allocate a browser');
  }
  const opened = await post(`/admin/screen/${connection.id}/open`, {});
  assert.match(opened.ticket, /^[a-f0-9]{64}$/);
  assert.equal((await call(`/admin/screen/${connection.id}/status`, undefined, {}, 'GET')).value.status, 'pending');
  const imported = await post(`/admin/connections/${connection.id}/cookies`, {
    cookies: [{ name: 'fixture-session', value: 'local-fixture-session', domain: 'browser-lifecycle.invalid', path: '/' }],
  });
  assert.equal(imported.logged_in, true, 'The twentieth declared condition must verify the imported cookie');
  assert.deepEqual(imported.cookies, [{ name: 'fixture-session', domain: 'browser-lifecycle.invalid' }]);
  assert.equal((await call(`/admin/screen/${connection.id}/status`, undefined, {}, 'GET')).value.status, 'success');
  const urlConnection = await post('/admin/connections', { connector_id: `${pluginId}:fixture`, label: 'URL recovery fixture', config: {} });
  await post(`/admin/screen/${urlConnection.id}/open`, {});
  assert.equal((await call(`/admin/screen/${urlConnection.id}/status`, undefined, {}, 'GET')).value.status, 'pending');
  const loginPage = sessions.getEntry(urlConnection.id).context.pages()[0];
  await loginPage.locator('#complete-login').click();
  await loginPage.waitForURL(target);
  const loginDeadline = Date.now() + 10000;
  while ((await call(`/admin/screen/${urlConnection.id}/status`, undefined, {}, 'GET')).value.status !== 'success') {
    assert(Date.now() < loginDeadline, 'URL login condition did not observe the real page transition');
    await delay(50);
  }
  await post(`/admin/screen/${urlConnection.id}/stop`, {});
  await post(`/admin/browser/${urlConnection.id}/close`, {});
  const query = async (input = {}, no_cache = false) => (await call('/api/invoke',
    { connection_id: connection.id, capability_id: capabilityId, input, no_cache }, { authorization: `Bearer ${client.token}`, cookie: '' })).value;
  const assertExecution = (result, digest, suffix) => {
    assert.equal(result.outcome, 'success', JSON.stringify(result.error));
    assert.equal(result.data.value, 'Fixture account' + suffix);
    assert.deepEqual(result.source.plugin, { plugin_id: pluginId, release_digest: digest });
  };
  assertExecution(await query(), initial.release_digest, ':v1');
  const cachedReads = reads;
  assert.equal((await query()).cache?.hit, true);
  assert.equal(reads, cachedReads);
  const annotated = await query({ annotated: true }, true);
  assertExecution(annotated, initial.release_digest, ':v1');
  assert.deepEqual(annotated.fields.value, { status: 'ok', untrusted: true, sensitivity: 'content', reason: 'Read from declared selector' });
  assert.deepEqual(annotated.warnings, ['Fixture annotation']);
  assert.equal(reads, cachedReads + 1, 'Annotated results must execute the real browser plugin');
  const denied = await query({ selector: 'body' }, true);
  assert.equal(denied.error?.code, 'BROWSER_UNAVAILABLE');
  assert.equal(reads, cachedReads + 1, 'Undeclared selectors must not reach Playwright');
  const beforeConnection = await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [connection.id]);
  const beforeGrants = await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [connection.id]);
  const upgraded = await post('/admin/plugin-plans', { action: 'upgrade', plugin_id: pluginId, release_digest: initial.release_digest,
    archive_base64: archive('2.0.0', ':v2'), enabled_capabilities: [capabilityId] });
  const stale = await call(`/admin/plugin-plans/${upgraded.planId}/apply`, { digest: initial.digest });
  assert.equal(stale.value.code, 'PLAN_CHANGED');
  const admission = backend.services.admission, originalExclusive = admission.exclusiveMany;
  let onReserved;
  const reserved = new Promise(resolve => { onReserved = resolve; });
  admission.exclusiveMany = function (ids, operation) { const result = originalExclusive.call(this, ids, operation); onReserved(); return result; };
  const held = new Promise(resolve => { onHeld = resolve; });
  const bounded = promise => {
    const controller = new AbortController();
    return Promise.race([promise, delay(15000, undefined, { signal: controller.signal }).then(() => { throw Error('Timed out waiting for browser lifecycle fixture'); })])
      .finally(() => controller.abort());
  };
  let pendingInvocation, pendingUpgrade;
  try {
    holdRead = true; pendingInvocation = query({}, true);
    await bounded(held);
    pendingUpgrade = call(`/admin/plugin-plans/${upgraded.planId}/apply`, { digest: upgraded.digest });
    await bounded(reserved);
    assert.equal(backend.connectorRegistry.getPluginRuntime(connection.connector_id).release_digest, initial.release_digest);
    assert.equal((await query()).error?.code, 'CAPABILITY_DISABLED');
    releaseRead(); releaseRead = undefined;
    assertExecution(await pendingInvocation, initial.release_digest, ':v1');
    const applied = await pendingUpgrade;
    assert.equal(applied.response.status, 201);
    assert.equal(applied.value.digest, upgraded.release_digest);
  } finally {
    admission.exclusiveMany = originalExclusive; releaseRead?.(); releaseRead = undefined;
    await Promise.allSettled([pendingInvocation, pendingUpgrade].filter(Boolean));
  }
  const assertFreshExecution = async (digest, suffix) => {
    const beforeReads = reads;
    const result = await query({}, true);
    assertExecution(result, digest, suffix);
    assert.notEqual(result.cache?.hit, true);
    assert.equal(reads, beforeReads + 1, 'Fresh execution must perform a real browser read');
  };
  const result = await query();
  assertExecution(result, upgraded.release_digest, ':v2');
  assert.notEqual(result.cache?.hit, true);
  await restart();
  await assertFreshExecution(upgraded.release_digest, ':v2');
  await post('/auth/login', { username: 'browser-smoke', password, totp: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const rollback = await post('/admin/plugin-plans', { action: 'rollback', plugin_id: pluginId, release_digest: upgraded.release_digest, target_release_digest: initial.release_digest });
  await post(`/admin/plugin-plans/${rollback.planId}/apply`, { digest: rollback.digest });
  await assertFreshExecution(initial.release_digest, ':v1');
  await restart();
  await assertFreshExecution(initial.release_digest, ':v1');
  // Real calls update verification evidence; lifecycle must preserve the remaining connection fields.
  const afterConnection = await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [connection.id]);
  const stableConnection = ({ capability_states, ...row }) => row;
  assert.deepEqual(afterConnection.map(stableConnection), beforeConnection.map(stableConnection));
  assert.equal(JSON.parse(afterConnection[0].capability_states)[capabilityId].status, 'supported');
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [connection.id]), beforeGrants);
  // The shipped unsigned package and installed signed release cover identical bytes.
  for (const [path, bytes] of packageFiles('1.0.0', ':v1')) {
    const file = join(temp, 'connectors', 'fixture', path);
    await mkdir(dirname(file), { recursive: true }); await writeFile(file, bytes);
  }
  await restart();
  await post('/auth/login', { username: 'browser-smoke', password, totp: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const source = await post('/admin/connections', { connector_id: 'fixture', label: 'Builtin browser', config: {} });
  await post('/admin/grants', { client_id: client.id, connection_id: source.id, capabilities: ['*'] });
  const sourceQuery = async () => (await call('/api/invoke', { connection_id: source.id, capability_id: capabilityId, input: {}, no_cache: true },
    { authorization: `Bearer ${client.token}`, cookie: '' })).value;
  const builtinReads = reads, builtin = await sourceQuery();
  assert.equal(builtin.outcome, 'success', JSON.stringify(builtin.error));
  assert.equal(builtin.data.value, 'Fixture account:v1');
  assert.equal(builtin.source.plugin, undefined, 'Shipped execution must not impersonate an installed release');
  assert.equal(reads, builtinReads + 1);
  const paused = await call(`/admin/connections/${source.id}/state`, { paused: true }, {}, 'PATCH');
  assert.equal(paused.response.status, 200);
  const migrationBefore = (await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [source.id]))[0];
  const migrationGrants = await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [source.id]);
  const migration = await post('/admin/connection-migration-plans', { connection_id: source.id, target_connector_id: `${pluginId}:fixture` });
  const wrong = await call(`/admin/connection-migration-plans/${migration.planId}/apply`, { digest: initial.digest });
  assert.equal(wrong.response.status, 409); assert.equal(wrong.value.code, 'PLAN_CHANGED');
  const migrated = await post(`/admin/connection-migration-plans/${migration.planId}/apply`, { digest: migration.digest });
  assert.equal(migrated.paused, true);
  const migrationAfter = (await backend.db.rawQuery('SELECT * FROM connections WHERE id=?', [source.id]))[0];
  assert.deepEqual(migrationAfter, { ...migrationBefore, connector_id: `${pluginId}:fixture`,
    updated_at: migrated.updated_at, capability_states: JSON.stringify({ [capabilityId]: { status: 'unverified' } }) });
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [source.id]), migrationGrants);
  const resumed = await call(`/admin/connections/${source.id}/state`, { paused: false }, {}, 'PATCH');
  assert.equal(resumed.response.status, 200);
  const migratedReads = reads, fresh = await sourceQuery();
  assertExecution(fresh, initial.release_digest, ':v1');
  assert.notEqual(fresh.cache?.hit, true); assert.equal(reads, migratedReads + 1);
  await restart();
  const restartedReads = reads;
  assertExecution(await sourceQuery(), initial.release_digest, ':v1');
  assert.equal(reads, restartedReads + 1);
  assert.deepEqual(await backend.db.rawQuery('SELECT * FROM grants WHERE connection_id=?', [source.id]), migrationGrants);
  // Close the real worker while a sandboxed adapter waits on a host browser read.
  // The read must drain before its connection context is closed.
  const shutdownHeld = new Promise(resolve => { onHeld = resolve; });
  holdRead = true;
  const shutdownInvocation = sourceQuery();
  await bounded(shutdownHeld);
  const shutdownContext = sessions.getEntry(source.id).context;
  let contextClosed = false, workerClosed = false;
  shutdownContext.once('close', () => { contextClosed = true; });
  const closingWorker = worker.close().then(() => { workerClosed = true; });
  try {
    await delay(100);
    assert.equal(contextClosed, false, 'Active browser read must drain before context closure');
    assert.equal(workerClosed, false, 'Worker close must await adapter and broker cleanup');
  } finally {
    releaseRead?.(); releaseRead = undefined;
  }
  const cancelled = await bounded(shutdownInvocation);
  await bounded(closingWorker); worker = undefined;
  assert.notEqual(cancelled.outcome, 'success', 'Shutdown must discard the cancelled browser result');
  assert.equal(contextClosed, true, 'Worker shutdown must close the actual Chromium context');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  releaseRead?.();
  try { if (backend) await backend.app.close(); }
  finally { try { if (worker) await worker.close(); } finally { await rm(temp, { recursive: true, force: true }); } }
}
if (!process.exitCode) console.log('Browser plugin lifecycle socket smoke passed: signed install, real Chromium, declared cookie/URL login, OS sandbox, selector denial, cache, in-flight drain, upgrade, worker/server restart, rollback and equivalent builtin browser migration');
