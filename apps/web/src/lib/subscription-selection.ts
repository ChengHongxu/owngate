import type { DomainConnector, DomainOperation } from './domains-api';
import { inputFields } from './schema-fields';

export interface SourceSelection {
  connection_id: string;
  connector_id: string;
  operation: string;
  values: Record<string, string>;
}

export const DEFAULT_SYNC_INTERVAL_SECONDS = 300;
export const DEFAULT_MIN_SYNC_INTERVAL_SECONDS = 60;
export const SYNC_INTERVAL_PRESETS = [
  { seconds: 300, label: '5 分钟' },
  { seconds: 900, label: '15 分钟' },
  { seconds: 1800, label: '30 分钟' },
  { seconds: 3600, label: '1 小时' },
] as const;

export function subscribableOperations(connector?: DomainConnector): DomainOperation[] {
  if (!connector) return [];
  return connector.operations.filter(op => op.domain === 'sync' && op.execution !== 'receive');
}

/** Prefer per-operation `input` schema; fall back to connector-level `config` for single-op legacy connectors. */
export function operationInputSchema(
  connector: DomainConnector | undefined,
  operationId: string,
): Record<string, unknown> | undefined {
  const op = connector?.operations.find(entry => entry.id === operationId);
  if (op?.input && inputFields(op.input).length > 0) return op.input;
  if (
    op?.input
    && typeof op.input === 'object'
    && 'properties' in op.input
    && connector
    && subscribableOperations(connector).length > 1
  ) {
    return op.input;
  }
  return connector?.config;
}

export function minIntervalSecondsForSources(
  sources: readonly SourceSelection[],
  definitions: readonly DomainConnector[],
): number {
  let minimum = DEFAULT_MIN_SYNC_INTERVAL_SECONDS;
  for (const source of sources) {
    const connector = definitions.find(d => d.id === source.connector_id);
    const op = connector?.operations.find(entry => entry.id === source.operation);
    const declared = op?.subscribable?.min_interval_seconds;
    if (typeof declared === 'number' && Number.isFinite(declared) && declared > minimum) {
      minimum = Math.ceil(declared);
    }
  }
  return minimum;
}

export function toggleOperationSelection(
  group: SourceSelection[],
  operationId: string,
  createInitialValues: () => Record<string, string>,
): SourceSelection[] {
  const exists = group.some(s => s.operation === operationId);
  if (exists) {
    const distinctOps = new Set(group.map(s => s.operation));
    if (distinctOps.size <= 1) return group;
    return group.filter(s => s.operation !== operationId);
  }
  const base = group[0];
  if (!base) return group;
  return [
    ...group,
    {
      connection_id: base.connection_id,
      connector_id: base.connector_id,
      operation: operationId,
      values: createInitialValues(),
    },
  ];
}

export function groupSources(sources: SourceSelection[]) {
  const groups: SourceSelection[][] = [];
  for (const source of sources) {
    const group = source.connection_id && groups.find(g => g[0]!.connection_id === source.connection_id);
    if (group) group.push(source); else groups.push([source]);
  }
  return groups;
}
/** Selecting an additional enum value clones only the current configurations.
 * Other fields and per-operation options remain intact; existing variants are retained. */
export function toggleSourceValue(variants: SourceSelection[], field: string, value: string) {
  if (variants.some(s => s.values[field] === value)) {
    const remaining = variants.filter(s => s.values[field] !== value);
    return remaining.length ? remaining : variants;
  }
  const additions = variants.map(s => ({ ...s, values: { ...s.values, [field]: value } }));
  const seen = new Set<string>();
  return [...variants, ...additions].filter(s => {
    const key = JSON.stringify([s.operation, Object.entries(s.values).sort(([a], [b]) => a.localeCompare(b))]);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}
