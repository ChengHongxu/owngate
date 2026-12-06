// Field policy and secret scrubbing at the common output boundary.
import type { JSONSchema, SensitivityTag } from '@owngate/core';

export type SensitivityLevel = SensitivityTag;
export interface RedactionContext {
  includeContent?: boolean;
  includePii?: boolean;
  includeFinancial?: boolean;
  includeUntrusted?: boolean;
}

const SECRET_KEY = /^(?:password|passwd|secret|token|.*_token|.*_secret|api[_-]?key|authorization|cookie|set-cookie)$/i;
const JSON_ANNOTATIONS = new Set([
  'x-sensitivity', 'x-secret', 'x-untrusted', 'writeOnly', 'readOnly', 'deprecated',
  'title', 'description', '$comment', 'default', 'examples',
  'x-unit', 'x-scope', 'x-dimension', 'x-unknown-reason', 'x-from',
]);
const UNSUPPORTED_OUTPUT_POLICIES = [
  '$ref', '$dynamicRef', '$recursiveRef', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'contentSchema',
];
const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isSchema(value: unknown): value is JSONSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isClassifiedJson(schema: JSONSchema): boolean {
  // Only an explicit, annotation-only classification declares an arbitrary JSON subtree.
  return Object.hasOwn(schema, 'x-sensitivity') && Object.keys(schema).every(key => JSON_ANNOTATIONS.has(key));
}

/** Registered credential values never leave errors, audit records or results. */
export class SecretRedactor {
  private readonly scopes = new Map<string, Set<string>>();

  register(scope: string, values: Iterable<string>): void {
    this.scopes.set(scope, new Set([...values].filter((value) => value.length > 0)));
  }

  unregister(scope: string): void { this.scopes.delete(scope); }

  redact<T>(value: T): T {
    const secrets = [...new Set([...this.scopes.values()].flatMap((values) => [...values]))]
      .sort((a, b) => b.length - a.length);
    const scrubString = (text: string): string => {
      let out = text;
      for (const secret of secrets) out = out.split(secret).join('[REDACTED]');
      return out
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
        .replace(/\badmin-[a-f\d]{64}\b/gi, '[REDACTED]')
        .replace(/\b(?:Set-Cookie|Cookie)\s*:\s*[^\r\n]+/gi, 'Cookie: [REDACTED]');
    };
    const walk = (item: unknown): unknown => {
      if (typeof item === 'string') return scrubString(item);
      if (Array.isArray(item)) return item.map(walk);
      if (typeof item === 'object' && item !== null) {
        return Object.fromEntries(Object.entries(item).map(([key, val]) => [key, SECRET_KEY.test(key) ? '[REDACTED]' : walk(val)]));
      }
      return item;
    };
    return walk(value) as T;
  }
}

export function redact(
  data: unknown,
  schema: JSONSchema,
  ctx: RedactionContext = {},
): { data: unknown; redacted: string[] } {
  const paths: string[] = [];
  // A container's implicit root classification must not hide explicitly classified children.
  const defaultContent = typeof data !== 'object' || data === null;
  return { data: redactValue(data, schema, ctx, '', paths, '', defaultContent), redacted: paths };
}

function shouldRedact(schema: JSONSchema, ctx: RedactionContext, key: string, defaultContent = true): boolean {
  // Secrets and credentials remain redacted even for the administrator.
  if (SECRET_KEY.test(key) || schema['writeOnly'] === true || schema['x-secret'] === true || schema['x-sensitivity'] === 'secret' || schema['x-sensitivity'] === 'credentials') return true;
  if (ctx.includeUntrusted === false && schema['x-untrusted'] === true) return true;
  const classified = Object.hasOwn(schema, 'x-sensitivity');
  if (!classified && !defaultContent) return false;
  const sensitivity = classified ? schema['x-sensitivity'] : 'content';
  if (sensitivity === 'pii') return ctx.includePii !== true;
  if (sensitivity === 'financial') return ctx.includeFinancial === false;
  if (sensitivity === 'content') return ctx.includeContent === false;
  // An unrecognized classification must not become a way to bypass policy.
  return true;
}

/**
 * Whether every declared output value is readable as an opaque copy, without a field mapping.
 * Only fixed, closed object shapes, homogeneous arrays and typed scalars are proven safe.
 * Dynamic keys, unresolved references and unsupported applicators fail closed. Annotation
 * business values and unused definitions are not policy locations. This does not scrub secrets.
 */
export function canReadUnstructuredOutput(schema: JSONSchema, ctx: RedactionContext = {}): boolean {
  return canReadWholeOutput(schema, ctx, false);
}

/** Policy for a validated whole materialized channel, including explicitly classified JSON. */
export function canReadMaterializedOutput(schema: JSONSchema, ctx: RedactionContext = {}): boolean {
  return canReadWholeOutput(schema, ctx, true);
}

function canReadWholeOutput(schema: JSONSchema, ctx: RedactionContext, materialized: boolean): boolean {
  const ancestors = new Set<JSONSchema>();
  const visit = (node: unknown, key = '', root = false): boolean => {
    if (!isSchema(node) || ancestors.has(node)) return false;
    if (['writeOnly', 'x-secret', 'x-untrusted'].some(flag => Object.hasOwn(node, flag) && typeof node[flag] !== 'boolean')) return false;
    if (materialized && isClassifiedJson(node)) return !shouldRedact(node, ctx, key);
    const type = node['type'];
    const types = typeof type === 'string' ? [type] : Array.isArray(type) ? type : [];
    if (!types.length || types.some(value => typeof value !== 'string' || !JSON_TYPES.has(value))) return false;
    const defaultContent = !root || types.some(value => value !== 'object' && value !== 'array');
    if (shouldRedact(node, ctx, key, defaultContent)) return false;
    if (UNSUPPORTED_OUTPUT_POLICIES.some(keyword => Object.hasOwn(node, keyword))) return false;
    ancestors.add(node);
    try {
      if (types.includes('object')) {
        const additional = node['additionalProperties'];
        if (additional !== false && (!materialized || !isSchema(additional) || !visit(additional))) return false;
        if (['patternProperties', 'propertyNames', 'dependencies', 'dependentSchemas', 'unevaluatedProperties'].some(keyword => Object.hasOwn(node, keyword))) return false;
        const properties = node['properties'];
        if (properties !== undefined && !isSchema(properties)) return false;
        if (!Object.entries(properties ?? {}).every(([name, child]) => visit(child, name))) return false;
      }
      if (types.includes('array')) {
        if (['prefixItems', 'additionalItems', 'contains', 'unevaluatedItems'].some(keyword => Object.hasOwn(node, keyword))) return false;
        if (!visit(node['items'])) return false;
      }
      return true;
    } finally {
      ancestors.delete(node);
    }
  };
  return visit(schema, '', true);
}

function redactValue(
  value: unknown,
  schema: JSONSchema,
  ctx: RedactionContext,
  path: string,
  paths: string[],
  key = '',
  defaultContent = true,
): unknown {
  if (shouldRedact(schema, ctx, key, defaultContent)) {
    paths.push(path);
    return null;
  }
  if (value === null || value === undefined) return value;
  const arbitraryJson = isClassifiedJson(schema);
  if (typeof value === 'object' && !Array.isArray(value)) {
    const props = isSchema(schema['properties']) ? schema['properties'] : {};
    const additional = arbitraryJson ? schema : schema['additionalProperties'];
    const entries: [string, unknown][] = [];
    for (const [name, val] of Object.entries(value)) {
      const fieldPath = path ? `${path}.${name}` : name;
      const child = Object.hasOwn(props, name) ? props[name] : additional;
      if (!isSchema(child)) {
        // Boolean additionalProperties never declares deliverable dynamic fields.
        paths.push(fieldPath);
        continue;
      }
      entries.push([name, redactValue(val, child, ctx, fieldPath, paths, name)]);
    }
    return Object.fromEntries(entries);
  }
  if (Array.isArray(value)) {
    const items = arbitraryJson ? schema : schema['items'];
    if (!isSchema(items)) {
      paths.push(path);
      return null;
    }
    return value.map((item, i) => redactValue(item, items, ctx, `${path}[${i}]`, paths));
  }
  return value;
}
