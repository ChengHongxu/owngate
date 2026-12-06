import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** One login attempt accepts a bounded set of alternative success conditions. */
export const MAX_LOGIN_CONDITIONS = 20;

// Validate without trimming: cookie identity and URL matching use the declared bytes.
const nonBlankString = z.string().min(1).regex(/\S/);

/** Normalized login conditions shared by connector compilation and browser RPC. */
export const loginConditionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('cookie'), name: nonBlankString, domain: nonBlankString }).strict(),
  z.object({ type: z.literal('url_not_contains'), pattern: nonBlankString }).strict(),
]);
export type LoginCondition = z.infer<typeof loginConditionSchema>;

export const loginConditionsSchema = z.array(loginConditionSchema).min(1).max(MAX_LOGIN_CONDITIONS);

export const loginConditionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(loginConditionSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.login-condition/v1',
};

export const loginConditionsJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(loginConditionsSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.login-conditions/v1',
};
