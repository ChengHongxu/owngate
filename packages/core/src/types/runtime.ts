import { z } from 'zod';

/** Built-in transports registered by default in the core control plane. */
export const BUILTIN_TRANSPORTS = ['http', 'browser'] as const;

/** Open runtime identifier replacing hardcoded transport enums (e.g. http, code, browser, mcp, agent-tunnel, ssh). */
export const runtimeIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export type RuntimeId = string;

/** Extensible sensitivity classification tags; unknown tags fail closed at the redaction boundary. */
export const BUILTIN_SENSITIVITY_TAGS = [
  'pii',
  'financial',
  'content',
  'credentials',
  'system',
  'location',
  'contacts',
  'messages',
  'notifications',
] as const;

export type BuiltinSensitivityTag = (typeof BUILTIN_SENSITIVITY_TAGS)[number];
export type SensitivityTag = BuiltinSensitivityTag | `x-${string}`;

export const sensitivityTagSchema = z.union([
  z.enum(BUILTIN_SENSITIVITY_TAGS),
  z.string().regex(/^x-[a-z0-9][a-z0-9._-]{0,63}$/) as z.ZodType<`x-${string}`>,
]);

/** Target endpoint descriptor validated by each RuntimeDriver rather than hardcoded http(s): checks. */
export interface EndpointDescriptor {
  scheme: string;
  address: string;
  metadata?: Record<string, string | number | boolean>;
}

/** Optional streaming chunk contract reserved for future streaming drivers. */
export interface ExecutionChunk {
  seq: number;
  kind: 'stdout' | 'stderr' | 'delta' | 'progress' | 'metric' | 'artifact';
  payload: unknown;
  at: string;
}

export interface DriverInvokeContext {
  connection_id: string;
  capability_id: string;
  input: unknown;
  config: Readonly<Record<string, unknown>>;
  /** Host-scoped credential handle injected only inside isolated runtime boundaries. */
  credential_handle?: string;
  execution?: { operation_id: string; idempotency_key: string; resource_id?: string };
  signal?: AbortSignal;
  emitChunk?: (chunk: Omit<ExecutionChunk, 'seq' | 'at'>) => Promise<void>;
}

export interface DriverInvokeResult {
  status: 'ok' | 'partial' | 'error';
  data?: unknown;
  data_time?: string | null;
  error?: { code: string; message: string; retryable?: boolean };
  warnings?: string[];
}

/** Uniform contract implemented by each isolated transport/execution driver. */
export interface RuntimeDriver {
  readonly id: RuntimeId;
  readonly supportsStreaming: boolean;
  readonly supportsPresence: boolean;
  validateEndpoint?(config: Record<string, unknown>): { ok: true; endpoint: EndpointDescriptor } | { ok: false; reason: string };
  status(): Promise<{ available: boolean; reason?: string }>;
  invoke(ctx: DriverInvokeContext): Promise<DriverInvokeResult>;
  cancel?(operationId: string): Promise<{ acknowledged: boolean }>;
}

export interface RuntimeDriverRegistry {
  register(driver: RuntimeDriver): void;
  get(id: RuntimeId): RuntimeDriver | undefined;
  list(): RuntimeDriver[];
  has(id: RuntimeId): boolean;
}

/** Pluggable connection authentication / pairing declaration rendered generically by UI. */
export type AuthFlow =
  | {
      kind: 'credentials';
      fields: Record<string, {
        type: 'string' | 'multiline_secret' | 'certificate_pem';
        label: string;
        secret: boolean;
        required: boolean;
        fingerprint_hint?: 'sha256';
      }>;
    }
  | {
      kind: 'browser_session';
      login_url: string;
      allowed_domains: string[];
      conditions: Array<
        | { type: 'cookie'; name: string; domain: string }
        | { type: 'url_not_contains'; pattern: string }
      >;
    }
  | {
      kind: 'oauth2';
      mode: 'authorization_code_pkce' | 'device_code';
      authorize_url?: string;
      device_authorization_url?: string;
      token_url: string;
      scopes: string[];
    }
  | {
      kind: 'device_pairing';
      protocol: 'mtls_csr' | 'noise_ik';
      code_ttl_seconds: number;
      show_qr: boolean;
      attestation?: 'none' | 'ed25519_keypair' | 'platform_keychain';
    };

export interface PairingTicket {
  pairing_id: string;
  connection_id: string;
  one_time_code: string;
  qr_payload: string;
  expires_at: string;
}

export type PresenceMode = 'pull_probe' | 'push_heartbeat' | 'hybrid';
export type PresenceState = 'online' | 'offline' | 'degraded' | 'auth_required' | 'unknown';

export interface DeviceInfo {
  hostname?: string;
  os?: string;
  arch?: string;
  agent_version?: string;
  account_label?: string;
}

export interface ConnectionPresence {
  connection_id: string;
  mode: PresenceMode;
  state: PresenceState;
  last_seen_at: string | null;
  last_probed_at: string | null;
  heartbeat_ttl_ms?: number;
  session_id?: string;
  device?: DeviceInfo;
  reason?: string;
}
