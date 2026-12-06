import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema, type OverrideCallback } from 'zod-to-json-schema';
import { pluginBrowserGrantSchema, type PluginBrowserGrant } from './plugin-browser.js';

// Zod's record parser drops __proto__; validate every capability grant and retain its key.
const browserGrantsSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform((value, context) => Object.fromEntries(Object.entries(value).map(([key, grant]) => {
  const parsed = pluginBrowserGrantSchema.safeParse(grant);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [key, ...issue.path] });
    return [key, grant as PluginBrowserGrant];
  }
  return [key, parsed.data];
})));
export const pluginRuntimeRequirementSchemaOverride: OverrideCallback = def => def === browserGrantsSchema._def
  ? { type: 'object', additionalProperties: zodToJsonSchema(pluginBrowserGrantSchema, { target: 'jsonSchema7', $refStrategy: 'none' }) }
  : ignoreOverride;

/** Runtime declarations; package authority and compatibility are checked by the bundle compiler. */
export const pluginRuntimeRequirementSchema = z.discriminatedUnion('name', [
  z.object({
    name: z.literal('http'),
  }).strict(),
  z.object({
    name: z.literal('code'),
    entrypoint: z.string(),
    requires: z.array(z.literal('http')).max(1).optional(),
    config: z.array(z.string()).optional(),
  }).strict(),
  z.object({
    name: z.literal('browser'),
    entrypoint: z.string(),
    browser: browserGrantsSchema,
  }).strict(),
  z.object({
    name: z.literal('mcp'),
  }).strict(),
  z.object({
    name: z.literal('agent-tunnel'),
  }).strict(),
  z.object({
    name: z.literal('remote'),
  }).strict(),
]);
export const pluginRuntimeRequirementJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginRuntimeRequirementSchema, { target: 'jsonSchema7', $refStrategy: 'none', override: pluginRuntimeRequirementSchemaOverride }),
  $id: 'owngate.runtime-requirement/v1',
};
export type PluginRuntimeRequirement = z.infer<typeof pluginRuntimeRequirementSchema>;
