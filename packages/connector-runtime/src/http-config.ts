import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { stringDictionarySchema, stringDictionaryJsonSchema } from './string-dictionary.js';

/** Compiled HTTP structure; URL templates and egress remain host checks. */
export const httpConfigSchema = z.object({
  base: z.string().min(1),
  headers: stringDictionarySchema.optional(),
  rate_limit: z.object({ rpm: z.number().finite().positive() }).strict().optional(),
  timeout_ms: z.number().int().min(1).max(2_147_483_647).optional(),
}).strict();

export type HttpConfig = z.infer<typeof httpConfigSchema>;

export const httpConfigJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(httpConfigSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === stringDictionarySchema._def ? stringDictionaryJsonSchema : ignoreOverride,
  }),
  $id: 'owngate.http-config/v1',
};
