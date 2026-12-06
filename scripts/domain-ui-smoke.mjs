#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
// Local TCP fixtures + real Fastify/SQLite + built UI. No platform accounts.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
const root = resolve(import.meta.dirname, '..');
const out = join(root, 'out/ui/domains');
await mkdir(out, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'owngate-domain-ui-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  VITEST: '1',
  DEV_SKIP_AUTH: '0',
  LOG_LEVEL: 'silent',
  MASTER_KEY_HEX: randomBytes(32).toString('hex'),
  WEB_ROOT: join(root, 'apps/web/dist'),
  BROWSER_RPC_URL: 'http://127.0.0.1:1',
  HTTP_RUNTIME_URL: '',
  HTTP_BROKER_ORIGIN: '',
  OWNGATE_DOMAIN_CONNECTORS_DIR: '',
});
const upstream = createServer((req, res) => {
  if (req.url === '/feed') {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        items: [
          {
            id: '1',
            title: 'Local fixture article',
            content_text: 'Persisted content from a local HTTP fixture.',
            author: 'Test author',
          },
        ],
      }),
    );
  } else if (req.url === '/chat') {
    res.setHeader('content-type', 'text/event-stream');
    res.end(
      'data: {"choices":[{"delta":{"content":"Fixture reply"}}]}\n\ndata: [DONE]\n\n',
    );
  } else {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ balance: 42, calls: 12 }));
  }
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
let backend, browser, page;
const errors = [];
const checks = [];
try {
  const { buildServer } = await import('../apps/server/dist/main.js');
  const { totpAt } = await import('../apps/server/dist/auth/totp.js');
  const { taskViewSchema } = await import('../packages/core/dist/index.js');
  const { compileDomainConnector } = await import('../packages/connector-runtime/dist/domains/index.js');
  await mkdir(join(temp, 'connectors/chatgpt'), { recursive: true });
  await copyFile(join(root, 'connectors/chatgpt/manifest.yaml'), join(temp, 'connectors/chatgpt/manifest.yaml'));
  backend = await buildServer({
    dbPath: join(temp, 'trial.db'),
    connectorsDir: join(temp, 'connectors'),
  });
  const origin = await backend.app.listen({ host: '127.0.0.1', port: 0 });
  process.env.OWNGATE_ORIGIN = origin;
  // Add a declared enum to the local fixture to exercise independent stream configuration.
  const feedConnector = backend.domainService.registry.get('json-feed');
  const feedDefinition = structuredClone(feedConnector.definition);
  feedDefinition.config = { ...feedDefinition.config, properties: { ...feedDefinition.config.properties, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, title: '条目数' }, stream: { type: 'string', enum: ['following', 'recommended'], default: 'recommended', title: '信息流来源', 'x-enum-labels': { following: '关注流', recommended: '推荐流' } } } };
  backend.domainService.registry.unregister(feedDefinition.id);
  backend.domainService.registry.register({ ...feedConnector, definition: feedDefinition });
  backend.connectorRegistry.register(feedDefinition.id, compileDomainConnector(feedDefinition));
  backend.domainService.start();
  const { chromium } = createRequire(join(root, 'apps/browser/package.json'))(
    'playwright',
  );
  browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => errors.push(e.message));
  const password = randomBytes(20).toString('hex');
  async function post(path, data) {
    const response = await context.request.post(origin + path, {
      data,
      headers: { origin },
    });
    assert(
      response.ok(),
      `${path} HTTP ${response.status()}: ${await response.text()}`,
    );
    return response.json();
  }
  await post('/auth/bootstrap', { username: 'domain-ui', password });
  await post('/auth/mfa/setup', { password });
  const { secretBase32 } = await post('/auth/totp/enroll', {});
  const code = () => totpAt(secretBase32, Math.floor(Date.now() / 1000));
  await post('/auth/totp/confirm', { code: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  const client = await post('/admin/clients', { label: 'Local test client' });
  const dialog = () => page.locator('dialog[open]').last();
  await page.goto(origin + '/connections');
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await dialog().getByLabel('站点类型').selectOption('http-json-asset');
  await dialog().getByRole('button', { name: '继续填写配置' }).click();
  await dialog().getByLabel('名称', { exact: true }).fill('Fixture query');
  await dialog()
    .getByLabel('endpoint *', { exact: true })
    .fill(upstreamUrl + '/asset');
  await dialog()
    .getByLabel('允许访问内网', { exact: true })
    .selectOption('true');
  await dialog().getByRole('button', { name: '添加并继续授权' }).click();
  await page
    .getByRole('heading', { name: 'Fixture query', exact: true })
    .waitFor();
  const conn = (
    await context.request
      .get(origin + '/admin/connections')
      .then((r) => r.json())
  ).connections.find((c) => c.label === 'Fixture query');
  await page.getByRole('link', { name: '客户端与权限' }).click();
  await page
    .getByRole('heading', { name: '客户端与授权', exact: true })
    .waitFor();
  await page.getByRole('checkbox', { name: 'query', exact: true }).check();
  await page
    .getByRole('checkbox', { name: '读取任务事件', exact: true })
    .check();
  await page.getByRole('button', { name: '保存授权', exact: true }).click();
  await page.getByText('权限已保存', { exact: true }).waitFor();
  await page.screenshot({
    path: join(out, '00-client-permissions.png'),
    fullPage: true,
  });
  await page.goto(origin + '/connections/' + conn.id);
  await page.getByRole('button', { name: '试一下', exact: true }).click();
  await dialog().getByRole('button', { name: '查询', exact: true }).click();
  await dialog().getByText('success', { exact: true }).waitFor();
  assert((await dialog().innerText()).includes('42'));
  await page.screenshot({
    path: join(out, '01-connection-query.png'),
    fullPage: true,
  });
  await dialog()
    .getByRole('button', { name: '关闭query', exact: true })
    .click();
  checks.push(
    'create connection through shared catalog; direct query without creating asset; result in explicit-close dialog',
  );
  const mcp = await context.request.post(origin + '/mcp', {
    headers: {
      authorization: 'Bearer ' + client.token,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'query',
        arguments: {
          connection_id: conn.id,
          capability_id: 'query',
          input: {},
        },
      },
    },
  });
  assert.equal(mcp.status(), 200);
  const mcpBody = await mcp.text();
  assert(
    mcpBody.includes('resource_id'),
    'MCP query must return durable operation ticket',
  );
  const rpc = mcpBody.split('\n').find((line) => line.startsWith('data:'));
  const ticket = (rpc ? JSON.parse(rpc.slice(5)) : JSON.parse(mcpBody)).result
    .structuredContent;
  const readTask = async id => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const response = await context.request.get(origin + '/api/tasks/' + id, {
        headers: { authorization: 'Bearer ' + client.token },
      });
      assert.equal(response.status(), 200);
      const value = taskViewSchema.parse(await response.json());
      if (!['pending', 'running'].includes(value.status)) return value;
      await delay(25);
    }
    throw Error('Timed out waiting for common task view');
  };
  const mcpTask = await readTask(ticket.id);
  const taskRead = await context.request.post(origin + '/mcp', {
    headers: {
      authorization: 'Bearer ' + client.token,
      accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'task_result', arguments: { task_id: ticket.id } },
    },
  });
  assert.equal(taskRead.status(), 200);
  const taskText = await taskRead.text();
  const taskRpc = taskText.split('\n').find(line => line.startsWith('data:'));
  const taskResult = (taskRpc ? JSON.parse(taskRpc.slice(5)) : JSON.parse(taskText)).result;
  assert.deepEqual(taskViewSchema.parse(taskResult.structuredContent), mcpTask);
  assert.equal(mcpTask.status, 'success');
  assert.equal(mcpTask.result.data.balance, 42);
  const taskSubmit = await context.request.post(origin + '/api/tasks', {
    headers: { authorization: 'Bearer ' + client.token },
    data: { connection_id: conn.id, capability_id: 'query', input: {} },
  });
  assert.equal(taskSubmit.status(), 202);
  const task = await taskSubmit.json();
  const taskView = await readTask(task.id);
  assert.equal(taskView.status, 'success');
  assert.equal(taskView.result.outcome, 'success');
  assert.equal(taskView.result.data.balance, 42);
  const configDir = join(temp, 'cli');
  await mkdir(configDir);
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({ server: origin, token: client.token }),
    { mode: 0o600 },
  );
  const cli = await promisify(execFile)(
    process.execPath,
    [
      join(root, 'apps/cli/dist/bin.js'),
      'query',
      'Fixture query',
      'query',
      '--json',
    ],
    { env: { ...process.env, OWNGATE_CONFIG_DIR: configDir }, timeout: 10000 },
  );
  assert.equal(JSON.parse(cli.stdout).state, 'success');
  assert.equal(JSON.parse(cli.stdout).result.balance, 42);
  checks.push(
    'MCP query returns operation ticket; actual CLI resolves connection name and waits for successful result',
  );

  const source = await post('/admin/connections', {
    connector_id: 'json-feed',
    label: 'Fixture feed',
    config: { endpoint: upstreamUrl + '/feed', allow_private: true },
  });
  await post('/admin/grants', {
    client_id: client.id,
    connection_id: source.id,
    capabilities: [
      'sync',
      'gateway.subscribe',
      'gateway.manage',
      'gateway.events',
    ],
  });
  const secondSource = await post('/admin/connections', {
    connector_id: 'json-feed', label: 'Second feed',
    config: { endpoint: upstreamUrl + '/feed', allow_private: true },
  });
  const extraSources = [];
  for (let i = 0; i < 6; i++) extraSources.push(await post('/admin/connections', { connector_id: 'json-feed', label: `Extra source ${i + 1}`, config: { endpoint: upstreamUrl + '/feed', allow_private: true } }));
  // Subscription administration is account-scoped; no client identity or grant is needed.
  await page.goto(origin + '/subscriptions');
  await page.getByRole('button', { name: '创建订阅', exact: true }).click();
  await dialog().getByLabel('来源连接').selectOption(source.id);
  assert.equal(await dialog().getByRole('button', { name: '下一步', exact: true }).count(), 0, 'subscription creation is a single form');
  await dialog().getByLabel('名称', { exact: true }).fill('Articles');
  await dialog().getByRole('checkbox', { name: '关注流', exact: true }).check();
  assert.equal(await dialog().getByRole('checkbox', { name: '推荐流', exact: true }).isChecked(), true);
  await dialog().getByRole('group', { name: '关注流配置', exact: true }).getByLabel('条目数', { exact: true }).fill('8');
  await dialog().getByRole('group', { name: '推荐流配置', exact: true }).getByLabel('条目数', { exact: true }).fill('25');
  assert.equal(await dialog().getByRole('group', { name: '关注流配置', exact: true }).getByLabel('条目数', { exact: true }).inputValue(), '8');

  assert.equal(await dialog().getByLabel('来源连接', { exact: true }).count(), 1, 'two streams stay in one connection group');
  assert.equal(await dialog().getByRole('button', { name: '批量选择', exact: true }).count(), 0);
  await page.screenshot({ path: join(out, '08-grouped-source-options.png'), fullPage: true });
  // Visual-only catalog fixture: the same stream/count shape as the browser
  // connectors. Functional checks above/below keep the full HTTP fixture schema.
  const layoutPage = await context.newPage();
  await layoutPage.emulateMedia({ reducedMotion: 'reduce' });
  await layoutPage.route('**/admin/domains/connectors', async route => {
    const response = await route.fetch();
    const body = await response.json();
    const definition = body.connectors.find(d => d.id === 'json-feed');
    definition.config = { type: 'object', properties: { stream: definition.config.properties.stream, limit: definition.config.properties.limit } };
    await route.fulfill({ response, json: body });
  });
  await layoutPage.goto(origin + '/subscriptions');
  await layoutPage.getByRole('button', { name: '创建订阅', exact: true }).click();
  const layoutDialog = layoutPage.getByRole('dialog');
  await layoutDialog.getByLabel('来源连接', { exact: true }).selectOption(source.id);
  await layoutDialog.getByRole('checkbox', { name: '关注流', exact: true }).check();
  await layoutDialog.getByRole('group', { name: '关注流配置', exact: true }).getByLabel('条目数', { exact: true }).fill('8');
  await layoutDialog.getByRole('group', { name: '推荐流配置', exact: true }).getByLabel('条目数', { exact: true }).fill('25');
  for (const theme of ['light', 'dark']) {
    await layoutPage.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    await layoutPage.screenshot({ path: join(out, `13-compact-streams-${theme}.png`), fullPage: true });
  }
  await layoutPage.setViewportSize({ width: 390, height: 844 });
  assert(await layoutDialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await layoutPage.screenshot({ path: join(out, '14-compact-streams-mobile.png'), fullPage: true });
  const rows = layoutDialog.locator('.subscription-stream-row-compact');
  const firstCount = await rows.nth(0).getByRole('spinbutton').boundingBox();
  const secondCount = await rows.nth(1).getByRole('spinbutton').boundingBox();
  assert(firstCount && secondCount && Math.abs(firstCount.x - secondCount.x) < 1, 'stream counts align in one column');
  await layoutPage.close();

  for (let i = 0; i < 6; i++) {
    const extra = extraSources[i];
    await dialog().getByRole('button', { name: '＋ 添加来源', exact: true }).click();
    await dialog().getByLabel('来源连接', { exact: true }).last().selectOption(extra.id);
  }
  const addButton = dialog().getByRole('button', { name: '＋ 添加来源', exact: true });
  await addButton.scrollIntoViewIfNeeded();
  const addBox = await addButton.boundingBox();
  const lastGroup = await dialog().locator('fieldset.subscription-source-row').last().boundingBox();
  assert(addBox && lastGroup && addBox.y >= lastGroup.y + lastGroup.height, 'add entry follows the last connection group');
  const createBox = await dialog().getByRole('button', { name: '创建订阅', exact: true }).boundingBox();
  assert(createBox && createBox.y + createBox.height < 960, 'create action remains in fixed footer');
  await page.screenshot({ path: join(out, '09-grouped-add-source.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await addButton.scrollIntoViewIfNeeded();
  assert(await dialog().evaluate(el => el.scrollWidth <= el.clientWidth), 'group editor has no mobile horizontal overflow');
  await page.screenshot({ path: join(out, '11-mobile-source-editor.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  for (let i = 0; i < 6; i++) await dialog().getByRole('button', { name: '移除来源', exact: true }).last().click();
  await addButton.click();
  await dialog().getByLabel('来源连接', { exact: true }).last().selectOption(secondSource.id);
  await page.screenshot({ path: join(out, '07-multi-source-editor.png'), fullPage: true });

  await dialog().getByRole('button', { name: '创建订阅', exact: true }).click();
  await page.getByRole('heading', { name: 'Articles', exact: true }).waitFor();
  await page.getByText('已更新', { exact: true }).first().waitFor();
  await page.screenshot({
    path: join(out, '02-subscriptions.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Feed 链接', exact: true }).click();
  await dialog().getByRole('button', { name: '生成链接', exact: true }).click();
  const feed = await dialog().getByLabel('RSS', { exact: true }).inputValue();
  assert.equal((await context.request.get(feed)).status(), 200);
  let xml = '';
  for (let i = 0; i < 20; i++) {
    xml = await context.request.get(feed).then((r) => r.text());
    if (xml.includes('Local fixture article')) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert(xml.includes('Local fixture article'));
  assert.equal((xml.match(/<item>/g) ?? []).length, 2);
  const token = new URL(feed).pathname.split('/')[2];
  const hint = '标识 ' + token.slice(0, 4) + ' ······ ' + token.slice(-4);
  await dialog().getByText(hint, { exact: true }).waitFor();
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.screenshot({
    path: join(out, '04-feed-links.png'),
    fullPage: true,
    mask: [
      dialog().getByLabel('RSS', { exact: true }),
      dialog().getByLabel('ATOM', { exact: true }),
    ],
  });
  await dialog().getByRole('button', { name: /^关闭Feed 链接/ }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await dialog().getByLabel('来源连接', { exact: true }).count(), 2, 'edit restores groups rather than flat variants');
  assert.equal(await dialog().getByRole('checkbox', { name: '关注流', exact: true }).first().isChecked(), true);
  assert.equal(await dialog().getByRole('checkbox', { name: '推荐流', exact: true }).first().isChecked(), true);
  assert.equal(await dialog().getByRole('group', { name: '关注流配置', exact: true }).first().getByLabel('条目数', { exact: true }).inputValue(), '8', 'following count survives save/reopen');
  assert.equal(await dialog().getByRole('group', { name: '推荐流配置', exact: true }).first().getByLabel('条目数', { exact: true }).inputValue(), '25', 'recommended count remains independent');
  await dialog().getByRole('group', { name: '关注流配置', exact: true }).first().getByLabel('条目数', { exact: true }).fill('12');
  assert.equal(await dialog().getByRole('group', { name: '推荐流配置', exact: true }).first().getByLabel('条目数', { exact: true }).inputValue(), '25');

  await dialog().getByRole('button', { name: '移除来源', exact: true }).nth(1).click();
  await dialog().getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('heading', { name: 'Articles', exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  const persisted = await context.request.get(origin + '/admin/subscriptions').then(r => r.json());
  const currentId = persisted.subscriptions.find(s => s.label === 'Articles').id;
  const storedDetail = await post('/admin/subscriptions/command', { action: 'read', resource_id: currentId });
  assert.equal(storedDetail.data.sources.find(s => s.config.stream === 'following').config.limit, 12);
  assert.equal(storedDetail.data.sources.find(s => s.config.stream === 'recommended').config.limit, 25);

  await page.getByRole('button', { name: 'Feed 链接', exact: true }).click();
  await dialog().getByText(hint, { exact: true }).waitFor();
  assert.equal(((await context.request.get(feed).then(r => r.text())).match(/<item>/g) ?? []).length, 1);
  await dialog().getByRole('button', { name: '撤销', exact: true }).click();
  const revoked = dialog().locator('details.revoked-feed-credentials');
  await revoked.locator('summary').waitFor();
  assert.equal(await revoked.getAttribute('open'), null);
  assert.equal(await dialog().getByText(hint, { exact: true }).isVisible(), false);
  await revoked.locator('summary').click();
  await revoked.getByText(hint, { exact: true }).waitFor();
  await revoked.locator('summary').click();
  await page.screenshot({ path: join(out, '06-revoked-feeds-collapsed.png'), fullPage: true });
  assert.equal((await context.request.get(feed)).status(), 401);
  await dialog()
    .getByRole('button', { name: /^关闭Feed 链接/ })
    .click();
  await page.route('**/admin/subscriptions', async route => {
    const response = await route.fetch();
    const body = await response.json();
    for (const sub of body.subscriptions) if (sub.label === 'Articles') { sub.synchronization.error = 'RISK_CONTROL_DETECTED'; sub.synchronization.state = 'revoked'; sub.synchronization.enabled = false; }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await page.getByText('RISK_CONTROL_DETECTED', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: '打开来源连接', exact: true }).count(), 0);
  await page.getByRole('button', { name: '重试同步', exact: true }).waitFor();
  await page.screenshot({ path: join(out, '10-subscription-recovery.png'), fullPage: true });
  await page.getByRole('button', { name: '同步失败原因与处理方法', exact: true }).click();
  await page.getByText('平台触发了安全验证，采集已停止', { exact: true }).waitFor();
  await page.getByRole('link', { name: '打开来源连接', exact: true }).waitFor();
  await page.screenshot({ path: join(out, '12-subscription-error-help.png'), fullPage: true });
  await page.getByRole('button', { name: '同步失败原因与处理方法', exact: true }).click();
  await page.unroute('**/admin/subscriptions');
  checks.push('single-step creation and independent following/recommended counts persist on edit; streams remain in one connection group; add entry follows last group; completed groups collapse; fixed footer and mobile layout; risk-control error explains recovery and links to source (injected display fixture)');
  const subscriptions = (
    await context.request
      .get(origin + '/admin/subscriptions')
      .then((r) => r.json())
  ).subscriptions;
  const subscription = subscriptions.find((s) => s.label === 'Articles');
  const clientRead = () =>
    context.request.post(origin + '/api/domains', {
      headers: { authorization: 'Bearer ' + client.token },
      data: { action: 'read', resource_id: subscription.id },
    });
  assert.equal((await clientRead()).status(), 403);
  await page.goto(origin + '/clients');
  await page.getByRole('button', { name: '订阅权限', exact: true }).click();
  await page.getByRole('button', { name: '编辑权限', exact: true }).click();
  await page.getByLabel('读取内容', { exact: true }).check();
  await page.getByRole('button', { name: '保存权限', exact: true }).click();
  await page.getByText('权限已保存', { exact: true }).waitFor();
  assert.equal((await clientRead()).status(), 200);
  const forbiddenFeed = await context.request.post(origin + '/api/domains', {
    headers: { authorization: 'Bearer ' + client.token },
    data: { action: 'feed_token', resource_id: subscription.id },
  });
  assert.equal(forbiddenFeed.status(), 403);
  await page.screenshot({
    path: join(out, '05-subscription-grants.png'),
    fullPage: true,
  });
  await page.goto(origin + '/subscriptions');
  assert.equal(
    await page.getByRole('link', { name: '资产查询', exact: true }).count(),
    0,
  );
  checks.push(
    'multi-source subscription without client identity; two connections combined in one RSS; editing removes a source while retaining the URL; RSS from stored content; independent link revocation; subscription read grant without connection grant or feed issuance',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    'mobile horizontal overflow',
  );
  await page.screenshot({
    path: join(out, '03-mobile-subscriptions.png'),
    fullPage: true,
  });
  checks.push(
    '390px subscriptions page fits without horizontal overflow; connection and output navigation are separate',
  );
  // Managed-session durable connectors must retain remote authentication UI.
  const chat = await post('/admin/connections', { connector_id: 'chatgpt', label: 'ChatGPT UI fixture', config: {} });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(origin + '/connections/' + chat.id);
  await page.getByRole('button', { name: '打开远程登录', exact: true }).waitFor();
  await page.getByRole('heading', { name: '发送消息', exact: true }).waitFor();
  await page.getByRole('heading', { name: '连接信息', exact: true }).waitFor();
  await page.getByRole('button', { name: '验证连接', exact: true }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: '调用身份', exact: true }).count(), 0, 'conversation does not show query-only client selector');
  assert.equal(await page.getByText('chatgpt', { exact: true }).count(), 0, 'no redundant connector ID summary');
  await page.route('**/admin/probe/' + chat.id, route => route.fulfill({ json: { status: 'supported', reason: 'Local UI fixture' } }));
  await page.getByRole('button', { name: '立即检测登录态', exact: true }).click();
  await page.getByText('Local UI fixture', { exact: true }).waitFor();
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.screenshot({ path: join(out, '15-chatgpt-connection-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(out, '16-chatgpt-connection-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: '打开远程登录', exact: true }).click();
  await page.waitForURL('**/connections/' + chat.id + '/login');
  checks.push('ChatGPT durable connection preserves remote-login navigation and login-state check, renders declared capability title, omits query-only identity selector, and fits mobile (local UI/probe fixture)');
  assert.deepEqual(errors, []);
  await writeFile(
    join(out, 'report.json'),
    JSON.stringify(
      {
        checks,
        browserErrors: errors,
        upstream: 'local HTTP fixtures; no live platform verification',
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ checks: checks.length, output: out }));
} catch (error) {
  await page?.screenshot({ path: join(out, 'failure.png'), fullPage: true });
  console.error(
    await page
      ?.locator('dialog[open]')
      .last()
      .innerText()
      .catch(() => 'no dialog'),
  );
  throw error;
} finally {
  await browser?.close();
  await backend?.app.close();
  await new Promise((resolve) => upstream.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
