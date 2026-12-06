import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  MAX_LOGIN_CONDITIONS,
  loginConditionJsonSchema,
  loginConditionSchema,
  loginConditionsJsonSchema,
  loginConditionsSchema,
  type LoginCondition,
} from '../src/index.js';

const cookie: LoginCondition = { type: 'cookie', name: 'sid', domain: '.example.invalid' };
const url: LoginCondition = { type: 'url_not_contains', pattern: '/login' };

describe('shared login conditions', () => {
  it('validates both variants consistently in Zod and strict draft-07', () => {
    const validate = new Ajv({ strict: true }).compile(loginConditionJsonSchema);
    expect(loginConditionJsonSchema['$id']).toBe('owngate.login-condition/v1');
    for (const condition of [cookie, url, { ...url, pattern: ' /login ' }]) {
      const before = structuredClone(condition);
      expect(validate(condition), JSON.stringify(validate.errors)).toBe(true);
      expect(loginConditionSchema.parse(condition)).toEqual(before);
      expect(condition).toEqual(before);
    }
    for (const condition of [null, [], {}, { type: 'unknown' }, { ...cookie, name: '' },
      { ...cookie, name: ' \t ' }, { ...cookie, domain: '\n\r ' }, { ...cookie, name: 1 },
      { ...cookie, domain: null }, { type: 'cookie', name: 'sid' }, { ...cookie, extra: true },
      { ...url, pattern: '' }, { ...url, pattern: ' \t\n ' }, { ...url, pattern: false },
      { type: 'url_not_contains' }, { ...url, domain: 'example.invalid' }]) {
      expect(validate(condition), JSON.stringify(condition)).toBe(false);
      expect(loginConditionSchema.safeParse(condition).success, JSON.stringify(condition)).toBe(false);
    }
  });

  it('shares the nonempty twenty-condition boundary with JSON Schema', () => {
    const validate = new Ajv({ strict: true }).compile(loginConditionsJsonSchema);
    expect(loginConditionsJsonSchema['$id']).toBe('owngate.login-conditions/v1');
    expect(MAX_LOGIN_CONDITIONS).toBe(20);
    for (const count of [0, 1, MAX_LOGIN_CONDITIONS, MAX_LOGIN_CONDITIONS + 1]) {
      const conditions = Array.from({ length: count }, (_, i) => i % 2 ? cookie : url);
      const accepted = count > 0 && count <= MAX_LOGIN_CONDITIONS;
      expect(validate(conditions), JSON.stringify(validate.errors)).toBe(accepted);
      expect(loginConditionsSchema.safeParse(conditions).success).toBe(accepted);
    }
    for (const invalid of [null, cookie, [url, { ...cookie, domain: ' ' }]]) {
      expect(validate(invalid)).toBe(false);
      expect(loginConditionsSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('returns independent conditions while preserving exact matching strings', () => {
    const input = [cookie, { ...url, pattern: ' /login ' }];
    const parsed = loginConditionsSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(parsed[0]).not.toBe(cookie);
    if (parsed[0]?.type === 'cookie') parsed[0].name = 'changed';
    expect(cookie.name).toBe('sid');
    expect(parsed[1]).toEqual({ type: 'url_not_contains', pattern: ' /login ' });
  });
});
