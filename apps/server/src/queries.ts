import { CODE_CLASSIFICATION, err, fail, filterResultEnvelope, isClientExpired, invoke, type ErrorCode, type InvokeOptions, type InvokeServices, type ResultEnvelope } from '@owngate/core';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConnectorRegistry } from './registry.js';
import type { DomainApplication } from './domains/application.js';
import { requireDomainExecutor } from './domains/catalog.js';
import { DomainError } from './domains/contract.js';
import { authenticateClient, listGrantedConnections } from './routes/client-scope.js';
import { assertLiveClient } from './domains/subscriptions.js';

export interface AggregateRequest { connection_ids?: string[] | undefined; capability_id: string; input?: unknown; no_cache?: boolean | undefined; all?: boolean | undefined; tag?: string | undefined; wait_ms?: number | undefined }
export interface AggregatePending {
  connection_id: string; capability_id: string; task_id: string; resource_id?: string; status: 'pending' | 'running';
}
export const aggregateWaitSchema = { type: 'integer', minimum: 0, maximum: 30_000 } as const;
export async function queryConnections(req: AggregateRequest, deps: {
  services: InvokeServices; invokeOpts: InvokeOptions; listConnectionIds: () => string[];
  registry: Pick<ConnectorRegistry, 'getExecutionBinding'>; domains?: DomainApplication | undefined;
}, caller: { token: string } | { user_id: string; client_id?: string; verify?: true }) {
  const waitMs = req.wait_ms ?? 5_000;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30_000) throw new DomainError('COMMAND_INVALID', 400);
  // This budget bounds domain completion observation, not admission, storage or ordinary invoke latency.
  const deadline = performance.now() + waitMs;
  const requested_at = new Date().toISOString();
  let owner: string | undefined;
  let ids: string[];
  const explicit = req.connection_ids && req.connection_ids.length > 0;
  if ('token' in caller) {
    const auth = authenticateClient(caller.token, deps.services.auth, deps.invokeOpts.hashToken);
    if (!auth.ok) return { envelope_version: 2, status: 'forbidden', results: [], pending: [], error: auth.error };
    owner = auth.client.id;
    ids = explicit ? req.connection_ids! : listGrantedConnections(auth.client.id, deps.services.auth, deps.services.connections).map((c) => c.id);
  } else if (caller.client_id !== undefined) {
    assertLiveClient(deps.services.auth, caller.client_id);
    owner = caller.client_id;
    ids = explicit ? req.connection_ids! : listGrantedConnections(owner, deps.services.auth, deps.services.connections).map(c => c.id);
  } else ids = explicit ? req.connection_ids! : deps.listConnectionIds();
  ids = [...new Set(ids)].filter((id) => {
    const c = deps.services.connections.get(id);
    if (!explicit && c?.scope === 'organization') return false;
    // Automatic selection follows capability discovery for every connector.
    // Explicit ids retain their own unsupported/error result.
    if (!explicit && (!c || !deps.services.capabilities.get(c.connector_id, req.capability_id))) return false;
    return !req.tag || c?.tags?.includes(req.tag);
  }).slice(0, 100);
  const failure = (connection_id: string, code: string, details: Record<string, unknown> = {}) => {
    const connection = deps.services.connections.get(connection_id);
    const classified: ErrorCode = Object.hasOwn(CODE_CLASSIFICATION, code) ? code as ErrorCode
      : /FORBIDDEN|IDENTITY_REQUIRED/.test(code) ? 'PERMISSION_DENIED'
      : code === 'CAPABILITY_UNSUPPORTED' ? 'CAPABILITY_NOT_FOUND' : 'INTERNAL_ERROR';
    return fail(err(classified, 'Aggregate member could not return a result', { retryable: false, details: { ...details, operation_code: code } }), {
      connection_id, connection_label: connection?.label ?? connection_id,
      capability_id: req.capability_id,
      support: connection?.capability_states[req.capability_id] ?? { status: 'unsupported' },
    });
  };
  const input = Object.hasOwn(req, 'input') ? req.input : {};
  const members = await Promise.all(ids.map(async connection_id => {
    const connection = deps.services.connections.get(connection_id);
    if (connection && deps.registry.getExecutionBinding(connection.connector_id, req.capability_id)?.kind === 'domain') {
      try {
        if (!owner) throw new DomainError('CLIENT_IDENTITY_REQUIRED');
        const domains = requireDomainExecutor(deps.registry, deps.domains, connection.connector_id, req.capability_id);
        const ticket = await domains.submitTask(owner, { action: 'invoke', connection_id,
          connector_id: connection.connector_id, operation: req.capability_id, input, no_cache: req.no_cache ?? false });
        return { connection_id, ticket };
      } catch (error) {
        return { connection_id, result: failure(connection_id, error instanceof DomainError ? error.code : 'INTERNAL_ERROR') };
      }
    }
    const context = connection ? { connector_id: connection.connector_id, revision: connection.updated_at,
      version: deps.services.capabilities.version?.(connection.connector_id),
      capability: deps.services.capabilities.get(connection.connector_id, req.capability_id) } : undefined;
    return { connection_id, context, result: await invoke({
      ...('token' in caller ? { token: caller.token } : {}), connection_id, capability_id: req.capability_id,
      input, ...(req.no_cache !== undefined ? { no_cache: req.no_cache } : {}),
    }, deps.services, deps.invokeOpts, 'user_id' in caller
      ? caller.client_id !== undefined ? { kind: 'client', client_id: caller.client_id, ...(caller.verify ? { verify: true as const } : {}) } : { kind: 'admin', user_id: caller.user_id, ...(caller.verify ? { verify: true as const } : {}) }
      : undefined) };
  }));
  const durable = members.filter(member => member.ticket !== undefined);
  const observe = () => deps.domains!.service.prepareTaskBatch(owner!, durable.map(member => member.ticket!.task_id));
  let project = durable.length ? await observe() : () => [];
  let views = project();
  while (views.some(view => !(view instanceof DomainError) && (view.status === 'pending' || view.status === 'running')) && performance.now() < deadline) {
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
    project = await observe();
    views = project();
  }
  // Ordinary calls may have consumed the budget; all durable members are projected together at delivery.
  const results: ResultEnvelope[] = [];
  const pending: AggregatePending[] = [];
  let index = 0;
  for (const member of members) {
    if (member.result) {
      let result = member.result;
      // No await may separate this delivery fence from the final batch projection.
      // Re-filter the already delivered ordinary data: policy expansion must not
      // resurrect fields hidden by invoke, and observation must never re-execute it.
      if (member.context) {
        const current = deps.services.connections.get(member.connection_id);
        const capability = current && deps.services.capabilities.get(current.connector_id, req.capability_id);
        const client = owner ? ('token' in caller
          ? deps.services.auth.getClient(deps.invokeOpts.hashToken(caller.token))
          : deps.services.auth.getClientById?.(owner)) : undefined;
        const grant = client && deps.services.auth.getGrants(client.id).find(g => g.connection_id === member.connection_id);
        let code: string | undefined;
        if (owner && (!client || client.id !== owner || isClientExpired(client))) code = 'UNAUTHENTICATED';
        else if (client?.revoked) code = 'CLIENT_REVOKED';
        else if (!current) code = 'CONNECTION_NOT_FOUND';
        else if (!capability) code = 'CAPABILITY_NOT_FOUND';
        else if (owner && (!grant || (!grant.capabilities.includes(req.capability_id)
          && !(grant.capabilities.includes('*') && capability.kind !== 'action')))) code = 'PERMISSION_DENIED';
        else if (current.paused || deps.services.capabilities.permits?.(current.connector_id, req.capability_id) === false) code = 'CAPABILITY_DISABLED';
        else if (current.connector_id !== member.context.connector_id || current.updated_at !== member.context.revision
          || deps.services.capabilities.version?.(current.connector_id) !== member.context.version
          || capability !== member.context.capability) code = 'GRANT_REVOKED';
        if (code) result = failure(member.connection_id, code);
        else if (owner && capability) result = filterResultEnvelope(result, capability, 'client', deps.invokeOpts, client, grant);
      }
      results.push(result);
      continue;
    }
    const view = views[index++]!;
    if (view instanceof DomainError) results.push(failure(member.connection_id, view.code));
    else if (view.status === 'pending' || view.status === 'running') pending.push({
      connection_id: member.connection_id, capability_id: req.capability_id, task_id: view.task_id,
      ...(member.ticket?.resource_id ? { resource_id: member.ticket.resource_id } : {}), status: view.status,
    });
    else results.push(view.result ?? failure(member.connection_id, 'TASK_RESULT_UNAVAILABLE', {
      task_id: view.task_id, task_status: view.status,
      ...(member.ticket?.resource_id ? { resource_id: member.ticket.resource_id } : {}),
      ...(view.cancellation ? { cancellation: view.cancellation } : {}),
    }));
  }
  return { envelope_version: 2, status: aggregateStatus(results, pending), requested_at, results, pending };
}

export function aggregateStatus(results: ResultEnvelope[], pending: AggregatePending[] = []) {
  if (pending.length) return 'partial';
  return results.length === 0 || results.every((r) => r.outcome === 'success') ? 'ok' : results.every((r) => r.outcome === 'error') ? 'error' : 'partial';
}
