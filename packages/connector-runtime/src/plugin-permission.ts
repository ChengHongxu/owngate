import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema, type OverrideCallback } from 'zod-to-json-schema';
import { pluginBrowserGrantSchema } from './plugin-browser.js';

// Keep declared parameter names and embedded schema keywords in independent dictionaries.
const inputSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform(value => Object.fromEntries(Object.entries(value)));
const queryValueSchema = z.string();
const querySchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform((value, context) => Object.fromEntries(Object.entries(value).map(([key, field]) => {
  const parsed = queryValueSchema.safeParse(field);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [key, ...issue.path] });
    return [key, field as string];
  }
  return [key, parsed.data];
})));
export const pluginPermissionDeclarationSchemaOverride: OverrideCallback = def => def === inputSchema._def
  ? { type: 'object', additionalProperties: {} }
  : def === querySchema._def ? { type: 'object', additionalProperties: { type: 'string' } } : ignoreOverride;

/** Displayed access declaration; executable authority remains bound by installation grants. */
export const pluginPermissionDeclarationSchema = z.object({
  config_fields: z.array(z.string()),
  capabilities: z.array(z.object({
    id: z.string(),
    http: z.object({
      base: z.string(), method: z.string(), paths: z.array(z.string()),
      query: querySchema.optional(), input: inputSchema.optional(),
    }).strict().optional(),
    browser: pluginBrowserGrantSchema.optional(),
  }).strict()),
}).strict();
export const pluginPermissionDeclarationJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginPermissionDeclarationSchema, { target: 'jsonSchema7', $refStrategy: 'none', override: pluginPermissionDeclarationSchemaOverride }),
  $id: 'owngate.permission-declaration/v1',
};
export type PluginPermissionDeclaration = z.infer<typeof pluginPermissionDeclarationSchema>;
