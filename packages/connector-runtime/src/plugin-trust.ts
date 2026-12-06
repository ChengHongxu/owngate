import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Serializable publisher trust configuration; key parsing and signature checks remain separate. */
export const pluginTrustSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  z.array(z.string().regex(/\S/)).min(1),
);
export const pluginTrustJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginTrustSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.plugin-trust/v1',
};
export type PluginTrust = z.infer<typeof pluginTrustSchema>;
