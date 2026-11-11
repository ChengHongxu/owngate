import { useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { domainsApi } from '../lib/domains-api';
import { inputFields, initialFields, parseFields, fieldType } from '../lib/schema-fields';
import { groupSources, toggleSourceValue, type SourceSelection } from '../lib/subscription-selection';
import { HelpTip } from './HelpTip';
import { SchemaFields } from './SchemaFields';
export type { SourceSelection } from '../lib/subscription-selection';

export function useSubscriptionCatalog() {
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.listConnections });
  const catalog = useQuery({ queryKey: ['domain-connectors'], queryFn: domainsApi.connectors });
  return { connections, catalog };
}
export function SubscriptionSourcesEditor({ sources, onChange }: {
  sources: SourceSelection[];
  onChange: (sources: SourceSelection[]) => void;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const { connections, catalog } = useSubscriptionCatalog();
  const groups = groupSources(sources);
  const update = (index: number, rows: SourceSelection[]) => {
    const next = groups.flatMap((group, i) => i === index ? rows : group);
    if (next.length > 50) { setError('每个订阅最多选择 50 个同步组合'); return; }
    setError(''); onChange(next);
  };
  const label = (connection: string) => connections.data?.connections.find(c => c.id === connection)?.label ?? '选择已有连接';
  return <div className="subscription-sources-editor" ref={root}>
    <div className="help-heading"><strong>订阅来源（{groups.length}）</strong><HelpTip label="多来源订阅说明">每个连接为一个来源，可同时选择多个内容流。添加来源后，已有阅读器和已授权客户端也会看到新增内容。</HelpTip></div>
    {connections.data && catalog.data && !connections.data.connections.some(c => catalog.data.connectors.some(d => d.id === c.connector_id && d.operations.some(op => op.domain === 'sync' && op.execution !== 'receive'))) && <p className="muted">请先添加支持内容同步的连接。</p>}
    {(connections.error || catalog.error) && <p role="alert" className="error-text">{(connections.error ?? catalog.error)?.message}</p>}
    {groups.map((group, index) => {
      const source = group[0]!;
      const key = source.connection_id || `empty-${index}`;
      const definition = catalog.data?.connectors.find(d => d.id === source.connector_id);
      const fields = definition ? inputFields(definition.config) : [];
      const enums = fields.filter(f => f.schema.enum?.length && !f.schema.secret);
      const other = fields.filter(f => !enums.includes(f));
      const compact = other.length === 1 && ['integer', 'number'].includes(fieldType(other[0]!.schema));
      const operations = definition?.operations.filter(op => op.domain === 'sync' && op.execution !== 'receive') ?? [];
      const summary = [...new Set(group.flatMap(s => enums.map(f => f.schema['x-enum-labels']?.[s.values[f.name]!] ?? s.values[f.name]).filter(Boolean)))].join('、') || [...new Set(group.map(s => s.operation))].join('、');
      const fold = collapsed.has(key);
      return <fieldset className="subscription-source-row" key={key}>
        <legend>来源 {index + 1}</legend>
        <div className="subscription-source-header">
          <button type="button" className="subscription-fold" aria-label={fold ? '展开来源' : '收起来源'} aria-expanded={!fold} onClick={() => setCollapsed(previous => { const next = new Set(previous); if (fold) next.delete(key); else next.add(key); return next; })}>{fold ? '▸' : '▾'}</button>
          {fold && <button type="button" className="subscription-group-heading" onClick={() => setCollapsed(previous => { const next = new Set(previous); next.delete(key); return next; })}><strong>{label(source.connection_id)}</strong>{summary && <span className="small muted">{summary}</span>}</button>}
          <div className="subscription-connection-select" hidden={fold}><select aria-label="来源连接" id={`${id}-${index}-connection`} required value={source.connection_id} onChange={e => {
            const c = connections.data?.connections.find(c => c.id === e.target.value);
            const d = catalog.data?.connectors.find(d => d.id === c?.connector_id);
            const op = d?.operations.find(op => op.domain === 'sync' && op.execution !== 'receive');
            update(index, [{ connection_id: c?.id ?? '', connector_id: d?.id ?? '', operation: op?.id ?? '', values: d ? initialFields(inputFields(d.config), c?.config) : {} }]);
          }}><option value="">选择已有连接</option>{connections.data?.connections.filter(c => (c.id === source.connection_id || !groups.some(g => g[0]!.connection_id === c.id)) && catalog.data?.connectors.some(d => d.id === c.connector_id && d.operations.some(op => op.domain === 'sync' && op.execution !== 'receive'))).map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></div>
          <button type="button" className="small" disabled={groups.length === 1} onClick={() => update(index, [])}>移除来源</button>
        </div>
        <div hidden={fold} className="subscription-group-content">
          {operations.length > 1 && <div className="subscription-choice-options" role="group" aria-label="来源能力">{operations.map(op => <label key={op.id}><input type="checkbox" disabled={group.some(s => s.operation === op.id) && new Set(group.map(s => s.operation)).size === 1} checked={group.some(s => s.operation === op.id)} onChange={() => {
            const selected = group.some(s => s.operation === op.id);
            if (selected && new Set(group.map(s => s.operation)).size === 1) return;
            update(index, selected ? group.filter(s => s.operation !== op.id) : [...group, ...group.filter(s => s.operation === source.operation).map(s => ({ ...s, operation: op.id }))]);
          }} />{op.id}</label>)}</div>}
          {enums.map((field, enumIndex) => <div key={field.name}>
            {enumIndex === 0 && compact ? <div className="subscription-stream-columns small muted"><span>{field.schema.title ?? field.schema.label ?? field.name}</span><span>{other[0]!.schema.label ?? other[0]!.schema.title ?? other[0]!.name}{(other[0]!.schema.help ?? other[0]!.schema.description) && <HelpTip label="配置说明">{other[0]!.schema.help ?? other[0]!.schema.description}</HelpTip>}</span></div> : <span className="small muted">{field.schema.title ?? field.schema.label ?? field.name}</span>}
            <div className={enumIndex === 0 ? 'subscription-streams' : 'subscription-choice-options'} role="group" aria-label={field.schema.title ?? field.name}>
              {field.schema.enum!.map(String).map(value => {
                const title = field.schema['x-enum-labels']?.[value] ?? value;
                const variants = group.filter(s => s.values[field.name] === value);
                return <div className={`subscription-stream-row${enumIndex === 0 && compact ? ' subscription-stream-row-compact' : ''}`} key={value}>
                  <label className="subscription-stream-choice"><input type="checkbox" disabled={group.every(s => s.values[field.name] === value)} checked={variants.length > 0} onChange={() => update(index, toggleSourceValue(group, field.name, value))} />{title}</label>
                  {enumIndex === 0 && variants.map((variant, variantIndex) => <div className="subscription-stream-config" role="group" aria-label={`${title}配置${variants.length > 1 ? ` ${variantIndex + 1}` : ''}`} key={group.indexOf(variant)}>
                    {variants.length > 1 && <span className="small muted">{variant.operation}{enums.slice(1).map(f => ` · ${f.schema['x-enum-labels']?.[variant.values[f.name]!] ?? variant.values[f.name]}`).join('')}</span>}
                    <SchemaFields hideLabels={compact && enumIndex === 0} fields={other} values={variant.values} onChange={values => update(index, group.map(s => s === variant ? { ...s, values: { ...s.values, ...Object.fromEntries(other.map(f => [f.name, values[f.name] ?? ''])) } } : s))} />
                  </div>)}
                </div>;
              })}
            </div>
          </div>)}
          {!enums.length && group.map((variant, i) => <div className="subscription-form-row" key={i} role="group" aria-label={`${variant.operation}配置`}>
            {group.length > 1 && <span className="small muted">{variant.operation}</span>}
            <SchemaFields fields={other} values={variant.values} onChange={values => update(index, group.map(s => s === variant ? { ...s, values } : s))} />
          </div>)}
        </div>
      </fieldset>;
    })}
    {error && <p role="alert" className="error-text">{error}</p>}
    <button type="button" className="subscription-add-source" disabled={sources.length >= 50 || groups.some(g => !g[0]!.connection_id)} onClick={() => {
      setCollapsed(new Set(groups.map(g => g[0]!.connection_id).filter(Boolean)));
      onChange([...sources, { connection_id: '', connector_id: '', operation: '', values: {} }]);
      requestAnimationFrame(() => {
        const select = root.current?.querySelectorAll<HTMLSelectElement>('select[aria-label="来源连接"]');
        const last = select?.[select.length - 1];
        last?.focus({ preventScroll: true }); last?.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
    }}>＋ 添加来源</button>
  </div>;
}
export function serializeSources(sources: SourceSelection[], definitions: import('../lib/domains-api').DomainConnector[]) {
  return sources.map(source => {
    const definition = definitions.find(d => d.id === source.connector_id);
    if (!definition || !source.connection_id || !source.operation) throw new Error('请选择每个来源的连接与能力');
    return { connection_id: source.connection_id, connector_id: source.connector_id, operation: source.operation, config: parseFields(inputFields(definition.config), source.values) };
  });
}
