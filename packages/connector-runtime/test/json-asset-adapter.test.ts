import { expect, it, vi } from 'vitest';
import { DomainError, type ExecutionContext } from '../src/domains/contract.js';
import { jsonAssetConnector } from './fixtures/reference-connectors.js';

it.each([{ status: 'shipped' }, ['shipped'], null])(
  'rejects an unencodable query value received from previously accepted work: %j',
  async filter => {
    const connector = jsonAssetConnector();
    const request = vi.fn<ExecutionContext['request']>();
    const context: ExecutionContext = {
      operation_id: 'query-1', idempotency_key: 'key-1', resource_id: 'asset-1',
      input: { filter }, state: { config: { endpoint: 'https://upstream.example/asset' } },
      signal: new AbortController().signal, request,
      emit: async () => {}, protocol: async () => { throw new Error('Unexpected protocol'); },
    };
    await expect(connector.execute(connector.definition.operations[0]!, context))
      .rejects.toEqual(new DomainError('SCHEMA_INVALID'));
    expect(request).not.toHaveBeenCalled();
  },
);
