import { generateKeyPairSync } from 'node:crypto';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { pluginTrustSchema, pluginTrustJsonSchema } from '../src/plugin-trust.js';
import { createPluginPackage, verifyPluginPackage } from '../src/plugin-package.js';

describe('publisher trust configuration', () => {
  it('shares namespace and key-array constraints with JSON Schema', () => {
    const validate = new Ajv({ strict: true }).compile(pluginTrustJsonSchema);
    expect(pluginTrustJsonSchema['$id']).toBe('owngate.plugin-trust/v1');
    for (const raw of [{}, { example: ['public key'] }, { 'example-2': ['first', 'second'] }]) {
      expect(validate(raw)).toBe(true);
      expect(pluginTrustSchema.parse(raw)).toEqual(raw);
    }
    for (const raw of [null, [], true, { Example: ['key'] }, { 'example/name': ['key'] }, { '': ['key'] },
      { ['x'.repeat(65)]: ['key'] }, { example: [] }, { example: 'key' }, { example: [1] },
      { example: [''] }, { example: [' \n\t'] }, { example: [null] }]) {
      expect(validate(raw), JSON.stringify(raw)).toBe(false);
      expect(pluginTrustSchema.safeParse(raw).success).toBe(false);
    }
  });

  it('keeps cryptographic trust separate from structural validity', () => {
    const keys = generateKeyPairSync('ed25519');
    const manifest = { apiVersion: 'owngate.plugin/v1', id: 'example/library', version: '1.0.0', connectors: [] };
    const archive = createPluginPackage(new Map([['plugin.json', Buffer.from(JSON.stringify(manifest))]]), { signingKey: keys.privateKey });
    const trust = pluginTrustSchema.parse({ example: [keys.publicKey.export({ type: 'spki', format: 'pem' })] });
    expect(verifyPluginPackage(archive, { trustedKeys: trust }).signed).toBe(true);
    expect(() => verifyPluginPackage(archive, { trustedKeys: pluginTrustSchema.parse({ other: trust['example'] }) })).toThrow();
    expect(() => verifyPluginPackage(archive, { trustedKeys: pluginTrustSchema.parse({ example: ['invalid PEM'] }) })).toThrow();
  });
});
