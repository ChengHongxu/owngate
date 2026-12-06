// Unified dispatcher — executes the registered capability's explicit target.
// Design doc §2.2: adapter isolation, single dispatch path

import type { Connection, Capability, ErrorCode, ResultEnvelope, RuntimeDriverRegistry } from '@owngate/core';
import { CODE_CLASSIFICATION, err, fail, ok, partial } from '@owngate/core';
import { compileHttpDefinition, invokeModule, type PluginModule } from '@owngate/connector-runtime';
import { dispatchHttp } from './http.js';
import { dispatchBrowser } from './browser.js';
import type { ConnectorRegistry } from '../registry.js';
import type { BrowserClient } from '../browser-client.js';
import { egressPolicy } from '../egress-policy.js';
import type { IsolatedHttpRuntime } from '../http-runtime.js';
import { observeExecution } from '../execution-trace.js';

export class UnifiedDispatcher {
  private readonly module: PluginModule<Capability, { connection: Connection; input: unknown; signal: AbortSignal | undefined }> = {
    invoke: async (capability, context) => ({
      kind: 'host-envelope',
      value: await this.execute(context.connection, capability, context.input, context.signal),
    }),
  };

  constructor(
    private registry: ConnectorRegistry,
    private browserClient: BrowserClient,
    private httpRuntime?: IsolatedHttpRuntime,
    private sanitize: (data: unknown) => unknown = data => data,
    private driverRegistry?: RuntimeDriverRegistry,
  ) {}

  setDriverRegistry(driverRegistry: RuntimeDriverRegistry): void {
    this.driverRegistry = driverRegistry;
  }

  async dispatch(
    connection: Connection,
    capability: Capability,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ResultEnvelope> {
    const plugin = this.registry.getManifest(connection.connector_id)?.plugin;
    const source: ResultEnvelope['source'] = {
      connection_id: connection.id, connection_label: connection.label, capability_id: capability.id,
      support: connection.capability_states[capability.id] ?? capability.support,
      ...(plugin ? { plugin: { ...plugin } } : {}),
    };
    try {
      if (!this.registry.permitsCapability(connection.connector_id, capability.id, connection)) return fail(err('CAPABILITY_DISABLED', 'Capability is not approved by the plugin installation'), source);
      const version = this.registry.capabilityVersion(connection.connector_id);
      const { value: result } = await invokeModule(this.module, capability, { connection, input, signal }, 'host-envelope');
      if (result.outcome === 'error' && result.error?.code === 'TOOL_DRIFT_DETECTED') {
        return { ...result, source: { ...source, support: result.source.support } };
      }
      if (this.registry.capabilityVersion(connection.connector_id) !== version || !this.registry.permitsCapability(connection.connector_id, capability.id, connection)) return fail(err('GRANT_REVOKED', 'Capability registration changed during execution'), source);
      return { ...result, source: { ...source, support: result.source.support } };
    } catch {
      return fail(err('INTERNAL_ERROR', 'Capability execution failed'), source);
    }
  }

  private async execute(
    connection: Connection,
    capability: Capability,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ResultEnvelope> {
    const source = {
      connection_id: connection.id,
      connection_label: connection.label,
      capability_id: capability.id,
      support: connection.capability_states[capability.id] ?? capability.support,
    };

    const binding = this.registry.getExecutionBinding(connection.connector_id, capability.id, connection);
    if (!binding || binding.kind === 'unavailable' || binding.kind === 'domain')
      return fail(err('CAPABILITY_UNSUPPORTED', 'This capability has no executor on this invocation path'), source);
    if (binding.kind === 'driver') {
      const driver = this.driverRegistry?.get(binding.runtime);
      if (!driver) return fail(err('CAPABILITY_UNSUPPORTED', `RuntimeDriver "${binding.runtime}" is not registered`), source);
      return observeExecution(`transport.${binding.runtime}`, `调用 ${binding.runtime} 运行时驱动`, async () => {
        const res = await driver.invoke({
          connection_id: connection.id,
          capability_id: capability.id,
          input,
          config: connection.config,
          ...(signal ? { signal } : {}),
        });
        if (res.status === 'error') {
          const rawCode = res.error?.code ?? 'UPSTREAM_ERROR';
          const code: ErrorCode = Object.hasOwn(CODE_CLASSIFICATION, rawCode) ? rawCode as ErrorCode : 'UPSTREAM_ERROR';
          return fail(err(code, res.error?.message ?? 'Driver execution failed', {
            ...(res.error?.retryable !== undefined ? { retryable: res.error.retryable } : {}),
          }), source, res.warnings ? { warnings: res.warnings } : {});
        }
        if (res.status === 'partial') {
          return partial(res.data ?? null, err('ITEM_PARSE_FAILED', res.error?.message ?? 'Partial result'), source, {
            ...(res.data_time ? { data_time: res.data_time } : {}),
            ...(res.warnings ? { warnings: res.warnings } : {}),
          });
        }
        return ok(res.data ?? null, source, {
          ...(res.data_time ? { data_time: res.data_time } : {}),
          ...(res.warnings ? { warnings: res.warnings } : {}),
        });
      });
    }
    if (binding.kind === 'browser') {
      const runtime = binding.implementation === 'package' ? this.registry.getBoundPluginRuntime(connection.connector_id, capability.id) : undefined;
      if (binding.implementation === 'package' && !runtime)
        return fail(err('CAPABILITY_UNSUPPORTED', 'The bound browser package is unavailable'), source);
      const revision = connection.updated_at;
      return observeExecution('transport.browser', '调用浏览器执行服务', async () => {
        const result = await dispatchBrowser(this.browserClient, connection, capability, input, egressPolicy(connection, this.registry, 'automated'),
          binding.implementation === 'host' ? binding.binding : undefined,
          binding.implementation === 'package' ? this.registry.getBrowserPluginDescriptor(connection.connector_id, capability.id) : undefined,
          this.sanitize, signal);
        if (connection.updated_at !== revision || connection.paused
          || runtime && this.registry.getBoundPluginRuntime(connection.connector_id, capability.id) !== runtime)
          return fail(err('GRANT_REVOKED', 'Browser execution authority changed during execution'), source);
        return result;
      });
    }
    if (binding.kind === 'code' && !this.registry.getBoundPluginRuntime(connection.connector_id, capability.id))
      return fail(err('CAPABILITY_UNSUPPORTED', 'The bound code package is unavailable'), source);
    if (this.httpRuntime) return observeExecution('transport.http', '调用隔离 HTTP 执行服务', () => this.httpRuntime!.dispatch(connection, capability, input, signal));
    if (binding.kind !== 'http' || binding.implementation !== 'declarative')
      return fail(err('CAPABILITY_UNSUPPORTED', 'This capability requires an isolated executor'), source);

    // HTTP transport — look up connector manifest for request details
    const manifest = this.registry.getManifest(connection.connector_id);

    // Missing implementations must never look like successful site queries.
    if (!manifest || !manifest.compiled.http) {
      return fail(err('CAPABILITY_UNSUPPORTED', 'This connector has no HTTP implementation'), source);
    }

    const capDef = manifest.compiled.capabilityDefs?.[capability.id];
    const creds = this.registry.getCredentials(connection.id);

    return observeExecution('transport.http', '执行声明的 HTTP 查询', () => dispatchHttp(
      connection,
      capability,
      input,
      creds ?? {},
      capDef ? compileHttpDefinition(manifest.compiled.http!, capDef) : undefined,
      undefined,
      signal,
    ));
  }
}
