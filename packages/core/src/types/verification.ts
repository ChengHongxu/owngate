import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

export const MAX_VERIFICATION_CHECKS = 50;
const capabilityId = z.string().min(1).max(128).regex(/^[A-Za-z][A-Za-z0-9_.-]*$/);

/** Explicit default checks; capability eligibility and membership remain compiler checks. */
export const verificationPlanSchema = z.object({
  capabilities: z.array(capabilityId).max(MAX_VERIFICATION_CHECKS),
  auth: capabilityId.optional(),
}).strict();
export type VerificationPlan = z.infer<typeof verificationPlanSchema>;

export const verificationPlanJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(verificationPlanSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.verification-plan/v1',
};
