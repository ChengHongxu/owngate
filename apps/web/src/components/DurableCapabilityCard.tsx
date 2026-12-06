import { useId, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, type Capability } from '../lib/api';
import { domainsApi, type OperationView } from '../lib/domains-api';
import { initialCapabilityInput, parseCapabilityInput } from '../lib/capability-input';
import { CapabilityInput } from './CapabilityInput';
import { PageDialog } from './PageDialog';
import { HelpTip } from './HelpTip';
import { StatusBadge } from './StatusBadge';
import { Icon } from './Icon';
import { routeHref } from '../lib/routing';
import '../pages/connection-gateway.css';

// Execution widgets share the ordinary connection page and capability card layout.
export function DurableCapabilityCard({ connection, connector, capability, paused, state }: {
  connection: string; connector: string; capability: Capability; paused: boolean;
  state: { status: string; reason?: string };
}) {
  const clientSelectId = useId();
  const [open, setOpen] = useState(false);
  const [client, setClient] = useState('');
  const clients = useQuery({ queryKey: ['clients'], queryFn: api.listClients, enabled: open });
  const grants = useQuery({ queryKey: ['grants'], queryFn: api.listGrants, enabled: open });
  const available = clients.data?.clients.filter(c => !c.revoked &&
    (!c.expires_at || Date.parse(c.expires_at) > Date.now()) &&
    grants.data?.grants.some(g => g.client_id === c.id && g.connection_id === connection && g.capabilities.includes(capability.id))) ?? [];
  const selected = available.some(c => c.id === client) ? client : available[0]?.id ?? '';
  const canQuery = capability.kind === 'query' && capability.effect === 'read' && capability.execution?.domain === 'query';
  const subscribable = Boolean(capability.subscribable);
  const subscribeHref = routeHref({ name: 'subscriptions', create: true, connectionId: connection, capabilityId: capability.id });
  return <li className="card capability-card" data-capability-id={capability.id} aria-label={capability.title}>
    <div className="capability-card-heading">
      <div className="connection-inline-title capability-card-title">
        <h3 className="card-title">{capability.title}</h3>
        <HelpTip label={`${capability.title}说明`}>{capability.description}<p className="mono small">{capability.id}</p>{state.reason && <p>{state.reason}</p>}</HelpTip>
      </div>
      <div className="capability-card-badges">
        {subscribable && <span className="status status-accent capability-subscribable-badge"><Icon name="subscriptions" size={13} />可订阅</span>}
        <StatusBadge status={state.status} />
      </div>
    </div>
    <div className="capability-card-footer">
      <p className="small capability-query-summary muted">{paused ? '连接已暂停' : capability.description}</p>
      <div className="capability-card-actions">
        {subscribable && <Link className="button capability-subscribe-link" to={subscribeHref}><Icon name="subscriptions" size={14} />创建订阅</Link>}
        <button type="button" className="capability-open" onClick={() => setOpen(true)}>{canQuery ? '试一下' : '查看详情'}</button>
      </div>
    </div>
    {open && <PageDialog title={capability.title} onClose={() => setOpen(false)}>
      <div className="form">
        {canQuery ? <>
          <label htmlFor={clientSelectId}>调用身份<select id={clientSelectId} name="client_id" aria-label="调用身份" value={selected} onChange={e => setClient(e.target.value)}><option value="">选择已授权客户端</option>{available.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
          {(clients.error || grants.error) && <p className="error-text" role="alert">授权信息读取失败，请关闭后重试。</p>}
          {!selected && !clients.isPending && <Link to="/clients" search={{ connection_id: connection }}>配置客户端与权限</Link>}
          <QueryTrial key={selected} client={paused ? '' : selected} connection={connection} connector={connector} operation={capability.id} schema={capability.input} />
        </> : <>
          <p className="muted small">通过已授权客户端调用此连接能力。</p>
          <pre className="gateway-result">{`owngate cap show '${connection}' '${capability.id}'`}</pre>
          <details><summary>输入结构</summary><pre className="gateway-result">{JSON.stringify(capability.input, null, 2)}</pre></details>
        </>}
      </div>
    </PageDialog>}
  </li>;
}
function QueryTrial({
  client,
  connection,
  connector,
  operation,
  schema,
}: {
  client: string;
  connection: string;
  connector: string;
  operation: string;
  schema: Record<string, unknown>;
}) {
  const [input, setInput] = useState(() => initialCapabilityInput(schema));
  const submit = useMutation({
    mutationFn: () =>
      domainsApi.call<{ id: string }>(client, {
        action: 'invoke',
        connection_id: connection,
        connector_id: connector,
        operation,
        input: parseCapabilityInput(schema, input),
      }),
  });
  const result = useQuery({
    queryKey: ['gateway-trial', client, submit.data?.id],
    queryFn: () =>
      domainsApi.call<OperationView>(client, {
        action: 'status',
        operation_id: submit.data!.id,
      }),
    enabled: !!submit.data && !!client,
    refetchInterval: (query) =>
      ['pending', 'running', 'reconciling'].includes(
        query.state.data?.state ?? 'pending',
      )
        ? 700
        : false,
  });
  return (
    <>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              submit.mutate();
            }}
          >
            <CapabilityInput schema={schema} value={input} onChange={setInput} disabled={!client || submit.isPending} />
            <button className="primary" disabled={!client || submit.isPending}>
              查询
            </button>
          </form>
          {submit.error && (
            <p role="alert" className="error-text">
              {submit.error.message}
            </p>
          )}
          {result.error && (
            <p role="alert" className="error-text">
              {result.error.message}
            </p>
          )}
          {result.data && (
            <div aria-live="polite">
              <p>
                {result.data.state}
                {result.data.error ? ` · ${result.data.error}` : ''}
              </p>
              <pre className="gateway-result">
                {JSON.stringify(result.data.result, null, 2)}
              </pre>
              <details>
                <summary>执行过程</summary>
                <pre className="gateway-result">
                  {JSON.stringify(
                    {
                      attempts: result.data.attempts,
                      diagnostics: result.data.diagnostics,
                    },
                    null,
                    2,
                  )}
                </pre>
              </details>
            </div>
          )}
    </>
  );
}
