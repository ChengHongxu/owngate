import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { stringDictionarySchema, stringDictionaryJsonSchema } from './string-dictionary.js';

/** Compiled request structure; capability and target semantics remain compiler checks. */
export const requestDefinitionSchema = z.object({
  method: z.string().min(1),
  path: z.string().min(1),
  query: stringDictionarySchema.optional(),
  readonly_paths: z.array(z.string()).max(10).optional(),
}).strict();

export type RequestDefinition = z.infer<typeof requestDefinitionSchema>;

export const requestDefinitionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(requestDefinitionSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === stringDictionarySchema._def ? stringDictionaryJsonSchema : ignoreOverride,
  }),
  $id: 'owngate.request-definition/v1',
};
