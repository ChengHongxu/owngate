import { Ajv } from 'ajv';
import { schemaForValidation, err, fail, ok, type Capability, type FieldMeta, type ResultEnvelope } from '@owngate/core';
import { decodePluginResult } from '@owngate/connector-runtime';

// Each capability schema owns its IDs; replacements must not collide with prior releases.
const outputValidators = new WeakMap<Capability['output'], ReturnType<Ajv['compile']>>();
function outputValidator(schema: Capability['output']) {
  let validate = outputValidators.get(schema);
  if (!validate) {
    validate = new Ajv({ allErrors: true, strict: false, validateFormats: false }).compile(schemaForValidation(schema));
    outputValidators.set(schema, validate);
  }
  return validate;
}

/** Convert isolated adapter values into host-owned result metadata. */
export function projectPluginResult(
  data: unknown,
  capability: Capability,
  source: ResultEnvelope['source'],
  sanitize: (data: unknown) => unknown,
): ResultEnvelope {
  let decoded: ReturnType<typeof decodePluginResult>;
  try { decoded = decodePluginResult(sanitize(data), capability.output); }
  catch { return fail(err('PARSE_FAILED', 'Plugin result annotations do not match capability schema'), source); }
  const sanitized = decoded.data;
  if (!outputValidator(capability.output)(sanitized)) return fail(err('PARSE_FAILED', 'Plugin output does not match capability schema'), source);
  const fields: Record<string, FieldMeta> = Object.create(null);
  const properties = capability.output['properties'] as Record<string, Record<string, unknown>> | undefined;
  for (const [key, schema] of Object.entries(properties ?? {})) {
    const value = (sanitized as Record<string, unknown> | null)?.[key];
    fields[key] = { status: value === null || value === undefined ? 'unknown' : 'ok', untrusted: true,
      ...(typeof schema['x-unit'] === 'string' ? { unit: schema['x-unit'] } : {}),
      ...(typeof schema['x-scope'] === 'string' ? { scope: schema['x-scope'] } : {}),
      ...(['pii', 'financial', 'content'].includes(String(schema['x-sensitivity'])) ? { sensitivity: schema['x-sensitivity'] as NonNullable<FieldMeta['sensitivity']> } : {}),
      ...decoded.fields[key],
    };
  }
  const result = ok(sanitized, source, { fields, warnings: decoded.warnings });
  if (Object.values(fields).some(field => field.status === 'unknown')) { result.outcome = 'partial'; result.status = 'partial'; }
  return result;
}
