import { SubscriptionSourcesEditor, serializeSources, useSubscriptionCatalog, type SourceSelection } from './SubscriptionSourcesEditor';
import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { subscriptionsApi } from '../lib/subscriptions-api';
import { PageDialog } from './PageDialog';
export function CreateSubscriptionDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const formId = useId();
  const { catalog } = useSubscriptionCatalog();
  const [sources, setSources] = useState<SourceSelection[]>([{ connection_id: '', connector_id: '', operation: '', values: {} }]);
  const [label, setLabel] = useState('');
  const [contains, setContains] = useState('');
  const [author, setAuthor] = useState('');
  const [interval, setInterval] = useState('300');
  const save = useMutation({
    mutationFn: () =>
      subscriptionsApi.command({
        action: 'subscribe',
        sources: serializeSources(sources, catalog.data?.connectors ?? []),
        label,
        interval_ms: Number(interval) * 1000,
        ...(contains ? { contains } : {}),
        ...(author ? { author } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['subscriptions'] });
      onClose();
    },
  });
  return (
    <PageDialog title="创建订阅" onClose={onClose} footer={<>
      <button type="button" onClick={onClose}>取消</button>
      <button className="primary" type="submit" form={formId} disabled={save.isPending}>创建订阅</button>
    </>}>
      <form
        id={formId}
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="subscription-form-row">
        <label>
          名称
          <input
            required
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <label>
          同步间隔（秒）
          <input
            type="number"
            min="1"
            required
            value={interval}
            onChange={(e) => setInterval(e.target.value)}
          />
        </label>
        </div>
        <details><summary>内容筛选</summary><div className="subscription-form-row">
        <label>
          关键词
          <input
            value={contains}
            onChange={(e) => setContains(e.target.value)}
          />
        </label>
        <label>
          作者
          <input value={author} onChange={(e) => setAuthor(e.target.value)} />
        </label>
        </div></details>
        <SubscriptionSourcesEditor sources={sources} onChange={setSources} />
        {save.error && (
          <p role="alert" className="error-text">
            {save.error.message}
          </p>
        )}

      </form>
    </PageDialog>
  );
}
