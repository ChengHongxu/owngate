import { useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { resolvePlatformTitle } from '../lib/connection-status';
import { domainsApi, type DomainConnector } from '../lib/domains-api';
import { inputFields, initialFields, parseFields, fieldType } from '../lib/schema-fields';
import {
  groupSources,
  operationInputSchema,
  subscribableOperations,
  toggleOperationSelection,
  toggleSourceValue,
  type SourceSelection,
} from '../lib/subscription-selection';
import { HelpTip } from './HelpTip';
import { SchemaFields } from './SchemaFields';
import { StatusBadge } from './StatusBadge';
export type { SourceSelection } from '../lib/subscription-selection';

export function useSubscriptionCatalog() {
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.listConnections });
  const connectors = useQuery({ queryKey: ['connectors'], queryFn: api.listConnectors });
  const catalog = useQuery({ queryKey: ['domain-connectors'], queryFn: domainsApi.connectors });
  return { connections, connectors, catalog };
}

export function SubscriptionSourcesEditor({ sources, onChange }: {
  sources: SourceSelection[];
  onChange: (sources: SourceSelection[]) => void;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const { connections, connectors, catalog } = useSubscriptionCatalog();
  const connectorList = connectors.data?.connectors;
  const groups = groupSources(sources);
  const update = (index: number, rows: SourceSelection[]) => {
    const next = groups.flatMap((group, i) => i === index ? rows : group);
    if (next.length > 50) { setError('每个订阅最多选择 50 个同步组合'); return; }
    setError(''); onChange(next);
  };
  const label = (connectionId: string) => connections.data?.connections.find(c => c.id === connectionId)?.label ?? '选择已有连接';
  const hasAnySubscribableConnection = Boolean(
    connections.data?.connections.some(c =>
      catalog.data?.connectors.some(d => d.id === c.connector_id && subscribableOperations(d).length > 0),
    ),
  );

  return <div className="subscription-sources-editor" ref={root}>
    <div className="help-heading"><strong>订阅来源（{groups.length} 个连接 · {sources.filter(s => s.connection_id && s.operation).length} 项能力）</strong><HelpTip label="多来源订阅说明">可跨平台自由组合多个连接，也可在同一连接下同时勾选多个可订阅能力，汇聚为同一个 RSS / Atom 订阅。</HelpTip></div>
    {connections.data && catalog.data && !hasAnySubscribableConnection && <p className="muted">请先添加支持可订阅能力的连接。</p>}
    {(connections.error || catalog.error) && <p role="alert" className="error-text">{(connections.error ?? catalog.error)?.message}</p>}
    {groups.map((group, index) => {
      const source = group[0]!;
      const key = source.connection_id || `empty-${index}`;
      const selectedConn = connections.data?.connections.find(c => c.id === source.connection_id);
      const definition = catalog.data?.connectors.find(d => d.id === source.connector_id);
      const operations = subscribableOperations(definition);
      const selectedOpIds = [
        ...operations.filter(op => group.some(s => s.operation === op.id)).map(op => op.id),
        ...[...new Set(group.map(s => s.operation))].filter(opId => opId && !operations.some(op => op.id === opId)),
      ];
      const summary = selectedOpIds
        .map(opId => operations.find(op => op.id === opId)?.title ?? opId)
        .filter(Boolean)
        .join('、');
      const fold = collapsed.has(key);
      const platformTitle = selectedConn ? resolvePlatformTitle(selectedConn, connectorList) : undefined;

      return <fieldset className="subscription-source-row" key={key}>
        <legend>来源 {index + 1}</legend>
        <div className="subscription-source-header">
          <button type="button" className="subscription-fold" aria-label={fold ? '展开来源' : '收起来源'} aria-expanded={!fold} onClick={() => setCollapsed(previous => { const next = new Set(previous); if (fold) next.delete(key); else next.add(key); return next; })}>{fold ? '▸' : '▾'}</button>
          {fold && <button type="button" className="subscription-group-heading" onClick={() => setCollapsed(previous => { const next = new Set(previous); next.delete(key); return next; })}><strong>{label(source.connection_id)}</strong>{platformTitle && <span className="small muted">{platformTitle}{summary ? ` · ${summary}` : ''}</span>}</button>}
          <div className="subscription-connection-select" hidden={fold}>
            <select aria-label="来源连接" id={`${id}-${index}-connection`} name={`source_${index}_connection`} required value={source.connection_id} onChange={e => {
              const c = connections.data?.connections.find(item => item.id === e.target.value);
              const d = catalog.data?.connectors.find(item => item.id === c?.connector_id);
              const op = subscribableOperations(d)[0];
              const schema = op ? operationInputSchema(d, op.id) : d?.config;
              update(index, [{
                connection_id: c?.id ?? '',
                connector_id: d?.id ?? '',
                operation: op?.id ?? '',
                values: schema ? initialFields(inputFields(schema), c?.config) : {},
              }]);
            }}>
              <option value="">选择已有连接</option>
              {connections.data?.connections
                .filter(c => (c.id === source.connection_id || !groups.some(g => g[0]!.connection_id === c.id))
                  && catalog.data?.connectors.some(d => d.id === c.connector_id && subscribableOperations(d).length > 0))
                .map(c => {
                  const title = resolvePlatformTitle(c, connectorList);
                  return <option key={c.id} value={c.id}>{c.label}（{title}{c.paused ? ' · 已暂停' : ''}）</option>;
                })}
            </select>
          </div>
          <button type="button" className="small" disabled={groups.length === 1} onClick={() => update(index, [])}>移除来源</button>
        </div>
        <div hidden={fold} className="subscription-group-content">
          {selectedConn && (
            <div className="subscription-source-meta">
              {platformTitle && <span className="status status-muted">{platformTitle}</span>}
              {selectedConn.paused && <StatusBadge status="paused" />}
              {selectedConn.paused && <span className="muted small">该连接当前已暂停，恢复连接后才会执行同步。</span>}
            </div>
          )}
          {operations.length === 1 && (
            <div className="subscription-capability-single small">
              <span className="muted">订阅能力：</span>
              <span className="status status-accent">
                {operations[0]!.title ? `${operations[0]!.title}（${operations[0]!.id}）` : operations[0]!.id}
              </span>
            </div>
          )}
          {operations.length > 1 && (
            <div className="subscription-capabilities-block">
              <span className="small muted">选择可订阅能力（可在同一连接下多选）</span>
              <div className="subscription-choice-options" role="group" aria-label="来源能力">
                {operations.map(op => {
                  const checked = group.some(s => s.operation === op.id);
                  const onlyOne = checked && new Set(group.map(s => s.operation)).size === 1;
                  return (
                    <label key={op.id} htmlFor={`${id}-${index}-op-${op.id}`}>
                      <input
                        id={`${id}-${index}-op-${op.id}`}
                        name={`source_${index}_operation`}
                        type="checkbox"
                        disabled={onlyOne}
                        checked={checked}
                        onChange={() => {
                          const nextGroup = toggleOperationSelection(group, op.id, () => {
                            const schema = operationInputSchema(definition, op.id);
                            return schema ? initialFields(inputFields(schema), selectedConn?.config) : {};
                          });
                          update(index, nextGroup);
                        }}
                      />
                      <span>
                        {op.title ?? op.id}
                        {op.title && op.title !== op.id ? <span className="muted small"> ({op.id})</span> : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          {selectedOpIds.map(opId => {
            const opMeta = operations.find(op => op.id === opId);
            const opRows = group.filter(s => s.operation === opId);
            const opSchema = operationInputSchema(definition, opId);
            const fields = opSchema ? inputFields(opSchema) : [];
            const enums = fields.filter(f => f.schema.enum?.length && !f.schema.secret);
            const other = fields.filter(f => !enums.includes(f));
            const compact = other.length === 1 && ['integer', 'number'].includes(fieldType(other[0]!.schema));
            const updateOpRows = (nextOpRows: SourceSelection[]) => {
              const nextGroup = [...group.filter(s => s.operation !== opId), ...nextOpRows];
              update(index, nextGroup);
            };
            if (!fields.length) return null;
            return (
              <div className="subscription-op-config" key={opId} role="group" aria-label={`${opMeta?.title ?? opId}参数配置`}>
                {selectedOpIds.length > 1 && (
                  <p className="small muted subscription-op-config-title">
                    <strong>{opMeta?.title ?? opId}</strong>
                    {opMeta?.title && opMeta.title !== opId ? ` · ${opId}` : ''}
                  </p>
                )}
                {enums.map((field, enumIndex) => (
                  <div key={field.name}>
                    {enumIndex === 0 && compact ? (
                      <div className="subscription-stream-columns small muted">
                        <span>{field.schema.title ?? field.schema.label ?? field.name}</span>
                        <span>
                          {other[0]!.schema.label ?? other[0]!.schema.title ?? other[0]!.name}
                          {(other[0]!.schema.help ?? other[0]!.schema.description) && (
                            <HelpTip label="配置说明">{other[0]!.schema.help ?? other[0]!.schema.description}</HelpTip>
                          )}
                        </span>
                      </div>
                    ) : (
                      <span className="small muted">{field.schema.title ?? field.schema.label ?? field.name}</span>
                    )}
                    <div className={enumIndex === 0 ? 'subscription-streams' : 'subscription-choice-options'} role="group" aria-label={field.schema.title ?? field.name}>
                      {field.schema.enum!.map(String).map(value => {
                        const title = field.schema['x-enum-labels']?.[value] ?? value;
                        const variants = opRows.filter(s => s.values[field.name] === value);
                        return (
                          <div className={`subscription-stream-row${enumIndex === 0 && compact ? ' subscription-stream-row-compact' : ''}`} key={value}>
                            <label htmlFor={`${id}-${index}-${opId}-${field.name}-${value}`} className="subscription-stream-choice">
                              <input
                                id={`${id}-${index}-${opId}-${field.name}-${value}`}
                                name={`source_${index}_${opId}_${field.name}`}
                                type="checkbox"
                                disabled={opRows.every(s => s.values[field.name] === value)}
                                checked={variants.length > 0}
                                onChange={() => updateOpRows(toggleSourceValue(opRows, field.name, value))}
                              />
                              {title}
                            </label>
                            {enumIndex === 0 && variants.map((variant, variantIndex) => (
                              <div className="subscription-stream-config" role="group" aria-label={`${title}配置${variants.length > 1 ? ` ${variantIndex + 1}` : ''}`} key={opRows.indexOf(variant)}>
                                {variants.length > 1 && <span className="small muted">{enums.slice(1).map(f => f.schema['x-enum-labels']?.[variant.values[f.name]!] ?? variant.values[f.name]).join(' · ')}</span>}
                                <SchemaFields
                                  hideLabels={compact && enumIndex === 0}
                                  fields={other}
                                  values={variant.values}
                                  onChange={values => updateOpRows(opRows.map(s => s === variant ? { ...s, values: { ...s.values, ...Object.fromEntries(other.map(f => [f.name, values[f.name] ?? ''])) } } : s))}
                                />
                              </div>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {!enums.length && opRows.map((variant, variantIndex) => (
                  <div className="subscription-form-row" key={variantIndex}>
                    <SchemaFields
                      fields={other}
                      values={variant.values}
                      onChange={values => updateOpRows(opRows.map(s => s === variant ? { ...s, values } : s))}
                    />
                  </div>
                ))}
              </div>
            );
          })}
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

export function serializeSources(sources: SourceSelection[], definitions: DomainConnector[]) {
  return sources.map(source => {
    const definition = definitions.find(d => d.id === source.connector_id);
    if (!definition || !source.connection_id || !source.operation) throw new Error('请选择每个来源的连接与能力');
    const schema = operationInputSchema(definition, source.operation);
    return {
      connection_id: source.connection_id,
      connector_id: source.connector_id,
      operation: source.operation,
      config: schema ? parseFields(inputFields(schema), source.values) : {},
    };
  });
}
