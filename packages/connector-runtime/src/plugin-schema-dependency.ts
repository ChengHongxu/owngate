import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { pluginVersionSchema } from './version.js';

const name = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const localId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const packageId = z.string().regex(/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/);
// Match archive path canonicality without accepting traversal or normalized aliases.
const archivePath = z.string().regex(/^(?!\/)(?!.*[\\\x00-\x1f\x7f:])(?!(?:.*\/)?\.{1,2}(?:\/|$))[^/]+(?:\/[^/]+)*\.ogp$/);

/** Direct vendored schema dependency pin; this declaration alone grants no execution authority. */
export const pluginSchemaDependencySchema = z.object({
  alias: name,
  plugin_id: packageId,
  version: pluginVersionSchema,
  release_digest: z.string().regex(/^[a-f0-9]{64}$/),
  archive: archivePath,
}).strict();
/** Explicit provider export from one connector's local component namespace. */
export const pluginSchemaExportSchema = z.object({
  name, connector: localId, schema: name,
}).strict();
/** Consumer import becomes a local component; ordinary $ref syntax remains unchanged. */
export const pluginSchemaImportSchema = z.object({
  local: name, dependency: name, export: name,
}).strict();

function jsonSchema(schema: z.ZodTypeAny, id: string): Record<string, unknown> {
  return { ...zodToJsonSchema(schema, { target: 'jsonSchema7', $refStrategy: 'none' }), $id: id };
}
export const pluginSchemaDependencyJsonSchema = jsonSchema(pluginSchemaDependencySchema, 'owngate.plugin-schema-dependency/v1');
export const pluginSchemaExportJsonSchema = jsonSchema(pluginSchemaExportSchema, 'owngate.plugin-schema-export/v1');
export const pluginSchemaImportJsonSchema = jsonSchema(pluginSchemaImportSchema, 'owngate.plugin-schema-import/v1');
export type PluginSchemaDependency = z.infer<typeof pluginSchemaDependencySchema>;
export type PluginSchemaExport = z.infer<typeof pluginSchemaExportSchema>;
export type PluginSchemaImport = z.infer<typeof pluginSchemaImportSchema>;
