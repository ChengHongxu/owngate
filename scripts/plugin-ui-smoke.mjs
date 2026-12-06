#!/usr/bin/env node
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
const root = resolve(import.meta.dirname, '..');
const out = join(root, 'out/ui/plugins');
await mkdir(out, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'owngate-plugin-ui-'));
Object.assign(process.env, { NODE_ENV: 'test', VITEST: '1', DEV_SKIP_AUTH: '0', LOG_LEVEL: 'silent', MASTER_KEY_HEX: randomBytes(32).toString('hex'), WEB_ROOT: join(root, 'apps/web/dist'), BROWSER_RPC_URL: 'http://127.0.0.1:1', HTTP_RUNTIME_URL: '', HTTP_BROKER_ORIGIN: '', OWNGATE_DOMAIN_CONNECTORS_DIR: '' });
let backend, browser, page;
const errors = [];
try {
  const guide = await readFile(join(root, 'docs/guides/plugins.md'), 'utf8');
  const source = guide.match(/```yaml\n(apiVersion: owngate\.plugin\/v1\n[\s\S]*?)```/)[1];
  await mkdir(join(temp, 'catalog'));
  await mkdir(join(temp, 'connectors'));
  await writeFile(join(temp, 'catalog/service.yaml'), source);
  const { createPluginPackage } = await import('../packages/connector-runtime/dist/index.js');
  const keys = generateKeyPairSync('ed25519');
  const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/grouped', name: '分组服务', version: '1.0.0', engines: { owngate: '>=0.1.5 <1.0.0', sdk: '^0.1.5' }, connectors: [
    { id: 'first', manifest: 'connectors/first.json', runtime: { name: 'code', entrypoint: 'dist/adapter.mjs' } },
    { id: 'second', manifest: 'connectors/second.json', runtime: { name: 'http' } },
  ] };
  const definition = local => ({ connector: local, title: '同名连接器', version: '1.0.0', access: 'official_api', http: { base: 'https://example.com' }, capabilities: [
    { id: 'account.balance', title: '账户余额', kind: 'query', effect: 'read', request: { method: 'GET', path: '/api/balance', query: { resource: 'resource' } }, input: { type: 'object', properties: { resource: { type: 'string', enum: ['tokens', 'balance'], default: 'tokens' } }, additionalProperties: false }, output: { balance: { from: '$.balance', type: 'number' } } },
  ] });
  await mkdir(join(temp, 'connectors/second'));
  await writeFile(join(temp, 'connectors/second/manifest.yaml'), JSON.stringify(definition('second')));
  const files = new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['connectors/first.json', Buffer.from(JSON.stringify(definition('first')))],
    ['connectors/second.json', Buffer.from(JSON.stringify(definition('second')))],
    ['dist/adapter.mjs', Buffer.from('export default {async invoke({capabilityId,input},context) { return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:{ balance: 1 }}}; }};')],
  ]);
  await writeFile(join(temp, 'catalog/grouped.ogp'), createPluginPackage(files, { signingKey: keys.privateKey }));
  const incompatible = new Map(files);
  incompatible.set('plugin.json', Buffer.from(JSON.stringify({ ...manifest, id: 'example/incompatible', name: '版本不兼容的服务', engines: { owngate: '>=999.0.0' } })));
  await writeFile(join(temp, 'catalog/incompatible.ogp'), createPluginPackage(incompatible, { signingKey: keys.privateKey }));
  const sdkIncompatible = new Map(files);
  sdkIncompatible.set('plugin.json', Buffer.from(JSON.stringify({ ...manifest, id: 'example/sdk-incompatible', name: 'SDK 版本不兼容的服务', engines: { owngate: '*', sdk: '>=999.0.0' } })));
  await writeFile(join(temp, 'catalog/sdk-incompatible.ogp'), createPluginPackage(sdkIncompatible, { signingKey: keys.privateKey }));
  const { buildServer } = await import('../apps/server/dist/main.js');
  const { totpAt } = await import('../apps/server/dist/auth/totp.js');
  backend = await buildServer({ dbPath: join(temp, 'trial.db'), connectorsDir: join(temp, 'connectors'), pluginCatalogDir: join(temp, 'catalog'), pluginTrustedKeys: { example: [keys.publicKey] } });
  const origin = await backend.app.listen({ host: '127.0.0.1', port: 0 });
  process.env.OWNGATE_ORIGIN = origin;
  const { chromium } = createRequire(join(root, 'apps/browser/package.json'))('playwright');
  browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  const password = randomBytes(20).toString('hex');
  async function post(path, data) {
    const response = await context.request.post(origin + path, { data, headers: { origin } });
    assert(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  }
  await post('/auth/bootstrap', { username: 'plugin-ui', password });
  await post('/auth/mfa/setup', { password });
  const { secretBase32 } = await post('/auth/totp/enroll', {});
  const code = () => totpAt(secretBase32, Math.floor(Date.now() / 1000));
  await post('/auth/totp/confirm', { code: code() });
  await post('/auth/step-up/totp', { code: code(), password });
  for (const engines of [{ owngate: '>=999.0.0' }, { owngate: '*', sdk: '>=999.0.0' }]) {
    for (const input of [
      { source: source.replace(/\nengines:[\s\S]*?(?=\nconnector:)/, '') + '\nengines: ' + JSON.stringify(engines) + '\n', enabled_capabilities: [] },
      { archive_base64: (await readFile(join(temp, engines.sdk ? 'catalog/sdk-incompatible.ogp' : 'catalog/incompatible.ogp'))).toString('base64'), enabled_capabilities: [] },
    ]) {
      const preview = await post('/admin/plugin-plans', input);
      assert.deepEqual(preview.plugin.engines, engines);
      assert.equal(preview.runtime.available, false);
      assert.match(preview.runtime.reason, /HOST_INCOMPATIBLE/);
      assert(preview.operations.length > 0);
      assert(preview.operations.every(operation => !operation.eligible && operation.reason.includes('HOST_INCOMPATIBLE')));
      assert(preview.connectors.every(connector => connector.operations.every(operation => !operation.eligible)));
      for (const [path, data] of [
        ['/admin/plugin-plans', { ...input, enabled_capabilities: ['archive_base64' in input ? 'first:account.balance' : 'account.balance'] }],
        [`/admin/plugin-plans/${preview.planId}/apply`, { digest: preview.digest }],
      ]) {
        const response = await context.request.post(origin + path, { data, headers: { origin } });
        assert.equal(response.status(), 409, await response.text());
        assert.equal((await response.json()).code, 'RUNTIME_UNAVAILABLE');
      }
    }
  }
  await page.goto(origin + '/plugins');
  await page.getByRole('heading', { name: '示例资产服务', exact: true }).waitFor();
  await page.getByRole('searchbox').fill('no-such-plugin');
  await page.getByText(/没有匹配的插件/).waitFor();
  await page.getByRole('searchbox').fill('');

  // 1. Host-incompatible signed archive: clicking 安装 auto-loads plan directly (zero empty dialog), blocks selection & confirm
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: '版本不兼容的服务', exact: true }) }).getByRole('button', { name: '安装', exact: true }).click();
  const incompatibleDialog = page.getByRole('dialog');
  await incompatibleDialog.getByText(/兼容的 OwnGate 版本：.*>=999\.0\.0/).first().waitFor();
  await incompatibleDialog.getByRole('region', { name: '同名连接器 example/incompatible:first', exact: true }).getByText(/HOST_INCOMPATIBLE/).waitFor();
  const unavailableCapabilities = await incompatibleDialog.getByRole('checkbox', { name: /^启用 / }).all();
  assert.equal(unavailableCapabilities.length, 2);
  for (const checkbox of unavailableCapabilities) assert(await checkbox.isDisabled());
  assert(await incompatibleDialog.getByRole('button', { name: /^确认安装/ }).isDisabled());
  await page.screenshot({ path: join(out, '00-host-incompatible.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'host compatibility page overflow');
    assert(await incompatibleDialog.evaluate(el => el.scrollWidth <= el.clientWidth), 'host compatibility dialog overflow');
    await page.screenshot({ path: join(out, `00-host-incompatible-mobile-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await incompatibleDialog.getByRole('button', { name: '关闭安装 版本不兼容的服务', exact: true }).click();
  await incompatibleDialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await (await context.request.get(origin + '/admin/plugins')).json()).plugins, []);

  // 2. SDK-incompatible signed archive: auto-loads directly, disables capabilities and install
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'SDK 版本不兼容的服务', exact: true }) }).getByRole('button', { name: '安装', exact: true }).click();
  const sdkDialog = page.getByRole('dialog');
  await sdkDialog.getByText(/兼容的插件 SDK 版本：.*>=999\.0\.0/).first().waitFor();
  for (const checkbox of await sdkDialog.getByRole('checkbox', { name: /^启用 / }).all()) assert(await checkbox.isDisabled());
  assert(await sdkDialog.getByRole('button', { name: /^确认安装/ }).isDisabled());
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'SDK compatibility page overflow');
    assert(await sdkDialog.evaluate(el => el.scrollWidth <= el.clientWidth), 'SDK compatibility dialog overflow');
    await page.screenshot({ path: join(out, `00-sdk-incompatible-mobile-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await sdkDialog.getByRole('button', { name: '关闭安装 SDK 版本不兼容的服务', exact: true }).click();
  await sdkDialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await (await context.request.get(origin + '/admin/plugins')).json()).plugins, []);

  // 3. Multi-connector signed archive: auto-loads with safe capabilities pre-selected, audit details & inline access scope work cleanly
  const grouped = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '分组服务', exact: true }) });
  await grouped.getByText('代码沙箱', { exact: true }).waitFor();
  await grouped.getByText('声明式 HTTP', { exact: true }).waitFor();
  await grouped.getByRole('button', { name: '安装', exact: true }).click();
  const groupedDialog = page.getByRole('dialog');
  for (const local of ['first', 'second']) {
    const group = groupedDialog.getByRole('region', { name: `同名连接器 example/grouped:${local}`, exact: true });
    await group.getByRole('checkbox', { name: `启用 同名连接器 example/grouped:${local} 账户余额`, exact: true }).waitFor();
    assert(await group.getByRole('checkbox', { name: `启用 同名连接器 example/grouped:${local} 账户余额`, exact: true }).isChecked(), 'safe read capabilities should be pre-selected by default');
  }
  // Verify audit details disclosure (engines + runtime boundaries JSON)
  const auditDetails = groupedDialog.locator('details.plugin-audit-details');
  await auditDetails.locator('summary').click();
  await auditDetails.getByText(/兼容的 OwnGate 版本：.*>=0\.1\.5 <1\.0\.0/).waitFor();
  await auditDetails.getByText(/兼容的插件 SDK 版本：.*\^0\.1\.5/).waitFor();
  const profiles = await auditDetails.locator('.plugin-boundary-card pre').allTextContents();
  assert.equal(profiles.length, 2);
  assert.deepEqual(profiles.map(value => JSON.parse(value).runtime), ['code', 'http']);
  assert(profiles.every(value => JSON.parse(value).contract === 'owngate.runtime-boundary/v1'));
  assert.equal(JSON.parse(profiles[0]).direct_network, false);
  assert.equal(JSON.parse(profiles[1]).package_code, false);
  await page.screenshot({ path: join(out, '00-runtime-boundaries.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    assert(await groupedDialog.evaluate(el => el.scrollWidth <= el.clientWidth), 'expanded runtime boundary dialog overflow');
    await page.screenshot({ path: join(out, `00-runtime-mobile-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await auditDetails.locator('summary').click();
  // Verify per-capability inline access scope drawer
  for (const toggle of await groupedDialog.getByRole('button', { name: '访问范围' }).all()) {
    await toggle.click();
  }
  assert.equal(await groupedDialog.getByText('https://example.com', { exact: true }).count(), 2);
  assert.equal(await groupedDialog.getByText('/api/balance', { exact: true }).count(), 2);
  for (const details of await groupedDialog.locator('.plugin-cap-access details').all()) {
    await details.locator('summary').click();
    assert.match(await details.locator('pre').innerText(), /"default": "tokens"/);
    assert.match(await details.locator('pre').innerText(), /"enum"/);
    await details.locator('summary').click();
  }
  // Verify bulk clear + silent debounced sync without unmounting dialog or losing scroll
  await groupedDialog.getByRole('button', { name: '清空选择', exact: true }).click();
  assert(await groupedDialog.getByRole('button', { name: /^确认安装/ }).isDisabled());
  await groupedDialog.getByRole('button', { name: /^全选安全能力/ }).click();
  await groupedDialog.getByRole('button', { name: '确认安装（2 项能力）', exact: true }).waitFor();
  assert.equal(await groupedDialog.getByRole('button', { name: /更新安装计划/ }).count(), 0, 'no manual update plan button should appear');
  await page.screenshot({ path: join(out, '00-grouped-plan.png'), fullPage: true });
  await groupedDialog.getByRole('button', { name: '关闭安装 分组服务', exact: true }).click();
  await groupedDialog.waitFor({ state: 'hidden' });

  // 4. Unsigned YAML catalog plugin: auto-loads with safe capability selected, requires unsigned risk consent, installs cleanly
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: '示例资产服务', exact: true }) }).getByRole('button', { name: '安装', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const confirm = () => dialog.getByRole('button', { name: /^确认安装/ });
  await confirm().waitFor();
  assert(await dialog.getByRole('checkbox', { name: '启用 账户余额', exact: true }).isChecked(), 'safe read capability should be pre-selected');
  assert(await confirm().isDisabled(), 'unsigned bundle must require explicit risk consent before confirming');
  const consent = dialog.getByRole('checkbox', { name: /未经主机发布者签名验证/ });
  assert.equal(await consent.isChecked(), false);
  await page.screenshot({ path: join(out, '01-plan-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile page overflow');
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), 'mobile dialog overflow');
    await page.screenshot({ path: join(out, `02-plan-mobile-${theme}.png`), fullPage: true });
  }
  await consent.check();
  await confirm().click();
  await page.getByRole('status').filter({ hasText: '已安装「示例资产服务」' }).waitFor();
  const allTab = page.getByRole('tab', { name: /^全部/ });
  const uninstalledTab = page.getByRole('tab', { name: /^未安装/ });
  const installedTab = page.getByRole('tab', { name: /^已安装/ });
  const installedHeading = page.getByRole('heading', { name: '示例资产服务', exact: true });
  const uninstalledHeading = page.getByRole('heading', { name: '分组服务', exact: true });
  await installedHeading.waitFor();
  await uninstalledHeading.waitFor();
  await allTab.press('End');
  assert.equal(await uninstalledTab.getAttribute('aria-selected'), 'true');
  await installedHeading.waitFor({ state: 'hidden' });
  await uninstalledHeading.waitFor();
  await uninstalledTab.press('ArrowLeft');
  assert.equal(await installedTab.getAttribute('aria-selected'), 'true');
  await uninstalledHeading.waitFor({ state: 'hidden' });
  await installedHeading.waitFor();

  // 5. Installed tab: verify status, lifecycle disable/enable (zero intermediate preview step!), upgrade & rollback
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.getByRole('tab', { name: /^已安装/ }).click();
  await page.getByText('已启用', { exact: true }).waitFor();
  await page.screenshot({ path: join(out, '03-installed.png'), fullPage: true });
  for (const action of ['停用', '启用']) {
    await page.getByRole('button', { name: action, exact: true }).click();
    const actionBtn = dialog.getByRole('button', { name: `确认${action}`, exact: true });
    await actionBtn.waitFor();
    await actionBtn.click();
    await page.getByText(action === '停用' ? '已停用' : '已启用', { exact: true }).waitFor();
  }

  const beforeReplacement = await (await context.request.get(origin + '/admin/plugins')).json();
  const previousRelease = beforeReplacement.plugins.find(plugin => plugin.id === 'example/my-service');
  await page.getByRole('button', { name: '手动升级/替换', exact: true }).click();
  await dialog.getByLabel(/插件定义（YAML \/ JSON）/).fill(source.replaceAll('1.0.0', '2.0.0'));
  await dialog.getByRole('button', { name: '预览安装计划', exact: true }).click();
  await dialog.getByRole('button', { name: '确认升级（1 项能力）', exact: true }).waitFor();
  await dialog.locator('details.plugin-audit-details summary').click();
  await dialog.getByText('变更前发行摘要', { exact: true }).waitFor();
  await dialog.getByText('目标发行摘要', { exact: true }).waitFor();
  assert((await dialog.innerText()).includes(previousRelease.digest));
  assert(await dialog.getByRole('button', { name: /^确认升级/ }).isDisabled());
  await dialog.locator('input[name="plugin_consent"]').check();
  await page.screenshot({ path: join(out, '06-replacement-plan.png'), fullPage: true });
  await dialog.getByRole('button', { name: /^确认升级/ }).click();
  await page.getByRole('status').filter({ hasText: '已升级「示例资产服务」2.0.0' }).waitFor();
  const afterReplacement = await (await context.request.get(origin + '/admin/plugins')).json();
  const replaced = afterReplacement.plugins.find(plugin => plugin.id === 'example/my-service');
  assert.equal(replaced.version, '2.0.0');
  assert.equal(replaced.status, 'active');
  assert.notEqual(replaced.digest, previousRelease.digest);
  assert.deepEqual(replaced.enabled_capabilities, ['account.balance']);

  // Upgrade again to 3.0.0 then roll back directly (zero empty dialog!) to 1.0.0
  await page.getByRole('button', { name: '手动升级/替换', exact: true }).click();
  await dialog.getByLabel(/插件定义（YAML \/ JSON）/).fill(source.replaceAll('1.0.0', '3.0.0'));
  await dialog.getByRole('button', { name: '预览安装计划', exact: true }).click();
  await dialog.getByRole('button', { name: '确认升级（1 项能力）', exact: true }).waitFor();
  await dialog.locator('input[name="plugin_consent"]').check();
  await dialog.getByRole('button', { name: /^确认升级/ }).click();
  await page.getByRole('status').filter({ hasText: '已升级「示例资产服务」3.0.0' }).waitFor();

  await page.getByRole('button', { name: '历史版本', exact: true }).click();
  const retained = dialog.getByRole('article').filter({ has: page.getByRole('heading', { name: 'v1.0.0', exact: true }) });
  await retained.getByRole('button', { name: '回滚到此版本', exact: true }).click();
  await dialog.getByRole('button', { name: '确认回滚', exact: true }).waitFor();
  await dialog.locator('details.plugin-audit-details summary').click();
  await dialog.getByText('目标发行摘要', { exact: true }).waitFor();
  assert((await dialog.innerText()).includes(previousRelease.digest));
  assert.equal(await dialog.getByRole('checkbox', { name: '启用 账户余额', exact: true }).count(), 0);
  assert(await dialog.getByRole('button', { name: '确认回滚', exact: true }).isDisabled());
  await dialog.locator('input[name="plugin_consent"]').check();
  await page.screenshot({ path: join(out, '09-rollback-plan.png'), fullPage: true });
  await dialog.getByRole('button', { name: '确认回滚', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已回滚「示例资产服务」1.0.0' }).waitFor();
  const afterRollback = await (await context.request.get(origin + '/admin/plugins')).json();
  const restored = afterRollback.plugins.find(plugin => plugin.id === 'example/my-service');
  assert.equal(restored.digest, previousRelease.digest);
  assert.equal(restored.status, 'active');
  assert.deepEqual(restored.enabled_capabilities, previousRelease.enabled_capabilities);

  // 6. Deep-link 新建连接 pre-selects the installed plugin connector in AddConnectionForm
  await page.getByRole('link', { name: '新建连接', exact: true }).click();
  await page.getByRole('dialog', { name: '添加连接', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('input[name="connector_id"]:checked')?.value === 'example/my-service:service');
  await page.getByRole('button', { name: '继续填写配置', exact: true }).click();
  await page.getByLabel('名称', { exact: true }).fill('插件验收连接');
  assert((await page.getByRole('dialog').innerText()).includes('服务地址'));
  await page.getByLabel(/^服务地址/).fill('https://example.com');
  await page.screenshot({ path: join(out, '04-common-connection-form.png'), fullPage: true });
  await page.getByRole('button', { name: '添加并继续授权', exact: true }).click();
  await page.getByRole('button', { name: '配置凭据', exact: true }).click();
  await page.getByLabel(/^API Token/).waitFor();
  await page.screenshot({ path: join(out, '05-common-credentials-form.png'), fullPage: true });
  await page.getByRole('button', { name: '关闭编辑凭据', exact: true }).click();
  const referencedBefore = await (await context.request.get(origin + '/admin/connections')).json();
  const referencedConnection = referencedBefore.connections.find(item => item.connector_id === 'example/my-service:service');
  assert(referencedConnection, 'ordinary plugin connection was created');

  // 7. Referenced HTTP version upgrade and rollback preserve connection row; removal shows clickable reference link
  await page.goto(origin + '/plugins');
  await page.getByRole('tab', { name: /^已安装/ }).click();
  await page.getByRole('button', { name: '移除', exact: true }).click();
  await dialog.locator('input[name="plugin_consent"]').check();
  await dialog.getByRole('button', { name: '确认移除', exact: true }).click();
  await dialog.getByRole('link', { name: '插件验收连接', exact: true }).waitFor();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '手动升级/替换', exact: true }).click();
  await dialog.getByLabel(/插件定义（YAML \/ JSON）/).fill(source.replaceAll('1.0.0', '2.0.0'));
  await dialog.getByRole('button', { name: '预览安装计划', exact: true }).click();
  await dialog.getByRole('button', { name: '确认升级（1 项能力）', exact: true }).waitFor();
  await dialog.locator('input[name="plugin_consent"]').check();
  await dialog.getByRole('button', { name: /^确认升级/ }).click();
  await page.getByRole('status').filter({ hasText: '已升级「示例资产服务」2.0.0' }).waitFor();
  const referencedUpgraded = await (await context.request.get(origin + '/admin/connections')).json();
  assert.deepEqual(referencedUpgraded.connections.find(item => item.id === referencedConnection.id), referencedConnection);
  await page.screenshot({ path: join(out, '10-referenced-upgrade.png'), fullPage: true });
  await page.getByRole('button', { name: '历史版本', exact: true }).click();
  await dialog.getByRole('article').filter({ has: page.getByRole('heading', { name: 'v1.0.0', exact: true }) }).getByRole('button', { name: '回滚到此版本', exact: true }).click();
  await dialog.getByRole('button', { name: '确认回滚', exact: true }).waitFor();
  await dialog.locator('input[name="plugin_consent"]').check();
  await dialog.getByRole('button', { name: '确认回滚', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已回滚「示例资产服务」1.0.0' }).waitFor();
  const referencedRolledBack = await (await context.request.get(origin + '/admin/connections')).json();
  assert.deepEqual(referencedRolledBack.connections.find(item => item.id === referencedConnection.id), referencedConnection);
  const referencedRelease = await (await context.request.get(origin + '/admin/plugins')).json();
  assert.equal(referencedRelease.plugins.find(item => item.id === 'example/my-service').digest, previousRelease.digest);

  // 8. Signed .ogp file upload auto-parses and installs smoothly without extra preview click or blind consent, then reconfigure capabilities live!
  await page.goto(origin + '/plugins');
  await page.getByRole('button', { name: '导入插件', exact: true }).click();
  await dialog.getByLabel(/选择或拖入 \.ogp 插件包/).setInputFiles(join(temp, 'catalog/grouped.ogp'));
  await dialog.getByRole('status').filter({ hasText: '已选：grouped.ogp' }).waitFor();
  await dialog.getByText(/已验签 · example/).waitFor();
  const confirmGrouped = dialog.getByRole('button', { name: '确认安装（2 项能力）', exact: true });
  await confirmGrouped.waitFor();
  assert(!(await confirmGrouped.isDisabled()), 'signed read-only archive should be directly confirmable once parsed');
  await confirmGrouped.click();
  await page.getByRole('status').filter({ hasText: '已安装「分组服务」' }).waitFor();
  const uploaded = await (await context.request.get(origin + '/admin/plugins')).json();
  assert.deepEqual(uploaded.plugins.find(plugin => plugin.id === 'example/grouped').enabled_capabilities, ['first:account.balance', 'second:account.balance']);

  // Live reconfigure capabilities on installed plugin without removing it
  await page.getByRole('tab', { name: /^已安装/ }).click();
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: '分组服务', exact: true }) }).getByRole('button', { name: '调整能力', exact: true }).click();
  const reconfigDialog = page.getByRole('dialog');
  const firstCap = reconfigDialog.getByRole('checkbox', { name: '启用 同名连接器 example/grouped:first 账户余额', exact: true });
  await firstCap.waitFor();
  await firstCap.uncheck();
  const saveCapBtn = reconfigDialog.getByRole('button', { name: '保存能力配置（1 项）', exact: true });
  await saveCapBtn.waitFor();
  await page.waitForFunction(() => {
    const btn = document.querySelector('dialog[open] footer button.primary');
    return btn && !btn.hasAttribute('disabled');
  });
  await saveCapBtn.click();
  await page.getByRole('status').filter({ hasText: '已更新「分组服务」的启用能力（当前 1 项）' }).waitFor();
  // Re-enable first capability so migration below can target second cleanly
  const reconfigured = await (await context.request.get(origin + '/admin/plugins')).json();
  assert.deepEqual(reconfigured.plugins.find(plugin => plugin.id === 'example/grouped').enabled_capabilities, ['second:account.balance']);
  const original = await post('/admin/connections', { connector_id: 'second', label: '迁移验收连接', config: {} });
  const pause = await context.request.patch(origin + `/admin/connections/${original.id}/state`, { data: { paused: true }, headers: { origin } });
  assert(pause.ok(), await pause.text());
  await page.goto(origin + `/connections/${original.id}`);
  await page.getByRole('button', { name: '迁移连接器', exact: true }).click();
  await dialog.getByLabel('目标连接器').selectOption('example/grouped:second');
  await dialog.getByRole('button', { name: '检查迁移条件', exact: true }).click();
  await dialog.getByRole('button', { name: '确认迁移', exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), 'migration dialog overflow');
  await page.screenshot({ path: join(out, '07-migration-plan.png'), fullPage: true });
  await dialog.getByRole('button', { name: '确认迁移', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '连接器已迁移' }).waitFor();
  const migrated = await (await context.request.get(origin + '/admin/connections')).json();
  const connection = migrated.connections.find(item => item.id === original.id);
  assert.equal(connection.connector_id, 'example/grouped:second');
  assert.equal(connection.paused, true);
  assert.deepEqual(connection.config, original.config);
  await page.screenshot({ path: join(out, '08-migration-complete.png'), fullPage: true });
  assert.deepEqual(errors, []);
  await writeFile(join(out, 'report.json'), JSON.stringify({ checks: ['documentation YAML compiles into local catalog', 'source and signed archive compatibility previews return requirements over a real socket; selection and apply reject incompatible releases', 'signed archive host requirements appear in preview; incompatible release denies selection and install without state changes', '390px light/dark host incompatibility no page or dialog overflow', 'signed multi-connector archive with distinct capability selections and mixed runtime labels', 'signed archive file upload and installation through ordinary UI', 'search empty state', 'explicit selection and regenerated plan', 'consent required', 'real installation with admin step-up', 'disable and re-enable installed release', 'replace unreferenced release with digest confirmation and capability reselection', 'upgrade unreferenced release with digest confirmation and capability reselection', 'select retained history and roll back to original digest and capability selections', 'ordinary connector configuration form', 'referenced HTTP version upgrade and rollback preserve the complete connection row and restore the release digest', 'paused built-in HTTP connection migration preserves identity and config', '390px migration dialog no overflow', '390px light/dark no page or dialog overflow'], browserErrors: errors }, null, 2));
  console.log(JSON.stringify({ output: out, browserErrors: errors }));
} catch (error) {
  await page?.screenshot({ path: join(out, 'failure.png'), fullPage: true });
  throw error;
} finally {
  await browser?.close();
  await backend?.app.close();
  await rm(temp, { recursive: true, force: true });
}
