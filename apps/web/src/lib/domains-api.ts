import { request } from './api';
export interface DomainOperation {
  id: string;
  title?: string;
  description?: string;
  domain: 'sync' | 'query';
  effect: string;
  input: Record<string, unknown>;
  execution: string;
  runtime: string;
  subscribable?: {
    format: 'feed-item/v1';
    min_interval_seconds?: number;
  };
}
export interface DomainConnector {
  id: string;
  title?: string;
  version: string;
  permissions: Array<{ id: string; title: string; description?: string }>;
  config: Record<string, unknown>;
  operations: DomainOperation[];
}
export interface DomainResource {
  id: string;
  label?: string;
  connection_id: string;
  connector_id: string;
  kind: string;
  enabled: boolean;
  synchronization?: {
    enabled: boolean;
    state?: string;
    error?: string | null;
    interval_ms: number;
  };
}
export interface OperationView {
  id: string;
  name: string;
  effect: string;
  state: string;
  attempt: number;
  error: string | null;
  result: unknown;
  attempts: unknown[];
  diagnostics: unknown[];
}
const reads = new Set(['discover', 'list', 'read', 'status', 'events']);
export const domainsApi = {
  connectors: () =>
    request<{ connectors: DomainConnector[] }>('/admin/domains/connectors'),
  call: <T>(
    client: string,
    command: Record<string, unknown> & { action: string },
  ) =>
    request<T>(
      `/admin/domains/${reads.has(command.action) ? 'inspect' : 'command'}`,
      { method: 'POST', body: { client_id: client, command } },
    ),
};
