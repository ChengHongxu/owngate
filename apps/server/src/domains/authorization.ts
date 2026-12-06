import {
  ACCOUNT,
  subscriptionAuthorization,
  hasSyncDelegation,
} from './subscriptions.js';
import {
  isClientExpired,
  type InvokeServices,
  type AuthStore,
  type ConnectionStore,
} from '@owngate/core';
import { DomainError } from './contract.js';
import type { DomainStore } from './store.js';

export function resourceAuthorization(
  store: DomainStore,
  auth: AuthStore,
  connections: ConnectionStore,
  registry?: import('./contract.js').DomainRegistry,
  capabilities?: InvokeServices['capabilities'],
  catalog?: Pick<import('../registry.js').ConnectorRegistry, 'getExecutionBinding'>,
) {
  return async (
    clientId: string,
    connectionId: string,
    resourceId: string,
    right: string,
    admission = false,
  ) => {
    const row = resourceId === '*' ? undefined : await store.resource(resourceId);
    if (row && row.connection_id !== connectionId)
      throw new DomainError('RESOURCE_FORBIDDEN', 403);
    if (right.startsWith('execute:') && capabilities) {
      const connection = connections.get(connectionId);
      const operationId = right.slice(8);
      const operation = registry?.list().find(definition => definition.id === (row?.connector_id ?? connection?.connector_id))?.operations.find(op => op.id === operationId);
      // A bridge's operation ID is local orchestration, not upstream authority.
      const capabilityId = operation?.runtime === 'managed-query' && row
        ? store.data(row).config['capability_id'] : operationId;
      const capability = connection && typeof capabilityId === 'string'
        ? capabilities.get(connection.connector_id, capabilityId) : undefined;
      if (connection && catalog && operation && !['managed-query', 'managed-feed'].includes(operation.runtime)) {
        const target = catalog.getExecutionBinding(connection.connector_id, operationId);
        if (target?.kind !== 'domain' || target.definition_id !== connection.connector_id || target.operation_id !== operationId)
          throw new DomainError('CAPABILITY_FORBIDDEN', 403);
      }
      if (connection && capability && (capabilities.permits?.(connection.connector_id, capability.id) === false ||
          ['disabled', 'unsupported'].includes(capability.support.status) ||
          ['disabled', 'unsupported'].includes(connection.capability_states[capability.id]?.status ?? '')))
        throw new DomainError('CAPABILITY_FORBIDDEN', 403);
      if (admission && capability && capability.approval !== 'never')
        throw new DomainError('APPROVAL_REQUIRED', 403);
    }
    if (row) {
      if (row.connection_id !== connectionId)
        throw new DomainError('RESOURCE_FORBIDDEN', 403);
      if (row.kind === 'subscription')
        return subscriptionAuthorization(store, auth, clientId, row, right);
      if (clientId === ACCOUNT && row.owner !== ACCOUNT)
        throw new DomainError('RESOURCE_FORBIDDEN', 403);
      if (
        clientId === ACCOUNT &&
        right.startsWith('execute:') &&
        !(await hasSyncDelegation(store, row.id))
      )
        throw new DomainError('SYNC_DELEGATION_REVOKED', 403);
    }
    if (clientId === ACCOUNT) {
      const connection = connections.get(connectionId);
      if (!connection || connection.paused)
        throw new DomainError('CONNECTION_UNAVAILABLE', 403);
      return;
    }
    const client = auth.getClientById?.(clientId),
      connection = connections.get(connectionId);
    if (!client || client.revoked || isClientExpired(client))
      throw new DomainError('CLIENT_REVOKED', 403);
    if (!connection || connection.paused)
      throw new DomainError('CONNECTION_UNAVAILABLE', 403);
    if (!registry) throw new DomainError('RESOURCE_FORBIDDEN', 403);
    // DomainService checks connector binding before this policy. Resource identity is authoritative.
    const definitions = registry.list();
    const grant = auth
      .getGrants(clientId)
      .find((g) => g.connection_id === connectionId);
    if (
      resourceId === '*' &&
      !definitions.some((d) => d.id === connection.connector_id) &&
      grant?.capabilities.length
    )
      return;
    const permitted = (op: { id: string; effect: string }) =>
      !!grant &&
      (grant.capabilities.includes(op.id) ||
        (op.effect === 'read' && grant.capabilities.includes('*')));
    const control = [
      'events',
      'subscribe',
      'manage',
    ].includes(right)
      ? right
      : right === 'create:subscription' || right === 'create:source'
        ? 'subscribe'
        : undefined;
    let kind = right.startsWith('create:') ? right.slice(7) : undefined;
    let operation: string | undefined;
    let connector = connection.connector_id;
    if (row) {
      if (row.owner !== clientId || row.connection_id !== connectionId)
        throw new DomainError('RESOURCE_FORBIDDEN', 403);
      kind = row.kind;
      connector = row.connector_id;
      if (
        registry
          .get(connector)
          .definition.operations.some((op) => op.runtime === 'managed-query')
      ) {
        const cap = store.data(row).config['capability_id'];
        if (
          typeof cap === 'string' &&
          grant &&
          (grant.capabilities.includes(cap) || grant.capabilities.includes('*'))
        )
          return;
        throw new DomainError('CAPABILITY_FORBIDDEN', 403);
      }
      const value = store.data(row)['operation'];
      if (typeof value === 'string') operation = value;
    }
    if (control && !grant?.capabilities.includes('gateway.' + control))
      throw new DomainError('RESOURCE_FORBIDDEN', 403);
    const domain =
      kind === 'asset'
        ? 'query'
        : kind === 'source' || kind === 'subscription'
          ? 'sync'
          : undefined;
    if (
      !definitions.some(
        (d) =>
          connector === d.id &&
          d.operations.some(
            (op) =>
              (!domain || op.domain === domain) &&
              (!operation || op.id === operation) &&
              (!right.startsWith('execute:') || op.id === right.slice(8)) &&
              permitted(op),
          ),
      )
    )
      throw new DomainError('RESOURCE_FORBIDDEN', 403);
  };
}

/** Protocol handlers are registered at composition time; connectors cannot register code remotely. */
export class DomainRuntimeRegistry {
  private handlers = new Map<
    string,
    (
      owner: string,
      connection: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>
  >();
  register(
    id: string,
    handler: (
      owner: string,
      connection: string,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>,
  ) {
    if (this.handlers.has(id)) throw new Error('Duplicate runtime');
    this.handlers.set(id, handler);
  }
  async call(
    id: string,
    owner: string,
    connection: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const handler = this.handlers.get(id);
    if (!handler) throw new DomainError('RUNTIME_UNAVAILABLE', 503);
    const result = await handler(owner, connection, input, signal);
    signal.throwIfAborted();
    return result;
  }
}
