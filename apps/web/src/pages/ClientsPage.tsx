import { SubscriptionGrants } from './SubscriptionsPage'
import { McpToolsPanel } from './McpToolsPage'
import { subscriptionsApi } from '../lib/subscriptions-api'
import { domainsApi } from '../lib/domains-api'
import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useRouterState } from '@tanstack/react-router'
import { api, type Capability, type Client, type Connection, type Grant } from '../lib/api'
import { describeAuthError } from '../lib/http'
import { StatusBadge } from '../components/StatusBadge'
import { QueryFailure } from '../components/RequestFeedback'
import { HelpTip } from '../components/HelpTip'
import { ClientUsageGuide } from '../components/ClientUsageGuide'
import { PageDialog } from '../components/PageDialog'
import { Icon } from '../components/Icon'
import { analyzeGrantFields, normalizeVisibility, type GrantFieldAnalysis, type GrantFieldGroup, type GrantFieldKey } from '../lib/grant-fields'
import { routeHref, type ClientsTab } from '../lib/routing'
import './clients.css'

export function ClientsPage({
  initialTab = 'clients',
  onTabChange,
}: {
  initialTab?: ClientsTab
  onTabChange?: (tab: ClientsTab) => void
} = {}) {
  const pageId = useId()
  const [activeTab, setActiveTab] = useState<ClientsTab>(initialTab)
  useEffect(() => { setActiveTab(initialTab) }, [initialTab])
  const search = useRouterState({ select: state => state.location.searchStr })
  const contextConnectionId = new URLSearchParams(search).get('connection_id') ?? ''
  const qc = useQueryClient()
  const clients = useQuery({ queryKey: ['clients'], queryFn: api.listClients })
  const grants = useQuery({ queryKey: ['grants'], queryFn: api.listGrants })
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.listConnections })
  const [adding, setAdding] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const [issued, setIssued] = useState<{ id: string; label: string; token: string } | null>(null)
  const [guideClientId, setGuideClientId] = useState('')
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState('')
  const addButton = useRef<HTMLButtonElement>(null)
  const guideButton = useRef<HTMLButtonElement>(null)
  const guideReturnFocus = useRef<HTMLElement | null>(null)
  const workspace = useRef<HTMLElement>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const create = useMutation({
    onMutate: () => qc.cancelQueries({ queryKey: ['clients'] }),
    mutationFn: async (input: { label: string; expires_at?: string | null }) => {
      const result = await api.createClient(input)
      // Only this component keeps the one-time token. Mutation/query caches
      // receive an explicit public object, never the token or its hash.
      if (mounted.current) {
        setIssued({ id: result.id, label: result.label, token: result.token })
        setCopied(false)
        setCopyError('')
      }
      const publicClient: Client = {
        id: result.id, label: result.label, revoked: result.revoked, created_at: result.created_at, expires_at: result.expires_at ?? null,
      }
      return publicClient
    },
    onSuccess: async (client) => {
      await qc.cancelQueries({ queryKey: ['clients'] })
      if (!mounted.current) return
      qc.setQueryData<{ clients: Client[] }>(['clients'], current => ({ clients: [...(current?.clients ?? []).filter(item => item.id !== client.id), client] }))
      setAdding(false)
      setSelectedId(client.id)
      guideReturnFocus.current = addButton.current
      setGuideClientId(client.id)
      await qc.invalidateQueries({ queryKey: ['clients'] })
    },
  })
  const [revoking,setRevoking]=useState('')
  const [stopSubscriptions,setStopSubscriptions]=useState(false)
  const ownedSubscriptions=useQuery({queryKey:['subscriptions'],queryFn:subscriptionsApi.list})
  const [permissionTab,setPermissionTab]=useState<'connections'|'subscriptions'>('connections')
  const revoke = useMutation({
    onMutate: () => qc.cancelQueries({ queryKey: ['clients'] }),
    mutationFn: async (id:string) => {
      return api.revokeClient(id,stopSubscriptions)
    },
    onSuccess: async (_result, id) => {
      await qc.cancelQueries({ queryKey: ['clients'] })
      if (!mounted.current) return
      qc.setQueryData<{ clients: Client[] }>(['clients'], current => ({ clients: (current?.clients ?? []).map(client => client.id === id ? { ...client, revoked: true } : client) }))
      setRevoking('')
      void qc.invalidateQueries({queryKey:['subscriptions']})
      setSelectedId(current => current === id ? '' : current)
      setIssued((current) => current?.id === id ? null : current)
      setGuideClientId((current) => current === id ? '' : current)
      await qc.invalidateQueries({ queryKey: ['clients'] })
    },
  })

  const loadError = clients.error ?? grants.error ?? connections.error
  const clientList = clients.data?.clients ?? []
  const grantList = grants.data?.grants ?? []
  const connectionList = connections.data?.connections ?? []
  const contextConnection = connectionList.find(connection => connection.id === contextConnectionId)
  const activeClients = clientList.filter(client => !client.revoked)
  const revokedClients = clientList.filter(client => client.revoked)
  const selected = activeClients.find(client => client.id === selectedId) ?? activeClients[0]
  const guideClient = activeClients.find(client => client.id === guideClientId && client.id === selected?.id)

  function chooseClient(id: string) {
    setSelectedId(id)
    setIssued(current => current?.id === id ? current : null)
    setGuideClientId(current => current === id ? current : '')
  }

  function closeGuide() {
    setGuideClientId('')
    setIssued(null)
    setCopied(false)
    setCopyError('')
  }

  function switchTab(next: ClientsTab) {
    setActiveTab(next)
    onTabChange?.(next)
  }

  const clientsLoading = clients.isPending || grants.isPending || connections.isPending
  const clientsFailed = !clients.data || !grants.data || !connections.data

  return (
    <section className="clients-page">
      <div className="section-head">
        <div>
          <div className="help-heading"><h1>客户端</h1><HelpTip label="客户端授权说明">为接入 MCP、CLI 或 HTTP API 的客户端签发独立令牌并分配连接能力，也可在「快捷工具」中将高频查询固定为一级 MCP 工具。签发令牌不会自动授予连接权限。</HelpTip></div>
          {activeTab === 'clients' && contextConnection && <p className="muted small">当前连接：<Link to={routeHref({ name: 'connection', id: contextConnection.id })}>{contextConnection.label}</Link></p>}
        </div>
        {activeTab === 'clients' && !clientsLoading && !clientsFailed && (
          <button type="button" ref={addButton} className="primary" aria-haspopup="dialog" disabled={create.isPending} onClick={() => { setIssued(null); setAdding(true); create.reset() }}>
            <Icon name="add" />添加客户端
          </button>
        )}
      </div>

      <div className="clients-subtabs" role="tablist" aria-label="客户端功能切换">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'clients'}
          aria-pressed={activeTab === 'clients'}
          onClick={() => switchTab('clients')}
        >
          <Icon name="clients" size={16} />客户端列表
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'mcp-tools'}
          aria-pressed={activeTab === 'mcp-tools'}
          onClick={() => switchTab('mcp-tools')}
        >
          <Icon name="mcp-tools" size={16} />快捷工具
        </button>
      </div>

      {activeTab === 'mcp-tools' ? <McpToolsPanel embedded /> : clientsLoading ? <p className="muted">正在读取客户端与授权…</p> : clientsFailed ? (
        <QueryFailure title="客户端加载失败" error={loadError} retry={() => { void clients.refetch(); void grants.refetch(); void connections.refetch() }} pending={clients.isFetching || grants.isFetching || connections.isFetching} />
      ) : <>
      {contextConnectionId && !contextConnection && <p className="error-text" role="alert">链接中的连接已不存在，请在管理授权时重新选择连接。</p>}
      {loadError && <div className="inline-notice" role="alert"><p>刷新失败，显示上次的授权设置。</p><button onClick={() => { void clients.refetch(); void grants.refetch(); void connections.refetch() }}>重试</button></div>}

      {adding && <PageDialog title="添加客户端" onClose={() => setAdding(false)} dismissible={!create.isPending} returnFocusRef={addButton} footer={<button disabled={create.isPending} onClick={() => setAdding(false)}>取消</button>}><CreateClientForm pending={create.isPending} error={create.error} onCreate={(input) => { setIssued(null); create.mutate(input) }} /></PageDialog>}
      {revoke.isError && <p className="error-text" role="alert">撤销失败：{describeAuthError(revoke.error)}</p>}

      {!selected && (
        <div className="card">
          <p className="card-title">{clientList.length === 0 ? '还没有客户端' : '暂无可用客户端'}</p>
          <p className="muted">添加客户端后，为它分配查询权限。</p>
        </div>
      )}

      {selected && <>
        {activeClients.length > 1 && <div className="client-selector" role="group" aria-label="选择客户端">{activeClients.map(client => <button key={client.id} data-client-choice-id={client.id} aria-pressed={selected.id === client.id} onClick={() => chooseClient(client.id)}>{client.label}</button>)}</div>}
        <section ref={workspace} className="client-workspace" data-client-id={selected.id} aria-label={`${selected.label}的客户端设置`}>
          <div className="client-detail-heading">
            <div><h2>{selected.label}</h2><p className="muted small">{selected.expires_at ? `令牌有效至 ${new Date(selected.expires_at).toLocaleString()}` : '令牌不设到期时间'}</p></div>
            <div className="card-actions">
              <button ref={guideButton} aria-haspopup="dialog" onClick={() => { guideReturnFocus.current = guideButton.current; setGuideClientId(selected.id) }}><Icon name="book" />接入方法</button>
              <button className="danger" disabled={revoke.isPending} onClick={() => {setRevoking(selected.id);setStopSubscriptions(false)}}>{revoke.isPending && revoke.variables === selected.id ? '撤销中…' : '撤销客户端'}</button>
            </div>
          </div>
          <div className="card-actions" role="group" aria-label="权限类型"><button aria-pressed={permissionTab==='connections'} onClick={()=>setPermissionTab('connections')}>连接权限</button><button aria-pressed={permissionTab==='subscriptions'} onClick={()=>setPermissionTab('subscriptions')}>订阅权限</button></div>
          {permissionTab==='subscriptions' ? <SubscriptionGrants key={selected.id} client={selected.id}/> : <GrantEditor key={`${selected.id}:${contextConnectionId}`} client={selected} connections={connectionList} grants={grantList} initialConnectionId={contextConnection?.id ?? ''} />}
        </section>
      </>}

      {revoking && <PageDialog title="撤销客户端" onClose={()=>setRevoking('')}><p>该客户端的访问及其签发的 Feed 链接将失效。</p><div className="form">{ownedSubscriptions.data?.subscriptions.filter(s=>s.synchronization?.created_by===revoking).map(s=><p key={s.id}>{s.label} · {s.synchronization?.delegated?'持续同步中':'同步授权已停止'}</p>)}<label htmlFor={`${pageId}-stop-subscriptions`}><input id={`${pageId}-stop-subscriptions`} name="stop_subscription_sync" type="checkbox" checked={stopSubscriptions} onChange={e=>setStopSubscriptions(e.target.checked)}/>同时停止此客户端创建的订阅同步</label></div>{ownedSubscriptions.error && <p role="alert">订阅读取失败，请重试后撤销。</p>}<div className="card-actions"><button onClick={()=>setRevoking('')}>取消</button><button className="danger" disabled={revoke.isPending||ownedSubscriptions.isPending||!!ownedSubscriptions.error} onClick={()=>revoke.mutate(revoking)}>确认撤销</button></div>{revoke.error && <p role="alert">{revoke.error.message}</p>}</PageDialog>}
      {guideClient && <PageDialog title={`接入方法 · ${guideClient.label}`} onClose={closeGuide} returnFocusRef={guideReturnFocus} footer={<button className="primary" onClick={() => { closeGuide(); requestAnimationFrame(() => workspace.current?.querySelector<HTMLElement>('.client-grants h2')?.focus()) }}>配置权限</button>}>
          {issued?.id === guideClient.id && <div className="client-issued-token" role="status">
            <p className="card-title">令牌已签发</p>
            <p className="muted small">令牌仅显示一次，请在关闭前保存。</p>
            <code className="secret">{issued.token}</code>
            <div className="card-actions">
              <button onClick={() => {
                setCopyError('')
                if (!navigator.clipboard) { setCopyError('当前浏览器无法自动复制，请选中上方令牌后复制。'); return }
                void navigator.clipboard.writeText(issued.token).then(() => setCopied(true)).catch(() => setCopyError('复制失败，请选中上方令牌后复制。'))
              }}><Icon name={copied ? 'check' : 'copy'} />{copied ? '已复制' : '复制令牌'}</button>
              <button onClick={() => setIssued(null)}>已保存，隐藏令牌</button>
            </div>
            {copyError && <p className="error-text">{copyError}</p>}
          </div>}
          <ClientUsageGuide key={guideClient.id} showHeading={false} />
      </PageDialog>}

      {revokedClients.length > 0 && <details className="client-history" data-client-history>
        <summary>已撤销（{revokedClients.length}）</summary>
        <ul>{revokedClients.map(client => <li key={client.id} data-client-revoked-id={client.id}><strong>{client.label}</strong></li>)}</ul>
      </details>}
      </>}
    </section>
  )
}

function CreateClientForm({ pending, error, onCreate }: {
  pending: boolean
  error: unknown
  onCreate: (input: { label: string; expires_at?: string | null }) => void
}) {
  const formId = useId()
  const [label, setLabel] = useState('')
  const [expiry, setExpiry] = useState('30')
  return (
    <form className="form client-create-form" onSubmit={(event) => { event.preventDefault(); if (label.trim()) onCreate({ label: label.trim(), expires_at: expiry ? new Date(Date.now() + Number(expiry) * 86_400_000).toISOString() : null }) }}>
      <div className="client-create-options">
      <label htmlFor={`${formId}-label`}>客户端名称<input id={`${formId}-label`} name="label" required maxLength={100} value={label} onChange={(event) => setLabel(event.target.value)} placeholder="例如：个人助手、数据看板" disabled={pending} /></label>
      <label htmlFor={`${formId}-expiry`}>令牌有效期<select id={`${formId}-expiry`} name="expiry" value={expiry} onChange={(e) => setExpiry(e.target.value)} disabled={pending}><option value="7">7 天</option><option value="30">30 天</option><option value="90">90 天</option><option value="">长期有效，直到撤销</option></select></label>
      </div>
      {Boolean(error) && <p className="error-text" role="alert">签发失败：{describeAuthError(error)}</p>}
      <div className="card-actions"><button type="submit" className="primary" disabled={pending || !label.trim()}><Icon name="key" />{pending ? '签发中…' : '签发令牌'}</button><HelpTip label="令牌权限说明">签发令牌不会自动授予权限。可访问的连接、能力和数据范围需单独授权；密钥、令牌和 Cookie 始终隐藏。</HelpTip></div>
    </form>
  )
}

function GrantEditor({ client, connections, grants, initialConnectionId }: { client: Client; connections: Connection[]; grants: Grant[]; initialConnectionId: string }) {
  const clientGrants = grants.filter(grant => grant.client_id === client.id)
  const count = client.revoked ? 0 : clientGrants.filter(grant => grant.capabilities.length > 0 && connections.some(connection => connection.id === grant.connection_id)).length
  const missing = clientGrants.filter(grant => grant.capabilities.length > 0 && !connections.some(connection => connection.id === grant.connection_id))
  return (
    <section className="client-grants" aria-label={`${client.label}的权限总览`}>
      <div className="card-row"><div className="help-heading"><h2 tabIndex={-1}>连接权限</h2><HelpTip label="分配查询权限说明">每个连接分别授权。能力决定可以调用什么，返回字段决定查询结果中能看到什么；有副作用的能力需明确授权。</HelpTip></div><span className="muted small">已授权 {count} 个连接</span></div>
      {client.revoked && <p className="muted small">客户端已撤销，以下授权均已失效。</p>}
      {connections.length === 0 && <div className="card"><p className="muted">请先在「连接」页添加一个连接。</p></div>}
      <div className="client-grant-list">{connections.map(connection => <ConnectionGrantCard key={connection.id} client={client} connection={connection} saved={clientGrants.find(grant => grant.connection_id === connection.id)} initiallyOpen={connection.id === initialConnectionId} />)}</div>
      {missing.map(grant => <div className="card client-grant-unavailable" key={grant.connection_id}><strong>连接已不存在</strong><p className="mono muted small">{grant.connection_id}</p><p className="muted small">{grant.capabilities.join('、')} · 无法调用</p></div>)}
    </section>
  )
}

function fieldGroups(analysis: GrantFieldAnalysis): GrantFieldGroup[] {
  if (analysis.complete) return analysis.groups
  return ([['pii', '个人信息'], ['financial', '财务数据'], ['content', '内容数据']] as const).map(([key, label]) => analysis.groups.find(group => group.key === key) ?? { key, label, fields: [], count: 0 })
}

function ConnectionGrantCard({ client, connection, saved, initiallyOpen }: { client: Client; connection: Connection; saved: Grant | undefined; initiallyOpen: boolean }) {
  const [editing, setEditing] = useState(initiallyOpen && !client.revoked)
  const [notice, setNotice] = useState('')
  const capabilities = useQuery({ queryKey: ['capabilities', connection.connector_id, connection.id, connection.config], queryFn: () => api.listCapabilities(connection.connector_id, connection.id), staleTime: 30_000, refetchOnWindowFocus: false })
  const runtimeCatalog = useQuery({ queryKey: ['domain-connectors'], queryFn: domainsApi.connectors })
  const runtime = runtimeCatalog.data?.connectors.find(c => c.id === connection.connector_id)
  const definitions = capabilities.data?.capabilities ?? []
  const granted = definitions.filter(cap => (saved?.capabilities.includes(cap.id) || (saved?.capabilities.includes('*') && cap.kind === 'query' && cap.effect === 'read')))
  const proposals = saved?.capabilities.filter(id => id.startsWith('propose:')) ?? []
  const names = definitions.length ? [...granted.map(cap => cap.title), ...proposals.map(id => `提案：${definitions.find(cap => `propose:${cap.id}` === id)?.title ?? id.slice(8)}`), ...(saved?.capabilities.filter(id => id !== '*' && !id.startsWith('propose:') && !definitions.some(cap => cap.id === id)) ?? []).map(id => runtime?.permissions.find(p => p.id === id)?.title ?? id)] : saved?.capabilities.map(id => id === '*' ? '全部查询' : id) ?? []
  const hasGrant = Boolean(saved?.capabilities.length)
  const policy = normalizeVisibility(saved?.visibility)
  const groups = fieldGroups(analyzeGrantFields(granted))
  const visible = groups.filter(group => policy[group.key]).map(group => group.label)
  const hidden = groups.filter(group => !policy[group.key]).map(group => group.label)
  useEffect(() => { if (client.revoked) setEditing(false) }, [client.revoked])
  return <article className={`card client-grant-card${editing ? ' client-grant-card-editing' : ''}`} data-grant-connection-id={connection.id} aria-label={`${connection.label}的授权`}>
    <div className="client-grant-heading"><div><h3>{connection.label}</h3><p className="muted small">{connection.connector_id}{connection.paused ? ' · 连接已暂停' : ''}</p></div><div className="card-actions"><span className={`status ${client.revoked || !hasGrant ? 'status-muted' : 'status-ok'}`}>{client.revoked ? '已失效' : hasGrant ? '已授权' : '未授权'}</span>{!editing && <button disabled={client.revoked || !capabilities.data} aria-expanded={false} onClick={() => { setNotice(''); setEditing(true) }}><Icon name={hasGrant ? 'edit' : 'add'} />{hasGrant ? '编辑授权' : '添加授权'}</button>}</div></div>
    {!editing && <>
      {hasGrant ? <div className="client-grant-summary"><div className="client-grant-capabilities" aria-label="已授权能力">{saved?.capabilities.includes('*') && definitions.length > 0 && <span className="client-grant-tag">全部查询</span>}{names.map((name, index) => <span className="client-grant-tag" key={index}>{name}</span>)}</div>{granted.length > 0 && groups.length > 0 && <p className="muted small">字段设置：{visible.map(label => `${label}开启`).join('、')}{visible.length > 0 && hidden.length > 0 ? ' · ' : ''}{hidden.map(label => `${label}关闭`).join('、')}</p>}</div> : <p className="muted small">未开放任何能力</p>}
      {notice && <p className="status-ok-text small" role="status">{notice}</p>}
    </>}
    {capabilities.isPending && <p className="muted small" role="status">正在读取能力说明…</p>}
    {capabilities.isError && <QueryFailure title="能力说明加载失败" error={capabilities.error} retry={() => { void capabilities.refetch() }} pending={capabilities.isFetching} />}
    {editing && runtimeCatalog.isPending && <p className="muted small" role="status">正在读取权限说明…</p>}
    {editing && runtimeCatalog.isError && <QueryFailure title="权限说明加载失败" error={runtimeCatalog.error} retry={() => { void runtimeCatalog.refetch() }} pending={runtimeCatalog.isFetching} />}
    {editing && capabilities.data && runtimeCatalog.data && <ConnectionGrantForm key={JSON.stringify(saved ?? null)} permissions={runtime?.permissions ?? []} client={client} connection={connection} saved={saved} capabilities={definitions} onCancel={() => setEditing(false)} onSaved={grant => { setEditing(false); setNotice(grant.capabilities.length ? '权限已保存' : '此连接的权限已全部撤销。') }} />}

  </article>
}

function ConnectionGrantForm({ client, connection, saved, capabilities, permissions, onCancel, onSaved }: { client: Client; connection: Connection; saved: Grant | undefined; capabilities: Capability[]; permissions: Array<{ id: string; title: string; description?: string }>; onCancel: () => void; onSaved: (grant: Grant) => void }) {
  const qc = useQueryClient()
  const formId = useId()
  const queryCapabilities = capabilities.filter(cap => cap.kind === 'query' && cap.effect === 'read')
  const directActions = capabilities.filter(cap => cap.kind === 'action' && cap.execution?.mode === 'durable')
  const proposalCapabilities = capabilities.filter(cap => cap.kind === 'action' && cap.execution?.mode !== 'durable')
  const callable = [...queryCapabilities, ...directActions]
  const current = callable.filter(cap => saved?.capabilities.includes(cap.id) || (cap.kind === 'query' && saved?.capabilities.includes('*'))).map(cap => cap.id)
  const [selected, setSelected] = useState(current)
  const initialPermissions = permissions.filter(p => saved?.capabilities.includes(p.id)).map(p => p.id)
  const [permissionIds, setPermissionIds] = useState(initialPermissions)
  const initialProposals = saved?.capabilities.filter(id => capabilities.some(cap => cap.kind === 'action' && `propose:${cap.id}` === id)) ?? []
  const [proposalIds, setProposalIds] = useState(initialProposals)
  const proposalOptions = capabilities.filter(cap => proposalCapabilities.includes(cap) || initialProposals.includes(`propose:${cap.id}`))
  const unknown = saved?.capabilities.filter(id => id !== '*' && !callable.some(cap => cap.id === id) && !permissions.some(p => p.id === id) && !initialProposals.includes(id)) ?? []
  const [retainedUnknown, setRetainedUnknown] = useState(unknown)
  const [policy, setPolicy] = useState(() => normalizeVisibility(saved?.visibility))
  const selectedCapabilities = callable.filter(cap => selected.includes(cap.id))
  const analysis = analyzeGrantFields(selectedCapabilities)
  const groups = fieldGroups(analysis)
  const initialPolicy = normalizeVisibility(saved?.visibility)
  const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id))
  const dirty = !sameIds(selected, current) || !sameIds(permissionIds, initialPermissions) || !sameIds(proposalIds, initialProposals) || !sameIds(retainedUnknown, unknown) || (Object.keys(policy) as GrantFieldKey[]).some(key => policy[key] !== initialPolicy[key])
  const save = useMutation({
    onMutate: () => qc.cancelQueries({ queryKey: ['grants'] }),
    mutationFn: (ids: string[]) => api.setGrant({ client_id: client.id, connection_id: connection.id, capabilities: ids, visibility: { ...policy } }),
    onSuccess: grant => {
      qc.setQueryData<{ grants: Grant[] }>(['grants'], current => ({ grants: [...(current?.grants ?? []).filter(item => item.client_id !== grant.client_id || item.connection_id !== grant.connection_id), grant] }))
      void qc.invalidateQueries({ queryKey: ['grants'] })
      onSaved(grant)
    },
  })
  function submit() {
    if (save.isPending || retainedUnknown.length || !dirty) return
    const keepWildcard = saved?.capabilities.includes('*') && queryCapabilities.every(cap => selected.includes(cap.id))
    const ids = keepWildcard ? ['*', ...selected.filter(id => !queryCapabilities.some(cap => cap.id === id))] : selected
    save.mutate([...ids, ...proposalIds, ...permissionIds])
  }
  const capabilityOptions = (options: Capability[]) => options.map(cap => <div className={`client-capability-option${selected.includes(cap.id) ? ' is-selected' : ''}`} key={cap.id}><label htmlFor={`${formId}-cap-${cap.id}`}><input id={`${formId}-cap-${cap.id}`} name={`capability_${cap.id}`} type="checkbox" aria-label={cap.title} checked={selected.includes(cap.id)} onChange={event => setSelected(event.target.checked ? [...selected, cap.id] : selected.filter(id => id !== cap.id))} /><span>{cap.title}</span><StatusBadge status={(connection.capability_states[cap.id] ?? cap.support).status} /></label><HelpTip label={`${cap.title}说明`}>{cap.description}<p className="mono small">{cap.id}</p></HelpTip></div>)
  return (
    <form className="form tight client-grant-form" aria-label={`${connection.label}的授权`} onSubmit={event => { event.preventDefault(); submit() }}>
      <div className="client-grant-edit-layout">
        <div className="client-grant-query-area">
          <div className="card-row"><strong>连接能力</strong><span className="muted small">已选 {selected.length} 项{dirty ? ' · 未保存' : ''}</span></div>
          {queryCapabilities.length > 0 && <fieldset className="client-capability-options" disabled={save.isPending}><legend>允许查询</legend>
            <div className="client-grant-select-actions"><span className="muted small">查询</span><button className="text-button" type="button" onClick={() => setSelected([...new Set([...selected, ...queryCapabilities.map(cap => cap.id)])])}>全选查询</button><button className="text-button" type="button" onClick={() => setSelected(selected.filter(id => !queryCapabilities.some(cap => cap.id === id)))}>清空查询</button></div>
            {capabilityOptions(queryCapabilities)}
          </fieldset>}
          {directActions.length > 0 && <fieldset className="client-capability-options" disabled={save.isPending}><legend>允许远端操作</legend><div className="help-heading"><span className="muted small">远端操作</span><HelpTip label="远端操作授权说明">勾选后，客户端可调用这些能力，在外部平台产生实际操作。任务管理权限不会代替这些授权。</HelpTip></div>{capabilityOptions(directActions)}</fieldset>}
          {proposalOptions.length > 0 && <details className="client-proposal-options field-help" open={proposalIds.length > 0 || undefined}><summary>人工审核提案{proposalIds.length > 0 ? ` · ${proposalIds.length} 项` : ''}</summary><fieldset disabled={save.isPending} className="client-capability-options"><legend>允许提交提案</legend>{proposalOptions.map(cap => <label key={cap.id} htmlFor={`${formId}-prop-${cap.id}`} className="client-field-option"><input id={`${formId}-prop-${cap.id}`} name={`proposal_${cap.id}`} type="checkbox" checked={proposalIds.includes(`propose:${cap.id}`)} onChange={event => setProposalIds(event.target.checked ? [...proposalIds, `propose:${cap.id}`] : proposalIds.filter(id => id !== `propose:${cap.id}`))} /><span>提交「{cap.title}」提案</span></label>)}</fieldset><HelpTip label="人工审核提案说明">只允许提交具体内容供人工审阅，不授予执行外部写操作的权限。</HelpTip></details>}
          {unknown.length > 0 && <fieldset disabled={save.isPending}><legend>需要确认的授权</legend><p className="muted small">以下授权当前不可用，取消后才能保存其他修改。</p>{unknown.map(id => <label className="client-field-option" key={id} htmlFor={`${formId}-unk-${id}`}><input id={`${formId}-unk-${id}`} name={`unknown_${id}`} type="checkbox" aria-label={id} checked={retainedUnknown.includes(id)} onChange={event => setRetainedUnknown(event.target.checked ? [...retainedUnknown, id] : retainedUnknown.filter(value => value !== id))} /><span className="mono small">{id}</span></label>)}</fieldset>}
        </div>
        {(selectedCapabilities.length > 0 || permissions.length > 0) && <div className="client-grant-field-area">
          {selectedCapabilities.length > 0 && <fieldset className="client-field-options" disabled={save.isPending}><legend><span className="help-heading">返回字段<HelpTip label="返回字段说明">能力决定允许调用什么；这里限制查询结果及操作结果中可见的数据类型，分类来自所选能力的字段定义。密钥、令牌与 Cookie 始终隐藏；设置也作用于已有任务结果。</HelpTip></span></legend>
            {!analysis.complete && <p className="muted small">部分能力未提供完整字段说明。</p>}
            {groups.length === 0 ? <p className="muted small">所选能力没有可配置的字段分类。</p> : groups.map(group => <label className="client-field-option" key={group.key} htmlFor={`${formId}-vis-${group.key}`}><input id={`${formId}-vis-${group.key}`} name={`visibility_${group.key}`} type="checkbox" aria-label={group.label} checked={policy[group.key]} onChange={event => setPolicy({ ...policy, [group.key]: event.target.checked })} /><span><strong>{group.label}</strong>{group.fields.length > 0 && <span className="muted small client-field-examples">{group.fields.join('、')}</span>}</span></label>)}
          </fieldset>}
          {permissions.length > 0 && <fieldset className="client-field-options client-runtime-permissions" disabled={save.isPending}><legend><span className="help-heading">后台执行与数据访问<HelpTip label="后台执行与数据访问说明">这些权限作用于 OwnGate 保存的任务与数据，不是平台能力。按需单独授权；普通查询不需要勾选。已有订阅的访问权限在「订阅权限」中设置。</HelpTip></span></legend>
            {permissions.map(permission => <div className="client-runtime-permission" key={permission.id}><label className="client-field-option" htmlFor={`${formId}-perm-${permission.id}`}><input id={`${formId}-perm-${permission.id}`} name={`permission_${permission.id}`} type="checkbox" aria-label={permission.title} checked={permissionIds.includes(permission.id)} onChange={event => setPermissionIds(event.target.checked ? [...permissionIds, permission.id] : permissionIds.filter(id => id !== permission.id))} /><span>{permission.title}</span></label>{permission.description && <HelpTip label={`${permission.title}说明`}>{permission.description}</HelpTip>}</div>)}
          </fieldset>}
        </div>}
      </div>
      {save.isError && <p className="error-text" role="alert">保存失败：{describeAuthError(save.error)}</p>}
      <div className="card-actions client-grant-save">
        <button type="submit" className="primary" disabled={save.isPending || !dirty || retainedUnknown.length > 0}><Icon name="save" />{save.isPending ? '保存中…' : '保存授权'}</button>
        <button type="button" disabled={save.isPending} onClick={onCancel}>取消</button>
        {saved?.capabilities.length ? <button type="button" className="danger" disabled={save.isPending} onClick={() => save.mutate([])}>撤销此连接的全部权限</button> : null}
      </div>
    </form>
  )
}
