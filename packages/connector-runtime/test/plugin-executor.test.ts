import { describe, expect, it } from 'vitest';
import { executePlugin as executeModule, cancelPlugin, reconcilePlugin, clearPluginExecutorCache, type PluginExecutorOptions } from '../src/plugin-executor.js';
import { pluginRuntimeAvailable } from '../src/plugin-readiness.js';

function options(code: string, extra: Partial<PluginExecutorOptions> = {}): PluginExecutorOptions {
  return { package: { files: new Map([['adapter.mjs', Buffer.from(code)]]) }, entrypoint: 'adapter.mjs', capabilityId: 'items.read', input: { count: 2 }, ...extra };
}
const adapter = (body: string): string => `export default { async invoke({ capabilityId, input }, context) { const data = await (async () => { ${body} })(); return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:data === undefined ? null : data}}; } };`;
const executePlugin = async (options: PluginExecutorOptions): Promise<unknown> => (await executeModule(options)).value.data;

describe('OS isolated plugin executor', () => {
  it('confirms readiness by executing the trusted probe in the real sandbox', async () => {
    await expect(pluginRuntimeAvailable()).resolves.toBe(true);
  });
  it('executes an adapter with bounded JSON input and result', async () => {
    expect(await executePlugin(options(adapter('return { capabilityId, input, contextKeys: Object.keys(context) };')))).toEqual({ capabilityId: 'items.read', input: { count: 2 }, contextKeys: ['http'] });
  });
  it('passes bounded scalar configuration as an immutable optional context', async () => {
    const config = { ratio: 500000, mode: 'raw', enabled: true };
    expect(await executePlugin(options(adapter(`
      let immutable = false;
      try { context.config.ratio = 1; } catch { immutable = true; }
      return { config: context.config, frozen: Object.isFrozen(context.config), immutable };
    `), { config }))).toEqual({ config, frozen: true, immutable: true });
    for (const config of [null, [], { nested: {} }, { ratio: Infinity }, { text: 'x'.repeat(4097) }, { 'invalid-key': true }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['key' + i, i])), { a: 'x'.repeat(4096), b: 'x'.repeat(4096), c: 'x'.repeat(4096), d: 'x'.repeat(4096) }]) {
      await expect(executePlugin(options(adapter('return 1;'), { config: config as never }))).rejects.toThrow(/configuration/);
    }
    await expect(executePlugin(options(adapter('return 1;'), { config, browserRequest: async () => null }))).rejects.toThrow(/configuration/);
  });
  it('exposes immutable resolved targets without granting request authority', async () => {
    const target = { method: 'GET' as const, url: 'https://example.invalid/items?page=2' };
    expect(await executePlugin(options(adapter(`
      const targets = context.http.targets;
      let immutable = false;
      try { targets[0].url = 'https://other.invalid'; } catch { immutable = true; }
      let denied = false;
      try { await context.http.request(targets[0]); } catch { denied = true; }
      return { targets, immutable, frozen: Object.isFrozen(targets), denied };
    `), { httpTargets: [target] }))).toEqual({ targets: [target], immutable: true, frozen: true, denied: true });
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const targetForMethod = { method, url: target.url };
      expect(await executePlugin(options(adapter('return context.http.targets;'), { httpTargets: [targetForMethod] }))).toEqual([targetForMethod]);
    }
    for (const httpTargets of [null, [{ method: 'TRACE', url: target.url }], [{ ...target, headers: {} }], [{ ...target, url: 'https://user:pass@example.invalid' }], [{ ...target, url: 'file:///etc/passwd' }], Array(12).fill(target)]) {
      await expect(executePlugin(options(adapter('return 1;'), { httpTargets: httpTargets as never }))).rejects.toThrow(/HTTP target/);
    }
    await expect(executePlugin(options(adapter('return 1;'), { httpTargets: [target], browserRequest: async () => null }))).rejects.toThrow(/HTTP targets/);
    expect(await executePlugin(options(adapter('return Object.keys(context);'), { browserRequest: async () => null }))).toEqual(['browser']);
  });
  it('exposes no host environment, host files, writable package or direct network', async () => {
    process.env['OWNGATE_EXECUTOR_TEST_SECRET'] = 'host-secret';
    try {
      const code = `import fs from 'node:fs/promises'; import net from 'node:net';
        export default { async invoke() {
          const readable = async path => { try { await fs.readFile(path); return true; } catch { return false; } };
          let writable = true; try { await fs.writeFile('/package/adapter.mjs', 'overwrite'); } catch { writable = false; }
          const network = await new Promise(resolve => { const socket = net.connect({host:'1.1.1.1',port:443}); socket.on('connect',()=>{socket.destroy();resolve(true)}); socket.on('error',()=>resolve(false)); socket.setTimeout(500,()=>{socket.destroy();resolve(false)}); });
          return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{ env: Object.keys(process.env), home: await readable('/home/chenghongxu/.profile'), passwd: await readable('/etc/passwd'), usr: await readable('/usr/bin/bwrap'), writable, network }}};
        } };`;
      expect(await executePlugin(options(code))).toEqual({ env: [], home: false, passwd: false, usr: false, writable: false, network: false });
    } finally { delete process.env['OWNGATE_EXECUTOR_TEST_SECRET']; }
  });
  it('brokers HTTP only through the host callback and supplies abort signal', async () => {
    const calls: unknown[] = [];
    const result = await executePlugin(options(adapter("return await context.http.request({target:'catalog',path:'/items',method:'GET'});"), {
      httpRequest: async (request, signal) => { expect(signal.aborted).toBe(false); calls.push(request); return { items: [1, 2] }; },
    }));
    expect(result).toEqual({ items: [1, 2] }); expect(calls).toEqual([{ target: 'catalog', path: '/items', method: 'GET' }]);
    expect(await executePlugin(options(adapter("try { await context.http.request({target:'forbidden'}); } catch(e) { return e.message; }")))).toBe('HTTP broker rejected request');
  });
  it('enforces timeout and aborts pending broker callbacks', async () => {
    await expect(executePlugin(options(adapter('while (true) {}'), { timeoutMs: 150 }))).rejects.toThrow(/timed out/);
    const started = Date.now();
    await expect(executePlugin(options(`import { spawn } from 'node:child_process'; export default { invoke() { spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore','inherit','inherit'] }); return new Promise(()=>{}); } };`, { timeoutMs: 200 }))).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(2000);
    let signal: AbortSignal | undefined;
    await expect(executePlugin(options(adapter('return await context.http.request({});'), { timeoutMs: 300, httpRequest: async (_, abort) => { signal = abort; return new Promise((_, reject) => abort.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); } }))).rejects.toThrow(/timed out/);
    expect(signal?.aborted).toBe(true);
  });
  it.each((['invoke', 'cancel', 'reconcile'] as const).flatMap(action =>
    (['http', 'browser'] as const).map(broker => ({ action, broker }))))('drains an in-flight $broker broker during $action after caller cancellation and discards its result', async ({ action, broker }) => {
    const controller = new AbortController();
    let release!: (value: unknown) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const response = new Promise<unknown>(resolve => { release = resolve; });
    let brokerSignal: AbortSignal | undefined;
    let calls = 0;
    const request = async (_: unknown, signal: AbortSignal): Promise<unknown> => {
      calls++; brokerSignal = signal; entered();
      return response;
    };
    let settled = false;
    const execute = { invoke: executeModule, cancel: cancelPlugin, reconcile: reconcilePlugin }[action];
    const code = `export default {
      ${action === 'invoke' ? '' : 'invoke(){throw Error("invoke must not run")},'}
      async ${action}(_, context) {
        const result = await context.${broker}.request({});
        await context.${broker}.request({});
        return result;
      }
    }`;
    const execution = execute(options(code, {
      signal: controller.signal,
      ...(broker === 'http' ? { httpRequest: request } : { browserRequest: request }),
    }));
    const outcome = execution.then(value => ({ value }), error => ({ error }));
    void outcome.then(() => { settled = true; });
    try {
      await Promise.race([started, outcome.then(() => { throw new Error('Executor settled before entering the broker'); })]);
      controller.abort();
      expect(brokerSignal?.aborted).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(settled).toBe(false);
    } finally { release({ secret: 'late response must be discarded' }); }
    expect(await outcome).toMatchObject({ error: expect.objectContaining({ message: 'Plugin execution aborted' }) });
    expect(calls).toBe(1);
  });
  it('rejects an already cancelled invocation without entering a broker', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(executePlugin(options(adapter('return await context.http.request({});'), {
      signal: controller.signal,
      httpRequest: async () => { calls++; return null; },
    }))).rejects.toThrow();
    expect(calls).toBe(0);
  });
  it('bounds stdout, stderr, JSON input, broker responses and request count', async () => {
    for (const stream of ['stdout', 'stderr']) await expect(executePlugin(options(adapter(`while(true) process.${stream}.write('x'.repeat(4096));`), { maxOutputBytes: 1024 }))).rejects.toThrow(/output size/);
    await expect(executePlugin(options(adapter('return input;'), { input: 'x'.repeat(2048), maxInputBytes: 1024 }))).rejects.toThrow(/input size/);
    await expect(executePlugin(options(adapter('return await context.http.request({});'), { maxInputBytes: 1024, httpRequest: async () => 'x'.repeat(2048) }))).rejects.toThrow(/size limit/);
    await expect(executePlugin(options(adapter('await context.http.request({}); return await context.http.request({});'), { maxBrokerRequests: 1, httpRequest: async () => null }))).rejects.toThrow(/request limit/);
  });
  it('rejects malformed IPC, crashes and invalid adapters', async () => {
    await expect(executePlugin(options(adapter("process.stdout.write('not-json\\n'); return null;")))).rejects.toThrow();
    await expect(executePlugin(options('export default {};'))).rejects.toThrow(/protocol/);
    await expect(executePlugin(options(adapter('process.exit(0);')))).rejects.toThrow(/without a result/);
  });
  it('requires invoke and validates explicit plugin ownership and annotations', async () => {
    await expect(executeModule(options('export default {run(){return null}}'))).rejects.toThrow(/protocol/);
    for (const value of [null, {}, { kind: 'connector-result', value: { output: null } },
      { kind: 'host-envelope', value: {} },
      { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: null, extra: true } },
      { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: null }, extra: true }]) {
      await expect(executeModule(options(`export default {invoke(){return ${JSON.stringify(value)}}}`)))
        .rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    }
    const value = { pluginResult: 'owngate.plugin-result/v1', data: { count: 2 }, fields: { count: { unit: 'items' } }, warnings: ['estimate'] };
    await expect(executeModule(options(`export default {invoke(){return {kind:'plugin-result',value:${JSON.stringify(value)}}}}`)))
      .resolves.toEqual({ kind: 'plugin-result', value });
  });
  it('rejects raw results that JSON serialization would discard or reinterpret', async () => {
    for (const expression of [
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:NaN}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:null},extra:undefined}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{missing:undefined}}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:[,]}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:new Date()}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{toJSON(){return null}}}}",
      "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:null},[Symbol('extra')]:true}",
      "{kind:'plugin-result',get value(){throw Error('getter executed')}}",
    ]) {
      await expect(executeModule(options(`export default {invoke(){return ${expression}}}`)))
        .rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    }
  });
  it('rejects result packets with missing values or extra fields', async () => {
    for (const packet of [{ type: 'result' }, { type: 'result', value: null, extra: true }]) {
      await expect(executePlugin(options(adapter(`process.stdout.write(${JSON.stringify(JSON.stringify(packet) + '\n')}); return null;`)))).rejects.toThrow('Invalid plugin result protocol');
    }
    expect(await executePlugin(options(adapter('return null;')))).toBeNull();
    expect(await executePlugin(options(adapter('return undefined;')))).toBeNull();
  });
  it.each(['http', 'browser'] as const)('rejects malformed %s packets before entering the broker', async broker => {
    let calls = 0;
    const request = async (): Promise<null> => { calls++; return null; };
    const extra = broker === 'http' ? { httpRequest: request } : { browserRequest: request };
    for (const packet of [{ type: broker, id: 1 }, { type: broker, id: 1, request: {}, extra: true }]) {
      await expect(executePlugin(options(adapter(`process.stdout.write(${JSON.stringify(JSON.stringify(packet) + '\n')}); return new Promise(() => {});`), extra))).rejects.toThrow('Invalid plugin broker protocol');
    }
    expect(calls).toBe(0);
    expect(await executePlugin(options(adapter(`return await context.${broker}.request({});`), extra))).toBeNull();
    expect(calls).toBe(1);
  });
  it('checks required facilities before materializing or executing packages', async () => {
    let reads = 0;
    const files = new Map([['adapter.mjs', Buffer.from(adapter('return 1;'))]]);
    const iterate = files[Symbol.iterator].bind(files);
    files[Symbol.iterator] = function () { reads++; return iterate(); };
    await expect(executePlugin(options(adapter('return 1;'), { package: { files }, requires: ['http'] }))).rejects.toThrow('Required HTTP broker unavailable');
    expect(reads).toBe(0);
    for (const requires of [['http', 'http'], ['storage'], 'http', null]) {
      await expect(executePlugin(options(adapter('return 1;'), { requires: requires as never }))).rejects.toThrow('Unsupported executor runtime requirements');
    }
    expect(await executePlugin(options(adapter('return 1;'), { requires: ['http'], httpRequest: async () => null }))).toBe(1);
  });
  it('accepts only bounded adapter error codes and discards untrusted error details', async () => {
    for (const code of ['AUTH_REJECTED', 'RATE_LIMITED', 'UPSTREAM_ERROR', 'UPSTREAM_TIMEOUT', 'PARSE_FAILED']) {
      await expect(executePlugin(options(adapter(`throw {pluginError:'owngate.plugin-error/v1',code:'${code}',message:'secret',retryable:false};`)))).rejects.toMatchObject({ name: 'PluginError', code, message: code });
    }
    for (const code of ['GRANT_REVOKED', 'AUTH_MISSING', 'INVALID_PARAMS']) {
      await expect(executePlugin(options(adapter(`throw {pluginError:'owngate.plugin-error/v1',code:'${code}'};`)))).rejects.toThrow(/protocol/);
    }
    await expect(executePlugin(options(adapter(`process.stdout.write(JSON.stringify({type:'pluginError',code:'AUTH_REJECTED',message:'secret'})+'\\n'); return null;`)))).rejects.toThrow(/error protocol/);
  });
  it.each(['http', 'browser'] as const)('preserves immutable host execution identity across %s lifecycle actions', async broker => {
    const code = `const result = (operation, context) => {
      let immutable = false; try { operation.execution.operation_id = 'changed'; } catch { immutable = true; }
      return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{operation,immutable,frozen:Object.isFrozen(operation.execution),contextKeys:Object.keys(context)}}};
    }; export default {invoke:result,reconcile:result,cancel(operation,context){return operation.execution.operation_id === 'operation-a' && operation.execution.idempotency_key === 'key-a' && Object.isFrozen(operation.execution) && Object.keys(context).length === 1 && Object.keys(context)[0] === '${broker}'}};`;
    const lifecycleOptions = (execution: { operation_id: string; idempotency_key: string }) => options(code, {
      execution, ...(broker === 'browser' ? { browserRequest: async () => null } : {}),
    });
    const execution = { operation_id: 'operation-a', idempotency_key: 'key-a' };
    const expected = { operation: { capabilityId: 'items.read', input: { count: 2 }, execution: { ...execution } }, immutable: true, frozen: true, contextKeys: [broker] };
    const running = executePlugin(lifecycleOptions(execution));
    execution.operation_id = 'caller-mutated';
    expect(await running).toEqual(expected);
    const original = { operation_id: 'operation-a', idempotency_key: 'key-a' };
    expect((await reconcilePlugin(lifecycleOptions(original)))?.value.data).toEqual(expected);
    await expect(cancelPlugin(lifecycleOptions(original))).resolves.toBe(true);
    const second = { operation_id: 'operation-b', idempotency_key: 'key-b' };
    expect(await executePlugin(lifecycleOptions(second))).toMatchObject({ operation: { execution: second }, contextKeys: [broker] });
    await expect(cancelPlugin(lifecycleOptions(second))).resolves.toBe(false);
  });
  it('rejects malformed execution identities before reading package files or invoking getters', async () => {
    let reads = 0; let getters = 0;
    const files = new Map<string, Buffer>();
    const iterate = files[Symbol.iterator].bind(files);
    files[Symbol.iterator] = function () { reads++; return iterate(); };
    const valid = { operation_id: 'operation', idempotency_key: 'key' };
    const accessor = Object.defineProperty({ idempotency_key: 'key' }, 'operation_id', { enumerable: true, get() { getters++; return 'operation'; } });
    for (const execution of [null, [], {}, { operation_id: 'operation' }, { ...valid, extra: true }, { ...valid, operation_id: '' }, { ...valid, idempotency_key: 1 }, { ...valid, operation_id: 'x'.repeat(4097) }, { ...valid, idempotency_key: 'x\n' }, Object.create(valid), accessor, { ...valid, [Symbol('extra')]: true }]) {
      for (const execute of [executeModule, cancelPlugin, reconcilePlugin]) {
        await expect(execute(options('', { package: { files }, execution: execution as never }))).rejects.toThrow(/execution identity/);
      }
    }
    await expect(executeModule(options('', { package: { files }, execution: valid, maxInputBytes: 64 }))).rejects.toThrow(/input size/);
    expect(reads).toBe(0); expect(getters).toBe(0);
  });
  it('dispatches isolated lifecycle hooks without falling back to invoke', async () => {
    const code = `export default {
      invoke(){throw Error('invoke must not run')},
      cancel(operation){return operation.input.count === 2},
      reconcile(operation){return {kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:operation}}}
    }`;
    await expect(cancelPlugin(options(code))).resolves.toBe(true);
    await expect(reconcilePlugin(options(code))).resolves.toEqual({ kind: 'plugin-result', value: {
      pluginResult: 'owngate.plugin-result/v1', data: { capabilityId: 'items.read', input: { count: 2 } },
    } });
    for (const value of ['false', '1', '"yes"', '{}', 'undefined']) {
      await expect(cancelPlugin(options(`export default {invoke(){throw Error()},cancel(){return ${value}}}`))).resolves.toBe(false);
    }
    const missing = options('export default {invoke(){throw Error("must not run")}}');
    await expect(cancelPlugin(missing)).resolves.toBe(false);
    await expect(reconcilePlugin(missing)).rejects.toMatchObject({ code: 'MODULE_RECONCILE_UNSUPPORTED' });
    await expect(reconcilePlugin(options('export default {invoke(){throw Error()},reconcile(){return null}}'))).resolves.toBeNull();
  });
  it('validates reconciliation ownership, annotations and lossless JSON in a fresh process', async () => {
    const value = { pluginResult: 'owngate.plugin-result/v1', data: { count: 2 }, fields: { count: { unit: 'items' } }, warnings: ['estimate'] };
    await expect(reconcilePlugin(options(`export default {invoke(){throw Error()},reconcile(){return {kind:'plugin-result',value:${JSON.stringify(value)}}}}`)))
      .resolves.toEqual({ kind: 'plugin-result', value });
    for (const expression of ['{}', "{kind:'connector-result',value:{output:null}}", "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:NaN}}", "{kind:'plugin-result',value:{pluginResult:'owngate.plugin-result/v1',data:{missing:undefined}}}"]) {
      await expect(reconcilePlugin(options(`export default {invoke(){throw Error()},reconcile(){return ${expression}}}`)))
        .rejects.toMatchObject({ code: 'MODULE_RESULT_INVALID' });
    }
  });
  it.each(['http', 'browser'] as const)('keeps %s lifecycle requests behind the host broker', async broker => {
    const code = `export default {invoke(){throw Error()},async cancel(_,context){return await context.${broker}.request({operation:'cancel'})},async reconcile(_,context){await context.${broker}.request({operation:'reconcile'});return null}}`;
    const calls: unknown[] = [];
    const request = async (input: unknown) => { calls.push(input); return true; };
    const extra = broker === 'http' ? { httpRequest: request } : { browserRequest: request };
    await expect(cancelPlugin(options(code, extra))).resolves.toBe(true);
    await expect(reconcilePlugin(options(code, extra))).resolves.toBeNull();
    expect(calls).toEqual([{ operation: 'cancel' }, { operation: 'reconcile' }]);
    const denied = async () => { throw Error('denied'); };
    await expect(cancelPlugin(options(code, broker === 'http' ? { httpRequest: denied } : { browserRequest: denied }))).rejects.toThrow(/protocol/);
  });
  it('revalidates paths and entrypoints before materialization', async () => {
    for (const path of ['../escape.mjs', '/absolute.mjs', 'a//b.mjs', 'a\\b.mjs', './a.mjs']) await expect(executePlugin(options(adapter('return 1;'), { package: { files: new Map([[path, Buffer.alloc(0)]]) } }))).rejects.toThrow(/path/);
    await expect(executePlugin(options(adapter('return 1;'), { entrypoint: 'missing.mjs' }))).rejects.toThrow(/Missing/);
    await expect(executePlugin(options(adapter('return 1;'), { timeoutMs: 0 }))).rejects.toThrow(/limit/);
  });
  it('caches unpacked read-only packages by 64-hex cacheKey and clears them cleanly', async () => {
    for (const badKey of ['', 'short', 'g'.repeat(64), 'A'.repeat(64), '../' + 'a'.repeat(61)]) {
      await expect(executePlugin(options(adapter('return 1;'), { cacheKey: badKey }))).rejects.toThrow(/cache key/);
    }
    const cacheKey = 'a'.repeat(64);
    try {
      const code = `import fs from 'node:fs/promises';
        export default { async invoke({ input }) {
          let writable = true;
          try { await fs.writeFile('/package/sub/extra.txt', 'x'); } catch { writable = false; }
          return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data: { n: input.n, writable } } };
        } };`;
      const files = new Map([['sub/adapter.mjs', Buffer.from(code)]]);
      const first = await executePlugin({ package: { files }, entrypoint: 'sub/adapter.mjs', capabilityId: 'items.read', input: { n: 1 }, cacheKey });
      const second = await executePlugin({ package: { files }, entrypoint: 'sub/adapter.mjs', capabilityId: 'items.read', input: { n: 2 }, cacheKey });
      expect(first).toEqual({ n: 1, writable: false });
      expect(second).toEqual({ n: 2, writable: false });
    } finally {
      await clearPluginExecutorCache();
    }
  });
  it('propagates extended PluginError codes including broker-thrown auth/risk codes', async () => {
    const { PluginError } = await import('../src/plugin-sdk.js');
    for (const code of ['LOGIN_REQUIRED', 'CAPTCHA_PRESENT', 'RISK_CONTROL_DETECTED', 'OUTCOME_UNKNOWN'] as const) {
      await expect(executeModule(options(adapter(`throw {pluginError:'owngate.plugin-error/v1',code:'${code}'};`))))
        .rejects.toMatchObject({ name: 'PluginError', code });
      await expect(executeModule(options(adapter('return await context.browser.request({operation:"intercept_json"});'), {
        browserRequest: async () => { throw new PluginError(code); },
      }))).rejects.toMatchObject({ name: 'PluginError', code });
    }
  });
});
