import { err, fail, isClientExpired, type InvokeOptions, type InvokeRequest, type InvokeServices, type ResultEnvelope } from '@owngate/core';
import type { ConnectorRegistry } from './registry.js';
import type { DomainApplication } from './domains/application.js';
import { DomainError } from './domains/contract.js';
import { queryConnections } from './queries.js';

export interface ReadIdentity { client_id?: string }

/** Held business data must not outlive the policy under which it was read. */
export function readDeliveryFence(request: Pick<InvokeRequest, 'connection_id' | 'capability_id'>, identity: ReadIdentity | undefined, services: InvokeServices): () => void {
  const connection = services.connections.get(request.connection_id);
  const capability = connection && services.capabilities.get(connection.connector_id, request.capability_id);
  const revision = connection?.updated_at;
  const config = JSON.stringify(connection?.config);
  const version = connection && services.capabilities.version?.(connection.connector_id);
  const clientId = identity?.client_id;
  const grantSnapshot = () => JSON.stringify(services.auth.getGrants(clientId!).filter(grant => grant.connection_id === request.connection_id));
  const grant = clientId === undefined ? undefined : grantSnapshot();
  return () => {
    const current = services.connections.get(request.connection_id);
    const currentCapability = current && services.capabilities.get(current.connector_id, request.capability_id);
    const client = clientId === undefined ? undefined : services.auth.getClientById?.(clientId);
    if (!current || current !== connection || current.updated_at !== revision || JSON.stringify(current.config) !== config || current.paused ||
      !currentCapability || currentCapability !== capability || services.capabilities.version?.(current.connector_id) !== version ||
      services.capabilities.permits?.(current.connector_id, request.capability_id) === false ||
      (clientId !== undefined && (!client || client.revoked || isClientExpired(client) || grantSnapshot() !== grant))) {
      throw new DomainError('READ_POLICY_CHANGED', 403);
    }
  };
}

/** Consumers of business data must never receive an operation admission ticket. */
export async function completedRead(request: InvokeRequest, userId: string, identity: ReadIdentity | undefined, deps: {
  services: InvokeServices; invokeOpts: InvokeOptions; verify?: true;
  registry: Pick<ConnectorRegistry, 'getExecutionBinding'>; domains: DomainApplication;
  ordinary: () => Promise<ResultEnvelope>;
}): Promise<ResultEnvelope> {
  const connection = deps.services.connections.get(request.connection_id);
  if (!identity?.client_id && (!connection || deps.registry.getExecutionBinding(connection.connector_id, request.capability_id)?.kind !== 'domain')) return deps.ordinary();
  const source = { connection_id: request.connection_id, connection_label: connection?.label ?? request.connection_id,
    capability_id: request.capability_id, support: connection?.capability_states[request.capability_id] ?? { status: 'unverified' as const } };
  try {
    const result = await queryConnections({ connection_ids: [request.connection_id], capability_id: request.capability_id,
      input: request.input, no_cache: true, wait_ms: 5_000 }, { ...deps, listConnectionIds: () => [] },
    { user_id: userId, ...(identity?.client_id !== undefined ? { client_id: identity.client_id } : {}), ...(deps.verify ? { verify: true as const } : {}) });
    if (result.results[0]) return result.results[0];
    return fail(err('UPSTREAM_TIMEOUT', 'Operation is still running; read the task result before retrying', {
      retryable: false, details: { pending: result.pending },
    }), source);
  } catch (error) {
    return fail(err('PERMISSION_DENIED', 'The selected client cannot read this operation', {
      retryable: false, details: { operation_code: error instanceof DomainError ? error.code : 'INTERNAL_ERROR' },
    }), source);
  }
}
