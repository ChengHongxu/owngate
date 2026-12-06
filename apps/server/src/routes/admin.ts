// Admin backend routes — connection/client/grant management.
// Authentication is not done here: main.ts installs createAdminGate()
// (auth/guard.ts) on the root instance, which requires an admin session for
// every /admin/* route and step-up for the ones in STEP_UP_ROUTES (§8.4).
// The in-memory maps are the read path for invoke(); the DB is written first
// and main.ts reloads the maps from it at startup.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Ajv } from 'ajv';
import type { ValidateFunction } from 'ajv';
import type { DbClient } from '@owngate/db';
import type { Vault, SecretRedactor } from '@owngate/vault';
import { vaultContext } from '@owngate/vault';
import { schemaForValidation } from '@owngate/core';
import type { Capability, Connection, Client, ConnectionAdmission, Grant, InvokeRequest, ResultEnvelope, SupportState } from '@owngate/core';
import { randomBytes, createHash } from 'node:crypto';
import { resolveHttpBase, type CompiledConnector } from '@owngate/connector-runtime';
import type { ConnectorRegistry } from '../registry.js';
import type { BrowserClient, CookieItem } from '../browser-client.js';
import { egressPolicy } from '../egress-policy.js';
import type { ConnectionVerifier } from '../verification.js';
import { connectionView, effectiveCapabilityState } from '../connection-status.js';
import type { ConnectionCleanupSummary } from '../domains/store.js';

function normalizeConfig(input: Record<string, unknown>, schema?: Record<string, unknown>): Record<string, unknown> {
  if (!schema) return { ...input };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) if (!(key in schema)) throw new Error(`Unknown configuration field: ${key}`);
  for (const [key, raw] of Object.entries(schema)) {
    const field = raw as { type?: string; default?: unknown; required?: boolean | string[]; 'x-form-required'?: boolean; format?: string; minimum?: number; maximum?: number; minLength?: number; maxLength?: number; enum?: unknown[] };
    const required = field['x-form-required'] ?? (field.required === true);
    let value = input[key] ?? field.default;
    if (value === undefined || value === '') {
      if (required) throw new Error(`Missing configuration field: ${key}`);
      continue;
    }
    if (field.type === 'number' || field.type === 'integer') {
      if (typeof value === 'string') value = Number(value);
      if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'integer' && !Number.isInteger(value))) throw new Error(`${key} must be a ${field.type}`);
      if (field.minimum !== undefined && value < field.minimum) throw new Error(`${key} must be at least ${field.minimum}`);
      if (field.maximum !== undefined && value > field.maximum) throw new Error(`${key} must be at most ${field.maximum}`);
    } else if (field.type === 'string') {
      if (typeof value !== 'string') throw new Error(`${key} must be a string`);
      const normalized = value.trim();
      value = normalized;
      if (!normalized) {
        if (required) throw new Error(`Missing configuration field: ${key}`);
        continue;
      }
    } else if ((field.type === 'array' && !Array.isArray(value)) || (field.type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value)))) throw new Error(`${key} must be a ${field.type}`);
    else if (field.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
    if (field.format === 'uri') {
      let parsed: URL;
      try { parsed = new URL(String(value)); } catch { throw new Error(`${key} must be a valid URL`); }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error(`${key} must be an HTTP URL without credentials`);
      value = parsed.href.replace(/\/$/, '');
    }
    if (field.type === 'string' && typeof value === 'string') {
      const length = [...value].length;
      if (field.minLength !== undefined && length < field.minLength) throw new Error(`${key} must contain at least ${field.minLength} characters`);
      if (field.maxLength !== undefined && length > field.maxLength) throw new Error(`${key} must contain at most ${field.maxLength} characters`);
    }
    if (field.enum && !field.enum.includes(value)) throw new Error(`${key} is not an allowed value`);
    out[key] = value;
  }
  return out;
}

const configValidators = new WeakMap<NonNullable<CompiledConnector['configSchema']>, { validator: Ajv; validate: ValidateFunction }>();

function normalizeConnectionConfig(input: Record<string, unknown>, connector?: CompiledConnector): Record<string, unknown> {
  if (!connector?.configSchema) return normalizeConfig(input, connector?.config);
  const hostFields = new Set(connector.configHostFields ?? []);
  const fields = connector.config ?? {};
  const hostSchema = Object.fromEntries(Object.entries(fields).filter(([key]) => hostFields.has(key)));
  const hostInput = Object.fromEntries(Object.entries(input).filter(([key]) => hostFields.has(key)));
  const declarationInput = Object.fromEntries(Object.entries(input).filter(([key]) => !hostFields.has(key)));
  const normalized = { ...declarationInput };
  for (const [key, raw] of Object.entries(fields)) {
    if (hostFields.has(key) || typeof raw !== 'object' || raw === null) continue;
    const field = raw as { type?: string; default?: unknown };
    if (!Object.hasOwn(normalized, key) && field.default !== undefined) normalized[key] = structuredClone(field.default);
    const value = normalized[key];
    if ((field.type === 'number' || field.type === 'integer') && typeof value === 'string' && value.trim() !== '') {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(`${key} must be a finite ${field.type}`);
      normalized[key] = number;
    }
  }
  let compiled = configValidators.get(connector.configSchema);
  if (!compiled) {
    const validator = new Ajv({ strict: false, validateFormats: false });
    compiled = { validator, validate: validator.compile(schemaForValidation(connector.configSchema)) };
    configValidators.set(connector.configSchema, compiled);
  }
  if (!compiled.validate(normalized))
    throw new Error('Invalid connector configuration: ' + compiled.validator.errorsText(compiled.validate.errors));
  return { ...normalized, ...normalizeConfig(hostInput, hostSchema) };
}

interface AdminDeps {
  db: DbClient;
  admission?: ConnectionAdmission;
  vault: Vault;
  connectionMap: Map<string, Connection>;
  clientMap: Map<string, Client>;
  grantMap: Map<string, Grant[]>;
  connectorRegistry: ConnectorRegistry;
  browserClient: BrowserClient;
  secrets: SecretRedactor;
  invalidateCache: () => void | Promise<void>;
  getAdminUserId: (request: FastifyRequest) => Promise<string | null>;
  invoke: (request: InvokeRequest, userId: string, verify?: boolean) => Promise<ResultEnvelope>;
  verifier: ConnectionVerifier;
  audit: (entry: { action: string; target?: string; detail?: unknown; client_id?: string }) => void;
  cancelConnection?: (id: string) => Promise<unknown>;
  cleanupConnectionResources?: (id: string) => Promise<ConnectionCleanupSummary>;
  grantScopes?: (connectorId: string) => string[];
  isRuntimeConnector?: (id: string) => boolean;
  notifyChanged?: (clientId?: string) => Promise<void>;
}

export async function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps) {
  const { connectionMap, clientMap, grantMap, connectorRegistry } = deps;
  const admitted = async <T>(id: string, reply: FastifyReply, operation: () => Promise<T>) => {
    const release = deps.admission?.enter(id);
    if (deps.admission && !release) return reply.status(409).send({ code: 'CONNECTION_MAINTENANCE', error: '连接正在维护' });
    try { return await operation(); }
    finally { release?.(); }
  };

  const persistStates = async (connection: Connection, states: Record<string, SupportState>) => {
    const now = new Date(Math.max(Date.now(), (Date.parse(connection.updated_at) || 0) + 1)).toISOString();
    await deps.db.updateConnectionStates(connection.id, states, now);
    connection.capability_states = states;
    connection.updated_at = now;
    await deps.notifyChanged?.();
  };
  const verifyConnection = (connection: Connection, userId: string, selected?: { capability_id: string; input?: unknown }, client_id?: string) => deps.verifier.verify(connection.id, userId, selected, client_id === undefined ? undefined : { client_id });

  // ── Connections ────────────────────────────────────────────────────────

  app.get('/admin/connections', async () => {
    return { connections: Array.from(connectionMap.values(), connection => connectionView(connection, connectorRegistry)) };
  });

  // ── List connectors ────────────────────────────────────────────────────
  app.get('/admin/connectors', async () => {
    const connectors: Array<{
      id: string;
      title: string;
      transport: string;
      has_auth: boolean;
      has_login: boolean;
      config?: Record<string, unknown>;
      auth?: CompiledConnector['auth'];
      authFlow?: CompiledConnector['authFlow'];
      presenceMode?: CompiledConnector['presenceMode'];
      authDeclaration?: CompiledConnector['authDeclaration'];
      resources?: CompiledConnector['resources'];
      configSchema?: CompiledConnector['configSchema'];
      extensions?: CompiledConnector['extensions'];
    }> = [];
    for (const entry of connectorRegistry.listManifests()) {
      connectors.push({
        id: entry.compiled.id,
        title: entry.compiled.title,
        transport: entry.compiled.transport,
        has_auth: entry.compiled.auth !== undefined,
        has_login: entry.compiled.login !== undefined,
        ...(entry.compiled.config !== undefined ? { config: entry.compiled.config } : {}),
        ...(entry.compiled.auth !== undefined ? { auth: entry.compiled.auth } : {}),
        ...(entry.compiled.authFlow !== undefined ? { authFlow: entry.compiled.authFlow } : {}),
        ...(entry.compiled.presenceMode !== undefined ? { presenceMode: entry.compiled.presenceMode } : {}),
        ...(entry.compiled.authDeclaration !== undefined ? { authDeclaration: entry.compiled.authDeclaration } : {}),
        ...(entry.compiled.resources !== undefined ? { resources: entry.compiled.resources } : {}),
        ...(entry.compiled.configSchema !== undefined ? { configSchema: entry.compiled.configSchema } : {}),
        ...(entry.compiled.extensions !== undefined ? { extensions: entry.compiled.extensions } : {}),
      });
    }
    return { connectors };
  });

  app.post<{
    Body: { connector_id: string; label: string; config: Record<string, unknown>; scope?: 'personal' | 'organization'; confirm_organization?: boolean; tags?: string[] };
  }>('/admin/connections', {
    schema: {
      body: {
        type: 'object',
        required: ['connector_id', 'label', 'config'],
        additionalProperties: false,
        properties: {
          connector_id: { type: 'string' },
          label: { type: 'string', minLength: 1, maxLength: 100 },
          config: { type: 'object' },
          scope: { type: 'string', enum: ['personal', 'organization'] },
          confirm_organization: { type: 'boolean' },
          tags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } },
        },
      },
    },
  }, async (request, reply) => {
    const id = randomBytes(8).toString('hex');
    const now = new Date().toISOString();

    // Check if connector exists and requires auth
    const manifest = connectorRegistry.getManifest(request.body.connector_id);
    if (!manifest) {
      return reply.status(400).send({ error: 'Unknown connector', code: 'UNKNOWN_CONNECTOR' });
    }
    if (request.body.scope === 'organization' && request.body.confirm_organization !== true) return reply.status(400).send({ code: 'ORGANIZATION_CONFIRMATION_REQUIRED', error: '请确认有权接入此组织账户' });
    let config: Record<string, unknown>;
    try { config = normalizeConnectionConfig(request.body.config, manifest.compiled); }
    catch (error) { return reply.status(400).send({ code: 'INVALID_PARAMS', error: (error as Error).message }); }

    // Ensure connector row exists (foreign key requires it)
    if ((await deps.db.rawQuery('SELECT id FROM connectors WHERE id=?', [request.body.connector_id])).length === 0) await deps.db.upsertConnector({
      id: request.body.connector_id, version: manifest.compiled.version, title: manifest.compiled.title, transport: manifest.compiled.transport, manifest: {},
    });

    // No network evidence exists yet. Authentication and adapter failures are
    // recorded only after an actual query or authentication check.
    const capability_states: Record<string, SupportState> = {};
    const conn: Connection = {
      id,
      connector_id: request.body.connector_id,
      label: request.body.label,
      config,
      capability_states,
      created_at: now,
      updated_at: now,
      paused: false,
      scope: request.body.scope ?? 'personal',
      tags: [...new Set(request.body.tags ?? [])],
    };
    for (const cap of connectorRegistry.listCapabilities(conn.connector_id, conn)) {
      capability_states[cap.id] = cap.support.status === 'disabled' ? { status: 'disabled' }
        : cap.support.status === 'unsupported' ? { ...cap.support } : { status: 'unverified' };
    }
    await deps.db.createConnection({ id, connector_id: conn.connector_id, label: conn.label, config: conn.config, capability_states, scope: conn.scope!, tags: conn.tags! });
    await deps.db.updateConnectionStates(id, capability_states, now);
    connectionMap.set(id, conn);
    await deps.audit({ action: 'connection.created', target: id, detail: { connector_id: conn.connector_id, scope: conn.scope, tags: conn.tags } });
    await deps.notifyChanged?.();
    return reply.status(201).send(connectionView(conn, connectorRegistry));
  });

  app.delete<{ Params: { id: string } }>('/admin/connections/:id', { config: { stepUp: true } }, async (request, reply) => {
    return admitted(request.params.id, reply, async () => {
    const { id } = request.params;
    const conn = connectionMap.get(id);
    if (!conn) return reply.status(404).send({ error: 'Not found' });
    await deps.cancelConnection?.(id);
    // Grants and credentials cascade in the DB; mirror that in memory so the
    // connection does not come back at the next restart.
    await deps.db.deleteConnection(id);
    connectionMap.delete(id);
    const resourceCleanup = await deps.cleanupConnectionResources?.(id);

    let browserProfile:
      | { status: 'deleted'; removed: boolean }
      | { status: 'skipped'; reason: string }
      | { status: 'failed'; error: string };
    if (deps.browserClient.deleteProfile) {
      try {
        const res = await deps.browserClient.deleteProfile(id);
        browserProfile = { status: 'deleted', removed: res.removed ?? true };
      } catch (error) {
        await deps.browserClient.closeSession(id).catch(() => undefined);
        const message = deps.secrets.redact(error instanceof Error ? error.message : String(error));
        request.log.warn(
          { connection_id: id, connector_id: conn.connector_id, err: message },
          'Failed to clean up browser profile for deleted connection',
        );
        browserProfile = { status: 'failed', error: message };
      }
    } else {
      try {
        await deps.browserClient.closeSession(id);
        browserProfile = { status: 'skipped', reason: 'delete_profile_unsupported' };
      } catch (error) {
        const message = deps.secrets.redact(error instanceof Error ? error.message : String(error));
        request.log.warn(
          { connection_id: id, connector_id: conn.connector_id, err: message },
          'Failed to close browser session for deleted connection',
        );
        browserProfile = { status: 'failed', error: message };
      }
    }

    connectorRegistry.clearCredentials(id);
    deps.secrets.unregister(id);
    await deps.invalidateCache();
    for (const [clientId, grants] of grantMap) {
      const kept = grants.filter((g) => g.connection_id !== id);
      if (kept.length !== grants.length) grantMap.set(clientId, kept);
    }
    const cleanup = {
      ...(resourceCleanup ? { resources: resourceCleanup } : {}),
      browser_profile: browserProfile,
    };
    await deps.audit({
      action: 'connection.deleted',
      target: id,
      detail: {
        connector_id: conn.connector_id,
        ...cleanup,
      },
    });
    await deps.notifyChanged?.();
    return reply.send({ ok: true, cleanup });
    });
  });

  app.patch<{ Params: { id: string }; Body: { config: Record<string, unknown>; label?: string } }>('/admin/connections/:id', {
    schema: { body: { type: 'object', required: ['config'], additionalProperties: false,
      properties: { config: { type: 'object' }, label: { type: 'string', minLength: 1 } } } },
  }, async (request, reply) => admitted(request.params.id, reply, async () => {
    const conn = connectionMap.get(request.params.id);
    if (!conn) return reply.status(404).send({ code: 'CONNECTION_NOT_FOUND' });
    const manifest = connectorRegistry.getManifest(conn.connector_id);
    let config: Record<string, unknown>;
    try { config = normalizeConnectionConfig(request.body.config, manifest?.compiled); }
    catch (error) { return reply.status(400).send({ code: 'INVALID_PARAMS', error: (error as Error).message }); }
    // Bind credentials to the declared base, including tenant-specific paths.
    let destinationChanged = false;
    if (manifest?.compiled.http) {
      try { destinationChanged = resolveHttpBase(manifest.compiled.http.base, config).href !== resolveHttpBase(manifest.compiled.http.base, conn.config).href; }
      catch { destinationChanged = true; }
    }
    if (destinationChanged || config['base_url'] !== conn.config['base_url'] || config['endpoint'] !== conn.config['endpoint'] || JSON.stringify(config['allowed_endpoints']) !== JSON.stringify(conn.config['allowed_endpoints'])) {
      await deps.db.deleteCredentials(conn.id);
      connectorRegistry.clearCredentials(conn.id);
      deps.secrets.unregister(conn.id);
    }
    await deps.db.updateConnectionConfig(conn.id, config, request.body.label);
    conn.config = config;
    if (request.body.label !== undefined) conn.label = request.body.label;
    const states = Object.fromEntries(connectorRegistry.listCapabilities(conn.connector_id, conn).map((cap) => [cap.id,
      cap.support.status === 'disabled' || conn.capability_states[cap.id]?.status === 'disabled' ? { status: 'disabled' as const }
        : cap.support.status === 'unsupported' || conn.capability_states[cap.id]?.status === 'unsupported' ? { status: 'unsupported' as const } : { status: 'unverified' as const }]));
    await persistStates(conn, states);
    await deps.invalidateCache();
    return connectionView(conn, connectorRegistry);
  }));

  app.post<{ Params: { id: string }; Querystring: { client_id?: string }; Body?: { capability_id: string; input?: unknown } }>('/admin/connections/:id/verify', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { client_id: { type: 'string', minLength: 1, pattern: '\\S' } } } },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    const conn = connectionMap.get(request.params.id);
    if (!conn) return reply.status(404).send({ code: 'CONNECTION_NOT_FOUND' });
    const selected = request.body;
    const capability = selected && typeof selected.capability_id === 'string' ? connectorRegistry.getCapability(conn.connector_id, selected.capability_id, conn) : undefined;
    if (selected && (!capability || capability.kind !== 'query' || capability.effect !== 'read')) return reply.status(400).send({ code: 'INVALID_PARAMS', error: '请选择当前连接可用的只读查询能力' });
    return verifyConnection(conn, userId, selected, request.query.client_id);
  });

  // ── Connection credentials ─────────────────────────────────────────────
  app.get<{ Params: { id: string } }>('/admin/connections/:id/credentials', async (request, reply) => {
    const { id } = request.params;
    const conn = connectionMap.get(id);
    if (!conn) return reply.status(404).send({ error: 'Connection not found' });

    const rows = await deps.db.listCredentials(id);
    const fields = rows.map((r) => ({ key: r.key, updated_at: r.updated_at }));
    return { fields };
  });

  app.put<{
    Params: { id: string };
    Body: { credentials: Record<string, string> };
  }>('/admin/connections/:id/credentials', {
    schema: {
      body: {
        type: 'object',
        required: ['credentials'],
        properties: {
          credentials: { type: 'object' },
        },
      },
    },
  }, async (request, reply) => admitted(request.params.id, reply, async () => {
    const { id } = request.params;
    const conn = connectionMap.get(id);
    if (!conn) return reply.status(404).send({ error: 'Connection not found' });

    const manifest = connectorRegistry.getManifest(conn.connector_id);
    if (!manifest?.compiled.auth) {
      return reply.status(400).send({ error: 'Connector does not require credentials' });
    }

    const merged = { ...(connectorRegistry.getCredentials(id) ?? {}), ...request.body.credentials };
    for (const [key, value] of Object.entries(request.body.credentials)) {
      if (!(key in (manifest.compiled.auth.fields ?? {})) || typeof value !== 'string' || !value.trim()) {
        return reply.status(400).send({ code: 'INVALID_PARAMS', error: `Invalid credential field: ${key}` });
      }
    }
    for (const [key, field] of Object.entries(manifest.compiled.auth.fields ?? {})) {
      if ((field as { required?: boolean }).required !== false && !merged[key]?.trim()) {
        return reply.status(400).send({ code: 'INVALID_PARAMS', error: `Missing credential: ${key}` });
      }
    }
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    const pending = { ...conn.capability_states };
    for (const cap of connectorRegistry.listCapabilities(conn.connector_id, conn)) {
      if (cap.kind === 'query' && !['disabled', 'unsupported'].includes((pending[cap.id] ?? cap.support).status)) pending[cap.id] = { status: 'unverified' };
    }
    await persistStates(conn, pending);
    await deps.invalidateCache();

    // Validate every field before writing any encrypted values.
    for (const [key, value] of Object.entries(request.body.credentials)) {
      if (typeof value !== 'string') {
        return reply.status(400).send({ error: `Credential "${key}" must be a string` });
      }
      const encrypted = deps.vault.encrypt(value, vaultContext.credential(id, key));
      await deps.db.upsertCredential({
        connection_id: id,
        key,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        auth_tag: encrypted.auth_tag,
      });
    }

    // Load into registry
    const existing = connectorRegistry.getCredentials(id) ?? {};
    for (const [key, value] of Object.entries(request.body.credentials)) {
      existing[key] = value;
    }
    connectorRegistry.setCredentials(id, existing);
    deps.secrets.register(id, Object.entries(existing)
      .filter(([key]) => (manifest.compiled.auth?.fields?.[key] as { secret?: boolean } | undefined)?.secret !== false)
      .map(([, value]) => value));

    if (deps.isRuntimeConnector?.(conn.connector_id)) return reply.send({ ok: true, verified: false, capability_states: conn.capability_states });
    return reply.send({ ok: true, ...(await verifyConnection(conn, userId)) });
  }));

  // ── Clients ────────────────────────────────────────────────────────────

  app.get('/admin/clients', async () => ({ clients: [...clientMap.values()].map(({ id, label, revoked, created_at, expires_at }) => ({ id, label, revoked, created_at, expires_at: expires_at ?? null })) }));
  app.get('/admin/grants', async () => ({ grants: [...grantMap.values()].flat() }));

  app.post<{
    Body: { label: string; expires_at?: string | null };
  }>('/admin/clients', {
    schema: {
      body: {
        type: 'object',
        required: ['label'],
        additionalProperties: false,
        properties: {
          label: { type: 'string', minLength: 1, maxLength: 100 },
          expires_at: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
  }, async (request, reply) => {
    const requestedExpiry = request.body.expires_at;
    if (requestedExpiry && !(Date.parse(requestedExpiry) > Date.now())) return reply.status(400).send({ code: 'INVALID_PARAMS', error: '有效期应为未来的日期时间' });
    const id = randomBytes(8).toString('hex');
    const token = randomBytes(32).toString('hex');
    const token_hash = createHash('sha256').update(token).digest('hex');
    const now = new Date().toISOString();
    const client: Client & { token_hash: string } = {
      id,
      label: request.body.label,
      token_hash,
      revoked: false,
      created_at: now,
      expires_at: requestedExpiry ? new Date(requestedExpiry).toISOString() : null,
    };
    await deps.db.createClient({ id, label: client.label, token_hash, expires_at: client.expires_at ?? null });
    clientMap.set(id, client);
    await deps.audit({ action: 'client.created', target: id, detail: { expires_at: client.expires_at } });
    return reply.status(201).send({ id, label: client.label, revoked: client.revoked, created_at: now, expires_at: client.expires_at, token }); // token shown once
  });

  app.post<{ Params: { id: string }; Body: {stop_subscription_sync?: boolean} }>('/admin/clients/:id/revoke', async (request, reply) => {
    const client = clientMap.get(request.params.id);
    if (!client) return reply.status(404).send({ error: 'Not found' });
    if (request.body && (typeof request.body !== 'object' || Object.keys(request.body).some(k=>k!=='stop_subscription_sync') || (request.body.stop_subscription_sync !== undefined && typeof request.body.stop_subscription_sync !== 'boolean'))) return reply.code(400).send({error:'Invalid revocation options'});
    await deps.db.rawTransaction([
      {sql:'UPDATE clients SET revoked=1 WHERE id=?',params:[client.id],expectChanges:1},
      {sql:'UPDATE og_feed_tokens SET revoked=1 WHERE owner=?',params:[client.id]},
      ...(request.body?.stop_subscription_sync ? [{sql:'UPDATE og_subscription_delegations SET enabled=0 WHERE created_by=?',params:[client.id]}] : []),
    ]);
    client.revoked = true;
    await deps.invalidateCache();
    await deps.audit({ action: 'client.revoked', target: client.id });
    await deps.notifyChanged?.(client.id);
    return reply.send({ ok: true });
  });

  // ── Grants ─────────────────────────────────────────────────────────────

  app.post<{
    Body: { client_id: string; connection_id: string; capabilities: string[]; visibility?: Grant['visibility'] };
  }>('/admin/grants', {
    schema: {
      body: {
        type: 'object',
        required: ['client_id', 'connection_id', 'capabilities'],
        additionalProperties: false,
        properties: {
          client_id: { type: 'string' },
          connection_id: { type: 'string' },
          capabilities: { type: 'array', maxItems: 100, uniqueItems: true, items: { type: 'string' } },
          visibility: { type: 'object', additionalProperties: false, properties: { pii: { type: 'boolean' }, financial: { type: 'boolean' }, content: { type: 'boolean' } } },
        },
      },
    },
  }, async (request, reply) => {
    const { client_id, connection_id, capabilities, visibility } = request.body;
    const client = clientMap.get(client_id);
    if (!client) return reply.status(404).send({ error: 'Client not found' });
    if (client.revoked) return reply.status(409).send({ code: 'CLIENT_REVOKED', error: 'Revoked clients cannot receive grants' });
    const connection = connectionMap.get(connection_id);
    if (!connection) return reply.status(404).send({ error: 'Connection not found' });
    const allowed = connectorRegistry.listCapabilities(connection.connector_id, connection);
    if (capabilities.some((id) => id !== '*' && !deps.grantScopes?.(connection.connector_id).includes(id) && !allowed.some((cap) => cap.id === id || (cap.kind === 'action' && id === `propose:${cap.id}`)))) return reply.status(400).send({ code: 'INVALID_PARAMS', error: '包含当前连接不存在或不可授权的能力' });
    const grant: Grant = { client_id, connection_id, capabilities, ...(visibility !== undefined ? { visibility } : {}) };
    await deps.db.upsertGrant({ client_id, connection_id, capabilities, ...(visibility !== undefined ? { visibility } : {}) });
    const existing = grantMap.get(client_id) ?? [];
    const idx = existing.findIndex(g => g.connection_id === connection_id);
    if (idx >= 0) existing[idx] = grant; else existing.push(grant);
    grantMap.set(client_id, existing);
    await deps.audit({ action: 'grant.updated', target: connection_id, client_id, detail: { capabilities, visibility: visibility ?? 'default' } });
    await deps.notifyChanged?.(client_id);
    return reply.status(201).send(grant);
  });

  // ── Capabilities ─────────────────────────────────────────────────────

  // Dynamic capability registration (used by tests and runtime additions)
  app.post<{
    Body: { connector_id: string; capability: Capability };
  }>('/admin/capabilities', async (request, reply) => {
    const { connector_id, capability } = request.body
    // Installed definitions remain authoritative when disabled or quarantined.
    // Empty records only satisfy the foreign key for host-created connections.
    const installed = await deps.db.rawQuery('SELECT id FROM connectors WHERE id=? AND manifest<>?', [connector_id, '{}'])
    const entry = connectorRegistry.getManifest(connector_id)
    if (installed.length || entry?.plugin || connectorRegistry.getPluginRuntime(connector_id) || connectorRegistry.getBuiltinDeclaration(connector_id))
      return reply.status(409).send({ code: 'CONNECTOR_MANAGED', error: '连接器声明由安装包或宿主目录管理，请通过对应安装流程或宿主目录更新' })
    // Merge host runtime additions while retaining the compiled declaration.
    // A new connector id becomes a single-capability connector.
    const existing = entry?.compiled
    const capabilities = { ...(existing?.capabilities ?? {}), [capability.id]: capability }
    const executionBindings = { ...existing?.executionBindings,
      [capability.id]: existing?.executionBindings[capability.id] ?? { kind: 'unavailable' as const, reason: 'missing-implementation' as const } }
    connectorRegistry.register(connector_id, existing !== undefined
      ? { ...existing, capabilities, executionBindings }
      : {
          id: connector_id,
          version: '0.0.0',
          title: connector_id,
          transport: capability.transport,
          capabilities,
          executionBindings,
        })
    await deps.notifyChanged?.()
    return reply.status(201).send({ ok: true, key: `${connector_id}:${capability.id}` })
  })

  app.get('/admin/capabilities', async (request, reply) => {
    const query = request.query as { connector_id?: string; connection_id?: string }
    const connection = query.connection_id ? connectionMap.get(query.connection_id) : undefined
    if (query.connection_id && !connection) return reply.status(404).send({ code: 'CONNECTION_NOT_FOUND' })
    const connectorId = connection?.connector_id ?? query.connector_id
    if (connectorId) {
      const caps = connectorRegistry.listCapabilities(connectorId, connection)
      return { capabilities: caps.map((cap) => connection ? { ...cap, support: effectiveCapabilityState(cap, connection.capability_states[cap.id]) } : cap) }
    }
    return { capabilities: [] }
  })

  // Admin identity is resolved from the session; all execution uses invoke().
  app.post<{
    Body: { connection_id: string; capability_id: string; input?: unknown; no_cache?: boolean };
  }>('/admin/invoke', {
    schema: {
      body: {
        type: 'object',
        required: ['connection_id', 'capability_id'],
        additionalProperties: false,
        properties: {
          connection_id: { type: 'string' },
          capability_id: { type: 'string' },
          input: {},
          no_cache: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    return deps.invoke({ connection_id: request.body.connection_id, capability_id: request.body.capability_id,
      input: Object.hasOwn(request.body, 'input') ? request.body.input : {}, ...(request.body.no_cache !== undefined ? { no_cache: request.body.no_cache } : {}) }, userId);
  });

  // ── Browser sessions & login (M1) ────────────────────────────────────

  // The worker allocates the profile, display and proxy credentials from the
  // connection id (§13.1); the server never names a profile path.
  app.post<{
    Body: { connection_id: string };
  }>('/admin/browser/open', {
    schema: {
      body: {
        type: 'object',
        required: ['connection_id'],
        additionalProperties: false,
        properties: {
          connection_id: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const conn = connectionMap.get(request.body.connection_id);
    if (!conn) return reply.status(404).send({ error: 'Connection not found' });
    try {
      const result = await deps.browserClient.openSession(conn.id, egressPolicy(conn, connectorRegistry, 'interactive'));
      return reply.status(201).send(result);
    } catch (e) {
      return reply.status(502).send({ error: (e as Error).message });
    }
  });

  app.post<{ Params: { id: string } }>('/admin/browser/:id/close', async (request, reply) => {
    try {
      await deps.browserClient.closeSession(request.params.id);
      return reply.send({ ok: true });
    } catch (e) {
      return reply.status(502).send({ error: (e as Error).message });
    }
  });

  // ── POST /admin/connections/:connectionId/cookies (二次验证) ───────────

  app.post<{
    Params: { connectionId: string };
    Body: { cookies: CookieItem[] };
  }>('/admin/connections/:connectionId/cookies', {
    schema: {
      body: {
        type: 'object',
        required: ['cookies'],
        properties: {
          cookies: { type: 'array', items: { type: 'object' } },
        },
      },
    },
  }, async (request, reply) => {
    const { connectionId } = request.params;
    const conn = connectionMap.get(connectionId);
    if (!conn) return reply.status(404).send({ error: 'CONNECTION_NOT_FOUND', what_happened: '连接不存在' });

    const login = deps.connectorRegistry.getLogin(conn.connector_id);
    if (!login) {
      return reply.status(400).send({
        error: 'CAPABILITY_UNSUPPORTED',
        what_happened: '该连接没有 login 段，不支持 cookie 导入',
      });
    }

    try {
      const revision = conn.updated_at;
      const result = await deps.browserClient.importCookies(connectionId, request.body.cookies, login.successWhen, egressPolicy(conn, connectorRegistry, 'interactive'));
      // Audit: record only name/domain, NEVER the value (design §8.4).
      deps.audit({
        action: 'cookies.import',
        target: connectionId,
        detail: { cookies: result.cookies, logged_in: result.logged_in },
      });
      // Imported cookies invalidate prior observations. Cookie presence alone
      // does not establish that a server-side authenticated query will succeed.
      if (connectionMap.get(connectionId) === conn && conn.updated_at === revision) await deps.verifier.loginCompleted(connectionId);
      await deps.invalidateCache();
      return result;
    } catch (e) {
      return reply.status(502).send({ error: (e as Error).message });
    }
  });
}
