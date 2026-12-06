import type { DbClient } from '@owngate/db';
import type {
  Capability,
  Connection,
  DriverInvokeContext,
  DriverInvokeResult,
  Effect,
  McpToolPinSnapshot,
  PinnedMcpTool,
  RiskTier,
  RuntimeDriver,
} from '@owngate/core';
import {
  callHttpMcpTool,
  computeUpstreamFingerprint,
  listHttpMcpTools,
  McpStdioRuntimeClient,
  validateMcpHttpUrl,
  type McpDiscoveredTool,
  type McpHttpConnectionConfig,
  type McpStdioListRequest,
} from '@owngate/runtime-mcp';
import type { ConnectorRegistry, DynamicCapabilityProvider } from '../registry.js';
import { privateHttpOrigins } from '../http-egress.js';

export class McpHostError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface McpToolPinDecision {
  tool_name: string;
  expected_digest: string;
  enabled: boolean;
  kind: 'query' | 'action';
  effect: Effect;
  risk_tier: RiskTier;
  sanitized_description?: string | undefined;
}

export interface McpConnectionToolState {
  connection_id: string;
  upstream_fingerprint: string | null;
  discovered: McpDiscoveredTool[];
  snapshot: McpToolPinSnapshot | null;
}

interface StoredMcpState {
  connection_id: string;
  upstream_fingerprint: string;
  pinned_at: string;
  approved_by: string;
  snapshot: McpToolPinSnapshot;
  discovered: McpDiscoveredTool[];
}

export interface McpHostServiceDeps {
  db: DbClient;
  connections: ReadonlyMap<string, Connection>;
  connectorRegistry: ConnectorRegistry;
  stdioClient?: McpStdioRuntimeClient | undefined;
  getPrivateOrigins?: () => ReadonlySet<string>;
  audit: (entry: { action: string; target?: string | undefined; client_id?: string | undefined; detail?: unknown }) => Promise<void> | void;
  notifyChanged?: () => Promise<void>;
}

const VALID_EFFECTS = new Set<Effect>(['read', 'write', 'destructive', 'external_send', 'financial']);

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

function asStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * Host service managing third-party MCP Server connections:
 * - Mode A: Remote Streamable HTTP / SSE MCP with @owngate/network-policy DNS pinning + Vault credential injection
 * - Mode B: Isolated Stdio MCP over HMAC-SHA256 RPC to @owngate/runtime-mcp worker (zero direct spawn in server)
 * - Tool Pinning (McpToolPinSnapshot) with default-deny unpinned tools & live definition_digest drift auto-freeze
 */
export class McpHostService {
  private readonly states = new Map<string, StoredMcpState>();
  private readonly stdioClient: McpStdioRuntimeClient;
  private readonly getPrivateOrigins: () => ReadonlySet<string>;

  constructor(private readonly deps: McpHostServiceDeps) {
    this.stdioClient = deps.stdioClient ?? new McpStdioRuntimeClient({
      ...(process.env['MCP_RUNTIME_URL'] ? { runtimeUrl: process.env['MCP_RUNTIME_URL'] } : {}),
      ...(process.env['MCP_RUNTIME_SECRET'] ? { secret: process.env['MCP_RUNTIME_SECRET'] } : {}),
    });
    this.getPrivateOrigins = deps.getPrivateOrigins ?? (() => privateHttpOrigins(process.env['HTTP_PRIVATE_ORIGINS']));
  }

  async init(): Promise<void> {
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_mcp_tool_snapshots (
      connection_id TEXT PRIMARY KEY,
      upstream_fingerprint TEXT NOT NULL,
      pinned_at TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      discovered TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    this.states.clear();
    const rows = await this.deps.db.rawQuery(
      'SELECT connection_id, upstream_fingerprint, pinned_at, approved_by, snapshot, discovered FROM og_mcp_tool_snapshots',
    ) as Array<{
      connection_id: string;
      upstream_fingerprint: string;
      pinned_at: string;
      approved_by: string;
      snapshot: string;
      discovered: string;
    }>;
    for (const row of rows) {
      try {
        this.states.set(row.connection_id, {
          connection_id: row.connection_id,
          upstream_fingerprint: row.upstream_fingerprint,
          pinned_at: row.pinned_at,
          approved_by: row.approved_by,
          snapshot: JSON.parse(row.snapshot) as McpToolPinSnapshot,
          discovered: JSON.parse(row.discovered) as McpDiscoveredTool[],
        });
      } catch {
        // Ignore corrupted legacy rows
      }
    }
  }

  async close(): Promise<void> {
    await this.stdioClient.close();
  }

  async cleanupConnection(connectionId: string): Promise<void> {
    this.states.delete(connectionId);
    await this.deps.db.rawRun('DELETE FROM og_mcp_tool_snapshots WHERE connection_id=?', [connectionId]).catch(() => undefined);
    await this.stdioClient.closeConnection(connectionId).catch(() => undefined);
  }

  private assertMcpConnection(connectionId: string): Connection {
    const conn = this.deps.connections.get(connectionId);
    if (!conn) throw new McpHostError('CONNECTION_NOT_FOUND', '连接不存在', 404);
    const manifest = this.deps.connectorRegistry.getManifest(conn.connector_id);
    if (!manifest || manifest.compiled.transport !== 'mcp') {
      throw new McpHostError('CAPABILITY_UNSUPPORTED', '该连接不是 MCP 运行时连接', 400);
    }
    return conn;
  }

  private resolveTransport(connection: Connection):
    | { mode: 'http'; config: McpHttpConnectionConfig }
    | { mode: 'stdio'; request: McpStdioListRequest } {
    const cfg = connection.config;
    const creds = this.deps.connectorRegistry.getCredentials(connection.id) ?? {};
    const mode = cfg['mode'] === 'stdio' || (typeof cfg['command'] === 'string' && !cfg['url'] && !cfg['base_url'] && !cfg['endpoint'])
      ? 'stdio'
      : 'http';

    const timeoutMs = typeof cfg['timeout_ms'] === 'number' && Number.isFinite(cfg['timeout_ms'])
      ? Math.min(60_000, Math.max(1000, cfg['timeout_ms']))
      : 20_000;

    if (mode === 'stdio') {
      const command = cfg['command'];
      if (typeof command !== 'string' || !command.trim()) {
        throw new McpHostError('INVALID_PARAMS', 'Stdio MCP 连接缺少 command 配置', 400);
      }
      const args = asStringArray(cfg['args']);
      const configEnv = asStringMap(cfg['env']);
      // Inject Vault credentials strictly into per-connection isolated stdio env; never expose DB/master key.
      const injectedEnv: Record<string, string> = { ...configEnv };
      for (const [k, v] of Object.entries(creds)) {
        if (!v) continue;
        if (k === 'env_json') {
          try {
            const parsed = JSON.parse(v) as Record<string, unknown>;
            for (const [ek, ev] of Object.entries(parsed)) {
              if (typeof ev === 'string') injectedEnv[ek] = ev;
            }
          } catch { /* ignore invalid json */ }
        } else {
          injectedEnv[k] = v;
        }
      }
      const sandbox = cfg['sandbox'] === 'bwrap' || cfg['sandbox'] === 'none' ? cfg['sandbox'] : 'auto';
      return {
        mode: 'stdio',
        request: {
          connection_id: connection.id,
          command: command.trim(),
          args,
          env: injectedEnv,
          ...(typeof cfg['cwd'] === 'string' && cfg['cwd'].trim() ? { cwd: cfg['cwd'].trim() } : {}),
          timeout_ms: timeoutMs,
          sandbox,
        },
      };
    }

    const rawUrl = cfg['url'] ?? cfg['base_url'] ?? cfg['endpoint'];
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new McpHostError('INVALID_PARAMS', '远程 HTTP MCP 连接缺少 url 配置', 400);
    }
    validateMcpHttpUrl(rawUrl.trim());
    const headers: Record<string, string> = { ...asStringMap(cfg['headers']) };
    // Server-Vault credential injection only — NEVER passthrough downstream client Bearer tokens!
    const bearer = creds['access_token'] ?? creds['bearer_token'];
    if (bearer) {
      headers['authorization'] = bearer.toLowerCase().startsWith('bearer ') ? bearer : `Bearer ${bearer}`;
    }
    if (creds['api_key']) {
      const headerName = typeof cfg['api_key_header'] === 'string' && cfg['api_key_header'].trim()
        ? cfg['api_key_header'].trim().toLowerCase()
        : 'x-api-key';
      headers[headerName] = creds['api_key'];
    }
    if (creds['custom_headers']) {
      try {
        const parsed = JSON.parse(creds['custom_headers']) as Record<string, unknown>;
        for (const [hk, hv] of Object.entries(parsed)) {
          if (typeof hv === 'string') headers[hk.toLowerCase()] = hv;
        }
      } catch { /* ignore invalid custom_headers json */ }
    }
    for (const [k, v] of Object.entries(creds)) {
      if (k.startsWith('header_') && v) {
        headers[k.slice('header_'.length).toLowerCase()] = v;
      }
    }

    return {
      mode: 'http',
      config: {
        mode: 'http',
        url: rawUrl.trim(),
        transport: cfg['transport'] === 'sse' ? 'sse' : 'streamable_http',
        headers,
        timeout_ms: timeoutMs,
      },
    };
  }

  private async fetchLiveTools(connection: Connection, signal?: AbortSignal): Promise<McpDiscoveredTool[]> {
    const resolved = this.resolveTransport(connection);
    if (resolved.mode === 'http') {
      return listHttpMcpTools(resolved.config, { privateOrigins: this.getPrivateOrigins() }, signal);
    }
    return this.stdioClient.listTools(resolved.request, signal);
  }

  private async persistState(state: StoredMcpState): Promise<void> {
    const now = new Date().toISOString();
    await this.deps.db.rawRun(
      `INSERT OR REPLACE INTO og_mcp_tool_snapshots
       (connection_id, upstream_fingerprint, pinned_at, approved_by, snapshot, discovered, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        state.connection_id,
        state.upstream_fingerprint,
        state.pinned_at,
        state.approved_by,
        JSON.stringify(state.snapshot),
        JSON.stringify(state.discovered),
        now,
      ],
    );
    this.states.set(state.connection_id, state);
  }

  private async syncConnectionStates(connection: Connection): Promise<void> {
    const state = this.states.get(connection.id);
    const nextStates = { ...connection.capability_states };
    if (state) {
      for (const tool of Object.values(state.snapshot.tools)) {
        if (tool.drifted) {
          nextStates[tool.tool_name] = {
            status: 'disabled',
            reason: `TOOL_DRIFT_DETECTED: 上游工具 "${tool.tool_name}" 定义已漂移，已自动冻结，需管理员重新审阅并二次验证锁定`,
            ...(tool.drift_detected_at ? { probed_at: tool.drift_detected_at } : {}),
          };
        } else if (tool.enabled) {
          nextStates[tool.tool_name] = { status: 'supported', probed_at: state.snapshot.pinned_at };
        } else {
          nextStates[tool.tool_name] = { status: 'disabled', reason: '该上游 MCP 工具尚未启用' };
        }
      }
    }
    const now = new Date(Math.max(Date.now(), (Date.parse(connection.updated_at) || 0) + 1)).toISOString();
    await this.deps.db.updateConnectionStates(connection.id, nextStates, now);
    connection.capability_states = nextStates;
    connection.updated_at = now;
  }

  private async checkAndFreezeDrift(
    connection: Connection,
    liveTools: readonly McpDiscoveredTool[],
  ): Promise<string[]> {
    const existing = this.states.get(connection.id);
    if (!existing) return [];
    const liveByName = new Map(liveTools.map((t) => [t.name, t]));
    const driftedNames: string[] = [];
    const now = new Date().toISOString();

    for (const [toolName, pinned] of Object.entries(existing.snapshot.tools)) {
      if (!pinned.enabled) continue;
      const live = liveByName.get(toolName);
      if (!live || live.definition_digest !== pinned.definition_digest) {
        pinned.enabled = false;
        pinned.drifted = true;
        pinned.drift_detected_at = now;
        pinned.drift_observed_digest = live?.definition_digest ?? 'REMOVED';
        driftedNames.push(toolName);
        await this.deps.audit({
          action: 'mcp.tool.drift_detected',
          target: connection.id,
          detail: {
            tool_name: toolName,
            expected_digest: pinned.definition_digest,
            observed_digest: pinned.drift_observed_digest,
          },
        });
      }
    }

    if (driftedNames.length > 0) {
      existing.discovered = [...liveTools];
      existing.upstream_fingerprint = computeUpstreamFingerprint(liveTools);
      await this.persistState(existing);
      await this.syncConnectionStates(connection);
      await this.deps.notifyChanged?.();
    }
    return driftedNames;
  }

  getState(connectionId: string): McpConnectionToolState {
    this.assertMcpConnection(connectionId);
    const stored = this.states.get(connectionId);
    return {
      connection_id: connectionId,
      upstream_fingerprint: stored?.upstream_fingerprint ?? null,
      discovered: stored ? structuredClone(stored.discovered) : [],
      snapshot: stored ? structuredClone(stored.snapshot) : null,
    };
  }

  /**
   * Discover upstream MCP tools.
   * NEVER trusts upstream `readOnlyHint`: newly discovered tools remain disabled (invisible) until Step-Up pinned.
   * Automatically detects & freezes any drifted pinned tool.
   */
  async discoverTools(
    connectionId: string,
    actorId: string,
    signal?: AbortSignal,
  ): Promise<McpConnectionToolState & { drifted_tools: string[] }> {
    const connection = this.assertMcpConnection(connectionId);
    let liveTools: McpDiscoveredTool[];
    try {
      liveTools = await this.fetchLiveTools(connection, signal);
    } catch (error) {
      throw new McpHostError('UPSTREAM_UNAVAILABLE', error instanceof Error ? error.message : '无法连接上游 MCP Server', 502);
    }
    const fingerprint = computeUpstreamFingerprint(liveTools);
    const driftedTools = await this.checkAndFreezeDrift(connection, liveTools);
    const existing = this.states.get(connectionId);
    const nextState: StoredMcpState = existing
      ? {
          ...existing,
          upstream_fingerprint: fingerprint,
          discovered: liveTools,
        }
      : {
          connection_id: connectionId,
          upstream_fingerprint: fingerprint,
          pinned_at: '',
          approved_by: '',
          snapshot: {
            connection_id: connectionId,
            upstream_fingerprint: fingerprint,
            pinned_at: '',
            approved_by: '',
            tools: {},
          },
          discovered: liveTools,
        };
    await this.persistState(nextState);
    await this.deps.audit({
      action: 'mcp.tools.discovered',
      target: connectionId,
      detail: { actor: actorId, tool_count: liveTools.length, upstream_fingerprint: fingerprint, drifted_tools: driftedTools },
    });
    return {
      connection_id: connectionId,
      upstream_fingerprint: fingerprint,
      discovered: structuredClone(liveTools),
      snapshot: structuredClone(nextState.snapshot),
      drifted_tools: driftedTools,
    };
  }

  /**
   * Step-Up admin approval of discovered upstream MCP tools -> produces cryptographic McpToolPinSnapshot.
   */
  async pinTools(
    connectionId: string,
    decisions: readonly McpToolPinDecision[],
    adminUserId: string,
  ): Promise<{ snapshot: McpToolPinSnapshot; capabilities: Capability[] }> {
    const connection = this.assertMcpConnection(connectionId);
    const stored = this.states.get(connectionId);
    if (!stored || stored.discovered.length === 0) {
      throw new McpHostError('INVALID_STATE', '请先执行上游工具发现，再进行审定锁定', 409);
    }
    const discoveredByName = new Map(stored.discovered.map((t) => [t.name, t]));
    const pinnedTools: Record<string, PinnedMcpTool> = { ...stored.snapshot.tools };

    for (const decision of decisions) {
      const upstream = discoveredByName.get(decision.tool_name);
      if (!upstream) {
        throw new McpHostError('INVALID_PARAMS', `未在已发现的上游工具中找到 "${decision.tool_name}"`, 400);
      }
      if (decision.expected_digest !== upstream.definition_digest) {
        throw new McpHostError('APPROVAL_CONTENT_CHANGED', `工具 "${decision.tool_name}" 的定义摘要已变更，请重新发现并审阅`, 409);
      }
      if (!VALID_EFFECTS.has(decision.effect)) {
        throw new McpHostError('INVALID_PARAMS', `无效的 effect: ${decision.effect}`, 400);
      }
      if (![0, 1, 2, 3].includes(decision.risk_tier)) {
        throw new McpHostError('INVALID_PARAMS', `无效的 risk_tier: ${decision.risk_tier}`, 400);
      }
      if (decision.kind === 'query' && decision.effect !== 'read') {
        throw new McpHostError('INVALID_PARAMS', `查询类工具 "${decision.tool_name}" 的 effect 必须为 read`, 400);
      }
      if (decision.kind === 'action' && decision.effect === 'read') {
        throw new McpHostError('INVALID_PARAMS', `动作类工具 "${decision.tool_name}" 的 effect 不可为 read`, 400);
      }
      const sanitizedDesc = decision.sanitized_description?.trim();
      pinnedTools[decision.tool_name] = {
        tool_name: decision.tool_name,
        definition_digest: upstream.definition_digest,
        enabled: decision.enabled,
        kind: decision.kind,
        effect: decision.effect,
        risk_tier: decision.risk_tier,
        ...(sanitizedDesc ? { sanitized_description: sanitizedDesc } : {}),
        drifted: false,
      };
    }

    const now = new Date().toISOString();
    const fingerprint = computeUpstreamFingerprint(stored.discovered);
    const snapshot: McpToolPinSnapshot = {
      connection_id: connectionId,
      upstream_fingerprint: fingerprint,
      pinned_at: now,
      approved_by: adminUserId,
      tools: pinnedTools,
    };
    const nextState: StoredMcpState = {
      connection_id: connectionId,
      upstream_fingerprint: fingerprint,
      pinned_at: now,
      approved_by: adminUserId,
      snapshot,
      discovered: stored.discovered,
    };
    await this.persistState(nextState);
    await this.syncConnectionStates(connection);
    await this.deps.audit({
      action: 'mcp.tools.pinned',
      target: connectionId,
      detail: {
        approved_by: adminUserId,
        upstream_fingerprint: fingerprint,
        enabled_tools: Object.values(pinnedTools).filter((t) => t.enabled).map((t) => ({
          name: t.tool_name,
          kind: t.kind,
          effect: t.effect,
          risk_tier: t.risk_tier,
          digest: t.definition_digest,
        })),
      },
    });
    await this.deps.notifyChanged?.();
    return {
      snapshot: structuredClone(snapshot),
      capabilities: this.listPinnedCapabilities(connection),
    };
  }

  getPinnedRiskTier(connectionId: string, capabilityId: string): RiskTier | undefined {
    const pinned = this.states.get(connectionId)?.snapshot.tools[capabilityId];
    return pinned?.risk_tier;
  }

  private toCapability(pinned: PinnedMcpTool, discovered?: McpDiscoveredTool): Capability {
    const isRead = pinned.kind === 'query' && pinned.effect === 'read';
    const description = pinned.sanitized_description ?? discovered?.description ?? pinned.tool_name;
    return {
      id: pinned.tool_name,
      kind: pinned.kind,
      title: discovered?.title || pinned.tool_name,
      description,
      effect: pinned.effect,
      approval: isRead ? 'never' : 'policy',
      input: discovered?.inputSchema ?? { type: 'object', additionalProperties: true },
      output: { 'x-sensitivity': 'content', 'x-untrusted': true },
      cache: null,
      long_running: false,
      cancel: 'none',
      idempotency: 'none',
      verify: null,
      transport: 'mcp',
      support: pinned.drifted
        ? { status: 'disabled', reason: 'TOOL_DRIFT_DETECTED' }
        : pinned.enabled
          ? { status: 'supported' }
          : { status: 'disabled', reason: '未启用' },
    };
  }

  /** Expose ONLY pinned, enabled, non-drifted tools as visible OwnGate Capabilities. */
  listPinnedCapabilities(connection: Connection): Capability[] {
    const state = this.states.get(connection.id);
    if (!state) return [];
    const discoveredByName = new Map(state.discovered.map((t) => [t.name, t]));
    const out: Capability[] = [];
    for (const pinned of Object.values(state.snapshot.tools)) {
      if (!pinned.enabled || pinned.drifted) continue;
      out.push(this.toCapability(pinned, discoveredByName.get(pinned.tool_name)));
    }
    return out;
  }

  getPinnedCapability(connection: Connection, capabilityId: string): Capability | undefined {
    const state = this.states.get(connection.id);
    if (!state) return undefined;
    const pinned = state.snapshot.tools[capabilityId];
    if (!pinned) return undefined;
    // Return drifted/disabled pinned tool as disabled capability so invocation reports exact TOOL_DRIFT_DETECTED / CAPABILITY_DISABLED
    const discovered = state.discovered.find((t) => t.name === capabilityId);
    if (!pinned.enabled && !pinned.drifted) return undefined;
    return this.toCapability(pinned, discovered);
  }

  /** DynamicCapabilityProvider registered on ConnectorRegistry for transport='mcp'. */
  createDynamicCapabilityProvider(): DynamicCapabilityProvider {
    return {
      listCapabilities: (connection) => this.listPinnedCapabilities(connection),
      getCapability: (connection, capabilityId) => this.getPinnedCapability(connection, capabilityId),
      permitsCapability: (connection, capabilityId) => {
        const pinned = this.states.get(connection.id)?.snapshot.tools[capabilityId];
        return Boolean(pinned && pinned.enabled && !pinned.drifted);
      },
      getExecutionBinding: (connection, capabilityId) => {
        const pinned = this.states.get(connection.id)?.snapshot.tools[capabilityId];
        if (!pinned) return undefined;
        return { kind: 'driver', runtime: 'mcp' };
      },
    };
  }

  /** RuntimeDriver implementation registered as 'mcp' in DefaultRuntimeDriverRegistry. */
  createDriver(): RuntimeDriver {
    return {
      id: 'mcp',
      supportsStreaming: false,
      supportsPresence: false,
      validateEndpoint: (config) => {
        if (config['mode'] === 'stdio' || (typeof config['command'] === 'string' && !config['url'])) {
          if (typeof config['command'] !== 'string' || !config['command'].trim()) {
            return { ok: false, reason: 'Stdio MCP requires command' };
          }
          return { ok: true, endpoint: { scheme: 'stdio', address: config['command'].trim() } };
        }
        const raw = config['url'] ?? config['base_url'] ?? config['endpoint'];
        if (typeof raw !== 'string' || !raw.trim()) {
          return { ok: false, reason: 'Remote HTTP MCP requires url' };
        }
        try {
          const url = validateMcpHttpUrl(raw.trim());
          return { ok: true, endpoint: { scheme: url.protocol.slice(0, -1), address: url.href } };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : 'Invalid MCP URL' };
        }
      },
      status: async () => {
        const stdioStatus = await this.stdioClient.status().catch(() => ({ ok: false }));
        return { available: true, ...(stdioStatus.ok ? {} : { reason: 'HTTP MCP ready; Stdio worker starting on demand' }) };
      },
      invoke: (ctx) => this.invokeDriver(ctx),
    };
  }

  private async invokeDriver(ctx: DriverInvokeContext): Promise<DriverInvokeResult> {
    const connection = this.deps.connections.get(ctx.connection_id);
    if (!connection) {
      return { status: 'error', error: { code: 'CONNECTION_NOT_FOUND', message: 'Connection not found', retryable: false } };
    }
    const stored = this.states.get(connection.id);
    const pinned = stored?.snapshot.tools[ctx.capability_id];
    if (!pinned) {
      return { status: 'error', error: { code: 'CAPABILITY_DISABLED', message: '未锁定的上游 MCP 工具禁止调用', retryable: false } };
    }
    if (pinned.drifted) {
      return { status: 'error', error: { code: 'TOOL_DRIFT_DETECTED', message: '上游 MCP 工具定义已漂移并冻结，需管理员重新审定', retryable: false } };
    }
    if (!pinned.enabled) {
      return { status: 'error', error: { code: 'CAPABILITY_DISABLED', message: '该上游 MCP 工具未启用', retryable: false } };
    }

    // Pre-call live definition_digest verification (Rug Pull / Tool Poisoning defense)
    let liveTools: McpDiscoveredTool[];
    try {
      liveTools = await this.fetchLiveTools(connection, ctx.signal);
    } catch (error) {
      return {
        status: 'error',
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: error instanceof Error ? error.message : '无法连接上游 MCP Server',
          retryable: true,
        },
      };
    }

    const driftedTools = await this.checkAndFreezeDrift(connection, liveTools);
    if (driftedTools.includes(pinned.tool_name) || pinned.drifted || !pinned.enabled) {
      return {
        status: 'error',
        error: {
          code: 'TOOL_DRIFT_DETECTED',
          message: `检测到上游 MCP 工具 "${pinned.tool_name}" 定义漂移，已自动冻结并阻断调用`,
          retryable: false,
        },
      };
    }

    const args = (ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input))
      ? ctx.input as Record<string, unknown>
      : {};

    try {
      const resolved = this.resolveTransport(connection);
      const callResult = resolved.mode === 'http'
        ? await callHttpMcpTool(resolved.config, pinned.tool_name, args, { privateOrigins: this.getPrivateOrigins() }, ctx.signal)
        : await this.stdioClient.callTool({ ...resolved.request, tool_name: pinned.tool_name, arguments: args }, ctx.signal);

      if (callResult.isError) {
        return {
          status: 'error',
          error: {
            code: 'UPSTREAM_ERROR',
            message: typeof callResult.content === 'string' ? callResult.content : JSON.stringify(callResult.content ?? 'Upstream MCP tool error'),
            retryable: false,
          },
        };
      }

      const data = normalizeMcpOutput(callResult);
      return {
        status: 'ok',
        data,
        data_time: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: 'error',
        error: {
          code: 'UPSTREAM_ERROR',
          message: error instanceof Error ? error.message : '上游 MCP 工具调用失败',
          retryable: false,
        },
      };
    }
  }
}

function normalizeMcpOutput(result: { content: unknown; structuredContent?: Record<string, unknown> | undefined }): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    const texts = result.content
      .filter((item): item is { type: string; text: string } =>
        Boolean(item && typeof item === 'object' && (item as { type?: string }).type === 'text' && typeof (item as { text?: string }).text === 'string'))
      .map((item) => item.text);
    if (texts.length === 1) {
      try {
        return JSON.parse(texts[0]!);
      } catch {
        return { text: texts[0]! };
      }
    }
    if (texts.length > 1) {
      return { text: texts.join('\n'), content: result.content };
    }
    return { content: result.content };
  }
  return result.content ?? {};
}
