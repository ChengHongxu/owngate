import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema, type JsonSchema7Type } from 'zod-to-json-schema';
import { compiledCapabilityDefinitionSchema, compiledCapabilityDefinitionJsonSchema } from './compiled-capability.js';
import { httpConfigSchema, httpConfigJsonSchema } from './http-config.js';
import type { CompiledCapabilityDefinition, CompiledConnector } from './loader.js';

/** Executable HTTP declarations; credentials and policy remain host-owned. */
export const compiledHttpDefinitionSchema = z.object({ http: httpConfigSchema }).merge(
  compiledCapabilityDefinitionSchema.pick({
    request: true, output: true, success_when: true, auth_failed_when: true,
  }),
);
export type CompiledHttpDefinition = z.infer<typeof compiledHttpDefinitionSchema>;

// Reuse the canonical generated field schemas, including custom dictionary validation.
const capabilityProperties = compiledCapabilityDefinitionJsonSchema['properties'] as Record<string, unknown>;
export const compiledHttpDefinitionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(compiledHttpDefinitionSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => {
      for (const [key, field] of Object.entries(compiledCapabilityDefinitionSchema.shape)) {
        if (def === field._def) return capabilityProperties[key] as JsonSchema7Type;
      }
      if (def === httpConfigSchema._def) return Object.fromEntries(Object.entries(httpConfigJsonSchema)
        .filter(([name]) => name !== '$id' && name !== '$schema')) as JsonSchema7Type;
      return ignoreOverride;
    },
  }),
  $id: 'owngate.compiled-http-definition/v1',
};

/** Project only executable declarations into an independent task snapshot. */
export function compileHttpDefinition(
  http: NonNullable<CompiledConnector['http']>,
  capability: CompiledCapabilityDefinition,
): CompiledHttpDefinition {
  return compiledHttpDefinitionSchema.parse({
    http,
    request: capability.request,
    ...(capability.output !== undefined ? { output: capability.output } : {}),
    ...(capability.success_when !== undefined ? { success_when: capability.success_when } : {}),
    ...(capability.auth_failed_when !== undefined ? { auth_failed_when: capability.auth_failed_when } : {}),
  });
}
