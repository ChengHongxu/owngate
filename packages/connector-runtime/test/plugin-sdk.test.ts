import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { definePlugin, defineBrowserPlugin, pluginResult, type PluginInvocationResult, type PluginContext, type PluginHttpContext, type PluginBrowserContext, type PluginHttpRequest } from '../src/plugin-sdk.js';
import { PluginError as SdkPluginError, definePlugin as sdkDefinePlugin, PLUGIN_ERROR_CODES as sdkErrorCodes } from '@owngate/plugin-sdk';
import { PluginError as RuntimePluginError, PLUGIN_ERROR_CODES as runtimeErrorCodes } from '../src/plugin-sdk.js';
import { PluginError as PublicRuntimePluginError, PLUGIN_ERROR_CODES as publicErrorCodes } from '../src/index.js';
import { executePlugin } from '../src/plugin-executor.js';
import { verifyPluginPackage } from '../src/plugin-package.js';

const exec = promisify(execFile);
const context: PluginHttpContext = { http: { targets: [], request: async request => ({ url: request.url }) } };

describe('plugin authoring SDK', () => {
  it('preserves SDK value and error identity through runtime exports', () => {
    expect(definePlugin).toBe(sdkDefinePlugin);
    expect(RuntimePluginError).toBe(SdkPluginError);
    expect(PublicRuntimePluginError).toBe(SdkPluginError);
    expect(new RuntimePluginError('PARSE_FAILED')).toBeInstanceOf(SdkPluginError);
    expect(runtimeErrorCodes).toBe(sdkErrorCodes);
    expect(publicErrorCodes).toBe(sdkErrorCodes);
    expect(Object.isFrozen(sdkErrorCodes)).toBe(true);
  });
  it('infers handler inputs and outputs and dispatches through the runner interface', async () => {
    const plugin = definePlugin({
      'items.read': async (input: { page: number }, ctx) => ({ page: input.page, response: await ctx.http.request({ method: 'GET', url: 'https://example.invalid/items' }) }),
      'count.read': (input: { items: string[] }) => input.items.length,
    });
    expectTypeOf(plugin.invoke({ capabilityId: 'items.read', input: { page: 2 } }, context)).toEqualTypeOf<Promise<PluginInvocationResult<{ page: number; response: unknown }>>>();
    expectTypeOf(plugin.invoke({ capabilityId: 'count.read', input: { items: [] } }, context)).toEqualTypeOf<Promise<PluginInvocationResult<number>>>();
    expect((await plugin.invoke({ capabilityId: 'items.read', input: { page: 2 } }, context)).value.data).toEqual({ page: 2, response: { url: 'https://example.invalid/items' } });
    expect((await plugin.invoke({ capabilityId: 'count.read', input: { items: ['a'] } }, context)).value.data).toBe(1);
    if (false) {
      // @ts-expect-error Unknown capability IDs are not accepted by the authoring API.
      void plugin.invoke({ capabilityId: 'unknown', input: {} }, context);
      // @ts-expect-error Inputs are checked per capability.
      void plugin.invoke({ capabilityId: 'items.read', input: { page: 'wrong' } }, context);
      // @ts-expect-error Unsupported HTTP methods are not exposed.
      const request: PluginHttpRequest = { method: 'TRACE', url: 'https://example.invalid' };
      void request;
      const writeRequest: PluginHttpRequest = { method: 'POST', url: 'https://example.invalid', body: { ok: true } };
      void writeRequest;
      // @ts-expect-error There is no storage API in the current runner.
      context.storage;
    }
  });
  it('preserves annotated results and normalizes empty handler outputs', async () => {
    const annotated = pluginResult({ count: 2 }, { fields: { count: { unit: 'items' } }, warnings: ['estimate'] });
    const plugin = definePlugin({
      annotated: () => annotated,
      empty: () => {},
      optional: (input: { present: boolean }) => input.present ? 1 : undefined,
    });
    expectTypeOf(plugin.invoke({ capabilityId: 'annotated', input: undefined }, context)).toEqualTypeOf<Promise<PluginInvocationResult<{ count: number }>>>();
    expectTypeOf(plugin.invoke({ capabilityId: 'empty', input: undefined }, context)).toEqualTypeOf<Promise<PluginInvocationResult<null>>>();
    expectTypeOf(plugin.invoke({ capabilityId: 'optional', input: { present: false } }, context)).toEqualTypeOf<Promise<PluginInvocationResult<1 | null>>>();
    expect(await plugin.invoke({ capabilityId: 'annotated', input: undefined }, context)).toEqual({ kind: 'plugin-result', value: annotated });
    expect((await plugin.invoke({ capabilityId: 'empty', input: undefined }, context)).value.data).toBeNull();
    expect((await plugin.invoke({ capabilityId: 'optional', input: { present: false } }, context)).value.data).toBeNull();
    expect((await plugin.invoke({ capabilityId: 'optional', input: { present: true } }, context)).value.data).toBe(1);
  });
  it('types browser handlers with browser authority only', async () => {
    const browser: PluginBrowserContext = { browser: { request: (async () => ({ text: 'Account' })) as unknown as PluginBrowserContext['browser']['request'] } };
    const plugin = defineBrowserPlugin({
      'account.read': async (input: { selector: string }, ctx) => {
        if (false) {
          // @ts-expect-error Browser execution has no HTTP broker.
          ctx.http.request({ method: 'GET', url: 'https://example.invalid' });
        }
        return ctx.browser.request({ operation: 'text', selector: input.selector });
      },
    });
    expectTypeOf(plugin.invoke({ capabilityId: 'account.read', input: { selector: '.account' } }, browser)).toEqualTypeOf<Promise<PluginInvocationResult<{ text: string }>>>();
    expect((await plugin.invoke({ capabilityId: 'account.read', input: { selector: '.account' } }, browser)).value.data).toEqual({ text: 'Account' });
    if (false) {
      const runtimeContext = browser as PluginContext;
      // @ts-expect-error Runtime contexts must be narrowed before using HTTP authority.
      runtimeContext.http;
      // @ts-expect-error HTTP authoring adapters do not accept browser contexts.
      void definePlugin({ read: () => 1 }).invoke({ capabilityId: 'read', input: undefined }, browser);
    }
  });
  it('rejects inherited/unknown dispatch, snapshots handlers, and propagates errors', async () => {
    const handlers = { read: () => 1, fail: () => { throw new Error('adapter failure'); } };
    const plugin = definePlugin(handlers); handlers.read = () => 2;
    expect((await plugin.invoke({ capabilityId: 'read', input: undefined }, context)).value.data).toBe(1);
    await expect(plugin.invoke({ capabilityId: 'fail', input: undefined }, context)).rejects.toThrow('adapter failure');
    const invoke = plugin.invoke as (operation: { capabilityId: string; input: unknown }, ctx: PluginContext) => Promise<unknown>;
    for (const name of ['constructor', '__proto__', 'missing']) await expect(invoke({ capabilityId: name, input: {} }, context)).rejects.toThrow(/Unknown/);
    expect(Object.isFrozen(plugin)).toBe(true);
    expect(() => definePlugin({ '': () => 1 })).toThrow(/nonempty/);
  });
});

// Exercise the command's public built-module import, not a mocked package writer.
describe('package-plugin CLI', () => {
  const runtime = fileURLToPath(new URL('..', import.meta.url));
  const script = fileURLToPath(new URL('../../../scripts/package-plugin.mjs', import.meta.url));
  let directory: string;
  let source: string;
  beforeAll(async () => {
    await exec('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json'], { cwd: runtime, timeout: 60000, maxBuffer: 1024 * 1024 });
    directory = await mkdtemp(join(tmpdir(), 'owngate-sdk-test-')); source = join(directory, 'plugin');
    await mkdir(join(source, 'assets'), { recursive: true });
    await writeFile(join(source, 'plugin.json'), JSON.stringify({ apiVersion: 'owngate.plugin/v1', id: 'example/library', name: 'Library', version: '1.0.0', connectors: [
      { id: 'sample', manifest: 'connector.json', runtime: { name: 'http' } },
    ] }));
    await writeFile(join(source, 'connector.json'), JSON.stringify({ connector: 'sample', title: 'Sample', version: '1.0.0', access: 'official_api', http: { base: 'https://example.invalid' }, capabilities: [
      { id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, output: { count: { from: '$.count', type: 'number' } } },
    ] }));
    await writeFile(join(source, 'assets', 'info'), 'payload');
  }, 60000);
  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });
  it('runs the compiled SDK inside the real isolated runner', async () => {
    const sdk = await readFile(new URL('../../plugin-sdk/dist/index.js', import.meta.url));
    const code = `import { definePlugin } from './plugin-sdk.mjs'; export default definePlugin({ 'items.read': async (input, context) => ({ page: input.page, result: await context.http.request({ method: 'GET', url: 'https://example.invalid/items' }) }) });`;
    const result = await executePlugin({ package: { files: new Map([['adapter.mjs', Buffer.from(code)], ['plugin-sdk.mjs', sdk]]) }, entrypoint: 'adapter.mjs', capabilityId: 'items.read', input: { page: 3 }, httpRequest: async request => request });
    expect(result.value.data).toEqual({ page: 3, result: { method: 'GET', url: 'https://example.invalid/items' } });
  });
  it('writes signed and unsigned packages that pass independent verification', async () => {
    const unsigned = join(directory, 'unsigned.ogp');
    await exec(process.execPath, [script, source, unsigned]);
    const result = verifyPluginPackage(await readFile(unsigned), { allowUnsigned: true });
    expect(result.files.get('assets/info')?.toString()).toBe('payload');
    const keys = generateKeyPairSync('ed25519'); const pem = join(directory, 'signing.pem');
    await writeFile(pem, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }));
    const signed = join(directory, 'signed.ogp');
    await exec(process.execPath, [script, source, signed, '--signing-key', pem]);
    expect(verifyPluginPackage(await readFile(signed), { trustedKeys: { example: [keys.publicKey] } }).signed).toBe(true);
    await expect(exec(process.execPath, [script, source, signed])).rejects.toThrow(/EEXIST/);
  });
  it('rejects symlinks, hardlinks, nested output and signing keys inside source', async () => {
    await expect(exec(process.execPath, [script, source, join(source, 'bad.ogp')])).rejects.toThrow(/outside/);
    await expect(exec(process.execPath, [script, source, join(directory, 'bad.ogp'), '--signing-key', join(source, 'plugin.json')])).rejects.toThrow(/Signing key must be outside/);
    for (const kind of ['symlink', 'hardlink']) {
      const path = join(source, 'bad-link');
      if (kind === 'symlink') await symlink(join(source, 'plugin.json'), path);
      else await link(join(source, 'plugin.json'), path);
      try { await expect(exec(process.execPath, [script, source, join(directory, 'bad.ogp')])).rejects.toThrow(/[Ll]ink/); }
      finally { await rm(path); }
    }
  });
});
