import { describe, expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { pluginEnginesCompatible, pluginEnginesJsonSchema, pluginEnginesSchema, validatePluginEngines } from '../src/plugin-engines.js';
import { pluginManifestJsonSchema } from '../src/plugin-manifest.js';
import { pluginPlanJsonSchema } from '../src/plugin-plan.js';

describe('plugin host engines', () => {
  it('shares strict structural constraints with JSON Schema and preserves declarations', () => {
    const validate = new Ajv({ strict: true }).compile(pluginEnginesJsonSchema);
    expect(pluginEnginesJsonSchema['$id']).toBe('owngate.plugin-engines/v1');
    const valid = [{ owngate: '*' }, { owngate: '>=0.1.5 <1.0.0' }, { owngate: '*', sdk: '^0.1.5' }];
    const invalid = [null, [], {}, '1.0.0', { sdk: '*' },
      { owngate: null }, { owngate: 1 }, { owngate: [] }, { owngate: '' }, { owngate: ' ' },
      { owngate: ' >=0.1.5' }, { owngate: '>=0.1.5\n' }, { owngate: '*', node: '>=24' }, { owngate: 'x'.repeat(201) },
      ...[null, 1, [], {}, '', ' ', ' ^0.1.5', '^0.1.5\n', 'x'.repeat(201)].map(sdk => ({ owngate: '*', sdk }))];
    for (const raw of [...valid, ...invalid]) {
      const before = structuredClone(raw), accepted = valid.includes(raw as typeof valid[number]);
      expect(validate(raw), JSON.stringify(raw)).toBe(accepted);
      expect(pluginEnginesSchema.safeParse(raw).success, JSON.stringify(raw)).toBe(accepted);
      expect(raw).toEqual(before);
    }
    const input = { owngate: '^0.1.5', sdk: '^0.1.5' };
    const parsed = validatePluginEngines(input);
    expect(parsed).toEqual(input); expect(parsed).not.toBe(input);
    new Ajv({ strict: true }).compile(pluginManifestJsonSchema);
    new Ajv({ strict: true }).compile(pluginPlanJsonSchema);
  });

  it.each(['owngate', 'sdk'] as const)('checks %s range syntax separately from structure and bounds it before parsing', engine => {
    for (const range of ['invalid', 'https://example.invalid', 'workspace:*', '>=', '>=999999999999999999.0.0']) {
      const engines = { owngate: '*', [engine]: range };
      expect(pluginEnginesSchema.safeParse(engines).success).toBe(true);
      expect(() => validatePluginEngines(engines)).toThrow(/engines/);
    }
    const prefix = '>=0.0.0 ', suffix = '<999.0.0';
    const range = prefix + ' '.repeat(200 - prefix.length - suffix.length) + suffix;
    expect(range).toHaveLength(200);
    const engines = { owngate: '*', [engine]: range };
    expect(validatePluginEngines(engines)).toEqual(engines);
    expect(() => validatePluginEngines({ ...engines, [engine]: range.replace(' ', '  ') })).toThrow(/engines/);
  });

  describe.each(['owngate', 'sdk'] as const)('%s compatibility', engine => {
    it.each([
      ['^0.1.5', '0.1.9', true], ['^0.1.5', '0.2.0', false], ['^0.1.5', '0.1.4', false],
      ['>=0.1.5 <1.0.0', '0.9.0', true], ['>=0.1.5 <1.0.0', '1.0.0', false],
      ['1.0.0 || ^2.0.0', '2.4.0', true], ['1.2.x', '1.3.0', false],
      ['*', '0.0.1', true], ['*', '1.0.0-rc.1', false], ['^1.0.0', '1.1.0-rc.1', false],
      ['>=1.2.3-rc.1 <2.0.0', '1.2.3-rc.2', true], ['>=1.2.3-rc.1 <2.0.0', '1.3.0-rc.1', false],
      ['1.2.3+build.a', '1.2.3+build.b', true],
    ] as const)('evaluates %s against %s as %s', (range, version, compatible) => {
      expect(pluginEnginesCompatible({ owngate: '*', [engine]: range }, engine === 'owngate' ? version : '0.1.5', engine === 'sdk' ? version : '0.1.5')).toBe(compatible);
    });
  });

  it('requires both declared versions and defaults to the SDK shipped by the host', () => {
    const engines = { owngate: '^0.1.5', sdk: '^0.1.5' };
    expect(pluginEnginesCompatible(engines, '0.1.5')).toBe(true);
    expect(pluginEnginesCompatible(engines, '0.2.0', '0.1.5')).toBe(false);
    expect(pluginEnginesCompatible(engines, '0.1.5', '0.2.0')).toBe(false);
    expect(pluginEnginesCompatible(engines, '0.2.0', '0.2.0')).toBe(false);
    expect(pluginEnginesCompatible({ owngate: '*' }, '0.1.5', '0.2.0')).toBe(true);
    expect(pluginEnginesCompatible({ owngate: '*', sdk: '>=999.0.0' }, '0.1.5')).toBe(false);
  });

  it('accepts omitted requirements but never invalid host or SDK versions', () => {
    expect(pluginEnginesCompatible(undefined, '0.1.5')).toBe(true);
    for (const version of ['', 'unknown', 'v0.1.5', '0.1.5 ', '999999999999999999.0.0']) {
      expect(() => pluginEnginesCompatible(undefined, version)).toThrow('Invalid OwnGate host version');
      expect(() => pluginEnginesCompatible(undefined, '0.1.5', version)).toThrow('Invalid plugin SDK version');
    }
    expect(() => pluginEnginesCompatible({ owngate: 'invalid' }, '0.1.5')).toThrow(/engines/);
    expect(() => pluginEnginesCompatible({ owngate: '*', sdk: 'invalid' }, '0.1.5')).toThrow(/engines/);
  });
});
