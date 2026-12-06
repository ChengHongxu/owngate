import type { Connection } from '@owngate/core';
import type { ConnectorRegistry } from './registry.js';
import type { EgressPolicy } from './browser-client.js';

export type EgressPolicyMode = 'automated' | 'interactive';

export function egressPolicy(
  connection: Connection,
  registry: ConnectorRegistry,
  mode: EgressPolicyMode = 'automated',
): EgressPolicy {
  const login = registry.getLogin(connection.connector_id);
  const allowed_domains = login?.allowedDomains ?? [];
  const configured = connection.config['egress_strict'];
  const strict =
    mode === 'automated'
      ? allowed_domains.length > 0 && configured !== false
      : false;
  return { allowed_domains, strict };
}
