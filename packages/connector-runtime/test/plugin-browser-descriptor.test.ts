import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { browserPluginDescriptorJsonSchema, browserPluginDescriptorSchema, pluginDigest, validateBrowserPluginDescriptor, type BrowserPluginDescriptor } from '../src/index.js';

function fixture(): BrowserPluginDescriptor {
  const content = { version: 1 as const, connector_id: 'example/service:service', capability_id: 'read',
    release_digest: 'a'.repeat(64), entrypoint: 'dist/main.mjs',
    grant: { origins: ['https://example.com'], selectors: ['main'], target: 'https://example.com/' },
    files: { 'dist/main.mjs': Buffer.from('export default {}').toString('base64') } };
  return { ...content, digest: pluginDigest(content) };
}

it('shares strict browser descriptor structure without modifying IPC values', () => {
  const validate = new Ajv({ strict: true }).compile(browserPluginDescriptorJsonSchema);
  const descriptor = fixture();
  const check = (value: unknown, valid: boolean) => {
    const before = structuredClone(value);
    expect(validate(value), JSON.stringify(validate.errors)).toBe(valid);
    const parsed = browserPluginDescriptorSchema.safeParse(value);
    expect(parsed.success).toBe(valid);
    if (parsed.success) expect(parsed.data).toEqual(before);
    expect(value).toEqual(before);
  };
  expect(browserPluginDescriptorJsonSchema['$id']).toBe('owngate.browser-plugin-descriptor/v1');
  check(descriptor, true);
  for (const key of Object.keys(descriptor)) {
    const value: Record<string, unknown> = { ...descriptor }; delete value[key]; check(value, false);
  }
  for (const value of [null, [], {}, { ...descriptor, extra: true }, { ...descriptor, version: 2 },
    { ...descriptor, connector_id: 1 }, { ...descriptor, capability_id: null }, { ...descriptor, entrypoint: false },
    { ...descriptor, release_digest: 123 }, { ...descriptor, digest: 'invalid' },
    { ...descriptor, files: { 'dist/main.mjs': 1 } }, { ...descriptor, grant: { ...descriptor.grant, extra: true } }]) check(value, false);
});

it('preserves special file keys and digest binding through public parsing', () => {
  const { digest: _, ...content } = fixture();
  content.files = Object.fromEntries([
    ...Object.entries(content.files),
    ...['__proto__', 'constructor', 'prototype'].map(path => [path, Buffer.from(path).toString('base64')]),
  ]);
  const descriptor = { ...content, digest: pluginDigest(content) };
  const before = structuredClone(descriptor);
  expect(new Ajv({ strict: true }).compile(browserPluginDescriptorJsonSchema)(descriptor)).toBe(true);
  const parsed = browserPluginDescriptorSchema.parse(descriptor);
  expect(parsed).toEqual(before);
  for (const path of Object.keys(content.files)) expect(Object.hasOwn(parsed.files, path)).toBe(true);
  expect(validateBrowserPluginDescriptor(parsed, parsed.connector_id, parsed.capability_id)).toEqual(before);
  parsed.files['__proto__'] = '';
  parsed.grant.origins.push('https://other.example');
  expect(descriptor).toEqual(before);
});

it('retains identity, authorization, files and digest checks beyond public structure', () => {
  const descriptor = fixture();
  const validate = (value: unknown, connector = descriptor.connector_id, capability = descriptor.capability_id) =>
    validateBrowserPluginDescriptor(value, connector, capability);
  const result = validate(descriptor);
  expect(result).toEqual(descriptor);
  result.grant.origins.push('https://other.example'); result.files['dist/main.mjs'] = '';
  expect(descriptor).toEqual(fixture());
  expect(() => validate(descriptor, 'other')).toThrow('identity');
  expect(() => validate(descriptor, descriptor.connector_id, 'other')).toThrow('identity');
  const invalid: [BrowserPluginDescriptor, string][] = [
    [{ ...descriptor, grant: { ...descriptor.grant, target: 'https://other.example/' } }, 'within granted origins'],
    [{ ...descriptor, files: { '../main.mjs': '' } }, 'runtime file'],
    [{ ...descriptor, files: { 'dist/main.mjs': 'not base64' } }, 'runtime file'],
    [{ ...descriptor, files: {} }, 'file count'],
    [{ ...descriptor, entrypoint: 'dist/missing.mjs' }, 'entrypoint'],
  ];
  for (const [value, error] of invalid) {
    const { digest: _, ...content } = value;
    value.digest = pluginDigest(content);
    expect(browserPluginDescriptorSchema.safeParse(value).success).toBe(true);
    expect(() => validate(value)).toThrow(error);
  }
  expect(() => validate({ ...descriptor, digest: 'b'.repeat(64) })).toThrow('digest mismatch');
  expect(() => validate({ ...descriptor, release_digest: 123 })).toThrow('descriptor');
});
