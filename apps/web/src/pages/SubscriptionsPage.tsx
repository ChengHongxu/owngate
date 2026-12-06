import { SubscriptionSourcesEditor, serializeSources, useSubscriptionCatalog, type SourceSelection } from '../components/SubscriptionSourcesEditor';
import { inputFields, initialFields } from '../lib/schema-fields';
import { minIntervalSecondsForSources, operationInputSchema } from '../lib/subscription-selection';
import { useEffect, useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import { Link } from '@tanstack/react-router';
import { api, type Connection } from '../lib/api';
import {
  subscriptionsApi,
  type Subscription,
  type SubscriptionDetail,
} from '../lib/subscriptions-api';
import { SubscriptionSyncError } from '../components/SubscriptionSyncError';
import { PageDialog } from '../components/PageDialog';
import { HelpTip } from '../components/HelpTip';
import { Icon } from '../components/Icon';
import { CreateSubscriptionDialog, SyncIntervalField } from '../components/CreateSubscriptionDialog';
import './connection-gateway.css';

const syncState: Record<string, string> = {
  success: '已更新',
  partial: '部分来源需处理',
  pending: '等待同步',
  running: '同步中',
  failed: '同步失败',
  needs_auth: '需要登录',
  needs_human: '需要处理',
  unknown: '结果待核对',
  revoked: '同步已停止',
  cancelled: '已取消',
};

export function SubscriptionsPage({
  createPrefill,
  onClearCreatePrefill,
}: {
  createPrefill?: { connectionId?: string; capabilityId?: string };
  onClearCreatePrefill?: () => void;
} = {}) {
  const list = useQuery({
    queryKey: ['subscriptions'],
    queryFn: subscriptionsApi.list,
    refetchInterval: 5000,
  });
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: api.listConnections,
  });
  const [adding, setAdding] = useState(Boolean(createPrefill));
  useEffect(() => {
    if (createPrefill) setAdding(true);
  }, [createPrefill?.connectionId, createPrefill?.capabilityId, createPrefill]);
  const [selected, setSelected] = useState<{
    id: string;
    mode: 'edit' | 'feeds' | 'delete';
  } | null>(null);
  const current = list.data?.subscriptions.find((s) => s.id === selected?.id);
  const closeCreate = () => {
    setAdding(false);
    if (createPrefill) onClearCreatePrefill?.();
  };
  return (
    <section>
      <div className="section-head">
        <div className="help-heading">
          <h1>订阅</h1>
          <HelpTip label="订阅说明">
            选择已接入的连接及声明可订阅的能力，生成供 RSS / Atom
            阅读器使用的链接。暂停只停止更新，关闭对外访问可停止所有 Feed 链接。
          </HelpTip>
        </div>
        <button
          type="button"
          className="primary"
          onClick={() => {
            setAdding(true);
          }}
        >
          <Icon name="add" />
          创建订阅
        </button>
      </div>
      {(list.error || connections.error) && (
        <p role="alert" className="error-text">
          {(list.error ?? connections.error)?.message}
        </p>
      )}
      {list.isPending && <p className="muted">正在读取订阅…</p>}
      <div className="subscription-list">
        {list.data?.subscriptions.map((sub) => (
          <SubscriptionCard
            key={sub.id}
            subscription={sub}
            connection={connections.data?.connections.find(
              (c) => c.id === (sub.synchronization?.sources?.[0]?.connection_id ?? sub.connection_id),
            )}
            onOpen={(mode) => setSelected({ id: sub.id, mode })}
          />
        ))}
      </div>
      {list.data?.subscriptions.length === 0 && (
        <div className="card">
          <p className="muted">暂无订阅</p>
          <button type="button" onClick={() => setAdding(true)}>选择连接，创建订阅</button>
        </div>
      )}
      {adding && (
        <CreateSubscriptionDialog
          key={`${createPrefill?.connectionId ?? ''}:${createPrefill?.capabilityId ?? ''}`}
          onClose={closeCreate}
          {...(createPrefill?.connectionId ? { initialConnectionId: createPrefill.connectionId } : {})}
          {...(createPrefill?.capabilityId ? { initialCapabilityId: createPrefill.capabilityId } : {})}
        />
      )}
      {selected && current && (
        <SubscriptionDialog
          key={`${current.id}:${selected.mode}`}
          subscription={current}
          mode={selected.mode}
          onClose={() => setSelected(null)}
        />
      )}
    </section>
  );
}
function SubscriptionCard({
  subscription: s,
  connection,
  onOpen,
}: {
  subscription: Subscription;
  connection: Connection | undefined;
  onOpen: (mode: 'edit' | 'feeds' | 'delete') => void;
}) {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: () =>
      subscriptionsApi.command({
        action: 'enable',
        resource_id: s.id,
        enabled: !s.enabled,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
  const recover = useMutation({
    mutationFn: () =>
      subscriptionsApi.command({
        action: 'enable',
        resource_id: s.id,
        enabled: true,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
  return (
    <article className="card">
      <div className="card-row">
        <div>
          <h2>{s.label}</h2>
          {(s.synchronization?.sources?.length ?? 0) > 1 ? (
            <span className="muted small">{new Set(s.synchronization!.sources!.map(source => source.connection_id)).size} 个连接 · {s.synchronization!.sources!.length} 个内容流</span>
          ) : connection ? (
            <Link
              className="muted small"
              to="/connections/$id"
              params={{ id: connection.id }}
            >
              {connection.label}
            </Link>
          ) : (
            <span className="muted small">来源连接已删除</span>
          )}
        </div>
        <span className="muted small">
          {!s.enabled
            ? '已暂停'
            : !s.synchronization?.delegated
              ? '同步授权已停止'
              : s.synchronization.error === 'RISK_CONTROL_DETECTED' ? '需要安全验证' : (syncState[s.synchronization.state ?? ''] ?? '等待同步')}
        </span>
      </div>
      {s.synchronization?.error && (
        <SubscriptionSyncError code={s.synchronization.error} connectionId={connection?.id} />
      )}
      {(s.synchronization?.sources?.length ?? 0) > 1 && <details className="subscription-source-status">
        <summary>来源状态</summary>
        {s.synchronization!.sources!.map(source => <SourceStatus key={source.id} source={source} />)}
      </details>}
      <div className="card-actions">
        <button onClick={() => onOpen('feeds')}>
          <Icon name="link" />
          Feed 链接
        </button>
        <button onClick={() => onOpen('edit')}>
          <Icon name="edit" />
          编辑
        </button>
        <button disabled={toggle.isPending} onClick={() => toggle.mutate()}>
          {s.enabled ? '暂停' : '恢复'}
        </button>
        {s.enabled &&
          s.synchronization?.delegated &&
          !s.synchronization.enabled && (
            <button
              disabled={recover.isPending}
              title="重新启用后台采集，不会打开来源页面"
              onClick={() => recover.mutate()}
            >
              {recover.isPending ? '重试中…' : '重试同步'}
            </button>
          )}
        <button className="danger" onClick={() => onOpen('delete')}>
          删除
        </button>
      </div>
      {(toggle.error || recover.error) && (
        <p role="alert">{(toggle.error ?? recover.error)?.message}</p>
      )}
    </article>
  );
}
function SourceStatus({ source }: { source: NonNullable<NonNullable<Subscription['synchronization']>['sources']>[number] }) {
  const { connections, catalog } = useSubscriptionCatalog();
  const connection = connections.data?.connections.find(c => c.id === source.connection_id);
  const definition = catalog.data?.connectors.find(d => d.id === source.connector_id);
  const op = definition?.operations.find(entry => entry.id === source.operation);
  const schema = operationInputSchema(definition, source.operation);
  const properties = schema?.['properties'] as Record<string, { 'x-enum-labels'?: Record<string, string> }> | undefined;
  const options = Object.entries(source.options ?? {}).map(([key,value]) => properties?.[key]?.['x-enum-labels']?.[value] ?? value).join(' · ');
  return <div className="subscription-source-result small"><div className="gateway-subscription"><span>{connection?.label ?? '连接已删除'} · {op?.title ?? source.operation}{options ? ` · ${options}` : ''}</span><span className="muted">{source.error === 'RISK_CONTROL_DETECTED' ? '需要安全验证' : syncState[source.state] ?? source.state}</span></div>{source.error && <SubscriptionSyncError code={source.error} connectionId={connection?.id} />}</div>;
}
function SubscriptionDialog({
  subscription: s,
  mode,
  onClose,
}: {
  subscription: Subscription;
  mode: 'edit' | 'feeds' | 'delete';
  onClose: () => void;
}) {
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const detail = useQuery({
    queryKey: ['subscription-detail', s.id],
    queryFn: () => subscriptionsApi.read(s.id),
  });
  return (
    <PageDialog
      footer={mode === 'edit' ? <div className="card-actions" ref={setFooter} /> : undefined}
      title={`${mode === 'feeds' ? 'Feed 链接' : mode === 'edit' ? '编辑订阅' : '删除订阅'} · ${s.label}`}
      onClose={onClose}
    >
      {detail.error && <p role="alert">{detail.error.message}</p>}
      {detail.isPending && <p className="muted">加载中…</p>}
      {detail.data && (
        <SubscriptionForm
          subscription={s}
          detail={detail.data}
          footer={footer}
          mode={mode}
          onClose={onClose}
        />
      )}
    </PageDialog>
  );
}
function SubscriptionForm({
  subscription: s,
  detail,
  footer,
  mode,
  onClose,
}: {
  subscription: Subscription;
  detail: SubscriptionDetail;
  footer: HTMLDivElement | null;
  mode: 'edit' | 'feeds' | 'delete';
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const formId = useId();
  const [label, setLabel] = useState(detail.data.label ?? '');
  const [contains, setContains] = useState(
    detail.data.subscription.contains ?? '',
  );
  const [author, setAuthor] = useState(detail.data.subscription.author ?? '');
  const [interval, setInterval] = useState(
    String((s.synchronization?.interval_ms ?? 300000) / 1000),
  );
  const { catalog } = useSubscriptionCatalog();
  const [sources, setSources] = useState<SourceSelection[] | null>(null);
  const editableSources = sources ?? (detail.data.sources ?? []).map(source => {
    const definition = catalog.data?.connectors.find(d => d.id === source.connector_id);
    const schema = operationInputSchema(definition, source.operation);
    return { ...source, values: schema ? initialFields(inputFields(schema), source.config) : {} };
  });
  const minSeconds = minIntervalSecondsForSources(editableSources, catalog.data?.connectors ?? []);
  const [tokenLabel, setTokenLabel] = useState('我的阅读器');
  const [issued, setIssued] = useState<{ id: string; token: string } | null>(
    null,
  );
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['subscriptions'] });
    void qc.invalidateQueries({ queryKey: ['subscription-detail', s.id] });
  };
  const save = useMutation({
    mutationFn: () =>
      subscriptionsApi.command({
        action: 'update_subscription',
        resource_id: s.id,
        patch: {
          label,
          contains,
          author,
          interval_ms: Number(interval) * 1000,
          ...(sources ? { sources: serializeSources(sources, catalog.data?.connectors ?? []) } : {}),
        },
      }),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      subscriptionsApi.command({
        action: 'delete_subscription',
        resource_id: s.id,
      }),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const credential = useMutation({
    mutationFn: () =>
      subscriptionsApi.command<{ id: string; token: string }>({
        action: 'feed_token',
        resource_id: s.id,
        label: tokenLabel,
      }),
    onSuccess: (value) => {
      setIssued(value);
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      subscriptionsApi.command({ action: 'revoke_feed', token_id: id }),
    onSuccess: (_r, id) => {
      if (issued?.id === id) setIssued(null);
      refresh();
    },
  });
  const access = useMutation({
    mutationFn: () =>
      subscriptionsApi.command({
        action: 'update_subscription',
        resource_id: s.id,
        patch: { feed_enabled: !s.feed_enabled },
      }),
    onSuccess: refresh,
  });
  const delegation = useMutation({
    mutationFn: () =>
      subscriptionsApi.delegation(s.id, !s.synchronization?.delegated),
    onSuccess: refresh,
  });
  const errors = [
    save.error,
    remove.error,
    credential.error,
    revoke.error,
    access.error,
    delegation.error,
  ].filter(Boolean);
  return (
    <>
      {mode === 'edit' && (
        <form
          id={formId}
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <label htmlFor={`${formId}-label`}>
            名称
            <input
              id={`${formId}-label`}
              name="label"
              required
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <div className="subscription-form-row">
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
              <input
                id={`${formId}-author`}
                name="author"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
              />
            </label>
          </div>
          <SyncIntervalField
            inputId={`${formId}-interval`}
            value={interval}
            onChange={setInterval}
            minSeconds={minSeconds}
            disabled={save.isPending}
          />
          <SubscriptionSourcesEditor sources={editableSources} onChange={setSources} />
          <button type="button" disabled={delegation.isPending} onClick={() => delegation.mutate()}>
            {s.synchronization?.delegated ? '停止持续同步授权' : '重新授权同步'}
          </button>
          {footer && createPortal(<>
            <button type="button" onClick={onClose}>取消</button>
            <button className="primary" type="submit" form={formId} disabled={save.isPending}>保存</button>
          </>, footer)}
        </form>
      )}
      {mode === 'delete' && (
        <>
          <p>删除后，所有 Feed 链接和客户端对此订阅的授权均失效。</p>
          <div className="card-actions">
            <button onClick={onClose}>取消</button>
            <button
              className="danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              删除订阅
            </button>
          </div>
        </>
      )}
      {mode === 'feeds' && (
        <div className="form">
          <div className="card-row">
            <span>{s.feed_enabled ? '对外访问已开启' : '对外访问已关闭'}</span>
            <button disabled={access.isPending} onClick={() => access.mutate()}>
              {s.feed_enabled ? '关闭对外访问' : '开启对外访问'}
            </button>
          </div>
          <form
            className="subscription-form-row"
            onSubmit={(e) => {
              e.preventDefault();
              credential.mutate();
            }}
          >
            <label htmlFor={`${formId}-token-label`}>
              链接名称
              <input
                id={`${formId}-token-label`}
                name="token_label"
                required
                maxLength={100}
                value={tokenLabel}
                onChange={(e) => setTokenLabel(e.target.value)}
              />
            </label>
            <button disabled={credential.isPending}>生成链接</button>
          </form>
          {issued && (
            <div className="form">
              <p className="muted small">
                完整链接仅显示一次，请复制到阅读器中。
              </p>
              {['rss', 'atom'].map((format) => (
                <label key={format} htmlFor={`${formId}-feed-${format}`}>
                  {format.toUpperCase()}
                  <input
                    id={`${formId}-feed-${format}`}
                    name={`feed_${format}`}
                    readOnly
                    value={`${location.origin}/feeds/${issued.token}/${format}`}
                    onFocus={(e) => e.target.select()}
                  />
                </label>
              ))}
            </div>
          )}
          <div className="feed-credentials">
            {detail.feed_credentials?.filter(t => !t.revoked).map((t) => (
              <div key={t.id} className="gateway-subscription">
                <div>
                  <strong>{t.label ?? 'Feed'}</strong>
                  <div className="feed-token-hint mono">
                    标识 {t.token_hint ? t.token_hint.replace('…', ' ······ ') : `${t.id.slice(0, 4)} ······ ${t.id.slice(-4)}`}
                  </div>
                </div>
                <button
                  className="danger"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(t.id)}
                >
                  撤销
                </button>
              </div>
            ))}
            {!!detail.feed_credentials?.some(t => t.revoked) && (
              <details className="revoked-feed-credentials">
                <summary>已撤销（{detail.feed_credentials.filter(t => t.revoked).length}）</summary>
                {detail.feed_credentials.filter(t => t.revoked).map(t => (
                  <div key={t.id} className="gateway-subscription">
                    <div>
                      <span className="muted">{t.label ?? 'Feed'}</span>
                      <div className="feed-token-hint mono">
                        标识 {t.token_hint ? t.token_hint.replace('…', ' ······ ') : `${t.id.slice(0, 4)} ······ ${t.id.slice(-4)}`}
                      </div>
                    </div>
                  </div>
                ))}
              </details>
            )}
          </div>
        </div>
      )}
      {errors.map((e, i) => (
        <p key={i} role="alert" className="error-text">
          {(e as Error).message}
        </p>
      ))}
    </>
  );
}

export function SubscriptionGrants({ client }: { client: string }) {
  const list = useQuery({
    queryKey: ['subscriptions'],
    queryFn: subscriptionsApi.list,
  });
  const grants = useQuery({
    queryKey: ['subscription-grants'],
    queryFn: subscriptionsApi.grants,
  });
  return (
    <section className="client-grants">
      <h2>订阅权限</h2>
      {(list.error || grants.error) && (
        <p role="alert">{(list.error ?? grants.error)?.message}</p>
      )}
      {list.data?.subscriptions.length === 0 && (
        <p className="muted">暂无订阅。可先在订阅页面创建。</p>
      )}
      <div className="client-grant-list">
        {list.data?.subscriptions.map((s) => (
          <SubscriptionGrantCard
            key={s.id}
            client={client}
            subscription={s}
            rights={
              grants.data?.grants
                .filter(
                  (g) => g.client_id === client && g.subscription_id === s.id,
                )
                .map((g) => g.right) ?? []
            }
          />
        ))}
      </div>
    </section>
  );
}
function SubscriptionGrantCard({
  client,
  subscription: s,
  rights,
}: {
  client: string;
  subscription: Subscription;
  rights: string[];
}) {
  const qc = useQueryClient();
  const formId = useId();
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const labels: Record<string, string> = {
    read: '读取内容',
    manage: '管理订阅',
    feed: '管理 Feed 链接',
  };
  const save = useMutation({
    mutationFn: () => subscriptionsApi.grant(client, s.id, picked),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['subscription-grants'] });
      setEditing(false);
      setNotice('权限已保存');
    },
  });
  return (
    <article className="card">
      <div className="card-row">
        <strong>{s.label}</strong>
        <button
          onClick={() => {
            setPicked(rights);
            setEditing(!editing);
            setNotice('');
          }}
        >
          编辑权限
        </button>
      </div>
      <p className="muted small">
        {rights.length ? rights.map((r) => labels[r]).join(' · ') : '未授权'}
      </p>
      {notice && <p role="status">{notice}</p>}
      {editing && (
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="subscription-rights">
            {Object.entries(labels).map(([right, label]) => (
              <label key={right} htmlFor={`${formId}-right-${right}`}>
                <input
                  id={`${formId}-right-${right}`}
                  name={`right_${right}`}
                  type="checkbox"
                  checked={picked.includes(right)}
                  onChange={(e) =>
                    setPicked((p) =>
                      e.target.checked
                        ? [...p, right]
                        : p.filter((r) => r !== right),
                    )
                  }
                />
                {label}
              </label>
            ))}
          </div>
          <div className="card-actions">
            <button type="button" onClick={() => setEditing(false)}>
              取消
            </button>
            <button className="primary" disabled={save.isPending}>
              保存权限
            </button>
          </div>
        </form>
      )}
      {save.error && <p role="alert">{save.error.message}</p>}
    </article>
  );
}
