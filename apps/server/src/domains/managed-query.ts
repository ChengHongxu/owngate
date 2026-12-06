import {
  filterResultEnvelope,
  isClientExpired,
  type InvokeServices,
  type InvokeOptions,
  type ResultEnvelope,
} from '@owngate/core';
import { DomainError, type DomainRegistry } from './contract.js';
import type { DomainStore, ResourceRow } from './store.js';
/** A bridge must preserve its upstream capability policy on durable reads too. */
export function managedQueryPolicy(
  store: DomainStore,
  registry: DomainRegistry,
  services: InvokeServices,
  options: InvokeOptions,
) {
  const access = (owner: string, row: ResourceRow) => {
    if (
      !registry
        .get(row.connector_id)
        .definition.operations.some((o) => o.runtime === 'managed-query')
    )
      return null;
    const capabilityId = store.data(row).config['capability_id'];
    const connection = services.connections.get(row.connection_id),
      client = services.auth.getClientById?.(owner);
    const grant = services.auth
      .getGrants(owner)
      .find((g) => g.connection_id === row.connection_id);
    const capability =
      connection && typeof capabilityId === 'string'
        ? services.capabilities.get(connection.connector_id, capabilityId)
        : undefined;
    if (
      !client || client.revoked || isClientExpired(client) ||
      !connection || connection.paused ||
      !grant ||
      !capability ||
      capability.kind !== 'query' ||
      capability.effect !== 'read' ||
      services.capabilities.permits?.(connection.connector_id, capability.id) === false ||
      ['disabled', 'unsupported'].includes(capability.support.status) ||
      ['disabled', 'unsupported'].includes(connection.capability_states[capability.id]?.status ?? '') ||
      (!grant.capabilities.includes('*') &&
        !grant.capabilities.includes(capability.id))
    )
      throw new DomainError('CAPABILITY_FORBIDDEN', 403);
    return { client, grant, capability, connection };
  };
  return {
    access,
    authorize: async (owner: string, resource: string) => {
      if (resource !== '*') access(owner, await store.resource(resource));
    },
    project: (owner: string, row: ResourceRow, value: unknown) => {
      const policy = access(owner, row);
      if (!policy) return value;
      if (
        value &&
        typeof value === 'object' &&
        'outcome' in value &&
        'data' in value
      )
        return filterResultEnvelope(
          {
            ...(value as ResultEnvelope),
            source: {
              ...(value as ResultEnvelope).source,
              support: structuredClone(
                policy.connection.capability_states[policy.capability.id] ?? policy.capability.support,
              ),
            },
          },
          policy.capability,
          'client',
          options,
          policy.client,
          policy.grant,
        );
      return value;
    },
  };
}
