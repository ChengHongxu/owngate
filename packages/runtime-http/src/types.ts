import type { Capability, Connection, ResultEnvelope } from '@owngate/core';
import type { CompiledHttpDefinition, PluginErrorCode, PluginExecutorHttpMethod, PluginResult } from '@owngate/connector-runtime';

export type HttpDefinition = CompiledHttpDefinition;
export interface HttpJob {
  connection: Connection;
  capability: Capability;
  input: unknown;
  definition: HttpDefinition;
  broker_url: string;
  timeout_ms: number;
  allow_writes?: boolean;
}
export interface CodePluginJob {
  release_digest?: string;
  entrypoint: string;
  capability_id: string;
  input: unknown;
  execution?: { operation_id: string; idempotency_key: string };
  config?: Record<string, string | number | boolean>;
  requires?: ('http')[];
  http_targets?: Array<{ method: PluginExecutorHttpMethod; url: string }>;
  files: Record<string, string>;
  broker_url?: string;
  timeout_ms: number;
  max_input_bytes?: number;
  max_output_bytes?: number;
  max_broker_requests?: number;
}
export type CodePluginResponse =
  | { outcome: 'ok'; value: PluginResult<unknown> }
  | { outcome: 'plugin_error'; code: PluginErrorCode }
  | { outcome: 'module_error'; code: string }
  | { outcome: 'error'; code: string };
export interface RuntimeRequest { id: string; job: HttpJob }
export interface RuntimeResponse { id: string; result?: ResultEnvelope; error?: 'CONNECTOR_CRASHED' | 'UPSTREAM_TIMEOUT' }
