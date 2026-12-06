import { describe, expect, it } from 'vitest'
import { loadManifest } from '@owngate/connector-runtime'
import { ConnectorRegistry } from '../src/registry.js'
import { FIXTURE_CONNECTORS_DIR } from './helpers/reference-connectors.js'

const manifest = (binding: string, access = 'browser') => `connector: fixture
version: 1.0.0
title: Fixture
access: ${access}
trusted_browser: ${binding}
capabilities:
  - id: read
    kind: query
    effect: read
    title: Read
    description: Read fixture
    request: { method: GET, path: / }
`

describe('trusted browser metadata provenance', () => {
  it('validates binding identifiers and browser transport', () => {
    expect(loadManifest(manifest('fixture.browser.v1')).trustedBrowser).toBe('fixture.browser.v1')
    for (const binding of ['../code.mjs', 'https://host/code', '""', '{ path: code }']) expect(() => loadManifest(manifest(binding))).toThrow(/trusted_browser/)
    expect(() => loadManifest(manifest('fixture.v1', 'official_api'))).toThrow(/trusted_browser/)
  })

  it('only directory-loaded declarations establish authority and ordinary registration cannot copy it', () => {
    const registry = new ConnectorRegistry()
    registry.loadDirectory(FIXTURE_CONNECTORS_DIR)
    expect(registry.getTrustedBrowserBinding('bilibili')).toBe('bilibili.browser.v1')
    const declaration = registry.getBuiltinDeclaration('bilibili')!
    expect(() => registry.register('bilibili', declaration)).toThrow('Host browser execution requires directory registration')
    expect(registry.getExecutionBinding('bilibili', Object.keys(declaration.capabilities)[0]!)).toEqual({ kind: 'browser', implementation: 'host', binding: 'bilibili.browser.v1' })
    registry.register('fixture', loadManifest(manifest('bilibili.browser.v1')))
    expect(registry.getTrustedBrowserBinding('fixture')).toBeUndefined()
  })
})
