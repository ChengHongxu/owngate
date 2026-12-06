import { requireMfaFromEnv } from './auth/policy.js';
import { createManagedFeedRuntime, registerManagedFeeds } from './domains/managed-feed.js';
import { DomainInvocationError } from './domains/invocation-error.js';
import { registerDomainCatalog, connectionPermissions } from './domains/catalog.js';
import { DefaultRuntimeDriverRegistry, registerBuiltinRuntimeDrivers } from './dispatchers/runtime-registry.js';
import { managedQueryPolicy } from './domains/managed-query.js';
import { domainOutputPolicy } from './domains/output-policy.js';
import { DomainRegistry, DomainError, managedQueryConnector, loadTrustedDomainConnectors, type DomainConnector } from '@owngate/connector-runtime/domains';
import { pluginTrustSchema } from '@owngate/connector-runtime';
import { DomainStore } from './domains/store.js';
import { DomainService } from './domains/service.js';
import { DomainHttpRuntime } from './domains/runtime.js';
import { DomainRuntimeRegistry, resourceAuthorization } from './domains/authorization.js';
import { DomainApplication } from './domains/application.js';
import { registerDomainRoutes } from './domains/routes.js';
// apps/server entry point — wires all packages together and exposes three
// entry points: REST, MCP (Streamable HTTP), and the admin backend.

import Fastify from 'fastify';
import type { RouteOptions } from 'fastify';
import fastifyStatic from '@fastify/static';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DbClient, acquireDbLease } from '@owngate/db';
import { Vault, vaultContext, migrateEncryptedRecords } from '@owngate/vault';
import { redact, SecretRedactor } from '@owngate/vault';
import type {
  InvokeServices, InvokeOptions,
  CapabilityRegistry, ConnectionStore, AuthStore,
  CacheStore, AuditStore, CachedResult,
  Dispatcher,
} from '@owngate/core';
import { ConnectionAdmission, connectionAdmission, err, fail, invoke, reserveInvocationSequence } from '@owngate/core';
import type { Capability, Connection, Client, Grant, SupportState } from '@owngate/core';
import { registerMcpRoutes } from './routes/mcp.js';
import type { McpController } from './routes/mcp.js';
import { registerRestRoutes } from './routes/rest.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerScreenRoutes } from './routes/screen.js';
import { registerClientApiRoutes } from './routes/client-api.js';
import { registerProbeRoutes } from './routes/probe.js';
import { createAuthService } from './auth/service.js';
import { SESSION_COOKIE, createAdminGate } from './auth/guard.js';
import { createBrowserClient } from './browser-client.js';
import type { BrowserClient } from './browser-client.js';
import { ConnectorRegistry } from './registry.js';
import { UnifiedDispatcher } from './dispatchers/index.js';
import { ProbeScheduler, DEFAULT_PROBE_INTERVAL_MS } from './probe/scheduler.js';
import type { ProbeTarget } from './probe/scheduler.js';
import { createStateWriter } from './state-writer.js';
import type { StateWriterFn } from './state-writer.js';
import { readSecret } from './secrets.js';
import { TaskService } from './tasks/service.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { ActionService } from './actions/service.js';
import { registerActionRoutes } from './routes/actions.js';
import { PolicyService } from './policy/service.js';
import { registerPolicyRoutes } from './routes/policy.js';
import { McpHostService } from './mcp/host-service.js';
import { registerMcpHostRoutes } from './routes/mcp-host.js';
import { AgentTunnelService } from './tunnel/service.js';
import { registerTunnelRoutes } from './routes/tunnel.js';
import { registerProductRoutes } from './routes/product.js';
import { egressPolicy } from './egress-policy.js';
import { ExecutionLimits } from './execution-limits.js';
import { ConnectionVerifier } from './verification.js';
import { IsolatedHttpRuntime } from './http-runtime.js';
import { privateHttpOrigins } from './http-egress.js';
import { PluginService } from './plugins/service.js';
import { ConnectionMigrationService } from './plugins/migration.js';
import { registerPluginRoutes } from './routes/plugins.js';
import { completedRead, readDeliveryFence } from './completed-read.js';
import { invokeAdminWithTrace } from './execution-trace.js';
import { normalizeCapabilityStates } from './connection-status.js';

const PORT = parseInt(process.env['PORT'] ?? '3000', 10);
const DB_PATH = process.env['DB_PATH'] ?? './owngate.db';
const LOG_LEVEL = process.env['LOG_LEVEL'] ?? 'info';
const PROBE_INTERVAL_MS = parseInt(process.env['OWNGATE_PROBE_INTERVAL_MS'] ?? '', 10) || DEFAULT_PROBE_INTERVAL_MS;

// Master key resolution: env var → file path env var → ephemeral (dev only)
function resolveMasterKey(): string {
  if (process.env['MASTER_KEY_HEX']) return process.env['MASTER_KEY_HEX'];
  const keyFile = process.env['MASTER_KEY_HEX_FILE'];
  if (keyFile) {
    try {
      return readFileSync(keyFile, 'utf8').trim();
    } catch (e) {
      console.error(`[FATAL] Cannot read MASTER_KEY_HEX_FILE at ${keyFile}:`, (e as Error).message);
      process.exit(1);
    }
  }
  if (process.env['NODE_ENV'] === 'production') throw new Error('Production requires MASTER_KEY_HEX or MASTER_KEY_HEX_FILE');
  console.warn('[WARN] MASTER_KEY_HEX not set — using ephemeral key. Data will be lost on restart.');
  return randomBytes(32).toString('hex');
}

const MASTER_KEY = resolveMasterKey();

// ── Startup restore ────────────────────────────────────────────────────────

/**
 * JSON columns come back parsed from drizzle, but rows written before the
 * schema default was fixed hold a JSON string ('"{}"'), so parse once more.
 */
function jsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  const v = jsonColumn(value);
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function asStringArray(value: unknown): string[] {
  const v = jsonColumn(value);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Fill the in-memory maps that invoke() reads from the DB, so client tokens,
 * grants and connections survive a restart. Revoked clients are loaded too:
 * invoke() needs them to answer CLIENT_REVOKED instead of UNAUTHENTICATED.
 */
async function restoreState(
  db: DbClient,
  connectionMap: Map<string, Connection>,
  clientMap: Map<string, Client>,
  grantMap: Map<string, Grant[]>,
  vault: Vault,
  connectorRegistry: ConnectorRegistry,
): Promise<void> {
  const [connections, clients, grants] = await Promise.all([
    db.listConnections(),
    db.listClients(),
    db.listGrants(),
  ]);
  for (const row of connections) {
    const connection: Connection = {
      id: row.id,
      connector_id: row.connector_id,
      label: row.label,
      config: asRecord(row.config),
      capability_states: asRecord(row.capability_states) as Record<string, SupportState>,
      created_at: row.created_at,
      updated_at: row.updated_at,
      paused: row.paused,
      scope: row.scope as 'personal' | 'organization',
      tags: asStringArray(row.tags),
    };
    const normalized = normalizeCapabilityStates(connection, connectorRegistry);
    if (JSON.stringify(normalized) !== JSON.stringify(connection.capability_states)) {
      await db.updateConnectionStates(connection.id, normalized, connection.updated_at);
      connection.capability_states = normalized;
    }
    connectionMap.set(row.id, connection);
  }
  for (const row of clients) {
    const client: Client & { token_hash: string } = {
      id: row.id,
      label: row.label,
      token_hash: row.token_hash,
      revoked: row.revoked,
      created_at: row.created_at,
      expires_at: row.expires_at,
    };
    clientMap.set(row.id, client);
  }
  for (const row of grants) {
    const list = grantMap.get(row.client_id) ?? [];
    list.push({
      client_id: row.client_id,
      connection_id: row.connection_id,
      capabilities: asStringArray(row.capabilities),
      ...(row.visibility !== null ? { visibility: asRecord(row.visibility) as NonNullable<Grant['visibility']> } : {}),
    });
    grantMap.set(row.client_id, list);
  }

  // Load and decrypt credentials
  const credRows = await db.listAllCredentials();
  for (const row of credRows) {
    const existing = connectorRegistry.getCredentials(row.connection_id) ?? {};
    try {
      const decrypted = vault.decrypt({
        ciphertext: row.ciphertext,
        iv: row.iv,
        auth_tag: row.auth_tag,
      }, vaultContext.credential(row.connection_id, row.key));
      existing[row.key] = decrypted;
      connectorRegistry.setCredentials(row.connection_id, existing);
    } catch (e) {
      console.error(`[restore] Failed to decrypt credential ${row.connection_id}:${row.key}:`, (e as Error).message);
    }
  }
}

export interface BuildServerOptions {
  /** SQLite file; defaults to the DB_PATH env var. */
  dbPath?: string;
  /** Called for every route as it is registered (tests use it to enumerate routes). */
  onRoute?: (route: RouteOptions) => void;
  /** Explicit legacy/fixture connectors directory; omitted by default (zero built-in platforms). */
  connectorsDir?: string;
  /** Explicit domain connectors injected by callers/tests in addition to host managed-query. */
  domainConnectors?: readonly DomainConnector[];
  /** Administrator-configured local JSON/YAML/OGP plugin catalog. */
  pluginCatalogDir?: string;
  pluginRemoteCatalogs?: readonly import('./plugins/catalog.js').RemotePluginCatalog[];
  pluginTrustedKeys?: import('@owngate/connector-runtime').VerifyPluginPackageOptions['trustedKeys'];
  allowUnsignedPluginPackages?: boolean;
  browserClient?: BrowserClient;
  dispatcher?: Dispatcher;
  tunnelHeartbeatIntervalMs?: number;
  tunnelHeartbeatTtlMs?: number;
  tunnelInvokeTimeoutMs?: number;
}

export async function buildServer(options: BuildServerOptions = {}) {
  const db = new DbClient(options.dbPath ?? DB_PATH);
  let leaseApp: import('fastify').FastifyInstance | undefined;
  const dbLease = await acquireDbLease(db, { mode: 'server' }).catch(async (error: unknown) => { await db.close(); throw error; });
  dbLease.start(async () => { await leaseApp?.close(); });
  try {
  const vault = new Vault(MASTER_KEY);
  await migrateEncryptedRecords(db, vault, { heartbeat: () => dbLease.renew() });
  const secrets = new SecretRedactor();
  let mcpController: McpController | undefined;
  let refreshManagedFeeds: (() => void) | undefined;
  const notifyChanged = async (clientId?: string) => { refreshManagedFeeds?.(); await mcpController?.notifyChanged(clientId); };

  // ── In-memory stores & Connector registry (zero built-in platforms by default) ──
  const connectionMap = new Map<string, Connection>();
  const clientMap = new Map<string, Client>();
  const grantMap = new Map<string, Grant[]>();
  const connectorRegistry = new ConnectorRegistry();
  const connectorsDir = options.connectorsDir ?? process.env['OWNGATE_BUILTIN_CONNECTORS_DIR'] ?? process.env['CONNECTORS_DIR'];
  if (connectorsDir) {
    connectorRegistry.loadDirectory(connectorsDir);
  }
  const trustFile = process.env['OWNGATE_PLUGIN_TRUST_FILE'];
  let pluginTrustedKeys = options.pluginTrustedKeys;
  if (!pluginTrustedKeys && trustFile) {
    const value: unknown = JSON.parse(readFileSync(trustFile, 'utf8'));
    const parsed = pluginTrustSchema.safeParse(value);
    if (!parsed.success) throw new Error('Invalid plugin publisher trust file');
    pluginTrustedKeys = parsed.data;
  }
  const catalogFile = process.env['OWNGATE_PLUGIN_CATALOGS_FILE'];
  let remoteCatalogs = options.pluginRemoteCatalogs;
  if (!remoteCatalogs && catalogFile) {
    const value: unknown = JSON.parse(readFileSync(catalogFile, 'utf8'));
    if (!Array.isArray(value) || value.length > 10 || value.some(source => !source || typeof source !== 'object' || Array.isArray(source)
        || Object.keys(source).some(key => !['url', 'trustedKeys'].includes(key)) || typeof source.url !== 'string'
        || !Array.isArray(source.trustedKeys) || !source.trustedKeys.length || source.trustedKeys.some((key: unknown) => typeof key !== 'string' || !key.trim()))) throw new Error('Invalid plugin remote catalogs file');
    remoteCatalogs = value as import('./plugins/catalog.js').RemotePluginCatalog[];
  }
  // ── Browser client & HTTP/Code plugin runtime (§13.1 RPC) ─────────────────
  const browserRpcUrl = (process.env['BROWSER_RPC_URL'] ?? 'http://browser:4000').replace(/\/$/, '');
  const browserRpcSecret = readSecret('BROWSER_RPC_SECRET') ?? '';
  const browserClient: BrowserClient = options.browserClient ?? createBrowserClient({
    baseUrl: browserRpcUrl,
    secret: browserRpcSecret,
  });
  const httpRuntime = new IsolatedHttpRuntime({ privateOrigins: privateHttpOrigins(process.env['HTTP_PRIVATE_ORIGINS']), registry: connectorRegistry, getConnection: (id) => connectionMap.get(id), sanitize: (data) => secrets.redact(data),
    ...(process.env['HTTP_RUNTIME_URL'] || process.env['NODE_ENV'] === 'production' ? { runtimeUrl: process.env['HTTP_RUNTIME_URL'] ?? 'http://http-runtime:5000' } : {}),
    ...(readSecret('HTTP_RUNTIME_SECRET') ? { secret: readSecret('HTTP_RUNTIME_SECRET')! } : {}),
    ...(process.env['HTTP_BROKER_ORIGIN'] || process.env['NODE_ENV'] === 'production' ? { brokerOrigin: process.env['HTTP_BROKER_ORIGIN'] ?? 'http://server:3000' } : {}),
  });

  const [codeRuntimeStatus, browserRuntimeStatus] = await Promise.all([
    httpRuntime.runtimeStatus().catch(() => ({ code_plugins: false })),
    browserClient.runtimeStatus?.().catch(() => ({ browser_plugins: false })),
  ]);
  const codeRuntimeAvailable = codeRuntimeStatus.code_plugins === true;
  const browserRuntimeAvailable = browserRuntimeStatus?.browser_plugins === true;
  if (connectorsDir) {
    await connectorRegistry.loadBuiltinPackages(connectorsDir, { codeRuntimeAvailable, browserRuntimeAvailable });
  }
  const sharedAdmission = new ConnectionAdmission();
  const pluginService = new PluginService({ db, registry: connectorRegistry, admission: sharedAdmission,
    codeRuntimeAvailable, browserRuntimeAvailable,
    ...(remoteCatalogs ? { remoteCatalogs } : {}),
    ...(pluginTrustedKeys ? { trustedKeys: pluginTrustedKeys } : {}),
    allowUnsignedPackages: options.allowUnsignedPluginPackages ?? process.env['OWNGATE_ALLOW_UNSIGNED_PLUGIN_PACKAGES'] === 'true',
    ...(options.pluginCatalogDir ?? process.env['OWNGATE_PLUGIN_CATALOG_DIR'] ? { catalogDir: options.pluginCatalogDir ?? process.env['OWNGATE_PLUGIN_CATALOG_DIR']! } : {}),
    invalidate: async () => { await cacheStore.invalidate(''); await notifyChanged(); },
    audit: (entry) => auditStore.append({ client_id: undefined, target: entry.target, action: entry.action, detail: entry.detail }),
  });
  await pluginService.init();

  // ── Domain registry (host managed-query + explicit/trusted domain connectors) ──
  const domainRegistry = new DomainRegistry();
  domainRegistry.register(managedQueryConnector());
  for (const connector of options.domainConnectors ?? []) domainRegistry.register(connector);
  if (process.env['OWNGATE_DOMAIN_CONNECTORS_DIR'])
    await loadTrustedDomainConnectors(domainRegistry, process.env['OWNGATE_DOMAIN_CONNECTORS_DIR']);
  refreshManagedFeeds = registerManagedFeeds(domainRegistry, connectorRegistry);
  registerDomainCatalog(domainRegistry, connectorRegistry);
  await restoreState(db, connectionMap, clientMap, grantMap, vault, connectorRegistry);
  for (const conn of connectionMap.values()) {
    const credentials = connectorRegistry.getCredentials(conn.id) ?? {};
    const fields = connectorRegistry.getManifest(conn.connector_id)?.compiled.auth?.fields ?? {};
    secrets.register(conn.id, Object.entries(credentials)
      .filter(([key]) => (fields[key] as { secret?: boolean } | undefined)?.secret !== false)
      .map(([, value]) => value));
  }

  // ── Service implementations ───────────────────────────────────────────────

  const capRegistry: CapabilityRegistry = {
    get: (connectorId, capabilityId, connection) => connectorRegistry.getCapability(connectorId, capabilityId, connection),
    version: (connectorId) => connectorRegistry.capabilityVersion(connectorId),
    permits: (connectorId, capabilityId, connection) => connectorRegistry.permitsCapability(connectorId, capabilityId, connection),
    list: (connectorId, connection) => connectorRegistry.listCapabilities(connectorId, connection),
  };

  const connStore: ConnectionStore = {
    get: (id) => connectionMap.get(id),
  };

  const authStore: AuthStore = {
    getClientById: (id) => clientMap.get(id),
    getClient: (tokenHash) => {
      for (const client of clientMap.values()) {
        if ((client as unknown as Record<string, string>)['token_hash'] === tokenHash) {
          return client; // return revoked clients too — invoke() checks revoked flag
        }
      }
      return undefined;
    },
    getGrants: (clientId) => grantMap.get(clientId) ?? [],
  };

  const cacheStore: CacheStore = {
    get: async (key) => {
      const hash = createHash('sha256').update(key).digest('hex');
      const row = await db.getCacheEntry(hash);
      if (!row) return undefined;
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        await db.deleteCacheEntry(hash);
        return undefined;
      }
      try { return vault.decryptJSON<CachedResult>(row, vaultContext.cache(hash)); }
      catch { await db.deleteCacheEntry(hash); return undefined; }
    },
    set: async (key, envelope, ttl) => {
      const now = Date.now();
      const cached: CachedResult = {
        envelope,
        cached_at: new Date(now).toISOString(),
        expires_at: new Date(now + Math.min(ttl, 7 * 86400) * 1000).toISOString(),
        ttl,
      };
      const hash = createHash('sha256').update(key).digest('hex');
      await db.setCacheEntry({ key: hash,
        ...vault.encryptJSON(cached, vaultContext.cache(hash)), cached_at: cached.cached_at, expires_at: cached.expires_at });
    },
    invalidate: async () => {
      await db.clearCache();
    },
  };

  const auditStore: AuditStore = {
    append: async (entry) => {
      await db.appendAuditLog({
        action: entry.action,
        client_id: entry.client_id,
        target: entry.target,
        detail: secrets.redact(entry.detail),
      });
    },
  };

  // ── Unified dispatcher (now takes BrowserClient) ──────────────────────────
  const writeState = createStateWriter(connectionMap, db);
  const stateWriter: StateWriterFn = async (id, code, opts) => {
    const revision = connectionMap.get(id)?.updated_at;
    await writeState(id, code, opts);
    if (revision !== connectionMap.get(id)?.updated_at) await notifyChanged();
  };
  const unifiedDispatcher = new UnifiedDispatcher(connectorRegistry, browserClient, httpRuntime, data => secrets.redact(data));
  const executionLimits = new ExecutionLimits();
  const dispatcher = {
    dispatch: async (connection: Connection, capability: Capability, input: unknown, signal?: AbortSignal) => {
      const execute = () => (options.dispatcher ?? unifiedDispatcher).dispatch(connection, capability, input, signal);
      const result = capability.transport === 'http'
        ? await executionLimits.run(connection, capability, connectorRegistry.getManifest(connection.connector_id)?.compiled.http?.rate_limit?.rpm ?? 30, execute)
        : await execute();
      // Account risk is an immediate pause. Ordinary capability observations
      // are recorded only after invoke() has completed all result guards.
      if (result.error?.code === 'RISK_CONTROL_DETECTED' || (result.error?.details as { connection_status?: string } | undefined)?.connection_status === 'paused') {
        await stateWriter(connection.id, result.error?.code, { paused: true });
      }
      return result;
    },
  };

  const services: InvokeServices = {
    admission: sharedAdmission,
    capabilities: capRegistry,
    connections: connStore,
    auth: authStore,
    cache: cacheStore,
    audit: auditStore,
    dispatch: dispatcher,
  };

  const policyService = new PolicyService({
    db,
    audit: (entry) => auditStore.append({
      client_id: entry.client_id,
      action: entry.action,
      target: entry.target,
      detail: entry.detail,
    }),
    getConnection: (id) => connectionMap.get(id),
  });
  await policyService.init();

  let actionServiceRef: ActionService | undefined;

  const invokeOpts: InvokeOptions = {
    hashToken: (token) => createHash('sha256').update(token).digest('hex'),
    redactOutput: (data, capability, audience, _client, grant) => {
      const visibility = grant?.visibility;
      const { data: redacted } = redact(data, capability.output, {
        includePii: audience === 'admin' || visibility?.pii === true,
        ...(visibility?.financial !== undefined ? { includeFinancial: visibility.financial } : {}),
        ...(visibility?.content !== undefined ? { includeContent: visibility.content } : {}),
      });
      return redacted;
    },
    applyOutputDlp: (data, ctx) => {
      const includePii = ctx.audience === 'admin' || ctx.grant?.visibility?.pii === true;
      return policyService.scanOutput(data, {
        connection_id: ctx.connection_id,
        capability_id: ctx.capability.id,
        ...(ctx.client ? { client_id: ctx.client.id } : {}),
        includePii,
      }).data;
    },
    evaluatePolicy: async (ctx, opts) => {
      const result = policyService.evaluate(ctx, { consumeBudget: opts.consumeBudget });
      if (ctx.capability_kind === 'action' || ctx.effect !== 'read') {
        const status = actionServiceRef ? await actionServiceRef.status() : { paused: true };
        return { result, actionsPaused: status.paused };
      }
      return { result };
    },
    sanitize: (value) => secrets.redact(value),
    onInvocationResult: (result, context) => verifier.observe(result, context),
  };

  // ── Fastify server ─────────────────────────────────────────────────────────
  const app = Fastify({ logger: { level: process.env['VITEST'] ? 'error' : LOG_LEVEL } });
  leaseApp = app;
  let closingListener = false;
  let connectionDrainTimer: ReturnType<typeof setTimeout> | undefined;
  app.addHook('preClose', async () => {
    closingListener = true;
    // Bound listener draining so an incomplete request cannot hold the DB lease
    // indefinitely. Runtime/service cleanup still completes through close hooks.
    connectionDrainTimer = setTimeout(() => app.server.closeAllConnections(), 10_000);
    connectionDrainTimer.unref();
  });
  app.addHook('onClose', async () => { clearTimeout(connectionDrainTimer); });
  app.addHook('onResponse', async () => {
    // A request can finish after server.close() has swept idle connections.
    // Wait until Node detaches its response before sweeping the new idle socket.
    if (closingListener) setImmediate(() => app.server.closeIdleConnections());
  });
  if (options.onRoute !== undefined) app.addHook('onRoute', options.onRoute);

  const taskService = new TaskService({ db, vault, services, invokeOpts, getClientById: (id) => clientMap.get(id), isAdminActive: async (id) => !!await db.getAdminById(id) });
  const domainStore = new DomainStore(db, vault);
  await domainStore.init();
  const domainHttp = new DomainHttpRuntime(
    (id) => connectionMap.get(id),
    (connection, connector) =>
      domainRegistry.get(connector).definition.auth.kind === 'bearer'
        ? connectorRegistry.getCredentials(connection)?.[
            'access_token'
          ]
        : undefined,
  );
  const domainRuntimes = new DomainRuntimeRegistry();
  domainRuntimes.register('managed-query', async (owner, connection, input, signal) => {
    signal.throwIfAborted();
    if (typeof input['capability_id'] !== 'string') throw new DomainError('CAPABILITY_REQUIRED');
    let canonical: import('@owngate/core').ResultEnvelope | undefined;
    const result = await invoke(
      { connection_id: connection, capability_id: input['capability_id'], input: input['input'] ?? {} },
      services,
      { ...invokeOpts, signal, onAuthorizedResult: raw => { canonical = raw; } },
      { kind: 'client', client_id: owner },
    );
    // The private snapshot precedes observation; final authorization and cancellation still win.
    signal.throwIfAborted();
    if (result.outcome === 'error') throw new DomainInvocationError(result);
    if (!canonical) throw new DomainError('QUERY_FAILED', 502);
    return canonical;
  });
  domainRuntimes.register('managed-feed', createManagedFeedRuntime({
    getConnection: (id) => connectionMap.get(id),
    getCapability: (connectorId, capabilityId, connection) =>
      connectorRegistry.getCapability(connectorId, capabilityId, connection),
    services,
    invokeOpts,
  }));
  const runtimeDriverRegistry = new DefaultRuntimeDriverRegistry();
  registerBuiltinRuntimeDrivers(runtimeDriverRegistry, {
    connections: connectionMap,
    connectorRegistry,
    dispatcher,
    httpRuntime,
    browserClient,
  });
  const mcpHostService = new McpHostService({
    db,
    connections: connectionMap,
    connectorRegistry,
    audit: (entry) => auditStore.append({
      client_id: entry.client_id,
      action: entry.action,
      target: entry.target,
      detail: entry.detail,
    }),
    notifyChanged: () => notifyChanged(),
  });
  await mcpHostService.init();
  connectorRegistry.registerDynamicCapabilities('mcp', mcpHostService.createDynamicCapabilityProvider());
  runtimeDriverRegistry.register(mcpHostService.createDriver());
  const agentTunnelService = new AgentTunnelService({
    db,
    vault,
    connections: connectionMap,
    connectorRegistry,
    audit: (entry) => auditStore.append({
      client_id: entry.client_id,
      action: entry.action,
      target: entry.target,
      detail: entry.detail,
    }),
    defaultServerOrigin: process.env['OWNGATE_ORIGIN'] ?? `http://localhost:${PORT}`,
    ...(options.tunnelHeartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: options.tunnelHeartbeatIntervalMs } : {}),
    ...(options.tunnelHeartbeatTtlMs !== undefined ? { heartbeatTtlMs: options.tunnelHeartbeatTtlMs } : {}),
    ...(options.tunnelInvokeTimeoutMs !== undefined ? { invokeTimeoutMs: options.tunnelInvokeTimeoutMs } : {}),
  });
  await agentTunnelService.init();
  connectorRegistry.registerPresenceProvider('agent-tunnel', agentTunnelService.createPresenceProvider());
  runtimeDriverRegistry.register(agentTunnelService.createDriver());
  policyService.setRiskTierResolver((connectionId, capabilityId) => mcpHostService.getPinnedRiskTier(connectionId, capabilityId));
  unifiedDispatcher.setDriverRegistry(runtimeDriverRegistry);
  const managedPolicy = managedQueryPolicy(domainStore, domainRegistry, services, invokeOpts);
  const resourcePolicy = resourceAuthorization(domainStore, authStore, connStore, domainRegistry, services.capabilities, connectorRegistry);
  const outputPolicy = domainOutputPolicy(domainStore, domainRegistry, services, invokeOpts, id => {
    const entry = connectorRegistry.getManifest(id);
    return entry && { version: entry.compiled.version, ...(entry.plugin ? { plugin: entry.plugin } : {}) };
  });
  const domainService = new DomainService({
    admission: connectionAdmission(services),
    store: domainStore,
    registry: domainRegistry,
    observe: async (id, operation, state, error) => {
      const connection = connectionMap.get(id);
      if (!connection || !domainService.isConnector(connection.connector_id)) return;
      const status = state === 'success' ? 'supported' : state === 'needs_auth' ? 'needs_auth' : ['failed', 'unknown', 'needs_human'].includes(state) ? 'unavailable' : undefined;
      if (!status) return;
      await verifier.observeDurable(id, operation, { status, ...(error ? { reason: error } : {}) });
    },
    configuration: (id) => connectionMap.get(id)?.config ?? {},
    connections: () => [...connectionMap.values()].map(connection => ({
      id: connection.id,
      label: connection.label,
      connector_ids: domainRegistry.list().some(d => d.id === connection.connector_id) ? [connection.connector_id] : [],
    })),
    authorize: async (owner, connection, resource, right, admission) => {
      await resourcePolicy(owner, connection, resource, right, admission);
      await managedPolicy.authorize(owner, resource);
    },
    ...outputPolicy,
    binding: async (connection, connector) => {
      if (domainRegistry.get(connector).definition.operations.every(op => op.runtime === 'managed-query') && connectorRegistry.getManifest(connectionMap.get(connection)?.connector_id ?? '')) return;
      if (connectionMap.get(connection)?.connector_id !== connector) throw new DomainError('CONNECTOR_NOT_BOUND', 403);
    },
    request: (connection, connector, url, init) => domainHttp.request(connection, connector, url, init),
    protocol: (...args) => domainRuntimes.call(...args),
    audit: async (owner, action, target) =>
      auditStore.append({ client_id: owner, action, target, detail: { domain: 2 } }),
  });
  const domainApplication = new DomainApplication(domainService);
  const actionService = new ActionService({
    db,
    vault,
    services,
    invokeOpts,
    policy: policyService,
    executor: async (connection, capability, input) => {
      const binding = connectorRegistry.getExecutionBinding(connection.connector_id, capability.id, connection);
      if (!binding || (binding.kind !== 'http' && binding.kind !== 'code' && binding.kind !== 'driver')) {
        return fail(err('CAPABILITY_UNSUPPORTED', 'Write execution is currently limited to verified HTTP, code, MCP, and agent-tunnel drivers'), {
          connection_id: connection.id,
          connection_label: connection.label,
          capability_id: capability.id,
          support: connection.capability_states[capability.id] ?? capability.support,
        });
      }
      return dispatcher.dispatch(connection, capability, input);
    },
  });
  actionServiceRef = actionService;
  await actionService.init();

  // ── Probe scheduler (§4.4.3, §4.5) ────────────────────────────────────────
  // Resolves probe targets only for browser-transport connections with login.
  const probeScheduler = new ProbeScheduler({
    db,
    connectionMap,
    probe: async (connectionId, _capabilityId, signal) => {
      const conn = connectionMap.get(connectionId);
      if (!conn) return { status: 'not_found', reason: 'connection not found' };
      const login = connectorRegistry.getLogin(conn.connector_id);
      if (!login) return { status: 'skipped', reason: 'no login block' };
      const result = await browserClient.probe({
        connection_id: connectionId,
        connector_id: conn.connector_id,
        egress_policy: egressPolicy(conn, connectorRegistry, 'automated'),
        trusted_binding: connectorRegistry.getTrustedBrowserBinding(conn.connector_id),
        login_url: login.url,
        success_when: login.successWhen,
        ...(login.whoami !== undefined ? { whoami: login.whoami } : {}),
        ...(login.whoami ? { plugin_runtime: connectorRegistry.getBrowserPluginDescriptor(conn.connector_id, login.whoami) } : {}),
      }, signal);
      signal?.throwIfAborted();
      if (result.connection_status === 'paused') await stateWriter(connectionId, result.error_code === 'RISK_CONTROL_DETECTED' ? 'RISK_CONTROL_DETECTED' : 'RATE_LIMITED', { paused: true });
      return result;
    },
    resolveTarget: (connection): ProbeTarget | undefined => {
      const login = connectorRegistry.getLogin(connection.connector_id);
      if (!login) return undefined;
      const caps = connectorRegistry.listCapabilities(connection.connector_id, connection);
      return { ...(login.whoami ? { whoami: login.whoami } : {}), capabilities: caps.filter((c) => !['disabled', 'unsupported'].includes(c.support.status)).map((c) => c.id) };
    },
    audit: (entry) => auditStore.append({
      client_id: undefined,
      action: entry.action,
      target: entry.target,
      detail: entry.detail,
    }),
    nextSequence: () => reserveInvocationSequence(services),
    onObserved: (id, capabilityId, sequence, updatedIds) => verifier.noteProbe(id, capabilityId, sequence, updatedIds),
    intervalMs: PROBE_INTERVAL_MS,
  });

  // Start probe scheduler only in production; tests control it explicitly.
  app.addHook('onReady', async () => {
    if (!process.env['VITEST']) { probeScheduler.start(); taskService.start(); domainService.start(); }
  });

  // Cancel manual probes, pending Hold-and-Wait approvals, and agent tunnels before listener draining.
  app.addHook('preClose', async () => { actionService.close(); agentTunnelService.close(); void probeScheduler.stop(); });
  app.addHook('onClose', async () => {
    await Promise.all([probeScheduler.stop(), taskService.stop(), domainService.stop(), mcpHostService.close()]);
    try { await dbLease.release(); } finally { await db.close(); }
  });

  // Health check
  app.get('/health', async () => ({ ok: true, time: new Date().toISOString() }));

  // ── Admin authentication (design §7.2, §8.2, D8) ──────────────────────────
  // Must be registered before any module that reads request.cookies:
  // registerAuthRoutes installs @fastify/cookie (fastify-plugin, so it leaks
  // out to routes registered afterwards).
  const authService = createAuthService({
    requireMfa: requireMfaFromEnv(),
    db,
    vault,
    rpID: process.env['OWNGATE_RP_ID'] ?? 'localhost',
    rpName: 'OwnGate',
    origin: process.env['OWNGATE_ORIGIN'] ?? 'http://localhost:3000',
  });
  await registerAuthRoutes(app, { auth: authService, db });

  // §8.4: every /admin/* route needs an admin session, and the sensitive ones
  // a recent step-up. One root-level hook (after the cookie parser) covers
  // every route module, including ones added later.
  app.addHook('onRequest', createAdminGate(authService));
  await httpRuntime.init(app);

  // Register route modules
  await registerRestRoutes(app, { registry: connectorRegistry, services, invokeOpts, tasks: taskService, domains: domainApplication });
  const connectionDeclaration = (id: string) => {
    const compiled = connectorRegistry.getManifest(id)?.compiled;
    return {
      connector_title: compiled?.title ?? id,
      ...(domainService.isConnector(id) ? { contract: 2 } : {}),
      ...(compiled?.authDeclaration !== undefined ? { authDeclaration: compiled.authDeclaration } : {}),
      ...(compiled?.resources !== undefined ? { resources: compiled.resources } : {}),
    };
  };
  mcpController = await registerMcpRoutes(app, { registry: connectorRegistry, db, services, invokeOpts, tasks: taskService, actions: actionService, domains: domainApplication, declaration: connectionDeclaration, listConnectionIds: () => [...connectionMap.keys()] });
  const getAdminUserId = async (request: import('fastify').FastifyRequest) => {
    const sid = request.cookies[SESSION_COOKIE]; return sid ? (await authService.getSession(sid))?.userId ?? null : null;
  };
  await registerDomainRoutes(app,{application:domainApplication,services,invokeOpts,audit:async(action,target)=>auditStore.append({client_id:undefined,action,target,detail:{domain:2}})});
  await registerTaskRoutes(app, { registry: connectorRegistry, tasks: taskService, services, invokeOpts, getAdminUserId, domains: domainApplication });
  const connectionMigrationService = new ConnectionMigrationService({
    db, registry: connectorRegistry, plugins: pluginService, connections: connectionMap,
    admission: connectionAdmission(services), invalidate: () => cacheStore.invalidate(''),
    audit: async entry => { await auditStore.append({ ...entry, client_id: undefined }); await notifyChanged(); },
  });
  await registerPluginRoutes(app, { service: pluginService, migration: connectionMigrationService });
  const getCapability = (id: string, capId: string) => { const connection = connectionMap.get(id); return connection ? connectorRegistry.getCapability(connection.connector_id, capId, connection) : undefined; };
  const verifier = new ConnectionVerifier({ db, getConnection: id => connectionMap.get(id), getCapability,
    listCapabilities: id => { const connection = connectionMap.get(id); return connection ? connectorRegistry.listCapabilities(connection.connector_id, connection) : []; },
    getPlan: id => {
      const connection = connectionMap.get(id), manifest = connection && connectorRegistry.getManifest(connection.connector_id)?.compiled;
      return { ...(manifest?.verification ? { verification: manifest.verification } : {}), ...(manifest?.login?.whoami ? { whoami: manifest.login.whoami } : {}), browser: manifest?.transport === 'browser' };
    },
    deliveryFence: (request, identity) => readDeliveryFence(request, identity, services),
    invoke: (request, userId, verify = false, identity) => completedRead(request, userId, identity, {
      services, invokeOpts, registry: connectorRegistry, domains: domainApplication, ...(verify ? { verify: true as const } : {}),
      ordinary: () => invokeAdminWithTrace(request, services, invokeOpts, { kind: 'admin', user_id: userId, ...(verify ? { verify: true as const } : {}) }),
    }),
    notifyChanged,
  });
  await registerActionRoutes(app, { actions: actionService, services, invokeOpts, getAdminUserId,
    approvalMethod: async (req) => {
      const sid = req.cookies[SESSION_COOKIE], uid = await getAdminUserId(req);
      if (!sid || !uid) return null;
      const method = await authService.stepUpMethod(sid);
      if (method) return method === 'totp' && (await authService.listPasskeys(uid)).length > 0 ? null : method;
      if (!authService.requireMfa && (await authService.getSession(sid))) return 'session';
      return null;
    },
  });
  await registerPolicyRoutes(app, { policy: policyService, services, connections: connectionMap, getAdminUserId });
  await registerMcpHostRoutes(app, { mcpHost: mcpHostService, getAdminUserId });
  await registerTunnelRoutes(app, { tunnel: agentTunnelService, getAdminUserId });
  await registerProductRoutes(app, { db, services, invokeOpts, domains: domainApplication, actions: actionService, connections: connectionMap, connectorRegistry, browser: browserClient, getAdminUserId, invalidate: () => cacheStore.invalidate('') as Promise<void>, cancelConnection: (id) => taskService.cancelConnection(id), resetLimits: (id) => executionLimits.reset(id), notifyChanged });
  await registerClientApiRoutes(app, {
    declaration: connectionDeclaration,
    auth: authStore,
    connections: connStore,
    hashToken: invokeOpts.hashToken,
    listCapabilities: (connectorId, connection) => connectorRegistry.listCapabilities(connectorId, connection),
  });
  await registerAdminRoutes(app, {
    grantScopes: id => { const definition = domainRegistry.list().find(d => d.id === id); return definition ? connectionPermissions(definition).map(p => p.id) : [] },
    isRuntimeConnector: id => domainService.isConnector(id),
    db,
    admission: connectionAdmission(services),
    vault,
    connectionMap,
    clientMap,
    grantMap,
    connectorRegistry,
    browserClient,
    cancelConnection: (id) => taskService.cancelConnection(id),
    cleanupConnectionResources: async (id) => {
      await policyService.cleanupConnection(id);
      await mcpHostService.cleanupConnection(id);
      await agentTunnelService.cleanupConnection(id);
      return domainStore.cleanupConnection(id);
    },
    notifyChanged,
    secrets,
    invalidateCache: () => cacheStore.invalidate(''),
    getAdminUserId: async (request) => {
      const sessionId = request.cookies[SESSION_COOKIE];
      return sessionId ? (await authService.getSession(sessionId))?.userId ?? null : null;
    },
    verifier,
    invoke: (request, userId, verify = false) => invokeAdminWithTrace(request, services, invokeOpts,
      { kind: 'admin', user_id: userId, ...(verify ? { verify: true as const } : {}) }),
    audit: (entry) => auditStore.append({
      client_id: entry.client_id,
      action: entry.action,
      target: entry.target,
      detail: entry.detail,
    }),
  });

  // Remote screen forwarding (design §4.4.5: screen only through the server).
  // Gates are the real admin session + step-up, not stand-ins.
  await registerScreenRoutes(app, {
    getAdminUserId: async (request) => {
      const sessionId = request.cookies[SESSION_COOKIE];
      if (sessionId === undefined) return null;
      const session = await authService.getSession(sessionId);
      return session?.userId ?? null;
    },
    hasStepUp: async (request) => {
      const sessionId = request.cookies[SESSION_COOKIE];
      if (sessionId === undefined) return false;
      return authService.hasStepUp(sessionId);
    },
    browserClient: {
      startLogin: (req) => {
        const { success_when, ...rest } = req;
        const connection = connectionMap.get(req.connection_id);
        return browserClient.startLogin({
          ...rest,
          success_when: success_when as unknown as import('./browser-client.js').LoginCondition[],
          ...(connection ? { egress_policy: egressPolicy(connection, connectorRegistry, 'interactive') } : {}),
        });
      },
      stopLogin: (connectionId) => browserClient.stopLogin(connectionId),
      loginStatus: (connectionId) => browserClient.loginStatus(connectionId),
      openScreencast: (streamToken) => browserClient.openScreencast(streamToken),
    },
    onLoginCompleted: (id, since) => verifier.loginCompleted(id, since),
    connectionMap,
    getLogin: (connectorId) => connectorRegistry.getLogin(connectorId),
    audit: (entry) => auditStore.append({
      client_id: entry.client_id,
      action: entry.action,
      target: entry.target,
      detail: entry.detail,
    }),
  });

  // Probe routes (design §4.4.3).
  await registerProbeRoutes(app, {
    scheduler: probeScheduler,
    requireAdmin: async (request) => {
      const sessionId = request.cookies[SESSION_COOKIE];
      if (sessionId === undefined) return false;
      const session = await authService.getSession(sessionId);
      return session !== null;
    },
  });

  // Admin web UI (built by apps/web). Served from the server so nginx only
  // needs a single upstream.
  const webRoot = process.env['WEB_ROOT'] ?? '';
  if (webRoot !== '' && existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: webRoot, prefix: '/' });
    // SPA fallback: unknown non-API GET/HEAD paths return index.html
    app.setNotFoundHandler(async (request, reply) => {
      const url = request.raw.url ?? '/';
      if ((request.method !== 'GET' && request.method !== 'HEAD') || isBackendPath(url)) {
        return reply.status(404).send({ error: 'Not Found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return { app, db, vault, domainService, domainApplication, services, invokeOpts, connectorRegistry, runtimeDriverRegistry, taskService, actionService, policyService, mcpHostService, agentTunnelService, verifier, pluginService, mcpController };
  } catch (error) {
    // Registration failures may happen after the private broker has started.
    // Drain route-owned sessions/listeners before releasing the DB owner.
    await leaseApp?.close().catch(() => undefined);
    try { await dbLease.release(); } finally { await db.close(); }
    throw error;
  }
}

const BACKEND_PREFIXES = ['/api', '/admin', '/mcp', '/auth', '/ws', '/health', '/internal', '/feeds'] as const;

/** Exact path-segment match so SPA routes like `/mcp-tools` are never intercepted as `/mcp`. */
export function isBackendPath(rawUrl: string): boolean {
  const pathname = (rawUrl.split(/[?#]/, 1)[0] ?? '/').replace(/\/{2,}/g, '/');
  return BACKEND_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

// ── Start only when this module is the entry point ─────────────────────────
// Tests import buildServer(); importing must not bind a port.

const entryArg = process.argv[1];
const isMain =
  entryArg !== undefined && import.meta.url === pathToFileURL(resolve(entryArg)).href;

if (isMain) {
  const { app } = await buildServer();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Release the DB lease before Docker restarts this process. A forced kill
    // still relies on lease expiry and cannot revive the previous owner.
    void app.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  try { await app.listen({ port: PORT, host: '0.0.0.0' }); }
  catch (error) { await app.close(); throw error; }
  console.log(`owngate-server listening on port ${PORT}`);
}
