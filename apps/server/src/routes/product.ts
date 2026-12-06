import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DbClient } from '@owngate/db';
import { connectionAdmission, type Connection, type InvokeOptions, type InvokeServices } from '@owngate/core';
import type { BrowserClient } from '../browser-client.js';
import { aggregateWaitSchema, queryConnections, type AggregateRequest } from '../queries.js';
import { authenticateClient, extractBearerToken } from './client-scope.js';
import type { ConnectorRegistry } from '../registry.js';
import { connectionView } from '../connection-status.js';
import { ACCOUNT, assertLiveClient } from '../domains/subscriptions.js';
import { DomainError } from '../domains/contract.js';
import type { DomainTaskBridge } from '../tasks/page.js';

const DOMAIN_STATE_TO_TASK_STATUS: Readonly<Record<string, string>> = {
  pending: 'pending',
  running: 'running',
  reconciling: 'running',
  success: 'success',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'unknown_outcome',
  needs_auth: 'failed',
  needs_human: 'failed',
  revoked: 'failed',
};

interface OverviewTaskRow {
  id: string;
  connection_id: string;
  capability_id: string;
  status: string;
  created_at: string;
  actor_kind: string;
}

export async function registerProductRoutes(app: FastifyInstance, deps: {
  db: DbClient; services: InvokeServices; invokeOpts: InvokeOptions; connections: Map<string, Connection>;
  connectorRegistry: Pick<ConnectorRegistry, 'getManifest' | 'listCapabilities' | 'getExecutionBinding'>;
  domains?: import('../domains/application.js').DomainApplication;
  actions?: import('../actions/service.js').ActionService;
  browser: BrowserClient; getAdminUserId: (req: FastifyRequest) => Promise<string | null>;
  invalidate: () => Promise<void>;
  cancelConnection?: (id: string) => Promise<unknown>;
  resetLimits?: (id: string) => void;
  notifyChanged?: () => Promise<void>;
}) {
  const querySchema = { type: 'object', additionalProperties: false, required: ['capability_id'], properties: {
    connection_ids: { type: 'array', maxItems: 100, items: { type: 'string' } }, capability_id: { type: 'string' },
    input: {}, wait_ms: aggregateWaitSchema, no_cache: { type: 'boolean' }, all: { type: 'boolean' }, tag: { type: 'string' },
  } };
  for (const prefix of ['/api', '/admin']) {
    const scopeSchema = { type: 'object', additionalProperties: false, properties: prefix === '/admin'
      ? { client_id: { type: 'string', minLength: 1, pattern: '\\S' } } : { client_id: false } };
    const aggregate = async (request: AggregateRequest, req: FastifyRequest, user: string | null, token: string | null) => {
      const clientId = (req.query as { client_id?: string }).client_id;
      if (user && clientId !== undefined) {
        assertLiveClient(deps.services.auth, clientId);
        await deps.services.audit.append({ client_id: clientId, target: request.capability_id, action: 'aggregate.admin.' + req.method.toLowerCase(),
          detail: { admin_user_id: user, route: req.routeOptions.url, capability_id: request.capability_id } });
      }
      return queryConnections(request, { services: deps.services, invokeOpts: deps.invokeOpts, registry: deps.connectorRegistry,
        domains: deps.domains, listConnectionIds: () => [...deps.connections.keys()] },
      user ? { user_id: user, ...(clientId !== undefined ? { client_id: clientId } : {}) } : { token: token! });
    };
    app.post<{ Body: AggregateRequest }>(`${prefix}/query`, { config: { stepUp: prefix === '/admin' }, schema: { body: querySchema, querystring: scopeSchema } }, async (req, reply) => {
      const user = prefix === '/admin' ? await deps.getAdminUserId(req) : null;
      const token = prefix === '/api' ? extractBearerToken(req.headers.authorization) : null;
      if (!user && !token) return reply.status(401).send({ error: { code: 'UNAUTHENTICATED', message: '请先登录或提供客户端令牌' } });
      try { return await aggregate(req.body, req, user, token); }
      catch (error) {
        if (error instanceof DomainError) return reply.status(error.status).send({ error: { code: error.code } });
        throw error;
      }
    });
  }
  app.patch<{ Params: { id: string }; Body: { paused?: boolean; scope?: 'personal' | 'organization'; tags?: string[]; confirm_organization?: boolean } }>('/admin/connections/:id/state', {
    config: { stepUp: true }, schema: { body: { type: 'object', additionalProperties: false, properties: {
      paused: { type: 'boolean' }, scope: { type: 'string', enum: ['personal', 'organization'] }, tags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } }, confirm_organization: { type: 'boolean' },
    } } },
  }, async (req, reply) => {
    const release = connectionAdmission(deps.services).enter(req.params.id);
    if (!release) return reply.status(409).send({ code: 'CONNECTION_MAINTENANCE', error: '连接正在维护' });
    try {
      const c = deps.connections.get(req.params.id);
      if (!c) return reply.status(404).send({ code: 'CONNECTION_NOT_FOUND' });
      if (req.body.scope === 'organization' && !req.body.confirm_organization) return reply.status(400).send({ code: 'ORGANIZATION_CONFIRMATION_REQUIRED', error: '请确认有权接入此组织账户' });
      const paused = req.body.paused ?? c.paused ?? false, scope = req.body.scope ?? c.scope ?? 'personal', tags = [...new Set(req.body.tags ?? c.tags ?? [])];
      // Clearing the worker's risk pause is an explicit admin action protected
      // by step-up. A failed worker call leaves the connection paused.
      if (req.body.paused === false && deps.browser.resumeSafety && deps.services.capabilities.list?.(c.connector_id).some((cap) => cap.transport === 'browser')) {
        try { const resumed = await deps.browser.resumeSafety(c.id); if (!resumed.ok) throw new Error('Resume rejected'); }
        catch { return reply.status(502).send({ code: 'UPSTREAM_ERROR', error: '浏览器未确认恢复，请稍后重试；连接仍保持原状态' }); }
      }
      const revision = new Date(Math.max(Date.now(), (Date.parse(c.updated_at) || 0) + 1)).toISOString(), newlyOrganizational = scope === 'organization' && c.scope !== 'organization';
      await deps.db.rawTransaction([
        { sql: 'UPDATE connections SET paused=?,scope=?,tags=?,updated_at=? WHERE id=?', params: [paused ? 1 : 0, scope, JSON.stringify(tags), revision, c.id] },
        ...(newlyOrganizational ? [{ sql: 'DELETE FROM grants WHERE connection_id=?', params: [c.id] }] : []),
      ]);
      c.paused = paused; c.scope = scope; c.tags = tags; c.updated_at = revision;
      if (newlyOrganizational) {
        // Remove the same grants in memory, so current authorization changes now.
        for (const g of await deps.db.listClients()) {
          const current = deps.services.auth.getGrants(g.id);
          const i = current.findIndex((grant) => grant.connection_id === c.id); if (i >= 0) current.splice(i, 1);
        }
      }
      await deps.invalidate();
      if (paused) { await deps.cancelConnection?.(c.id); await deps.browser.closeSession(c.id).catch(() => undefined); }
      if (req.body.paused === false) deps.resetLimits?.(c.id);
      await deps.services.audit.append({ action: req.body.paused === false ? 'connection.resumed' : paused ? 'connection.paused' : 'connection.settings', client_id: undefined, target: c.id, detail: { scope, tags, paused, actor: await deps.getAdminUserId(req) } });
      await deps.notifyChanged?.();
      return connectionView(c, deps.connectorRegistry);
    } finally { release(); }
  });

  app.get<{ Querystring: { before?: string; limit?: string; client_id?: string; connection_id?: string; action?: string } }>('/admin/audit', async (req) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const filters: string[] = [], params: unknown[] = [];
    if (req.query.before) { filters.push('seq < ?'); params.push(Number(req.query.before) || 0); }
    if (req.query.client_id) { filters.push('client_id = ?'); params.push(req.query.client_id); }
    if (req.query.connection_id) { filters.push('target = ?'); params.push(req.query.connection_id); }
    if (req.query.action) { filters.push('action = ?'); params.push(req.query.action); }
    const rows = await deps.db.rawQuery(`SELECT * FROM audit_log ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`, [...params, limit]) as Array<Record<string, unknown>>;
    const cleaned = rows.map(row => row['client_id'] === ACCOUNT ? { ...row, client_id: null } : row);
    return { entries: deps.invokeOpts.sanitize?.(cleaned) ?? cleaned };
  });

  app.get('/admin/overview', async () => {
    const domainBridge = deps.domains?.service as DomainTaskBridge | undefined;
    const safeDomainOperations = async (): Promise<OverviewTaskRow[]> => {
      try {
        const rows = await deps.db.rawQuery(
          `SELECT o.id, r.connection_id, o.name AS capability_id, o.state AS status, o.created, o.owner
           FROM og_operations o LEFT JOIN og_resources r ON r.id = o.resource_id
           ORDER BY o.created DESC, o.id DESC LIMIT 5`,
        ) as Array<{ id: string; connection_id: string | null; capability_id: string; status: string; created: number; owner: string }>;
        return rows.map(row => ({
          id: row.id,
          connection_id: row.connection_id ?? '',
          capability_id: row.capability_id,
          status: DOMAIN_STATE_TO_TASK_STATUS[row.status] ?? row.status,
          created_at: new Date(row.created).toISOString(),
          actor_kind: row.owner === ACCOUNT ? 'admin' : 'client',
        }));
      } catch {
        return [];
      }
    };
    const countSubscriptions = async (): Promise<number> => {
      if (typeof domainBridge?.countSubscriptions === 'function') {
        return domainBridge.countSubscriptions();
      }
      if (deps.domains?.service) {
        try {
          return (await deps.domains.service.list(ACCOUNT)).filter(r => r.kind === 'subscription').length;
        } catch {
          // Fallback to SQL if domain service is not initialized.
        }
      }
      try {
        const rows = await deps.db.rawQuery(`SELECT count(*) AS count FROM og_resources WHERE kind='subscription'`) as Array<{ count: number }>;
        return rows[0]?.count ?? 0;
      } catch {
        return 0;
      }
    };

    const countRunningDomainTasks = async (): Promise<number> => {
      try {
        const rows = await deps.db.rawQuery(`SELECT count(*) AS count FROM og_operations WHERE state IN ('pending', 'running', 'reconciling')`) as Array<{ count: number }>;
        return rows[0]?.count ?? 0;
      } catch {
        return 0;
      }
    };

    const safePendingBatches = async (): Promise<number> => {
      try {
        const rows = await deps.db.rawQuery(`SELECT count(*) AS count FROM og_batch_proposals WHERE status='pending'`) as Array<{ count: number }>;
        return rows[0]?.count ?? 0;
      } catch {
        return 0;
      }
    };

    const [ordinaryTasks, domainTasks, runningOrdinaryRows, runningDomainCount, proposals, pendingBatchCount, pluginRows, clientRows, subscriptions, actionStatus] = await Promise.all([
      deps.db.rawQuery(`SELECT id, connection_id, capability_id, status, created_at, actor_kind FROM tasks ORDER BY created_at DESC, id DESC LIMIT 5`) as Promise<OverviewTaskRow[]>,
      safeDomainOperations(),
      deps.db.rawQuery(`SELECT count(*) AS count FROM tasks WHERE status IN ('pending', 'running')`),
      countRunningDomainTasks(),
      deps.db.rawQuery(`SELECT count(*) AS count FROM action_proposals WHERE status='pending'`),
      safePendingBatches(),
      deps.db.rawQuery(`SELECT count(*) AS count FROM connectors`),
      deps.db.rawQuery(`SELECT count(*) AS count FROM clients WHERE revoked = 0`),
      countSubscriptions(),
      deps.actions ? deps.actions.status() : Promise.resolve({ paused: true, production_execution_enabled: false }),
    ]);

    const normalizedOrdinary: OverviewTaskRow[] = ordinaryTasks.map(row => ({
      id: row.id,
      connection_id: row.connection_id,
      capability_id: row.capability_id,
      status: row.status,
      created_at: row.created_at,
      actor_kind: row.actor_kind === ACCOUNT ? 'admin' : (row.actor_kind || 'client'),
    }));

    const tasks = [...normalizedOrdinary, ...domainTasks]
      .sort((a, b) => a.created_at === b.created_at ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.created_at < b.created_at ? 1 : -1)
      .slice(0, 5);

    const connections = [...deps.connections.values()].map(connection => {
      const view = connectionView(connection, deps.connectorRegistry);
      return {
        id: connection.id,
        label: connection.label,
        connector_id: connection.connector_id,
        connector_title: view.connector_title,
        paused: connection.paused ?? false,
        health: view.health,
        last_probed_at: view.last_probed_at,
      };
    });

    return {
      connections,
      tasks,
      counts: {
        connections: deps.connections.size,
        plugins: (pluginRows[0] as { count: number })?.count ?? 0,
        clients: (clientRows[0] as { count: number })?.count ?? 0,
        subscriptions,
      },
      pending_proposals: ((proposals[0] as { count: number })?.count ?? 0) + pendingBatchCount,
      running_tasks: ((runningOrdinaryRows[0] as { count: number })?.count ?? 0) + runningDomainCount,
      actions_enabled: !actionStatus.paused && actionStatus.production_execution_enabled,
    };
  });

  // Clients have no management or approval route. This merely authenticates
  // their ability to request the global stop through ActionService elsewhere.
  app.get('/api/session', async (req, reply) => {
    const auth = authenticateClient(extractBearerToken(req.headers.authorization), deps.services.auth, deps.invokeOpts.hashToken);
    return auth.ok ? { id: auth.client.id, label: auth.client.label } : reply.status(401).send({ error: auth.error });
  });
}
