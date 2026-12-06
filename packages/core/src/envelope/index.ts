// Result envelope — the single shape every capability result returns.
// Design doc §5: "统一结果信封：来源、双时间戳、缓存、单位、完整性、字段级状态"
// Design doc §3.2.1: x-* keywords carried through here.

import type { SensitivityTag, SupportState } from '../types/index.js';
import { CODE_CLASSIFICATION } from '../errors/index.js';
import type { ApiError, EnvelopeStatus } from '../errors/index.js';

export { isResultEnvelope, resultEnvelopeSchema } from './result-schema.js';

/** Field-level status, parallel to output schema. */
export type FieldStatus =
  | 'ok'           // 有值
  | 'unknown'      // 站点不提供，不应填 0
  | 'unavailable'  // 本应可获取但本次失败
  | 'expired'      // 数据过期
  | 'redacted';    // 被脱敏移除

/** Per-field metadata, key matches output schema property name. */
export interface FieldMeta {
  status: FieldStatus;
  reason?: string;            // why this field is not 'ok'
  unit?: string;               // x-unit
  scope?: string;              // x-scope
  sensitivity?: SensitivityTag;
  untrusted?: boolean;         // x-untrusted
  dimension?: string;          // x-dimension
}

/** Administrator-only observations of an actual invocation, never business data. */
export interface ExecutionStep {
  id: string;
  label: string;
  status: 'success' | 'partial' | 'error' | 'skipped';
  duration_ms: number;
  detail?: string;
  code?: string;
}

export interface ExecutionTrace {
  id: string;
  started_at: string;
  duration_ms: number;
  steps: ExecutionStep[];
}

export interface ResultEnvelope<T = unknown> {
  /**
   * §6 status: ok on success, partial on partial, and on error the status
   * CODE_CLASSIFICATION assigns to error.code (needs_reauth, forbidden, ...).
   * The CLI exit code is EXIT_CODE[status].
   */
  status: EnvelopeStatus;
  /** success | error | partial */
  outcome: 'success' | 'error' | 'partial';
  /** data if outcome is success/partial, null on error */
  data: T | null;
  /** present when outcome is error or partial */
  error: ApiError | null;
  /** per-field status map, only for fields that are not 'ok' */
  fields: Record<string, FieldMeta>;
  /** which connection produced this result */
  source: {
    connection_id: string;
    connection_label: string;
    capability_id: string;
    support: SupportState;
    /** Verified release captured by the host before execution. */
    plugin?: { plugin_id: string; release_digest: string };
  };
  /** data timestamp from the site; falls back to queried_at if site omits it */
  data_time: string;
  /** when we executed the query */
  queried_at: string;
  /** cache info if served from cache */
  cache: { hit: boolean; cached_at: string; expires_at: string; ttl: number } | null;
  /** warnings that didn't change outcome (e.g. type mismatch in expression) */
  warnings: string[];
  /** Only attached at the authenticated administrator response boundary. */
  execution?: ExecutionTrace;
}

/** Scrub a host-owned envelope while keeping field-path keys separate from business values. */
export function sanitizeResultEnvelope(
  value: ResultEnvelope,
  sanitize?: (value: unknown) => unknown,
): ResultEnvelope {
  if (!sanitize) return value;
  const { fields, ...envelope } = value;
  return {
    ...sanitize(envelope) as Omit<ResultEnvelope, 'fields'>,
    fields: Object.fromEntries(Object.entries(fields).map(([path, metadata]) => [path, sanitize(metadata) as FieldMeta])),
  };
}

/** Helper: build a success envelope with minimal boilerplate. */
export function ok<T>(
  data: T,
  source: ResultEnvelope['source'],
  opts: Partial<Pick<ResultEnvelope, 'fields' | 'data_time' | 'cache' | 'warnings'>> = {},
): ResultEnvelope<T> {
  return {
    status: 'ok',
    outcome: 'success',
    data,
    error: null,
    fields: opts.fields ?? {},
    source,
    data_time: opts.data_time ?? new Date().toISOString(),
    queried_at: new Date().toISOString(),
    cache: opts.cache ?? null,
    warnings: opts.warnings ?? [],
  };
}

/** Helper: build an error envelope. */
export function fail(
  error: ApiError,
  source: ResultEnvelope['source'],
  opts: Partial<Pick<ResultEnvelope, 'fields' | 'warnings'>> = {},
): ResultEnvelope {
  return {
    status: CODE_CLASSIFICATION[error.code].status,
    outcome: 'error',
    data: null,
    error,
    fields: opts.fields ?? {},
    source,
    data_time: new Date().toISOString(),
    queried_at: new Date().toISOString(),
    cache: null,
    warnings: opts.warnings ?? [],
  };
}

/** Helper: build a partial envelope (some fields present, some unavailable). */
export function partial<T>(
  data: T,
  error: ApiError,
  source: ResultEnvelope['source'],
  opts: Partial<Pick<ResultEnvelope, 'fields' | 'data_time' | 'cache' | 'warnings'>> = {},
): ResultEnvelope<T> {
  return {
    status: 'partial',
    outcome: 'partial',
    data,
    error,
    fields: opts.fields ?? {},
    source,
    data_time: opts.data_time ?? new Date().toISOString(),
    queried_at: new Date().toISOString(),
    cache: opts.cache ?? null,
    warnings: opts.warnings ?? [],
  };
}
