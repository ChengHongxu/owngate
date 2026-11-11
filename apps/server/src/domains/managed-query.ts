import {
  filterResultEnvelope,
  isCapabilityRoleAllowed,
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
      !client ||
      !connection ||
      !grant ||
      !capability ||
      capability.kind !== 'query' ||
      capability.effect !== 'read' ||
      !isCapabilityRoleAllowed(connection, capability) ||
      (!grant.capabilities.includes('*') &&
        !grant.capabilities.includes(capability.id))
    )
      throw new DomainError('CAPABILITY_FORBIDDEN', 403);
    return { client, grant, capability };
  };
  return {
    authorize: async (owner: string, resource: string) => {
      if (resource !== '*') access(owner, await store.resource(resource));
    },
    project: async (owner: string, row: ResourceRow, value: unknown) => {
      const policy = access(owner, row);
      if (!policy) return value;
      if (
        value &&
        typeof value === 'object' &&
        'outcome' in value &&
        'data' in value
      )
        return filterResultEnvelope(
          value as ResultEnvelope,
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
