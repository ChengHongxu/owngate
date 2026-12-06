import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { MAX_VERIFICATION_CHECKS, verificationPlanSchema, verificationPlanJsonSchema } from '../src/index.js';

it('shares strict bounded verification structure without granting capability semantics', () => {
  const validate = new Ajv({ strict: true }).compile(verificationPlanJsonSchema);
  for (const value of [{ capabilities: [] }, { capabilities: ['items.read'], auth: 'items.read' },
    { capabilities: ['missing', 'missing'], auth: 'another.read' },
    { capabilities: Array(MAX_VERIFICATION_CHECKS).fill('items.read') }]) {
    expect(validate(value)).toBe(true);
    const parsed = verificationPlanSchema.parse(value);
    expect(parsed).toEqual(value);
    expect(parsed.capabilities).not.toBe(value.capabilities);
  }
  expect(Object.hasOwn(verificationPlanSchema.parse({ capabilities: [] }), 'auth')).toBe(false);
  for (const value of [null, [], {}, { capabilities: 'items.read' }, { capabilities: [], extra: true },
    { capabilities: Array(MAX_VERIFICATION_CHECKS + 1).fill('items.read') },
    ...['', ' items.read', 'items/read', 'x'.repeat(129)].map(id => ({ capabilities: [id] })),
    { capabilities: [], auth: null }]) {
    expect(validate(value)).toBe(false);
    expect(verificationPlanSchema.safeParse(value).success).toBe(false);
  }
});
