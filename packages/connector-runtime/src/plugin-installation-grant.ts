import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema, type OverrideCallback } from 'zod-to-json-schema';

const capabilityDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
// Preserve all capability names while validating each approval digest.
const capabilityGrantsSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform((value, context) => Object.fromEntries(Object.entries(value).map(([key, digest]) => {
  const parsed = capabilityDigestSchema.safeParse(digest);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [key, ...issue.path] });
    return [key, digest as string];
  }
  return [key, parsed.data];
})));

export const pluginInstallationGrantSchemaOverride: OverrideCallback = def => def === capabilityGrantsSchema._def
  ? { type: 'object', additionalProperties: zodToJsonSchema(capabilityDigestSchema, { target: 'jsonSchema7', $refStrategy: 'none' }) }
  : ignoreOverride;

/** Approval snapshot structure; executable declaration matching remains a host check. */
export const pluginInstallationGrantSchema = z.object({
  version: z.literal(1),
  plugin_id: z.string(),
  release_digest: z.string().regex(/^[a-f0-9]{64}$/),
  connector_id: z.string(),
  capabilities: capabilityGrantsSchema,
}).strict();
export const pluginInstallationGrantJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginInstallationGrantSchema, { target: 'jsonSchema7', $refStrategy: 'none', override: pluginInstallationGrantSchemaOverride }),
  $id: 'owngate.installation-grant/v1',
};
export type PluginInstallationGrant = z.infer<typeof pluginInstallationGrantSchema>;
