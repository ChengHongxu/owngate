// Host-only built-in domain connector list. Platform connectors are installed as plugins.
import type { DomainConnector } from './contract.js';
import { managedQueryConnector } from './managed-query-connector.js';

export { managedQueryConnector };

/** Returns only the host-internal managed-query bridge connector (zero shipped platform connectors). */
export const referenceConnectors = (): DomainConnector[] => [
  managedQueryConnector(),
];
