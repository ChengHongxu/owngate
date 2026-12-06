import { Ajv } from 'ajv';
import { CODE_CLASSIFICATION } from '../errors/index.js';
import { BUILTIN_SENSITIVITY_TAGS } from '../types/runtime.js';
import type { ResultEnvelope } from './index.js';

const error = {
  type: 'object', additionalProperties: false, required: ['code', 'message', 'retryable'],
  properties: { code: { enum: Object.keys(CODE_CLASSIFICATION) }, message: { type: 'string' }, retryable: { type: 'boolean' }, details: {} },
} as const;

/** The existing result wire shape; business data is validated against the capability separately. */
export const resultEnvelopeSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'owngate.result-envelope/v1',
  type: 'object', additionalProperties: false,
  required: ['status', 'outcome', 'data', 'error', 'fields', 'source', 'data_time', 'queried_at', 'cache', 'warnings'],
  properties: {
    status: { enum: [...new Set(['ok', 'partial', ...Object.values(CODE_CLASSIFICATION).map(value => value.status)])] },
    outcome: { enum: ['success', 'partial', 'error'] },
    data: {},
    error: { anyOf: [{ type: 'null' }, error] },
    fields: {
      type: 'object', additionalProperties: {
        type: 'object', additionalProperties: false, required: ['status'],
        properties: {
          status: { enum: ['ok', 'unknown', 'unavailable', 'expired', 'redacted'] },
          reason: { type: 'string' }, unit: { type: 'string' }, scope: { type: 'string' },
          sensitivity: { anyOf: [{ enum: [...BUILTIN_SENSITIVITY_TAGS] }, { type: 'string', pattern: '^x-[a-z0-9][a-z0-9._-]{0,63}$' }] }, untrusted: { type: 'boolean' }, dimension: { type: 'string' },
        },
      },
    },
    source: {
      type: 'object', additionalProperties: false, required: ['connection_id', 'connection_label', 'capability_id', 'support'],
      properties: {
        connection_id: { type: 'string' }, connection_label: { type: 'string' }, capability_id: { type: 'string' },
        support: {
          type: 'object', additionalProperties: false, required: ['status'],
          properties: {
            status: { enum: ['supported', 'partial', 'unverified', 'unavailable', 'needs_auth', 'needs_plan', 'needs_adapter', 'unsupported', 'disabled'] },
            reason: { type: 'string' }, probed_at: { type: 'string' },
          },
        },
        plugin: {
          type: 'object', additionalProperties: false, required: ['plugin_id', 'release_digest'],
          properties: { plugin_id: { type: 'string' }, release_digest: { type: 'string' } },
        },
      },
    },
    data_time: { type: 'string' }, queried_at: { type: 'string' },
    cache: {
      anyOf: [{ type: 'null' }, {
        type: 'object', additionalProperties: false, required: ['hit', 'cached_at', 'expires_at', 'ttl'],
        properties: { hit: { type: 'boolean' }, cached_at: { type: 'string' }, expires_at: { type: 'string' }, ttl: { type: 'number', minimum: 0 } },
      }],
    },
    warnings: { type: 'array', items: { type: 'string' } },
    execution: {
      type: 'object', additionalProperties: false, required: ['id', 'started_at', 'duration_ms', 'steps'],
      properties: {
        id: { type: 'string' }, started_at: { type: 'string' }, duration_ms: { type: 'number', minimum: 0 },
        steps: {
          type: 'array', items: {
            type: 'object', additionalProperties: false, required: ['id', 'label', 'status', 'duration_ms'],
            properties: {
              id: { type: 'string' }, label: { type: 'string' }, status: { enum: ['success', 'partial', 'error', 'skipped'] },
              duration_ms: { type: 'number', minimum: 0 }, detail: { type: 'string' }, code: { type: 'string' },
            },
          },
        },
      },
    },
  },
  oneOf: [
    { properties: { outcome: { const: 'success' }, status: { const: 'ok' }, error: { type: 'null' } } },
    { properties: { outcome: { const: 'partial' }, status: { const: 'partial' } } },
    {
      properties: { outcome: { const: 'error' }, data: { type: 'null' }, error },
      oneOf: Object.entries(CODE_CLASSIFICATION).map(([code, classification]) => ({
        properties: { status: { const: classification.status }, error: { type: 'object', properties: { code: { const: code } } } },
      })),
    },
  ],
} as const;

const validate = new Ajv({ strict: true, ownProperties: true }).compile<ResultEnvelope>(resultEnvelopeSchema);

/** Does not coerce, default, strip, authorize or rewrite the supplied result. */
export function isResultEnvelope(value: unknown): value is ResultEnvelope {
  return validate(value);
}
