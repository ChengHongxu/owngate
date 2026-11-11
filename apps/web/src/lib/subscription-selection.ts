export interface SourceSelection {
  connection_id: string;
  connector_id: string;
  operation: string;
  values: Record<string, string>;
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
