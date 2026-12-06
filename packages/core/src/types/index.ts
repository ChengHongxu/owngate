// Core domain types — the canonical vocabulary shared across all packages.
// Nothing here may import from other @owngate packages.

import type { Capability } from './capability.js';
import type { ConnectionPresence, RuntimeId } from './runtime.js';
export * from './runtime.js';
export * from './policy.js';
export * from './durable-execution.js';
export * from './capability.js';
export * from './login.js';
export * from './verification.js';

export type Effect = 'read' | 'write' | 'destructive' | 'external_send' | 'financial';

export type CapabilityKind = 'query' | 'action';

export type ApprovalPolicy = 'never' | 'always' | 'policy';

export type CancelPolicy = 'none' | 'local_only' | 'remote';

export type IdempotencyPolicy = 'native' | 'verify' | 'none';

export type Transport = RuntimeId;

export type SupportStatus =
  | 'supported'
  | 'partial'
  | 'unverified'
  | 'unavailable'
  | 'needs_auth'
  | 'needs_plan'
  | 'needs_adapter'
  | 'unsupported'
  | 'disabled';

export type SupportState = Capability['support'];

/** A connection summary, kept separate from an individual capability's state. */
export interface ConnectionHealth {
  status: 'healthy' | 'partial' | 'unverified' | 'needs_auth' | 'needs_adapter' | 'unavailable' | 'needs_plan' | 'disabled' | 'unsupported' | 'paused';
  reason?: string;
  presence?: ConnectionPresence;
}

/** JSON Schema (draft-07 subset) with x-* extension keywords */
export type JSONSchema = Record<string, unknown>;

/** Static display binding into an already authorized result; never executable. */
export interface PresentationField {
  path: string;
  label?: string;
  format?: 'text' | 'number' | 'datetime' | 'link' | 'badge';
  prominent?: boolean;
}

export interface ResultPresentation {
  type: 'auto' | 'stats' | 'table' | 'list' | 'feed' | 'json';
  items?: string;
  fields?: PresentationField[];
  columns?: PresentationField[];
  max_rows?: number;
}

export interface Connector {
  id: string;
  version: string;
  title: string;
  transport: Transport;
  capabilities: Record<string, Capability>;
}

export interface Connection {
  id: string;
  connector_id: string;
  label: string;
  config: Record<string, unknown>;
  /** per-capability support states (overrides connector defaults) */
  capability_states: Record<string, SupportState>;
  paused?: boolean;
  scope?: 'personal' | 'organization';
  tags?: string[];
  created_at: string;
  updated_at: string;
}

export interface Client {
  id: string;
  label: string;
  revoked: boolean;
  expires_at?: string | null;
  created_at: string;
}

export interface Grant {
  client_id: string;
  connection_id: string;
  /** capability ids; '*' means all supported query capabilities */
  capabilities: string[];
  visibility?: { pii?: boolean; financial?: boolean; content?: boolean };
}

export * from './task.js';
export { taskViewSchema, taskViewJsonSchema } from './task-view.js';
