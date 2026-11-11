import { describe, it, expect } from 'vitest';
import { groupSources, toggleSourceValue, type SourceSelection } from '../src/lib/subscription-selection';
const row = (connection: string, stream: string, operation = 'sync', limit = '20'): SourceSelection => ({ connection_id: connection, connector_id: 'example', operation, values: { stream, limit } });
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
});
