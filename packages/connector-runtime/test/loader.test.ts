import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifest, loadManifestFile } from '../src/loader.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const MANIFEST_PATH = resolve(__dirname, './fixtures/connectors/test-connector/manifest.yaml');

describe('HTTP timeout admission', () => {
  const manifest = (timeout: string) => `connector: timeout-fixture
version: 1.0.0
title: Timeout fixture
access: official_api
http:
  base: https://example.invalid
  timeout_ms: ${timeout}
capabilities:
  - id: items.read
    title: Items
    kind: query
    effect: read
    request:
      method: GET
      path: /items
`;

  it.each(['0.5', '.inf', '-.inf', '.nan', '0', '-1', '2147483648', '4294967296', '9007199254740992'])('rejects timeout %s before publishing a capability', timeout => {
    expect(() => loadManifest(manifest(timeout))).toThrow(/manifest.http.*timeout_ms/);
  });

  it.each([1, 10000, 2_147_483_647])('preserves supported integer timeout %s', timeout => {
    expect(loadManifest(manifest(String(timeout))).http?.timeout_ms).toBe(timeout);
    expect(() => AbortSignal.timeout(timeout)).not.toThrow();
  });
});

describe('capability schema fidelity', () => {
  it('preserves special capability IDs as own enumerable entries without inherited capabilities', () => {
    const ids = ['__proto__', 'constructor', 'toString', 'items.read'];
    const compiled = loadManifest(JSON.stringify({ connector: 'dictionary-fixture', version: '1.0.0', title: 'Dictionary', access: 'official_api',
      capabilities: ids.map(id => ({ id, title: id, kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' } })),
    }));
    expect(Object.keys(compiled.capabilities)).toEqual(ids);
    expect(Object.keys(compiled.capabilityDefs!)).toEqual(ids);
    for (const id of ids) {
      expect(Object.hasOwn(compiled.capabilities, id)).toBe(true);
      expect(compiled.capabilities[id]?.id).toBe(id);
      expect(Object.hasOwn(compiled.capabilityDefs!, id)).toBe(true);
      expect(compiled.capabilityDefs?.[id]?.request).toEqual({ method: 'GET', path: '/items' });
    }
    expect(compiled.capabilities['hasOwnProperty']).toBeUndefined();
    expect(compiled.capabilityDefs?.['hasOwnProperty']).toBeUndefined();
    expect(Object.keys(JSON.parse(JSON.stringify(compiled.capabilities)))).toEqual(ids);
  });

  it('preserves special output field names in runtime mappings and published schemas', () => {
    const names = ['__proto__', 'constructor', 'toString', 'value'];
    const output = Object.fromEntries(names.map(name => [name, { from: '$.value', type: 'string' }]));
    const compiled = loadManifest(JSON.stringify({ connector: 'output-dictionary', version: '1.0.0', title: 'Output dictionary', access: 'official_api',
      capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, output }],
    }));
    const mapping = compiled.capabilityDefs!['items.read']!.output!;
    const schema = compiled.capabilities['items.read']!.output;
    const properties = schema['properties'] as Record<string, Record<string, unknown>>;
    expect(Object.keys(mapping)).toEqual(names);
    expect(Object.keys(properties)).toEqual(names);
    expect(schema['required']).toEqual(names);
    for (const name of names) {
      expect(Object.hasOwn(mapping, name)).toBe(true);
      expect(Object.hasOwn(properties, name)).toBe(true);
      expect(properties[name]).toMatchObject({ type: ['string', 'null'], 'x-from': '$.value', 'x-sensitivity': 'content' });
    }
    expect(Object.hasOwn(mapping, 'hasOwnProperty')).toBe(false);
    expect(Object.keys(JSON.parse(JSON.stringify(properties)))).toEqual(names);
  });

  it.each(['execution', 'idempotency', 'retry', 'cancel', 'reconcile', 'verify'])('rejects unsupported %s declarations instead of silently replacing execution semantics', field => {
    for (const value of ['none', 'native', 'remote', 'items.check', null, false, 1, [], {}, { max_attempts: 2 }]) {
      const manifest = JSON.stringify({ connector: 'policy-fixture', version: '1.0.0', title: 'Policy fixture', access: 'official_api',
        capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, [field]: value }],
      });
      expect(() => loadManifest(manifest)).toThrow(`unsupported execution policy field "${field}"`);
    }
  });

  it.each(['write', 'destructive', 'external_send', 'financial'])('rejects cached queries with %s effects', effect => {
    const manifest = (cache: unknown) => JSON.stringify({ connector: 'cache-fixture', version: '1.0.0', title: 'Cache fixture', access: 'official_api',
      capabilities: [{ id: 'items.run', kind: 'query', effect, title: 'Items', request: { method: 'POST', path: '/items' }, cache }],
    });
    expect(() => loadManifest(manifest({ ttl: 60 }))).toThrow('"cache" must be null for actions or non-read effects');
    expect(loadManifest(manifest(null)).capabilities['items.run']?.cache).toBeNull();
  });

  it.each(['query', 'action'])('validates explicit approval policies and defaults omission for %s', kind => {
    const manifest = (declaration: Record<string, unknown>) => JSON.stringify({ connector: 'approval-fixture', version: '1.0.0', title: 'Approval fixture', access: 'official_api',
      capabilities: [{ id: 'items.run', kind, effect: kind === 'query' ? 'read' : 'write', title: 'Items', request: { method: kind === 'query' ? 'GET' : 'POST', path: '/items' }, ...declaration }],
    });
    expect(loadManifest(manifest({})).capabilities['items.run']?.approval).toBe(kind === 'query' ? 'never' : 'always');
    for (const approval of ['never', 'always', 'policy'])
      expect(loadManifest(manifest({ approval })).capabilities['items.run']?.approval).toBe(approval);
    for (const approval of [true, false, 1, null, {}, [], '', 'invalid'])
      expect(() => loadManifest(manifest({ approval }))).toThrow(/"approval" must be one of never \| always \| policy/);
  });

  it.each(['success_when', 'auth_failed_when'])('preserves %s and rejects declarations that would skip result classification', field => {
    const manifest = (declaration: Record<string, unknown>) => JSON.stringify({ connector: 'condition-fixture', version: '1.0.0', title: 'Conditions', access: 'official_api',
      capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, ...declaration }],
    });
    expect(loadManifest(manifest({})).capabilityDefs?.['items.read']?.[field as 'success_when' | 'auth_failed_when']).toBeUndefined();
    const expression = ' status in [200, 201] ';
    expect(loadManifest(manifest({ [field]: expression })).capabilityDefs?.['items.read']).toHaveProperty(field, expression);
    for (const value of [true, false, 1, null, {}, [], '', ' \n '])
      expect(() => loadManifest(manifest({ [field]: value }))).toThrow(`${field} must be a non-empty string`);
  });

  it('validates data timestamps without silently dropping malformed declarations', () => {
    const manifest = (declaration: Record<string, unknown>) => JSON.stringify({ connector: 'timestamp-fixture', version: '1.0.0', title: 'Timestamp', access: 'official_api',
      capabilities: [{ id: 'items.read', title: 'Items', kind: 'query', effect: 'read', request: { method: 'GET', path: '/items' }, ...declaration }],
    });
    expect(loadManifest(manifest({})).capabilityDefs?.['items.read']?.data_time).toBeUndefined();
    expect(loadManifest(manifest({ data_time: { now: true } })).capabilityDefs?.['items.read']?.data_time).toEqual({ now: true });
    for (const data_time of [null, true, false, 1, 'now', [], {}, { now: false }, { now: 'true' }, { now: true, extra: true }])
      expect(() => loadManifest(manifest({ data_time }))).toThrow(/data_time/);
  });

  it('preserves boolean async declarations, defaults omission and rejects invalid values', () => {
    const manifest = (declaration: Record<string, unknown>) => JSON.stringify({ connector: 'async-fixture', version: '1.0.0', title: 'Async fixture', access: 'official_api',
      capabilities: [{ id: 'items.read', kind: 'query', effect: 'read', title: 'Read', request: { method: 'GET', path: '/items' }, ...declaration }],
    });
    for (const declaration of [{}, { long_running: false }, { long_running: true }]) {
      const capability = loadManifest(manifest(declaration)).capabilities['items.read']!;
      expect(capability.long_running).toBe('long_running' in declaration ? declaration.long_running : false);
      expect(capability.execution).toBeUndefined();
      expect(capability.cancel).toBe('none');
    }
    for (const long_running of ['true', 1, null, {}, []])
      expect(() => loadManifest(manifest({ long_running }))).toThrow(/long_running must be a boolean/);
  });

  it('validates dynamic output unit declarations at manifest load', () => {
    const manifest = (units: unknown) => JSON.stringify({ connector: 'meter', version: '1.0.0', title: 'Meter', access: 'official_api',
      capabilities: [{ id: 'meter.read', kind: 'query', effect: 'read', title: 'Read', request: { method: 'ADAPTER', path: '/meter' },
        output: { amount: { from: '$.amount', schema: { type: ['number', 'null'], 'x-units': units } } } }],
    });
    const compiled = loadManifest(manifest(['credits', 'USD']));
    expect(compiled.capabilities['meter.read']?.output['properties']).toMatchObject({ amount: { 'x-units': ['credits', 'USD'] } });
    for (const units of [null, 'USD', [], [''], [1], ['USD', 'USD'], ['x'.repeat(101)], Array.from({ length: 21 }, (_, i) => String(i))]) {
      expect(() => loadManifest(manifest(units))).toThrow(/x-units/);
    }
  });

  it('preserves input types and nullable numeric outputs rather than declaring every value a string', () => {
    const compiled = loadManifest(`
connector: typed
version: 1.0.0
title: Typed
access: official_api
capabilities:
  - id: usage.get
    kind: query
    effect: read
    title: Usage
    request: { method: GET, path: /usage }
    input:
      type: object
      required: [limit]
      additionalProperties: false
      properties: { limit: { type: integer, minimum: 1, maximum: 100 } }
    output:
      amount: { from: $.amount, type: number, sensitivity: financial }
      count: { from: $.count, transform: number_or_null, sensitivity: content }
`);
    expect(compiled.capabilities['usage.get']?.input).toMatchObject({ required: ['limit'], properties: { limit: { type: 'integer', maximum: 100 } } });
    const output = compiled.capabilities['usage.get']?.output['properties'] as Record<string, Record<string, unknown>>;
    expect(output['amount']?.['type']).toEqual(['number', 'null']);
    expect(output['count']?.['type']).toEqual(['number', 'null']);
    expect(output['amount']?.['x-sensitivity']).toBe('financial');
  });
});

describe('loadManifestFile — test-connector', () => {
  it('loads the manifest without throwing', () => {
    expect(() => loadManifestFile(MANIFEST_PATH)).not.toThrow();
  });

  it('has correct id, version, and transport', () => {
    const c = loadManifestFile(MANIFEST_PATH);
    expect(c.id).toBe('test-connector');
    expect(c.version).toBe('1.0.0');
    expect(c.transport).toBe('http');
  });

  it('exposes echo.ping and echo.status capabilities', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    expect(Object.keys(capabilities)).toContain('echo.ping');
    expect(Object.keys(capabilities)).toContain('echo.status');
  });

  it('echo.ping has cache.ttl === 30', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    const ping = capabilities['echo.ping'];
    expect(ping).toBeDefined();
    expect(ping?.cache).toEqual({ ttl: 30 });
  });

  it('echo.status has cache === null', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    const status = capabilities['echo.status'];
    expect(status).toBeDefined();
    expect(status?.cache).toBeNull();
  });

  it('echo.ping output field "message" has x-sensitivity: content', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    const ping = capabilities['echo.ping'];
    expect(ping?.output).toBeDefined();
    const props = (ping?.output as Record<string, unknown>)?.['properties'] as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(props?.['message']?.['x-sensitivity']).toBe('content');
  });

  it('echo.status output field "ok" has x-sensitivity: content', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    const status = capabilities['echo.status'];
    const props = (status?.output as Record<string, unknown>)?.['properties'] as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(props?.['ok']?.['x-sensitivity']).toBe('content');
  });

  it('echo.ping kind is query and effect is read', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    const ping = capabilities['echo.ping'];
    expect(ping?.kind).toBe('query');
    expect(ping?.effect).toBe('read');
  });

  it('query capability approval defaults to never', () => {
    const { capabilities } = loadManifestFile(MANIFEST_PATH);
    expect(capabilities['echo.ping']?.approval).toBe('never');
  });
});

describe('declared capability support', () => {
  it('keeps implemented browser reads unverified while site writes remain disabled', () => {
    const compiled = loadManifestFile(resolve(__dirname, './fixtures/manifests/browser-sample/manifest.yaml'));
    const capabilities = Object.values(compiled.capabilities);
    expect(capabilities.some(capability => capability.kind === 'query')).toBe(true);
    expect(capabilities.some(capability => capability.kind === 'action')).toBe(true);
    for (const capability of capabilities) {
      expect(capability.support.status, capability.id).toBe(capability.kind === 'action' ? 'disabled' : 'unverified');
    }
  });

  it('keeps declared HTTP reads implemented without claiming a connection has been verified', () => {
    const compiled = loadManifestFile(MANIFEST_PATH);
    expect(compiled.capabilities['echo.ping']?.support.status).toBe('supported');
  });
});

describe('loadManifest — invalid manifests', () => {
  it('throws when required "connector" field is missing', () => {
    const yaml = `
version: 1.0.0
title: Broken
access: official_api
capabilities:
  - id: foo.bar
    kind: query
    effect: read
    cache: null
    title: Foo
    description: bar
    request: { method: GET, path: /get }
`;
    expect(() => loadManifest(yaml)).toThrow();
  });

  it('throws when "version" is missing', () => {
    const yaml = `
connector: x
title: X
access: official_api
capabilities:
  - id: foo.bar
    kind: query
    effect: read
    cache: null
    title: Foo
    description: bar
    request: { method: GET, path: /get }
`;
    expect(() => loadManifest(yaml)).toThrow();
  });

  it('throws when "access" has an invalid value', () => {
    const yaml = `
connector: x
version: 1.0.0
title: X
access: unknown_mode
capabilities:
  - id: foo.bar
    kind: query
    effect: read
    cache: null
    title: Foo
    description: bar
    request: { method: GET, path: /get }
`;
    expect(() => loadManifest(yaml)).toThrow(/access/);
  });

  it('throws when capabilities array is empty', () => {
    const yaml = `
connector: x
version: 1.0.0
title: X
access: official_api
capabilities: []
`;
    expect(() => loadManifest(yaml)).toThrow(/capabilities/);
  });

  it('throws when an output field has an unknown transform', () => {
    const yaml = `
connector: x
version: 1.0.0
title: X
access: official_api
capabilities:
  - id: foo.bar
    kind: query
    effect: read
    cache: null
    title: Foo
    description: bar
    request: { method: GET, path: /get }
    output:
      val:
        from: "$.val"
        transform: nonexistent_transform
`;
    expect(() => loadManifest(yaml)).toThrow(/unknown transform/i);
  });

  it('throws on duplicate capability ids', () => {
    const yaml = `
connector: x
version: 1.0.0
title: X
access: official_api
capabilities:
  - id: foo.bar
    kind: query
    effect: read
    cache: null
    title: Foo
    description: bar
    request: { method: GET, path: /get }
  - id: foo.bar
    kind: query
    effect: read
    cache: null
    title: Foo2
    description: bar2
    request: { method: GET, path: /get2 }
`;
    expect(() => loadManifest(yaml)).toThrow(/duplicate/i);
  });
});

describe('trusted ADAPTER read paths', () => {
  function source(paths: unknown, method = 'ADAPTER', effect = 'read') {
    return JSON.stringify({
      connector: 'trusted-adapter', version: '1.0.0', title: 'Trusted adapter', access: 'official_api',
      capabilities: [{ id: 'balance.get', title: 'Balance', kind: 'query', effect,
        input: { type: 'object', properties: { account_id: { type: 'string' }, page: { type: ['integer', 'null'] }, filter: { type: 'object' } } },
        request: { method, path: '/adapter', readonly_paths: paths },
      }],
    });
  }
  it('preserves a bounded list of exact scalar input templates for the broker to render', () => {
    const paths = ['/v1/account/{{input.account_id}}', '/v1/usage?page={{ input.page }}', '/v1/status'];
    const compiled = loadManifest(source(paths));
    expect(compiled.capabilityDefs?.['balance.get']?.request).toEqual({ method: 'ADAPTER', path: '/adapter', readonly_paths: paths });
    expect(loadManifest(source([])).capabilityDefs?.['balance.get']?.request.readonly_paths).toEqual([]);
  });
  it('rejects read-path declarations for ordinary HTTP methods and non-read effects', () => {
    expect(() => loadManifest(source(['/v1/status'], 'GET'))).toThrow(/read-only ADAPTER/);
    expect(() => loadManifest(source(['/v1/status'], 'ADAPTER', 'write'))).toThrow(/read-only ADAPTER/);
  });
  it('rejects excessive, duplicate, malformed or cross-origin paths', () => {
    for (const value of [
      Array.from({ length: 11 }, (_, index) => `/v1/${index}`), ['/same', '/same'], ['https://elsewhere.invalid/api'], ['//elsewhere.invalid/api'], ['/\\elsewhere.invalid'], ['/status#fragment'], ['/status\r\nAuthorization: secret'], [42], '/status',
    ]) expect(() => loadManifest(source(value))).toThrow(/readonly_paths/);
  });
  it('accepts only declared scalar input substitutions, without config/secret/function/wildcard expansion', () => {
    for (const path of ['/api/{{secret.token}}', '/api/{{config.host}}', '/api/{{input.unknown}}', '/api/{{input.filter}}', '/api/{{input.account_id.toString()}}', '/api/{id}']) {
      expect(() => loadManifest(source([path])), path).toThrow(/readonly_paths/);
    }
    // An asterisk is a literal URL character, never a wildcard matcher.
    expect(loadManifest(source(['/api/*'])).capabilityDefs?.['balance.get']?.request.readonly_paths).toEqual(['/api/*']);
  });
});

describe('capability subscribable declaration', () => {
  const manifest = `
connector: sample
version: 1.0.0
title: Sample
access: browser
capabilities:
- id: stream.read
  title: Stream
  kind: query
  effect: read
  subscribable:
    format: feed-item/v1
  request: { method: GET, path: /stream }
`;
  it('preserves capability-level subscribable declarations and rejects invalid or legacy top-level forms', () => {
    expect(loadManifest(manifest).capabilities['stream.read']?.subscribable).toEqual({ format: 'feed-item/v1' });
    expect(() => loadManifest(manifest.replace('format: feed-item/v1', 'format: arbitrary'))).toThrow('subscribable');
    expect(() => loadManifest(manifest.replace('effect: read', 'effect: external_send'))).toThrow('subscribable');
    expect(() => loadManifest(manifest + '\nsubscription:\n  version: 1\n  capability: stream.read\n  format: social-feed-v1\n')).toThrow('manifest.subscription is unsupported');
  });
});
