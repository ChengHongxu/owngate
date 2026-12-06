import type {
  Connection,
  Capability,
  DriverInvokeContext,
  DriverInvokeResult,
  RuntimeDriver,
  RuntimeDriverRegistry,
  RuntimeId,
} from '@owngate/core';
import type { ConnectorRegistry } from '../registry.js';
import type { IsolatedHttpRuntime } from '../http-runtime.js';
import type { BrowserClient } from '../browser-client.js';
import type { UnifiedDispatcher } from './index.js';

/** Default in-memory registry for pluggable RuntimeDrivers (http, code, browser, and future mcp / agent-tunnel). */
export class DefaultRuntimeDriverRegistry implements RuntimeDriverRegistry {
  private readonly drivers = new Map<RuntimeId, RuntimeDriver>();

  register(driver: RuntimeDriver): void {
    if (this.drivers.has(driver.id)) {
      throw new Error(`RuntimeDriver already registered: ${driver.id}`);
    }
    this.drivers.set(driver.id, driver);
  }

  get(id: RuntimeId): RuntimeDriver | undefined {
    return this.drivers.get(id);
  }

  list(): RuntimeDriver[] {
    return [...this.drivers.values()];
  }

  has(id: RuntimeId): boolean {
    return this.drivers.has(id);
  }
}

function envelopeToDriverResult(envelope: {
  outcome: 'success' | 'partial' | 'error';
  data: unknown;
  data_time: string;
  error: { code: string; message: string; retryable: boolean } | null;
  warnings: string[];
}): DriverInvokeResult {
  if (envelope.outcome === 'error') {
    return {
      status: 'error',
      error: envelope.error
        ? { code: envelope.error.code, message: envelope.error.message, retryable: envelope.error.retryable }
        : { code: 'INTERNAL_ERROR', message: 'Driver execution failed', retryable: false },
      ...(envelope.warnings.length ? { warnings: envelope.warnings } : {}),
    };
  }
  return {
    status: envelope.outcome === 'partial' ? 'partial' : 'ok',
    data: envelope.data,
    data_time: envelope.data_time,
    ...(envelope.warnings.length ? { warnings: envelope.warnings } : {}),
  };
}

/** Register built-in http, code, and browser RuntimeDrivers on top of the existing isolated dispatchers. */
export function registerBuiltinRuntimeDrivers(
  driverRegistry: RuntimeDriverRegistry,
  deps: {
    connections: ReadonlyMap<string, Connection>;
    connectorRegistry: ConnectorRegistry;
    dispatcher: Pick<UnifiedDispatcher, 'dispatch'>;
    httpRuntime?: IsolatedHttpRuntime;
    browserClient?: BrowserClient;
  },
): void {
  const invokeViaDispatcher = async (ctx: DriverInvokeContext): Promise<DriverInvokeResult> => {
    const connection = deps.connections.get(ctx.connection_id);
    if (!connection) {
      return { status: 'error', error: { code: 'CONNECTION_NOT_FOUND', message: 'Connection not found', retryable: false } };
    }
    const capability = deps.connectorRegistry.getCapability(connection.connector_id, ctx.capability_id, connection);
    if (!capability) {
      return { status: 'error', error: { code: 'CAPABILITY_NOT_FOUND', message: 'Capability not found', retryable: false } };
    }
    const envelope = await deps.dispatcher.dispatch(connection, capability, ctx.input, ctx.signal);
    return envelopeToDriverResult(envelope);
  };

  const validateHttpEndpoint = (config: Record<string, unknown>) => {
    const raw = config['base_url'] ?? config['endpoint'];
    if (typeof raw !== 'string' || !raw.trim()) {
      return { ok: false as const, reason: 'HTTP endpoint URL is required' };
    }
    try {
      const url = new URL(raw);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        return { ok: false as const, reason: 'HTTP endpoint must be a credential-free http(s) URL' };
      }
      return { ok: true as const, endpoint: { scheme: url.protocol.slice(0, -1), address: url.href } };
    } catch {
      return { ok: false as const, reason: 'Invalid HTTP endpoint URL' };
    }
  };

  driverRegistry.register({
    id: 'http',
    supportsStreaming: false,
    supportsPresence: false,
    validateEndpoint: validateHttpEndpoint,
    status: async () => ({ available: true }),
    invoke: invokeViaDispatcher,
  });

  driverRegistry.register({
    id: 'code',
    supportsStreaming: false,
    supportsPresence: false,
    validateEndpoint: validateHttpEndpoint,
    status: async () => {
      const ready = deps.httpRuntime ? (await deps.httpRuntime.runtimeStatus()).code_plugins : false;
      return ready ? { available: true } : { available: false, reason: 'Isolated code runtime unavailable' };
    },
    invoke: invokeViaDispatcher,
  });

  driverRegistry.register({
    id: 'browser',
    supportsStreaming: false,
    supportsPresence: false,
    status: async () => {
      if (!deps.browserClient?.runtimeStatus) return { available: false, reason: 'Browser worker not configured' };
      const status = await deps.browserClient.runtimeStatus().catch(() => ({ browser_plugins: false }));
      return status.browser_plugins ? { available: true } : { available: false, reason: 'Browser plugin runtime unavailable' };
    },
    invoke: invokeViaDispatcher,
  });
}
