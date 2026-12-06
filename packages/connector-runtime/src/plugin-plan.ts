import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema, type JsonSchema7Type } from 'zod-to-json-schema';
import { pluginVersionSchema } from './plugin.js';
import { pluginEnginesSchema } from './plugin-engines.js';
import { pluginSchemaDependencySchema } from './plugin-schema-dependency.js';
import { pluginInstallationGrantSchema, pluginInstallationGrantSchemaOverride } from './plugin-installation-grant.js';
import { pluginPermissionDeclarationSchema, pluginPermissionDeclarationSchemaOverride } from './plugin-permission.js';
import { pluginRuntimeBoundary, pluginRuntimeBoundarySchema, type PluginRuntimeBoundary } from './plugin-runtime-boundary.js';

const boundarySchema = z.custom<PluginRuntimeBoundary>(value => {
  if (!value || typeof value !== 'object' || !('runtime' in value)) return false;
  try { return isDeepStrictEqual(value, pluginRuntimeBoundary(value.runtime as string)); } catch { return false; }
});
const operationSchema = z.object({
  id: z.string(), title: z.string(), method: z.string(), path: z.string(), eligible: z.boolean(), reason: z.string(),
  kind: z.enum(['query', 'action']).optional(), effect: z.string().optional(),
  high_risk: z.boolean().optional(), risk_warning: z.string().optional(),
  subscribable: z.boolean().optional(),
}).strict();
const runtimeSchema = z.object({
  name: z.string(), available: z.boolean(), reason: z.string().optional(), boundary: boundarySchema.optional(),
}).strict();
export const pluginConnectorMetadataSchema = z.object({
  connector_id: z.string(), local_id: z.string(), title: z.string(), transport: z.string(),
  operations: z.array(operationSchema), runtime: runtimeSchema,
  enabled_capabilities: z.array(z.string()), access: pluginPermissionDeclarationSchema,
}).strict();
export const pluginActionSchema = z.enum(['install', 'replace', 'upgrade', 'reconfigure', 'rollback', 'disable', 'enable', 'remove']);
/** Host-generated plan structure; freshness, digest binding and execution authority require host checks. */
export const pluginPlanSchema = z.object({
  planId: z.string(), digest: z.string().regex(/^[a-f0-9]{64}$/), action: pluginActionSchema,
  release_digest: z.string().regex(/^[a-f0-9]{64}$/), expires_at: z.string(),
  previous_release_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  installation_grants: z.array(pluginInstallationGrantSchema),
  plugin: z.object({ id: z.string(), name: z.string(), version: pluginVersionSchema, summary: z.string().optional(), engines: pluginEnginesSchema.optional() }).strict(),
  connector_id: z.string(), operations: z.array(operationSchema), enabled_capabilities: z.array(z.string()),
  runtime: runtimeSchema, connectors: z.array(pluginConnectorMetadataSchema).optional(),
  schema_dependencies: z.array(pluginSchemaDependencySchema).max(16).optional(),
  source_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(), signed: z.boolean().optional(), publisher: z.string().optional(),
}).strict();
export const pluginPlanJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginPlanSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    // The converter's schema type omits draft-07 oneOf/const; retain the exact public profiles.
    override: (def, refs, seen, forceResolution) => {
      if (def === boundarySchema._def) return { oneOf: pluginRuntimeBoundarySchema.oneOf } as unknown as JsonSchema7Type;
      const grant = pluginInstallationGrantSchemaOverride(def, refs, seen, forceResolution);
      return grant === ignoreOverride ? pluginPermissionDeclarationSchemaOverride(def, refs, seen, forceResolution) : grant;
    },
  }),
  $id: 'owngate.install-plan/v1',
};
export type PluginAction = z.infer<typeof pluginActionSchema>;
export type PluginConnectorMetadata = z.infer<typeof pluginConnectorMetadataSchema>;
export type PluginPlan = z.infer<typeof pluginPlanSchema>;
