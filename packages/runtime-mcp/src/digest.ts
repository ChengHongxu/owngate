import { createHash } from 'node:crypto';
import type { McpDiscoveredTool } from './types.js';

/** Recursively canonicalize JSON values with deterministic key ordering. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) => a.localeCompare(b))) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) out[key] = canonicalizeJson(val);
    }
    return out;
  }
  return value;
}

/**
 * Compute SHA-256 definition_digest over
 * canonical({ name, title, description, inputSchema, annotations }) per ADR §4.1.
 */
export function computeToolDefinitionDigest(tool: {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
  annotations?: Record<string, unknown> | undefined;
}): string {
  const payload = canonicalizeJson({
    name: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    annotations: tool.annotations ?? null,
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Compute deterministic fingerprint over the complete upstream tool catalog. */
export function computeUpstreamFingerprint(tools: ReadonlyArray<Pick<McpDiscoveredTool, 'name' | 'definition_digest'>>): string {
  const pairs = [...tools]
    .map((t) => [t.name, t.definition_digest] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}
