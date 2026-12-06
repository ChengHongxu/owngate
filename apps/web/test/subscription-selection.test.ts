import { describe, it, expect } from 'vitest';
import {
  groupSources,
  minIntervalSecondsForSources,
  operationInputSchema,
  subscribableOperations,
  toggleOperationSelection,
  toggleSourceValue,
  type SourceSelection,
} from '../src/lib/subscription-selection';
import type { DomainConnector } from '../src/lib/domains-api';

const row = (connection: string, stream: string, operation = 'sync', limit = '20'): SourceSelection => ({ connection_id: connection, connector_id: 'example', operation, values: { stream, limit } });

const multiOpConnector: DomainConnector = {
  id: 'example',
  version: '1.0.0',
  permissions: [],
  config: { type: 'object', properties: { legacy_param: { type: 'string' } } },
  operations: [
    {
      id: 'feed.list',
      title: '关注动态',
      domain: 'sync',
      effect: 'read',
      execution: 'request',
      runtime: 'managed-feed',
      input: { type: 'object', properties: { stream: { type: 'string', enum: ['following', 'recommended'] }, limit: { type: 'integer', default: 20 } } },
      subscribable: { format: 'feed-item/v1', min_interval_seconds: 120 },
    },
    {
      id: 'saved.list',
      title: '稍后查看',
      domain: 'sync',
      effect: 'read',
      execution: 'request',
      runtime: 'managed-feed',
      input: { type: 'object', properties: { limit: { type: 'integer', default: 10 } } },
      subscribable: { format: 'feed-item/v1', min_interval_seconds: 30 },
    },
    {
      id: 'webhook.receive',
      domain: 'sync',
      effect: 'read',
      execution: 'receive',
      runtime: 'webhook',
      input: {},
    },
  ],
};

describe('connection-group subscription selections', () => {
  it('restores multiple streams and operations into one connection group without discarding configurations', () => {
    const rows = [row('a', 'following'), row('b', 'following'), row('a', 'recommended'), row('a', 'following', 'other', '5')];
    const groups = groupSources(rows);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual([rows[0], rows[2], rows[3]]);
    expect(groups[1]).toEqual([rows[1]]);
  });
  it('adds options for each operation and retains its distinct configuration, without duplicate combinations', () => {
    const rows = [row('a', 'following'), row('a', 'following', 'other', '5')];
    const selected = toggleSourceValue(rows, 'stream', 'recommended');
    expect(selected).toEqual([...rows, row('a', 'recommended'), row('a', 'recommended', 'other', '5')]);
    expect(toggleSourceValue(selected, 'stream', 'following')).toEqual([row('a', 'recommended'), row('a', 'recommended', 'other', '5')]);
    expect(toggleSourceValue([rows[0]!], 'stream', 'following')).toEqual([rows[0]]);
  });
  it('preserves independent fields when extending a selection and deduplicates cloned variants', () => {
    const selected = toggleSourceValue([row('a', 'following'), row('a', 'recommended')], 'stream', 'third');
    expect(selected).toHaveLength(3);
    expect(selected[2]?.values).toEqual({ stream: 'third', limit: '20' });
  });

  it('lists non-receive sync operations and prefers per-operation input schema over connector config', () => {
    expect(subscribableOperations(multiOpConnector).map(op => op.id)).toEqual(['feed.list', 'saved.list']);
    expect(operationInputSchema(multiOpConnector, 'feed.list')).toEqual(multiOpConnector.operations[0]!.input);
    expect(operationInputSchema(multiOpConnector, 'saved.list')).toEqual(multiOpConnector.operations[1]!.input);

    const legacySingleOp: DomainConnector = {
      ...multiOpConnector,
      operations: [{ id: 'feed.list', domain: 'sync', effect: 'read', execution: 'request', runtime: 'managed-feed', input: { type: 'object', additionalProperties: false } }],
    };
    expect(operationInputSchema(legacySingleOp, 'feed.list')).toEqual(legacySingleOp.config);
  });

  it('toggles multiple capabilities under the same connection and computes safe minimum sync interval', () => {
    const base: SourceSelection[] = [{ connection_id: 'conn-1', connector_id: 'example', operation: 'feed.list', values: { stream: 'following', limit: '20' } }];
    const withSecond = toggleOperationSelection(base, 'saved.list', () => ({ limit: '10' }));
    expect(withSecond).toHaveLength(2);
    expect(withSecond[1]).toEqual({ connection_id: 'conn-1', connector_id: 'example', operation: 'saved.list', values: { limit: '10' } });
    // Cannot remove last remaining capability
    expect(toggleOperationSelection(base, 'feed.list', () => ({}))).toEqual(base);
    // Removing one capability preserves the other
    expect(toggleOperationSelection(withSecond, 'feed.list', () => ({}))).toEqual([withSecond[1]]);

    // Minimum interval is max(60, declared min_interval_seconds)
    expect(minIntervalSecondsForSources([withSecond[1]!], [multiOpConnector])).toBe(60);
    expect(minIntervalSecondsForSources(withSecond, [multiOpConnector])).toBe(120);
  });
});
