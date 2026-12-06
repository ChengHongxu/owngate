#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = join(root, 'out/ui/capability-input');
const temp = await mkdtemp(join(tmpdir(), 'owngate-input-ui-'));
await mkdir(out, { recursive: true });
Object.assign(process.env, { NODE_ENV: 'test', VITEST: '1', DEV_SKIP_AUTH: '0', LOG_LEVEL: 'silent',
  MASTER_KEY_HEX: randomBytes(32).toString('hex'), WEB_ROOT: join(root, 'apps/web/dist'),
  BROWSER_RPC_URL: 'http://127.0.0.1:1', HTTP_RUNTIME_URL: '', HTTP_BROKER_ORIGIN: '' });
const values = [null, false, 0, '', [null, { nested: true }], {}];
const jsonSchema = { enum: values };
const fieldsSchema = { type: 'object', additionalProperties: false, required: ['count'],
  properties: { count: { type: 'integer', minimum: 0, title: '数量' }, enabled: { type: 'boolean', default: false, title: '启用' } } };
const defaultSchema = { type: 'object', additionalProperties: false, required: ['text', 'parent'],
  properties: { text: { type: 'string' }, parent: { type: ['string', 'null'] } }, default: { text: '', parent: null } };
let backend, upstream, browser, page;
let hits = 0;
const errors = [];
try {
  upstream = createServer((request, response) => {
    hits++;
    const url = new URL(request.url, 'http://fixture.invalid');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(url.searchParams.has('input')
      ? { echo: JSON.parse(url.searchParams.get('input')) }
      : { count: 7 }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  process.env.HTTP_PRIVATE_ORIGINS = base;
  const connectors = join(temp, 'connectors');
  const domains = join(temp, 'domains');
  await mkdir(join(connectors, 'input-ordinary-fixture'), { recursive: true });
  await mkdir(domains);
  await writeFile(join(connectors, 'input-ordinary-fixture/manifest.yaml'), JSON.stringify({
    connector: 'input-ordinary-fixture', title: '普通输入验收', version: '1.0.0', access: 'official_api', http: { base },
    capabilities: [
      { id: 'values.read', title: 'JSON 输入查询', input: jsonSchema },
      { id: 'fields.read', title: '字段输入查询', input: fieldsSchema },
      { id: 'defaults.read', title: '默认输入查询', input: defaultSchema },
    ].map(capability => ({ ...capability, kind: 'query', effect: 'read', cache: null,
      request: { method: 'GET', path: '/ordinary' }, output: { count: { from: '$.count', type: 'number' } } })),
  }));
  const definition = { contract: 2, id: 'input-durable-fixture', version: '1.0.0',
    auth: { kind: 'none', recovery: 'none', refresh: 'none' }, extensions: {},
    resources: [{ type: 'entry', identity: 'id', pagination: 'none' }],
    config: { type: 'object', additionalProperties: false, required: ['endpoint'], properties: { endpoint: { type: 'string' } } },
    operations: [{ id: 'values.echo', input: jsonSchema }, { id: 'fields.echo', input: fieldsSchema }, { id: 'defaults.echo', input: defaultSchema }].map(operation => ({
      ...operation, domain: 'query', execution: 'request', effect: 'read', idempotency: 'none', cancel: 'local',
      concurrency: 'connection', runtime: 'http', cache: null, retry: { max_attempts: 1, delay_ms: 100 }, features: [],
      output: { type: 'object', additionalProperties: false, required: ['echo'], properties: { echo: { 'x-sensitivity': 'content' } } },
    })),
  };
  await writeFile(join(domains, 'input.mjs'), `export default {definition:${JSON.stringify(definition)},
    async execute(_operation, context) {
      const url = new URL(context.state.config.endpoint);
      url.searchParams.set('input', JSON.stringify(context.input));
      return {output:await (await context.request(url.href)).json()};
    }};`);
  process.env.OWNGATE_DOMAIN_CONNECTORS_DIR = domains;
  const { buildServer } = await import('../apps/server/dist/main.js');
  const { totpAt } = await import('../apps/server/dist/auth/totp.js');
  backend = await buildServer({ dbPath: join(temp, 'input.db'), connectorsDir: connectors });
  const origin = await backend.app.listen({ host: '127.0.0.1', port: 0 });
  backend.domainService.start();
  process.env.OWNGATE_ORIGIN = origin;
  if (process.argv.includes('--serve')) {
    console.log(JSON.stringify({ origin, endpoint: base + '/echo', ordinary: 'input-ordinary-fixture', durable: definition.id }));
    await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  } else {
    const { chromium } = createRequire(join(root, 'apps/browser/package.json'))('playwright');
    browser = await chromium.launch({ headless: true, chromiumSandbox: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const post = async (path, data) => {
      const response = await context.request.post(origin + path, { data, headers: { origin } });
      assert(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
      return response.json();
    };
    const password = randomBytes(24).toString('hex');
    await post('/auth/bootstrap', { username: 'input-ui', password });
    await post('/auth/mfa/setup', { password });
    const { secretBase32 } = await post('/auth/totp/enroll', {});
    const code = () => totpAt(secretBase32, Math.floor(Date.now() / 1000));
    await post('/auth/totp/confirm', { code: code() });
    await post('/auth/step-up/totp', { code: code(), password });
    const ordinary = await post('/admin/connections', { connector_id: 'input-ordinary-fixture', label: '普通 JSON 输入', config: {} });
    const durable = await post('/admin/connections', { connector_id: definition.id, label: '持久 JSON 输入', config: { endpoint: base + '/echo', allow_private: true } });
    const client = await post('/admin/clients', { label: '输入验收客户端' });
    await post('/admin/grants', { client_id: client.id, connection_id: durable.id, capabilities: ['values.echo', 'fields.echo', 'defaults.echo'] });
    await post(`/admin/connections/${ordinary.id}/verify`, { capability_id: 'values.read', input: null });
    await post(`/admin/connections/${ordinary.id}/verify`, { capability_id: 'fields.read', input: { count: 0, enabled: false } });
    await post(`/admin/connections/${ordinary.id}/verify`, { capability_id: 'defaults.read', input: defaultSchema.default });
    const submissions = [];
    page.on('request', request => {
      if (request.method() === 'POST' && ['/admin/invoke', '/admin/domains/command'].includes(new URL(request.url()).pathname)) {
        const body = request.postDataJSON().command ?? request.postDataJSON();
        if (!body.action || body.action === 'invoke') submissions.push(body);
      }
    });
    const dialog = page.getByRole('dialog');
    async function open(connection, title) {
      await page.goto(origin + `/connections/${connection.id}`);
      await page.locator('li.capability-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).getByRole('button', { name: /^(?:试一下|填参试查)$/ }).click();
      await dialog.getByRole('heading', { name: title, exact: true }).waitFor();
    }
    const submitButton = (label) => dialog.getByRole('button', { name: label === '试一下' ? /^(?:试一下|重新查询)$/ : label });
    for (const [connection, title, submitLabel, isDurable] of [
      [ordinary, 'JSON 输入查询', '试一下', false], [durable, 'values.echo', '查询', true],
    ]) {
      await open(connection, title);
      const editor = dialog.getByLabel('输入（JSON）', { exact: true });
      assert.equal(await editor.inputValue(), 'null');
      await editor.fill('{');
      await submitButton(submitLabel).click();
      await dialog.locator('.schema-field [role="alert"]').getByText(/有效的 JSON/).waitFor();
      assert.equal(await editor.getAttribute('aria-invalid'), 'true');
      const described = (await editor.getAttribute('aria-describedby')).split(' ');
      assert.equal(described.length, 2);
      assert.equal(submissions.length, isDurable ? values.length : 0, 'Invalid JSON must not reach a transport');
      for (const input of values) {
        const before = submissions.length;
        const beforeHits = hits;
        await editor.fill(JSON.stringify(input));
        const completed = page.waitForResponse(response => response.request().method() === 'POST'
          && new URL(response.url()).pathname === (isDurable ? '/admin/domains/command' : '/admin/invoke')
          && (!isDurable || response.request().postDataJSON().command.action === 'invoke'));
        await submitButton(submitLabel).click();
        const response = await completed;
        assert(response.ok(), await response.text());
        assert.equal(submissions.length, before + 1);
        assert.deepEqual(submissions.at(-1).input, input);
        if (isDurable) {
          const ticket = await response.json();
          await dialog.getByText('success', { exact: true }).waitFor();
          const status = await post('/admin/domains/inspect', { client_id: client.id, command: { action: 'status', operation_id: ticket.id } });
          assert.deepEqual(status.result, { echo: input });
          const stored = await backend.domainService.store.operation(ticket.id);
          assert.deepEqual(backend.domainService.store.open(stored.id, stored.input), input);
        } else {
          assert.equal((await response.json()).outcome, 'success');
          await dialog.locator('.capability-result').waitFor();
        }
        assert.equal(hits, beforeHits + 1);
        assert.equal(await editor.getAttribute('aria-invalid'), null);
      }
      // Inline errors and a long JSON value must remain inside the same dialog at phone width.
      await editor.fill('1e999');
      await submitButton(submitLabel).click();
      await dialog.locator('.schema-field [role="alert"]').waitFor();
      const beforeMobile = submissions.length;
      await page.setViewportSize({ width: 390, height: 844 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Input page overflow');
        assert(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'Input dialog overflow');
        await page.screenshot({ path: join(out, `${isDurable ? 'durable' : 'ordinary'}-mobile-${theme}.png`), fullPage: true });
      }
      assert.equal(submissions.length, beforeMobile);
      await editor.fill(JSON.stringify({ long: 'x'.repeat(500) }));
      assert(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), 'Long JSON overflow');
      await page.setViewportSize({ width: 1440, height: 960 });
    }
    for (const [connection, title, submitLabel, isDurable] of [
      [ordinary, '字段输入查询', '试一下', false], [durable, 'fields.echo', '查询', true],
    ]) {
      await open(connection, title);
      assert.equal(await dialog.getByLabel('输入（JSON）', { exact: true }).count(), 0);
      await dialog.getByLabel(/^数量/).fill('0');
      const responsePromise = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === (isDurable ? '/admin/domains/command' : '/admin/invoke')
        && (!isDurable || response.request().postDataJSON().command.action === 'invoke'));
      await dialog.getByRole('button', { name: submitLabel, exact: true }).click();
      const response = await responsePromise;
      assert(response.ok(), await response.text());
      assert.deepEqual(submissions.at(-1).input, { count: 0, enabled: false });
      if (isDurable) await dialog.getByText('success', { exact: true }).waitFor();
      await page.screenshot({ path: join(out, `${isDurable ? 'durable' : 'ordinary'}-fields.png`), fullPage: true });
    }
    for (const [connection, title, submitLabel, isDurable] of [
      [ordinary, '默认输入查询', '试一下', false], [durable, 'defaults.echo', '查询', true],
    ]) {
      await open(connection, title);
      assert.deepEqual(JSON.parse(await dialog.getByLabel('输入（JSON）', { exact: true }).inputValue()), defaultSchema.default);
      const responsePromise = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === (isDurable ? '/admin/domains/command' : '/admin/invoke')
        && (!isDurable || response.request().postDataJSON().command.action === 'invoke'));
      await dialog.getByRole('button', { name: submitLabel, exact: true }).click();
      const response = await responsePromise;
      assert(response.ok(), await response.text());
      assert.deepEqual(submissions.at(-1).input, defaultSchema.default);
      if (isDurable) {
        await dialog.getByText('success', { exact: true }).waitFor();
        const ticket = await response.json();
        const status = await post('/admin/domains/inspect', { client_id: client.id, command: { action: 'status', operation_id: ticket.id } });
        assert.deepEqual(status.result, { echo: defaultSchema.default });
      } else assert.equal((await response.json()).outcome, 'success');
    }
    assert.deepEqual(errors, []);
    await writeFile(join(out, 'report.json'), JSON.stringify({
      checks: ['real app, local upstream and MFA session', 'ordinary and durable JSON editor preserves null/false/zero/empty string/array/object',
        'invalid JSON and non-finite values cause zero submissions', 'visible inline error with accessible help/error association',
        'durable upstream echo and encrypted input preserve exact values', 'plain object fields preserve zero and false',
        'root object defaults preserve empty strings and nullable fields through both cards',
        '390px light/dark and long JSON have no page/dialog overflow'], submissions: submissions.length, browserErrors: errors,
    }, null, 2));
    console.log(JSON.stringify({ output: out, submissions: submissions.length, browserErrors: errors }));
  }
} catch (error) {
  await page?.screenshot({ path: join(out, 'failure.png'), fullPage: true });
  throw error;
} finally {
  await browser?.close();
  await backend?.app.close();
  if (upstream) await new Promise((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
  await rm(temp, { recursive: true, force: true });
}
