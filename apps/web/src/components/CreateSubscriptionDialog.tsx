import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Connection } from '../lib/api';
import type { DomainConnector } from '../lib/domains-api';
import { initialFields, inputFields } from '../lib/schema-fields';
import { subscriptionsApi } from '../lib/subscriptions-api';
import {
  DEFAULT_SYNC_INTERVAL_SECONDS,
  SYNC_INTERVAL_PRESETS,
  minIntervalSecondsForSources,
  operationInputSchema,
  subscribableOperations,
  type SourceSelection,
} from '../lib/subscription-selection';
import { PageDialog } from './PageDialog';
import { SubscriptionSourcesEditor, serializeSources, useSubscriptionCatalog } from './SubscriptionSourcesEditor';

function resolvePrefilledSources(
  initialConnectionId: string | undefined,
  initialCapabilityId: string | undefined,
  connections: readonly Connection[] | undefined,
  definitions: readonly DomainConnector[] | undefined,
): { sources: SourceSelection[]; suggestedLabel: string } | null {
  if (!initialConnectionId || !connections || !definitions) return null;
  const conn = connections.find(c => c.id === initialConnectionId);
  const def = conn ? definitions.find(d => d.id === conn.connector_id) : undefined;
  const ops = subscribableOperations(def);
  const chosenOp = (initialCapabilityId ? ops.find(op => op.id === initialCapabilityId) : undefined) ?? ops[0];
  if (!conn || !def || !chosenOp) return null;
  const schema = operationInputSchema(def, chosenOp.id);
  return {
    sources: [{
      connection_id: conn.id,
      connector_id: def.id,
      operation: chosenOp.id,
      values: schema ? initialFields(inputFields(schema), conn.config) : {},
    }],
    suggestedLabel: `${conn.label} · ${chosenOp.title ?? chosenOp.id}`,
  };
}

export function SyncIntervalField({
  inputId,
  value,
  onChange,
  minSeconds,
  disabled = false,
}: {
  inputId: string;
  value: string;
  onChange: (value: string) => void;
  minSeconds: number;
  disabled?: boolean;
}) {
  const matchedPreset = SYNC_INTERVAL_PRESETS.some(preset => String(preset.seconds) === value);
  const [customMode, setCustomMode] = useState(!matchedPreset);
  const activeCustom = customMode || !matchedPreset;

  return (
    <div className="subscription-interval-field">
      <div className="subscription-interval-presets" role="group" aria-label="同步间隔快捷预设">
        {SYNC_INTERVAL_PRESETS.map(preset => {
          const selected = !activeCustom && value === String(preset.seconds);
          const belowMin = preset.seconds < minSeconds;
          return (
            <button
              key={preset.seconds}
              type="button"
              aria-pressed={selected}
              disabled={disabled || belowMin}
              onClick={() => { setCustomMode(false); onChange(String(preset.seconds)); }}
            >
              {preset.label}
            </button>
          );
        })}
        <button
          type="button"
          aria-pressed={activeCustom}
          disabled={disabled}
          onClick={() => setCustomMode(true)}
        >
          自定义
        </button>
      </div>
      <label htmlFor={inputId}>
        同步间隔（秒）
        <input
          id={inputId}
          name="interval"
          type="number"
          min={minSeconds}
          required
          disabled={disabled}
          value={value}
          onChange={e => { setCustomMode(true); onChange(e.target.value); }}
        />
      </label>
      <p className="muted small">
        默认每 5 分钟同步一次；安全下限 ≥ {minSeconds} 秒{minSeconds > 60 ? '（由所选能力声明下限决定）' : ''}，过短间隔可能触发平台限流。
      </p>
    </div>
  );
}

export function CreateSubscriptionDialog({
  onClose,
  initialConnectionId,
  initialCapabilityId,
}: {
  onClose: () => void;
  initialConnectionId?: string;
  initialCapabilityId?: string;
}) {
  const qc = useQueryClient();
  const formId = useId();
  const { connections, catalog } = useSubscriptionCatalog();
  const initialPrefill = resolvePrefilledSources(
    initialConnectionId,
    initialCapabilityId,
    connections.data?.connections,
    catalog.data?.connectors,
  );
  const prefillApplied = useRef(initialPrefill !== null);
  const [sources, setSources] = useState<SourceSelection[]>(
    () => initialPrefill?.sources ?? [{ connection_id: '', connector_id: '', operation: '', values: {} }],
  );
  const [label, setLabel] = useState(() => initialPrefill?.suggestedLabel ?? '');
  const [contains, setContains] = useState('');
  const [author, setAuthor] = useState('');
  const [interval, setInterval] = useState(String(DEFAULT_SYNC_INTERVAL_SECONDS));
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    if (prefillApplied.current || !initialConnectionId) return;
    const prefilled = resolvePrefilledSources(
      initialConnectionId,
      initialCapabilityId,
      connections.data?.connections,
      catalog.data?.connectors,
    );
    if (!prefilled) return;
    prefillApplied.current = true;
    setSources(prefilled.sources);
    setLabel(current => current || prefilled.suggestedLabel);
  }, [initialConnectionId, initialCapabilityId, connections.data, catalog.data]);

  const minSeconds = minIntervalSecondsForSources(sources, catalog.data?.connectors ?? []);
  useEffect(() => {
    const parsed = Number(interval);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < minSeconds) {
      setInterval(String(minSeconds));
    }
  }, [minSeconds, interval]);

  const save = useMutation({
    mutationFn: () => {
      const intervalSeconds = Number(interval);
      if (!Number.isFinite(intervalSeconds) || intervalSeconds < minSeconds) {
        throw new Error(`同步间隔不能小于安全下限 ${minSeconds} 秒`);
      }
      return subscriptionsApi.command({
        action: 'subscribe',
        sources: serializeSources(sources, catalog.data?.connectors ?? []),
        label,
        interval_ms: Math.round(intervalSeconds) * 1000,
        ...(contains ? { contains } : {}),
        ...(author ? { author } : {}),
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['subscriptions'] });
      onClose();
    },
  });

  return (
    <PageDialog title="创建订阅" size="wide" onClose={onClose} footer={<>
      <button type="button" onClick={onClose}>取消</button>
      <button className="primary" type="submit" form={formId} disabled={save.isPending}>创建订阅</button>
    </>}>
      <form
        id={formId}
        className="form subscription-dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          setValidationError('');
          const intervalSeconds = Number(interval);
          if (!Number.isFinite(intervalSeconds) || intervalSeconds < minSeconds) {
            setValidationError(`同步间隔不能小于安全下限 ${minSeconds} 秒`);
            return;
          }
          save.mutate();
        }}
      >
        <label htmlFor={`${formId}-label`}>
          订阅名称
          <input
            id={`${formId}-label`}
            name="label"
            required
            placeholder="例如：每日精选汇总"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <SyncIntervalField
          inputId={`${formId}-interval`}
          value={interval}
          onChange={(next) => { setValidationError(''); setInterval(next); }}
          minSeconds={minSeconds}
          disabled={save.isPending}
        />
        <details><summary>内容筛选</summary><div className="subscription-form-row">
        <label htmlFor={`${formId}-contains`}>
          关键词
          <input
            id={`${formId}-contains`}
            name="contains"
            value={contains}
            onChange={(e) => setContains(e.target.value)}
          />
        </label>
        <label htmlFor={`${formId}-author`}>
          作者
          <input id={`${formId}-author`} name="author" value={author} onChange={(e) => setAuthor(e.target.value)} />
        </label>
        </div></details>
        <SubscriptionSourcesEditor sources={sources} onChange={setSources} />
        {validationError && (
          <p role="alert" className="error-text">{validationError}</p>
        )}
        {save.error && (
          <p role="alert" className="error-text">
            {save.error.message}
          </p>
        )}
      </form>
    </PageDialog>
  );
}
