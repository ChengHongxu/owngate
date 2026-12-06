import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { runtimeIdSchema } from '@owngate/core';
import { assertJson } from './domains/json.js';
import { pluginVersionSchema } from './version.js';
import type { CompiledConnector } from './loader.js';

const identifier = z.string().min(1).max(200);
/** A reference into a verified release, never an instruction to load host code. */
export const packageExecutionReferenceSchema = z.object({
  plugin_id: z.string().regex(/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/),
  version: pluginVersionSchema,
  release_digest: z.string().regex(/^[a-f0-9]{64}$/),
  local_id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  entrypoint: z.string().regex(/^dist\/(?!(?:.*\/)?\.{1,2}(?:\/|$))(?:[^/\\\x00-\x1f\x7f:]+\/)*[^/\\\x00-\x1f\x7f:]+\.mjs$/)
    .refine(path => path.normalize('NFC') === path && path.split('/').every(part => part !== '.' && part !== '..'), 'Entrypoint must be normalized'),
}).strict();
export type PackageExecutionReference = z.infer<typeof packageExecutionReferenceSchema>;

/** Selects an executor; request, output and authentication declarations remain canonical elsewhere. */
export const executionBindingSchema = z.union([
  z.object({ kind: z.literal('http'), implementation: z.literal('declarative') }).strict(),
  z.object({ kind: z.literal('http'), implementation: z.literal('host-adapter'), connector_id: z.string().regex(/^[a-zA-Z0-9_-]+$/) }).strict(),
  z.object({ kind: z.literal('code'), package: packageExecutionReferenceSchema }).strict(),
  z.object({ kind: z.literal('browser'), implementation: z.literal('package'), package: packageExecutionReferenceSchema }).strict(),
  z.object({ kind: z.literal('browser'), implementation: z.literal('host'), binding: z.string().regex(/^[a-z][a-z0-9.-]{0,127}$/) }).strict(),
  z.object({ kind: z.literal('domain'), definition_id: identifier, operation_id: identifier }).strict(),
  z.object({ kind: z.literal('driver'), runtime: runtimeIdSchema }).strict(),
  z.object({ kind: z.literal('unavailable'), reason: z.enum(['remote', 'missing-implementation']) }).strict(),
]);
export type ExecutionBinding = z.infer<typeof executionBindingSchema>;
export const executionBindingJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(executionBindingSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.execution-binding/v1',
};
// z.record discards __proto__; capability names are arbitrary own keys.
export const executionBindingsSchema = z.custom<Record<string, unknown>>(value => {
  try { assertJson(value); return !!value && typeof value === 'object' && !Array.isArray(value); }
  catch { return false; }
}).transform((value, context): Record<string, ExecutionBinding> => Object.fromEntries(Object.entries(value).map(([id, binding]) => {
  const parsed = executionBindingSchema.safeParse(binding);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [id, ...issue.path] });
    return [id, binding as ExecutionBinding];
  }
  return [id, parsed.data];
})));
export const executionBindingsJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(executionBindingsSchema, { target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === executionBindingsSchema._def
      ? { type: 'object', additionalProperties: zodToJsonSchema(executionBindingSchema, { target: 'jsonSchema7', $refStrategy: 'none' }) }
      : ignoreOverride }),
  $id: 'owngate.execution-bindings/v1',
};

/** Reject inherited/accessor targets and incomplete coverage; return an independent snapshot. */
export function snapshotExecutionBindings(
  capabilities: CompiledConnector['capabilities'], value: unknown,
): Record<string, ExecutionBinding> {
  const bindings: Record<string, ExecutionBinding> = Object.assign(Object.create(null), executionBindingsSchema.parse(value));
  for (const id of Object.keys(bindings)) {
    if (!Object.hasOwn(capabilities, id)) throw new Error(`Orphan execution binding: ${id}`);
  }
  for (const id of Object.keys(capabilities)) {
    if (!Object.hasOwn(bindings, id)) throw new Error(`Missing execution binding: ${id}`);
    const descriptor = Object.getOwnPropertyDescriptor(capabilities, id)!;
    if (!Object.hasOwn(descriptor, 'value') || !descriptor.value || descriptor.value.id !== id)
      throw new Error(`Invalid capability identity: ${id}`);
  }
  return bindings;
}

/** Compile only ordinary declarations. Browser authority is established by host directory admission. */
export function compileManifestBindings(
  connector: Pick<CompiledConnector, 'id' | 'transport' | 'capabilities' | 'http' | 'capabilityDefs'>,
): Record<string, ExecutionBinding> {
  return snapshotExecutionBindings(connector.capabilities, Object.fromEntries(Object.keys(connector.capabilities).map(id => {
    const request = connector.capabilityDefs?.[id]?.request;
    const binding: ExecutionBinding = connector.transport === 'browser' || !connector.http || !request
      ? { kind: 'unavailable', reason: 'missing-implementation' }
      : request.method === 'ADAPTER'
        ? { kind: 'http', implementation: 'host-adapter', connector_id: connector.id }
        : { kind: 'http', implementation: 'declarative' };
    return [id, binding];
  })));
}
