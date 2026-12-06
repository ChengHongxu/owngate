import { loginConditionsSchema } from '@owngate/core';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Normalized login structure; URL semantics and egress remain host checks. */
export const loginConfigSchema = z.object({
  url: z.string().min(1),
  successWhen: loginConditionsSchema,
  whoami: z.string().min(1).optional(),
  allowedDomains: z.array(z.string().min(1)).optional(),
  qrSelector: z.string().min(1).optional(),
}).strict();

export type LoginConfig = z.infer<typeof loginConfigSchema>;

export const loginConfigJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(loginConfigSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.login-config/v1',
};
