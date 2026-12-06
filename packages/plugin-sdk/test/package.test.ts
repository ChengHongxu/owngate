import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const consumer = `
import { definePlugin, defineBrowserPlugin, pluginResult, PluginError, PLUGIN_ERROR_CODES, PLUGIN_SDK_VERSION, type PluginInvocationResult, type PluginErrorCode, type PluginContext, type PluginHttpContext, type PluginBrowserContext, type PluginBrowserRequest, type PluginBrowserResponse } from '@owngate/plugin-sdk';
const http: PluginHttpContext = { http: { targets: [], request: async request => ({ url: request.url, method: request.method, ...(request.body !== undefined ? { body: request.body } : {}) }) } };
const browserRequest = (async (request: PluginBrowserRequest): Promise<PluginBrowserResponse> => {
  switch (request.operation) {
    case 'text': return { text: request.selector };
    case 'intercept_json': return { responses: [{ url: request.target ?? 'https://example.invalid', status: 200, body: { ok: true } }], page_url: request.target ?? 'https://example.invalid' };
  }
}) as PluginBrowserContext['browser']['request'];
const browser: PluginBrowserContext = { browser: { request: browserRequest } };
const plugin = definePlugin({
  read: async (input: { page: number }, ctx) => ({ page: input.page, result: await ctx.http.request({ method: 'GET', url: 'https://example.invalid' }) }),
  write: async (input: { text: string }, ctx) => await ctx.http.request({ method: 'POST', url: 'https://example.invalid/send', body: { text: input.text } }),
  count: (input: { items: string[] }) => input.items.length,
});
const browserPlugin = defineBrowserPlugin({
  read: async (input: { selector: string }, ctx) => ctx.browser.request({ operation: 'text', selector: input.selector }),
  intercept: async (_input: Record<string, never>, ctx) => ctx.browser.request({ operation: 'intercept_json', max_responses: 2, scroll_selector: 'nav.sidebar' }),
});
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
function assertType<T extends true>() {}
const result = plugin.invoke({ capabilityId: 'read', input: { page: 2 } }, http);
const count = plugin.invoke({ capabilityId: 'count', input: { items: ['a'] } }, http);
const text = browserPlugin.invoke({ capabilityId: 'read', input: { selector: '.account' } }, browser);
const intercepted = browserPlugin.invoke({ capabilityId: 'intercept', input: {} }, browser);
assertType<Equal<typeof result, Promise<PluginInvocationResult<{ page: number; result: unknown }>>>>();
assertType<Equal<typeof count, Promise<PluginInvocationResult<number>>>>();
assertType<Equal<typeof text, Promise<PluginInvocationResult<{ text: string }>>>>();
assertType<Equal<typeof intercepted, Promise<PluginInvocationResult<{ responses: Array<{ url: string; status: number; body: unknown }>; page_url: string }>>>>();
assertType<Equal<typeof PLUGIN_ERROR_CODES[number], PluginErrorCode>>();
if (false) {
  // @ts-expect-error Published adapter error codes are immutable.
  PLUGIN_ERROR_CODES.push('PARSE_FAILED');
  // @ts-expect-error Host errors are not adapter error codes.
  new PluginError('GRANT_REVOKED');
}
if (false) {
  // @ts-expect-error Capability names are inferred.
  plugin.invoke({ capabilityId: 'missing', input: {} }, http);
  // @ts-expect-error HTTP inputs remain capability-specific.
  plugin.invoke({ capabilityId: 'read', input: { page: 'bad' } }, http);
  // @ts-expect-error Browser inputs remain capability-specific.
  browserPlugin.invoke({ capabilityId: 'read', input: { selector: 2 } }, browser);
  // @ts-expect-error Browser handlers cannot receive HTTP authority.
  browserPlugin.invoke({ capabilityId: 'read', input: { selector: 'x' } }, http);
  // @ts-expect-error HTTP handlers cannot receive browser authority.
  plugin.invoke({ capabilityId: 'count', input: { items: [] } }, browser);
  // @ts-expect-error Unsupported HTTP methods are not exposed.
  http.http.request({ method: 'TRACE', url: 'https://example.invalid' });
  // @ts-expect-error Undeclared browser operations are not exposed.
  browser.browser.request({ operation: 'evaluate', script: '1+1' });
  // @ts-expect-error Browser L3 DOM write operations are removed.
  browser.browser.request({ operation: 'click', selector: '#send' });
  // @ts-expect-error Browser execution has no HTTP authority.
  browser.http;
  const context = {} as PluginContext;
  // @ts-expect-error Runtime contexts require narrowing.
  context.http;
}
const error = new PluginError('RISK_CONTROL_DETECTED');
export default { sdkVersion: PLUGIN_SDK_VERSION, http: (await result).value.data, count: (await count).value.data, browser: (await text).value.data, annotated: pluginResult({ balance: 2 }, { fields: { balance: { unit: 'credits' } }, warnings: ['estimate'] }), error: { name: error.name, code: error.code, marker: error.pluginError } };
`;

describe('packed plugin SDK', () => {
  let directory: string;
  let installed: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'owngate-packed-sdk-'));
    await exec('pnpm', ['pack', '--pack-destination', directory], { cwd: root, timeout: 60000 });
    installed = join(directory, 'node_modules', '@owngate', 'plugin-sdk');
    await mkdir(installed, { recursive: true });
    await exec('tar', ['-xzf', join(directory, 'owngate-plugin-sdk-0.1.5.tgz'), '--strip-components=1', '-C', installed]);
    await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    await writeFile(join(directory, 'consumer.mts'), consumer);
    await writeFile(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
      target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2023'], types: [],
      strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, noEmit: true, skipLibCheck: false,
    }, files: ['consumer.mts'] }));
  }, 60000);
  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

  it('ships only dist and package metadata with no runtime or host dependencies', async () => {
    const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    expect(manifest.name).toBe('@owngate/plugin-sdk');
    expect(manifest.version).toBe('0.1.5');
    const sdk = await import(join(installed, 'dist/index.js'));
    expect(sdk.PLUGIN_SDK_VERSION).toBe(manifest.version);
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.peerDependencies ?? {}).toEqual({});
    expect(manifest.optionalDependencies ?? {}).toEqual({});
    expect((await readdir(installed)).sort()).toEqual(['dist', 'package.json']);
    expect((await readdir(join(installed, 'dist'))).sort()).toEqual(['index.d.ts', 'index.js']);
    expect(await readdir(join(directory, 'node_modules', '@owngate'))).toEqual(['plugin-sdk']);
  });

  it('infers HTTP and browser inputs and outputs using only packed declarations', async () => {
    await exec(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-p', join(directory, 'tsconfig.json')], { cwd: directory, timeout: 30000 });
  });

  it('bundles and runs HTTP and browser adapters without external modules', async () => {
    const result = await build({
      entryPoints: [join(directory, 'consumer.mts')], outfile: join(directory, 'adapter.mjs'),
      bundle: true, platform: 'neutral', format: 'esm', target: 'es2023', metafile: true,
    });
    expect(Object.keys(result.metafile!.inputs).some(path => path.endsWith('node_modules/@owngate/plugin-sdk/dist/index.js'))).toBe(true);
    for (const output of Object.values(result.metafile!.outputs)) expect(output.imports).toEqual([]);
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', "import result from './adapter.mjs'; console.log(JSON.stringify(result));"], { cwd: directory });
    expect(JSON.parse(stdout)).toEqual({
      sdkVersion: '0.1.5', http: { page: 2, result: { url: 'https://example.invalid', method: 'GET' } }, count: 1, browser: { text: '.account' },
      annotated: { pluginResult: 'owngate.plugin-result/v1', data: { balance: 2 }, fields: { balance: { unit: 'credits' } }, warnings: ['estimate'] },
      error: { name: 'PluginError', code: 'RISK_CONTROL_DETECTED', marker: 'owngate.plugin-error/v1' },
    });
  });
});
