import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { pluginManifestMetadataSchema, restrictedPluginManifestSchema, restrictedPluginManifestSchemaOverride } from './plugin.js';
import { pluginRuntimeRequirementSchema, pluginRuntimeRequirementSchemaOverride } from './plugin-runtime-requirement.js';
import { pluginSchemaDependencySchema, pluginSchemaExportSchema, pluginSchemaImportSchema } from './plugin-schema-dependency.js';

/** Archive references are structural; compilation validates files, identity and runtime authority. */
export const packagedPluginManifestSchema = pluginManifestMetadataSchema.extend({
  schema_dependencies: z.array(pluginSchemaDependencySchema).max(16).optional(),
  schema_exports: z.array(pluginSchemaExportSchema).max(128).optional(),
  connectors: z.array(z.object({
    id: z.string(), manifest: z.string(), runtime: pluginRuntimeRequirementSchema,
    schema_imports: z.array(pluginSchemaImportSchema).max(128).optional(),
  }).strict()).min(1).max(50),
}).strict();
export const pluginManifestSchema = z.union([restrictedPluginManifestSchema, packagedPluginManifestSchema]);
export const pluginManifestJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginManifestSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: (def, refs, seen, forceResolution) => {
      const restricted = restrictedPluginManifestSchemaOverride(def, refs, seen, forceResolution);
      return restricted === ignoreOverride ? pluginRuntimeRequirementSchemaOverride(def, refs, seen, forceResolution) : restricted;
    },
  }),
  $id: 'owngate.plugin/v1',
};
export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PackagedPluginManifest = z.infer<typeof packagedPluginManifestSchema>;
