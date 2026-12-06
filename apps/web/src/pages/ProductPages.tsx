import { useId, useState, type MouseEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, authApi, type Client, type Connection, type Envelope } from '../lib/api'
import { pluginsApi } from '../lib/plugins-api'
import { subscriptionsApi } from '../lib/subscriptions-api'
import { resolvePlatformTitle } from '../lib/connection-status'
import { routeHref, type NavigationPage } from '../lib/routing'
import { productApi, type AuditEntry, type BatchProposal, type PolicyRule, type Proposal, type TaskView } from '../lib/product-api'
import { ApiError, describeAuthError } from '../lib/http'
import { StatusBadge } from '../components/StatusBadge'
import { ErrorNotice as Failure, QueryFailure } from '../components/RequestFeedback'
import { QueryResult } from '../components/QueryResult'
import { HelpTip } from '../components/HelpTip'
import { PageDialog } from '../components/PageDialog'
import { Icon } from '../components/Icon'
import './spatial-primary.css'

const AUDIT_ACTION_LABELS: Record<string, string> = {
  invoke: '能力调用',
  'connection.created': '创建连接',
  'connection.updated': '更新连接',
  'connection.deleted': '删除连接',
  'connection.paused': '暂停连接',
  'connection.resumed': '恢复连接',
  'connection.settings': '修改连接设置',
  'connection.verified': '验证连接',
  'client.created': '创建客户端',
  'client.revoked': '撤销客户端',
  'grant.updated': '更新授权',
  'subscription.created': '创建订阅',
  'subscription.updated': '更新订阅',
  'subscription.deleted': '删除订阅',
  'subscription.granted': '更新订阅权限',
  'plugin.installed': '安装插件',
  'plugin.removed': '移除插件',
  'proposal.approved': '批准操作',
  'proposal.rejected': '拒绝操作',
  'action.proposed': '提交操作提案',
  'action.approved': '批准操作',
  'action.rejected': '拒绝操作',
  'action.executed': '执行操作',
  'action.failed': '操作前置失败',
  'action.unknown_outcome': '操作结果待核对',
  'action.tier1_executed': '限额内自动执行写操作',
  'action.policy_denied': '规则直接拦截写操作',
  'batch_action.proposed': '提交批量操作计划',
  'batch_action.approved': '批准批量操作计划',
  'batch_action.rejected': '拒绝批量操作计划',
  'batch_action.completed': '批量操作全部完成',
  'batch_action.partial': '批量操作部分完成',
  'batch_action.policy_denied': '批量计划含禁止操作已整批拦截',
  'policy.rule_saved': '保存访问控制规则',
  'policy.rule_deleted': '删除访问控制规则',
  'dlp.redacted': '输出敏感信息自动脱敏',
  'dlp.rule_saved': '保存自定义脱敏规则',
  'dlp.rule_deleted': '删除自定义脱敏规则',
  'mcp.tools.discovered': '拉取上游工具清单',
  'mcp.tools.pinned': '锁定上游工具快照',
  'mcp.tool.drift_detected': '上游工具定义变更并自动冻结',
  'device.pairing_issued': '生成设备配对码',
  'device.paired': '完成设备配对登记',
  'device.revoked': '吊销设备并断开连接',
  'tunnel.online': '远程设备上线',
  'tunnel.offline': '远程设备离线',
  'actions.paused': '紧急停止操作',
  'actions.resumed': '恢复写操作',
}

export function taskActorLabel(actorKind?: string): string {
  if (actorKind === 'client') return '客户端'
  if (actorKind === 'system') return '系统'
  return '管理员'
}

export function formatAuditActor(
  clientId: string | null | undefined,
  clients?: readonly Pick<Client, 'id' | 'label'>[],
): string {
  if (!clientId) return '系统'
  const trimmed = clientId.trim()
  if (!trimmed) return '系统'
  if (trimmed === '@account' || trimmed.startsWith('@account')) return '管理员'
  return clients?.find((client) => client.id === trimmed)?.label ?? trimmed
}

export function formatAuditTarget(
  target: string | null | undefined,
  connections?: readonly Pick<Connection, 'id' | 'label' | 'connector_id' | 'connector_title'>[],
  clients?: readonly Pick<Client, 'id' | 'label'>[],
): string {
  if (!target) return '—'
  const trimmed = target.trim()
  if (!trimmed) return '—'
  if (trimmed === '@account' || trimmed.startsWith('@account')) return '管理员'
  const connection = connections?.find((item) => item.id === trimmed)
  if (connection) return connection.label
  const client = clients?.find((item) => item.id === trimmed)
  if (client) return client.label
  return trimmed
}

export function formatAuditAction(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action
}

export function sanitizeAuditValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value === '@account') return '管理员'
    return value.replaceAll('@account', '管理员')
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeAuditValue(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key === '@account' ? '管理员' : key,
        sanitizeAuditValue(item),
      ]),
    )
  }
  return value
}

export function availableAuditActions(
  entries?: readonly Pick<AuditEntry, 'action'>[],
): Array<{ value: string; label: string }> {
  const seen = new Map<string, string>()
  for (const [value, label] of Object.entries(AUDIT_ACTION_LABELS)) {
    seen.set(value, label)
  }
  for (const entry of entries ?? []) {
    if (entry.action && !seen.has(entry.action)) {
      seen.set(entry.action, entry.action)
    }
  }
  return [...seen.entries()].map(([value, label]) => ({ value, label }))
}

function timeText(value: string | number): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function follow(event: MouseEvent<HTMLAnchorElement>, go: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  go()
}

function EnvelopeView({ envelope }: { envelope: Envelope }) {
  return <QueryResult envelope={envelope} />
}

export function OverviewPage({
  onConnection,
  onTask,
  onNavigate,
}: {
  onConnection: (id: string) => void
  onTask?: (id: string) => void
  onNavigate: (page: NavigationPage) => void
}) {
  const query = useQuery({ queryKey: ['overview'], queryFn: productApi.overview, refetchInterval: 10_000 })
  const data = query.data
  const needPluginsFallback = data !== undefined && data.counts?.plugins === undefined
  const needClientsFallback = data !== undefined && data.counts?.clients === undefined
  const needSubscriptionsFallback = data !== undefined && data.counts?.subscriptions === undefined
  const pluginsFallback = useQuery({ queryKey: ['plugins'], queryFn: pluginsApi.list, enabled: needPluginsFallback })
  const clientsFallback = useQuery({ queryKey: ['clients'], queryFn: api.listClients, enabled: needClientsFallback })
  const subscriptionsFallback = useQuery({ queryKey: ['subscriptions'], queryFn: subscriptionsApi.list, enabled: needSubscriptionsFallback })
  const qc = useQueryClient()
  const pause = useMutation({ mutationFn: productApi.pauseActions, onSuccess: () => { void qc.invalidateQueries({ queryKey: ['overview'] }); void qc.invalidateQueries({ queryKey: ['actions-status'] }) } })
  const resume = useMutation({ mutationFn: productApi.resumeActions, onSuccess: () => { void qc.invalidateQueries({ queryKey: ['overview'] }); void qc.invalidateQueries({ queryKey: ['actions-status'] }) } })

  const connections = data?.connections ?? []
  const healthy = connections.filter(connection => connection.health.status === 'healthy').length
  const attention = connections.filter(connection => !['healthy', 'disabled', 'paused'].includes(connection.health.status))
  const ordered = [...connections].sort((a, b) => Number(attention.some(item => item.id === b.id)) - Number(attention.some(item => item.id === a.id)))

  const connectionCount = data?.counts?.connections ?? connections.length
  const pluginCount = data?.counts?.plugins ?? pluginsFallback.data?.plugins.length ?? 0
  const clientCount = data?.counts?.clients ?? clientsFallback.data?.clients.filter(client => !client.revoked && (!client.expires_at || Date.parse(client.expires_at) > Date.now())).length ?? 0
  const subscriptionCount = data?.counts?.subscriptions ?? subscriptionsFallback.data?.subscriptions.length ?? 0

  const metrics = [
    { label: '连接', value: connectionCount, destination: 'connections' as const, icon: 'connections' as const },
    { label: '已安装插件', value: pluginCount, destination: 'plugins' as const, icon: 'plugins' as const },
    { label: '活跃客户端', value: clientCount, destination: 'clients' as const, icon: 'clients' as const },
    { label: '订阅', value: subscriptionCount, destination: 'subscriptions' as const, icon: 'subscriptions' as const },
  ]

  return <section className="overview">
    <div className="page-heading">
      <h1>概览</h1>
      {data && connections.length > 0 && <a className="button primary" href="/connections" onClick={event => follow(event, () => onNavigate('connections'))}><Icon name="connections" />管理连接</a>}
    </div>
    {query.isPending && <div className="query-state" role="status"><p className="muted">正在读取概览…</p><div className="metric-grid" aria-hidden="true">{[0, 1, 2, 3].map(key => <div className="metric skeleton" key={key} />)}</div></div>}
    {!data && query.isError && <QueryFailure error={query.error} title="概览加载失败" retry={() => { void query.refetch() }} pending={query.isFetching} />}
    {data && <>
      <div className="overview-meta">
        <p className="muted small">更新于 <time dateTime={new Date(query.dataUpdatedAt || Date.now()).toISOString()}>{timeText(query.dataUpdatedAt || Date.now())}</time></p>
        {connections.length > 0 && <span className="muted small">{healthy} 个正常{attention.length > 0 ? ` · ${attention.length} 个需关注` : ''}</span>}
        {data.pending_proposals > 0 && <a className="section-link" href="/proposals" onClick={event => follow(event, () => onNavigate('proposals'))}>待审批操作：{data.pending_proposals}</a>}
      </div>
      {query.isError && <div className="inline-notice" role="alert"><p>刷新失败，显示上次数据。</p><button type="button" onClick={() => { void query.refetch() }} disabled={query.isFetching}>{query.isFetching ? '重试中…' : '重试'}</button><details className="field-help"><summary>技术详情</summary><p className="mono small">{describeAuthError(query.error)}</p></details></div>}
      <div className="metric-grid">
        {metrics.map(({ label, value, destination, icon }) => (
          <a className="metric metric-link" key={label} href={`/${destination}`} onClick={event => follow(event, () => onNavigate(destination))}>
            <span className="metric-label"><Icon name={icon} />{label}</span>
            <strong className="metric-value">{value}</strong>
          </a>
        ))}
      </div>
      {connections.length === 0 && (
        connectionCount === 0 && pluginCount === 0 ? (
          <div className="empty-state">
            <h2>尚未安装平台插件</h2>
            <p className="muted">OwnGate 本体不内置平台，请先前往插件市场安装或导入第一个平台插件，再创建连接。</p>
            <a className="button primary" href="/plugins" onClick={event => follow(event, () => onNavigate('plugins'))}><Icon name="plugins" />前往插件市场安装第一个平台插件</a>
          </div>
        ) : (
          <div className="empty-state">
            <h2>还没有连接</h2>
            <p className="muted">添加一个平台连接，开始接入你的个人数字资产。</p>
            <a className="button primary" href="/connections" onClick={event => follow(event, () => onNavigate('connections'))}><Icon name="add" />添加连接</a>
          </div>
        )
      )}
      <div className="overview-panels">
        {connections.length > 0 && <div className="panel overview-connections"><div className="panel-heading"><h2>连接状态</h2><a className="section-link" href="/connections" onClick={event => follow(event, () => onNavigate('connections'))}>查看全部</a></div>
          <ul className="item-list">{ordered.slice(0, 6).map(connection => {
            const platformTitle = connection.connector_title?.trim() || connection.connector_id
            return <li className="item-row" key={connection.id}>
              <a className="row-main" href={`/connections/${encodeURIComponent(connection.id)}`} onClick={event => follow(event, () => onConnection(connection.id))}>
                <strong>{connection.label}</strong>
                {platformTitle && <span className="row-meta muted small">{platformTitle}</span>}
              </a>
              <StatusBadge status={connection.health.status} />
            </li>
          })}</ul>
        </div>}
        <div className="panel"><div className="panel-heading"><h2>最近任务</h2><a className="section-link" href="/tasks" onClick={event => follow(event, () => onNavigate('tasks'))}>查看全部</a></div>
          {data.tasks.length === 0 ? <p className="muted empty-state">暂无任务</p> : <ul className="item-list">{data.tasks.map(task => {
            const connLabel = connections.find(item => item.id === task.connection_id)?.label ?? task.connection_id
            const taskHref = routeHref({ name: 'tasks', id: task.id })
            return <li className="item-row" key={task.id}>
              <div className="row-main">
                <a href={taskHref} onClick={event => { if (onTask) follow(event, () => onTask(task.id)) }}>{task.capability_id}</a>
                <p className="row-meta muted small">
                  <span className="overview-actor-tag">{taskActorLabel(task.actor_kind)}</span>
                  <span>{connLabel}</span>
                  <time dateTime={task.created_at}>{timeText(task.created_at)}</time>
                </p>
              </div>
              <StatusBadge status={task.status} />
            </li>
          })}</ul>}
        </div>
      </div>
    </>}
    <details className="overview-safety field-help"><summary>安全控制{data ? ` · 写操作${data.actions_enabled ? '已启用' : '已暂停'}` : ''}</summary><div className="card-actions"><span className="muted small">如发现异常执行，可一键暂停全部外部写操作；恢复须通过二次身份验证。</span><button type="button" className="danger" disabled={pause.isPending || resume.isPending} onClick={() => pause.mutate()}>停止全部外部操作</button><button type="button" disabled={pause.isPending || resume.isPending || data?.actions_enabled === true} onClick={() => resume.mutate()}>{resume.isPending ? '恢复中…' : '验证身份并启用写操作'}</button></div>{pause.isSuccess && <p role="status">外部写操作已暂停。</p>}{resume.isSuccess && <p role="status">外部写操作已恢复，仅执行经批准的提案。</p>}<Failure error={pause.error ?? resume.error} /></details>
  </section>
}

export function TasksPage({ selectedId, clientId, onScope, onSelect }: { selectedId?: string | undefined; clientId?: string; onScope: (id: string) => void; onSelect: (id: string | undefined) => void }) {
  const filterId = useId()
  const [page, setPage] = useState({ scope: clientId, before: '' })
  const before = page.scope === clientId ? page.before : ''
  const clients = useQuery({ queryKey: ['clients'], queryFn: api.listClients })
  const liveClients = clients.data?.clients.filter(client => !client.revoked && (!client.expires_at || Date.parse(client.expires_at) > Date.now())) ?? []
  const query = useQuery({ queryKey: ['tasks', clientId, before], queryFn: () => productApi.tasks(clientId, before), refetchInterval: 2000, enabled: !selectedId })
  if (selectedId) return <TaskDetail key={`${clientId ?? ''}:${selectedId}`} id={selectedId} clientId={clientId} onBack={() => onSelect(undefined)} />
  return <section className="product-tasks"><div className="page-heading"><div className="help-heading"><h1>运行任务</h1><HelpTip label="任务说明">离开页面后任务继续执行。取消运行中的查询只停止本地等待，远端可能继续处理。</HelpTip></div></div>
    <div className="panel filter-bar"><label htmlFor={filterId}>任务范围<select id={filterId} name="client_id" value={clientId ?? ''} onChange={event => { setPage({ scope: event.target.value || undefined, before: '' }); onScope(event.target.value) }}><option value="">后台任务</option>{liveClients.map(client => <option key={client.id} value={client.id}>{client.label}（{client.id}）</option>)}{clientId && !liveClients.some(client => client.id === clientId) && <option value={clientId}>{clientId}（不可用）</option>}</select></label><p className="muted small">选择客户端后，按该客户端当前权限查看和管理任务。</p></div>
    {clients.isError && <Failure error={clients.error} />}
    {query.isError && <QueryFailure title="任务加载失败" error={query.error} retry={() => { void query.refetch() }} pending={query.isFetching} />}
    {query.isPending && <p>正在读取任务…</p>}
    {query.data?.tasks.length === 0 && <div className="card">还没有任务。在连接详情中使用「作为任务查询」。</div>}
    <ul className="activity-list task-list">{!query.isError && query.data?.tasks.map((t) => <li className="activity-row" key={t.id}><div className="activity-main"><strong>{t.capability_id}</strong><p className="muted small">{timeText(t.created_at)} · 第 {t.attempts} 次执行</p></div><StatusBadge status={t.status} /><a className="button" href={routeHref({ name: 'tasks', id: t.id, ...(clientId ? { clientId } : {}) })} onClick={event => follow(event, () => onSelect(t.id))}>查看结果与过程</a></li>)}</ul>
    <div className="card-actions">{query.data?.next_cursor && !query.isError && <button onClick={() => setPage({ scope: clientId, before: query.data!.next_cursor! })}>更早的任务</button>}{before && <button onClick={() => setPage({ scope: clientId, before: '' })}>回到最新</button>}</div>
  </section>
}
function TaskDetail({ id, clientId, onBack }: { id: string; clientId: string | undefined; onBack: () => void }) {
  const qc = useQueryClient()
  const task = useQuery({ queryKey: ['task', id, clientId], queryFn: () => productApi.task(id, clientId), refetchInterval: (q) => ['pending', 'running'].includes(q.state.data?.status ?? '') ? 1000 : clientId ? 2000 : false })
  const [after, setAfter] = useState(0)
  const events = useQuery({ queryKey: ['task-events', id, clientId, after], queryFn: () => productApi.taskEvents(id, clientId, after), refetchInterval: 2000, enabled: task.isSuccess && !task.isError })
  const cancel = useMutation({ mutationFn: () => productApi.cancelTask(id, clientId), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['task', id, clientId] }); void qc.invalidateQueries({ queryKey: ['tasks'] }); void qc.invalidateQueries({ queryKey: ['task-events', id, clientId] }); void qc.invalidateQueries({ queryKey: ['overview'] }) } })
  const accessLost = events.error instanceof ApiError && [401, 403, 404].includes(events.error.status)
  const t: TaskView | undefined = task.isError || accessLost ? undefined : task.data
  return <section><a className="section-link" href={routeHref({ name: 'tasks', ...(clientId ? { clientId } : {}) })} onClick={event => follow(event, onBack)}><Icon name="back" size={14} />返回任务</a><div className="page-heading"><h1>任务详情</h1></div>
    {task.isPending && <p className="muted" role="status">正在读取任务…</p>}{task.isError && <QueryFailure title="任务加载失败" error={task.error} retry={() => { void task.refetch() }} pending={task.isFetching} />}
    <Failure error={cancel.error ?? events.error} />{t && <div className="panel"><div className="card-row"><strong>{t.capability_id}</strong><StatusBadge status={t.status} /></div>
    {['pending', 'running'].includes(t.status) && <button className="danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>取消本地任务</button>}
    <p className="muted small">任务归属：{t.actor_kind === 'client' ? '客户端' : '后台'}{clientId ? `（${clientId}）` : ''}</p>
    {t.cancellation && <p className="muted">{t.cancellation.may_continue_remote ? '已停止本地等待，远端可能仍在执行。' : '取消已生效。'}</p>}
    {t.result && <EnvelopeView envelope={t.result} />}
    <details><summary>执行过程</summary>{!events.isError && events.data?.events.map((e) => <p key={e.id} className="muted small">{e.at} · {e.event}</p>)}<div className="card-actions">{!events.isError && !!events.data?.events.length && <button onClick={() => setAfter(events.data!.events.at(-1)!.id)}>后续事件</button>}{after > 0 && <button onClick={() => setAfter(0)}>从头查看</button>}</div></details>
  </div>}</section>
}

const POLICY_DECISION_OPTIONS: ReadonlyArray<{
  value: PolicyRule['decision']
  label: string
  badgeClass: string
  shortDesc: string
  cardDesc: string
}> = [
  {
    value: 'allow',
    label: '直接放行',
    badgeClass: 'status status-ok',
    shortDesc: '仅用于只读查询，自动执行无需确认',
    cardDesc: '仅限查询与读取，自动执行，不会打扰你。',
  },
  {
    value: 'allow_with_budget',
    label: '限额内自动执行',
    badgeClass: 'status status-accent',
    shortDesc: '设定次数内自动完成，超额后自动转人工审批',
    cardDesc: '允许小幅修改在设定次数内自动放行，超出配额后自动转为等你确认。',
  },
  {
    value: 'require_approval',
    label: '需要我确认',
    badgeClass: 'status status-warn',
    shortDesc: '先进入待审批列表，预览确认后再执行',
    cardDesc: '每次执行前先进入上方待审批列表，等你预览内容并确认后才会执行。',
  },
  {
    value: 'deny',
    label: '直接禁止',
    badgeClass: 'status status-error',
    shortDesc: '立刻拦截拒绝，不弹窗也不进入审批列表',
    cardDesc: '命中后直接拦截拒绝，绝不会弹出审批请求打扰你。',
  },
]

const PREDICATE_OP_OPTIONS: ReadonlyArray<{
  value: 'path_within' | 'path_outside' | 'in' | 'eq' | 'prefix' | 'regex'
  label: string
  placeholder: string
  isList: boolean
}> = [
  { value: 'path_within', label: '允许访问的目录（白名单）', placeholder: '多个目录用逗号分隔，例如 /Inbox, /Projects', isList: true },
  { value: 'path_outside', label: '禁止访问的目录（黑名单）', placeholder: '多个目录用逗号分隔，例如 /Private, /Finance', isList: true },
  { value: 'in', label: '值在指定列表中', placeholder: '多个允许值用逗号分隔，例如 nginx, redis', isList: true },
  { value: 'eq', label: '完全等于', placeholder: '输入要精确匹配的值，例如 staging', isList: false },
  { value: 'prefix', label: '以指定内容开头', placeholder: '输入前缀，例如 draft-', isList: false },
  { value: 'regex', label: '符合正则表达式', placeholder: '例如 ^backup-[0-9]+$', isList: false },
]

function formatEffectLabel(effect: string): string {
  switch (effect) {
    case 'read': return '只读查询'
    case 'write': return '修改数据'
    case 'external_send': return '对外发送'
    case 'financial': return '涉及资金'
    case 'destructive': return '删除或高危操作'
    default: return effect
  }
}

function formatWindowDuration(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`
  return `${seconds} 秒`
}

function formatTimestamp(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function normalizePredicatePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('$')) return trimmed
  if (trimmed.startsWith('.')) return `$${trimmed}`
  return `$.${trimmed}`
}

function formatPredicateSummary(predicate: NonNullable<PolicyRule['when_all']>[number]): string {
  const field = predicate.path.replace(/^\$\.?/, '') || '输入内容'
  const opLabel = PREDICATE_OP_OPTIONS.find((item) => item.value === predicate.op)?.label ?? predicate.op
  const val = Array.isArray(predicate.value) ? predicate.value.join('、') : String(predicate.value ?? '')
  return val ? `${field} ${opLabel}：${val}` : `${field} ${opLabel}`
}

function decisionMeta(decision: PolicyRule['decision']) {
  return POLICY_DECISION_OPTIONS.find((item) => item.value === decision) ?? POLICY_DECISION_OPTIONS[2]!
}

export function ProposalsPage() {
  const qc = useQueryClient()
  const formId = useId()
  const proposals = useQuery({ queryKey: ['proposals'], queryFn: productApi.proposals, refetchInterval: 5000 })
  const batches = useQuery({ queryKey: ['batch-proposals'], queryFn: productApi.batchProposals, refetchInterval: 5000 })
  const policyRules = useQuery({ queryKey: ['policy-rules'], queryFn: productApi.policyRules })
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.listConnections })
  const actionStatus = useQuery({ queryKey: ['actions-status'], queryFn: productApi.actionsStatus, refetchInterval: 5000 })
  const authStatus = useQuery({ queryKey: ['auth-status'], queryFn: authApi.status })
  const mfaRequired = authStatus.data?.mfaRequired !== false
  const [review, setReview] = useState<Proposal | null>(null)
  const [reviewBatch, setReviewBatch] = useState<BatchProposal | null>(null)
  const [ruleDialogOpen, setRuleDialogOpen] = useState(false)
  const [ruleId, setRuleId] = useState('')
  const [rulePriority, setRulePriority] = useState('10')
  const [ruleDecision, setRuleDecision] = useState<PolicyRule['decision']>('allow_with_budget')
  const [ruleConnId, setRuleConnId] = useState('')
  const [ruleCapIds, setRuleCapIds] = useState('')
  const [rulePredPath, setRulePredPath] = useState('')
  const [rulePredOp, setRulePredOp] = useState<'eq' | 'in' | 'path_within' | 'path_outside' | 'prefix' | 'regex'>('path_within')
  const [rulePredVal, setRulePredVal] = useState('')
  const [ruleBudgetCalls, setRuleBudgetCalls] = useState('30')
  const [ruleBudgetMinutes, setRuleBudgetMinutes] = useState('10')
  const [ruleReason, setRuleReason] = useState('')

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['proposals'] })
    void qc.invalidateQueries({ queryKey: ['batch-proposals'] })
    void qc.invalidateQueries({ queryKey: ['overview'] })
    void qc.invalidateQueries({ queryKey: ['actions-status'] })
  }
  const approve = useMutation({ mutationFn: productApi.approve, onSuccess: (updated) => { setReview(updated); refresh() } })
  const reject = useMutation({ mutationFn: productApi.reject, onSuccess: () => { setReview(null); refresh() } })
  const execute = useMutation({ mutationFn: productApi.executeProposal, onSuccess: (updated) => { setReview(updated); refresh() } })
  const approveBatch = useMutation({ mutationFn: productApi.approveBatch, onSuccess: (updated) => { setReviewBatch(updated); refresh() } })
  const rejectBatch = useMutation({ mutationFn: productApi.rejectBatch, onSuccess: () => { setReviewBatch(null); refresh() } })
  const executeBatch = useMutation({ mutationFn: productApi.executeBatch, onSuccess: (updated) => { setReviewBatch(updated); refresh() } })

  const openRuleDialog = () => {
    saveRule.reset()
    setRuleId('')
    setRulePriority('10')
    setRuleDecision('allow_with_budget')
    setRuleConnId('')
    setRuleCapIds('')
    setRulePredPath('')
    setRulePredOp('path_within')
    setRulePredVal('')
    setRuleBudgetCalls('30')
    setRuleBudgetMinutes('10')
    setRuleReason('')
    setRuleDialogOpen(true)
  }

  const saveRule = useMutation({
    mutationFn: () => {
      const reason = ruleReason.trim()
      if (!reason) throw new Error('请填写一条容易辨认的规则说明')
      const customId = ruleId.trim()
      const id = customId || `rule-${ruleDecision.replace(/_/g, '-')}-${Date.now().toString(36)}`
      const caps = ruleCapIds.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      const predPath = normalizePredicatePath(rulePredPath)
      const rawPredVal = rulePredVal.trim()
      const opMeta = PREDICATE_OP_OPTIONS.find((item) => item.value === rulePredOp)
      const predVal = opMeta?.isList
        ? rawPredVal.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
        : rawPredVal
      const windowMinutes = Math.max(1, Number.parseInt(ruleBudgetMinutes, 10) || 10)
      const rule: PolicyRule = {
        id,
        priority: Math.max(0, Number.parseInt(rulePriority, 10) || 10),
        decision: ruleDecision,
        reason,
        ...(ruleConnId ? { connection_ids: [ruleConnId] } : {}),
        ...(caps.length > 0 ? { capability_ids: caps } : {}),
        ...(predPath && rawPredVal ? { when_all: [{ path: predPath, op: rulePredOp, value: predVal }] } : {}),
        ...(ruleDecision === 'allow_with_budget' ? {
          budget: {
            max_calls: Math.max(1, Number.parseInt(ruleBudgetCalls, 10) || 30),
            window_seconds: windowMinutes * 60,
          },
        } : {}),
      }
      return productApi.savePolicyRule(rule)
    },
    onSuccess: () => {
      setRuleDialogOpen(false)
      void qc.invalidateQueries({ queryKey: ['policy-rules'] })
    },
  })
  const deleteRule = useMutation({
    mutationFn: productApi.deletePolicyRule,
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['policy-rules'] }) },
  })
  const pause = useMutation({ mutationFn: productApi.pauseActions, onSuccess: refresh })
  const resume = useMutation({ mutationFn: productApi.resumeActions, onSuccess: refresh })
  const deciding = approve.isPending || reject.isPending || execute.isPending
  const batchDeciding = approveBatch.isPending || rejectBatch.isPending || executeBatch.isPending
  const actionsPaused = actionStatus.data?.paused !== false
  const isEnvelopeResult = (value: unknown): value is Envelope =>
    Boolean(value && typeof value === 'object' && 'outcome' in value && 'source' in value && 'queried_at' in value)

  const batchList = batches.data?.batches ?? []
  const ruleList = policyRules.data?.rules ?? []
  const connList = connections.data?.connections ?? []
  const connLabelMap = new Map(connList.map((c) => [c.id, c.label]))
  const selectedPredOp = PREDICATE_OP_OPTIONS.find((item) => item.value === rulePredOp) ?? PREDICATE_OP_OPTIONS[0]!
  const previewBudgetCalls = Math.max(1, Number.parseInt(ruleBudgetCalls, 10) || 30)
  const previewBudgetMinutes = Math.max(1, Number.parseInt(ruleBudgetMinutes, 10) || 10)

  return <section className="product-proposals">
    <div className="page-heading">
      <div className="help-heading">
        <h1>操作审批</h1>
        <HelpTip label="审批说明">你每次批准只对当前预览的具体内容有效，一旦参数或连接设置发生变化就需要重新确认；设为「直接禁止」的操作会被立刻拦截，不会进入审批列表打扰你。</HelpTip>
      </div>
    </div>

    <div className="panel proposals-switch-panel">
      <div className="proposals-switch-row">
        <div className="proposals-switch-main">
          <div className="proposals-switch-title">
            <strong>写操作总开关</strong>
            <StatusBadge status={actionsPaused ? 'paused' : 'supported'} />
          </div>
          <p className="muted small">
            {actionsPaused
              ? '当前已拦截所有外部修改操作（包括限额自动执行、待审批操作和批量计划）。开启后，也只会执行规则允许或经你确认的操作。'
              : '已允许按规则或经你批准的修改操作执行；如发现异常，可随时一键紧急暂停。'}
          </p>
        </div>
        <div className="card-actions">
          {actionsPaused
            ? <button type="button" className="primary" disabled={resume.isPending || actionStatus.data?.production_execution_enabled === false} onClick={() => resume.mutate()}>{resume.isPending ? '开启中…' : mfaRequired ? '验证并开启写操作' : '开启写操作'}</button>
            : <button type="button" className="danger" disabled={pause.isPending} onClick={() => pause.mutate()}>{pause.isPending ? '暂停中…' : '紧急暂停全部写操作'}</button>}
        </div>
      </div>
      <Failure error={actionStatus.error ?? pause.error ?? resume.error} />
    </div>

    <h2>待审批操作</h2>
    <Failure error={proposals.error} />
    {proposals.data?.proposals.length === 0 && (
      <div className="card proposals-empty">当前没有等待你确认的操作。当助手或外部应用尝试修改数据时，请求会出现在这里等待你的批准。</div>
    )}
    <ul className="activity-list proposal-list">{proposals.data?.proposals.map((p) => (
      <li className="activity-row" key={p.id}>
        <div className="activity-main">
          <strong>{p.target.label} · {p.capability_id}</strong>
          <p className="muted small">操作影响：{formatEffectLabel(p.effect)} · 有效至 {formatTimestamp(p.expires_at)}</p>
        </div>
        <StatusBadge status={p.status} />
        <button type="button" onClick={() => { approve.reset(); reject.reset(); execute.reset(); setReview(p) }}>查看并确认</button>
      </li>
    ))}</ul>

    <h2>批量操作计划</h2>
    <Failure error={batches.error} />
    {batchList.length === 0 && (
      <div className="card proposals-empty">当前没有批量操作计划。如果助手一次提交了多步修改，你可以统一预览每一步，只需确认一次即可按顺序执行。</div>
    )}
    <ul className="activity-list proposal-list">{batchList.map((b) => (
      <li className="activity-row" key={b.batch_id}>
        <div className="activity-main">
          <strong>共 {b.summary.total_steps} 步操作（涉及 {b.summary.connections.length} 个连接）</strong>
          <p className="muted small">
            修改数据 {b.summary.by_effect['write'] ?? 0} · 对外发送 {b.summary.by_effect['external_send'] ?? 0} · 涉及资金 {b.summary.by_effect['financial'] ?? 0} · 删除 {b.summary.by_effect['destructive'] ?? 0} · 有效至 {formatTimestamp(b.expires_at)}
          </p>
        </div>
        <StatusBadge status={b.status} />
        <button type="button" onClick={() => { approveBatch.reset(); rejectBatch.reset(); executeBatch.reset(); setReviewBatch(b) }}>查看每一步</button>
      </li>
    ))}</ul>

    <div className="proposals-section-head">
      <div>
        <h2>访问控制规则</h2>
        <p className="muted small">默认只读查询直接放行，所有修改操作都需要你确认；你可以按需要设置自动限额或直接禁止的例外规则。</p>
      </div>
      <button type="button" className="primary" onClick={openRuleDialog}>添加规则</button>
    </div>

    <div className="policy-tier-grid" aria-label="4 级处理方式说明">
      {POLICY_DECISION_OPTIONS.map((opt) => (
        <div className="policy-tier-card" key={opt.value}>
          <span className={opt.badgeClass}>{opt.label}</span>
          <p>{opt.cardDesc}</p>
        </div>
      ))}
    </div>

    <Failure error={policyRules.error ?? deleteRule.error} />

    {ruleList.length === 0 ? (
      <div className="card policy-empty-card">
        <div>
          <strong>当前使用默认安全规则</strong>
          <p className="muted small">多条规则同时命中时，始终按最严格的规则执行（直接禁止 &gt; 需要我确认 &gt; 限额内自动执行 &gt; 直接放行）。</p>
        </div>
        <button type="button" onClick={openRuleDialog}>添加第一条规则</button>
      </div>
    ) : (
      <ul className="activity-list policy-rule-list">
        {ruleList.map((r) => {
          const meta = decisionMeta(r.decision)
          const connNames = r.connection_ids?.length
            ? r.connection_ids.map((cid) => connLabelMap.get(cid) ?? cid).join('、')
            : '全部连接'
          const capNames = r.capability_ids?.length ? r.capability_ids.join('、') : '全部操作'
          return (
            <li className="activity-row" key={r.id}>
              <div className="activity-main">
                <div className="policy-rule-title-row">
                  <span className={meta.badgeClass}>{meta.label}</span>
                  <strong>{r.reason}</strong>
                </div>
                <div className="policy-rule-meta">
                  <span>连接：{connNames}</span>
                  <span>操作：{capNames}</span>
                  {r.budget && <span>限额：每 {formatWindowDuration(r.budget.window_seconds)}最多 {r.budget.max_calls} 次</span>}
                  {r.when_all?.map((pred, idx) => (
                    <span key={`${r.id}-pred-${idx}`}>条件：{formatPredicateSummary(pred)}</span>
                  ))}
                  <span>优先级：{r.priority}</span>
                </div>
              </div>
              <button type="button" className="danger" disabled={deleteRule.isPending} onClick={() => deleteRule.mutate(r.id)}>删除</button>
            </li>
          )
        })}
      </ul>
    )}

    {ruleDialogOpen && (
      <PageDialog title="添加访问控制规则" size="normal" onClose={() => setRuleDialogOpen(false)} dismissible={!saveRule.isPending}>
        <form className="policy-dialog-form" onSubmit={(e) => { e.preventDefault(); saveRule.mutate() }}>
          <fieldset className="policy-decision-fieldset">
            <legend>命中这条规则时怎么处理？</legend>
            {POLICY_DECISION_OPTIONS.map((opt) => (
              <label
                key={opt.value}
                htmlFor={`${formId}-decision-${opt.value}`}
                className={`policy-decision-option${ruleDecision === opt.value ? ' is-selected' : ''}`}
              >
                <input
                  id={`${formId}-decision-${opt.value}`}
                  name="rule_decision"
                  type="radio"
                  value={opt.value}
                  checked={ruleDecision === opt.value}
                  onChange={() => setRuleDecision(opt.value)}
                />
                <span className="policy-decision-body">
                  <strong>{opt.label}</strong>
                  <span>{opt.shortDesc}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {ruleDecision === 'allow_with_budget' && (
            <div className="policy-budget-box">
              <label htmlFor={`${formId}-budget-minutes`}>
                统计时间窗口（分钟）
                <input
                  id={`${formId}-budget-minutes`}
                  name="budget_minutes"
                  type="number"
                  min={1}
                  max={43200}
                  value={ruleBudgetMinutes}
                  onChange={(e) => setRuleBudgetMinutes(e.target.value)}
                />
              </label>
              <label htmlFor={`${formId}-budget-calls`}>
                窗口内最多自动执行次数
                <input
                  id={`${formId}-budget-calls`}
                  name="budget_calls"
                  type="number"
                  min={1}
                  max={100000}
                  value={ruleBudgetCalls}
                  onChange={(e) => setRuleBudgetCalls(e.target.value)}
                />
              </label>
              <p className="muted small policy-full-row">
                当前设置：每 {previewBudgetMinutes} 分钟内最多自动执行 {previewBudgetCalls} 次，第 {previewBudgetCalls + 1} 次起会自动进入待审批列表等你确认。
              </p>
            </div>
          )}

          <div className="policy-form-grid">
            <label htmlFor={`${formId}-rule-reason`} className="policy-full-row">
              规则说明
              <input
                id={`${formId}-rule-reason`}
                name="rule_reason"
                value={ruleReason}
                onChange={(e) => setRuleReason(e.target.value)}
                placeholder="例如：允许收件箱常规整理限额自动完成，或直接禁止删除操作"
                required
              />
            </label>
            <label htmlFor={`${formId}-rule-conn`}>
              适用连接
              <select id={`${formId}-rule-conn`} name="rule_conn" value={ruleConnId} onChange={(e) => setRuleConnId(e.target.value)}>
                <option value="">全部连接</option>
                {connList.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            </label>
            <label htmlFor={`${formId}-rule-caps`}>
              适用操作（可选）
              <input
                id={`${formId}-rule-caps`}
                name="rule_caps"
                value={ruleCapIds}
                onChange={(e) => setRuleCapIds(e.target.value)}
                placeholder="留空适用全部，多个用逗号分隔"
              />
            </label>
          </div>

          <details className="policy-advanced-details">
            <summary>高级条件：按参数内容进一步限制与优先级（可选）</summary>
            <div className="policy-advanced-body">
              <label htmlFor={`${formId}-rule-pred-path`}>
                要检查的参数名
                <input
                  id={`${formId}-rule-pred-path`}
                  name="rule_pred_path"
                  value={rulePredPath}
                  onChange={(e) => setRulePredPath(e.target.value)}
                  placeholder="例如 path 或 container"
                />
              </label>
              <label htmlFor={`${formId}-rule-pred-op`}>
                匹配条件
                <select
                  id={`${formId}-rule-pred-op`}
                  name="rule_pred_op"
                  value={rulePredOp}
                  onChange={(e) => setRulePredOp(e.target.value as typeof rulePredOp)}
                >
                  {PREDICATE_OP_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
              <label htmlFor={`${formId}-rule-pred-val`} className="policy-full-row">
                限制内容
                <input
                  id={`${formId}-rule-pred-val`}
                  name="rule_pred_val"
                  value={rulePredVal}
                  onChange={(e) => setRulePredVal(e.target.value)}
                  placeholder={selectedPredOp.placeholder}
                />
              </label>
              <label htmlFor={`${formId}-rule-priority`}>
                优先级（数字越小越先匹配）
                <input
                  id={`${formId}-rule-priority`}
                  name="rule_priority"
                  type="number"
                  min={0}
                  value={rulePriority}
                  onChange={(e) => setRulePriority(e.target.value)}
                />
              </label>
              <label htmlFor={`${formId}-rule-id`}>
                自定义规则标识（可选）
                <input
                  id={`${formId}-rule-id`}
                  name="rule_id"
                  value={ruleId}
                  onChange={(e) => setRuleId(e.target.value)}
                  placeholder="留空自动生成"
                />
              </label>
            </div>
          </details>

          <Failure error={saveRule.error} />
          <div className="policy-dialog-footer">
            <button type="button" disabled={saveRule.isPending} onClick={() => setRuleDialogOpen(false)}>取消</button>
            <button type="submit" className="primary" disabled={saveRule.isPending}>
              {saveRule.isPending ? '保存中…' : mfaRequired ? '验证身份并保存规则' : '保存规则'}
            </button>
          </div>
        </form>
      </PageDialog>
    )}

    {review && <PageDialog title="确认操作内容" size="wide" onClose={() => setReview(null)} dismissible={!deciding}>
      <div className="proposal-review">
        <p>目标连接：{review.target.label} · 影响：{formatEffectLabel(review.effect)} · 状态：<StatusBadge status={review.status} /></p>
        {review.human_summary && <p className="muted small">操作摘要：{review.human_summary}</p>}
        <pre className="envelope">{JSON.stringify(review.input, null, 2)}</pre>
        {review.status === 'unknown_outcome' && <p className="muted">远端结果无法确认，请先在目标平台人工核对，严禁直接重发。</p>}
        {review.result !== null && review.result !== undefined && (isEnvelopeResult(review.result) ? <EnvelopeView envelope={review.result} /> : <pre className="envelope">{JSON.stringify(review.result, null, 2)}</pre>)}
        <p className="muted small">建议在安全设置中绑定通行密钥（Passkey），确认操作时更安全便捷。</p>
        <Failure error={approve.error ?? reject.error ?? execute.error} />
        <div className="card-actions">
          {review.status === 'pending' && <button type="button" className="primary" disabled={deciding} onClick={() => approve.mutate(review)}>{approve.isPending ? '批准中…' : mfaRequired ? '验证身份并批准' : '批准操作'}</button>}
          {review.status === 'approved' && <button type="button" className="primary" disabled={deciding || actionsPaused} onClick={() => execute.mutate(review.id)}>{execute.isPending ? '执行中…' : actionsPaused ? '请先开启写操作总开关' : '立即执行'}</button>}
          {['pending', 'approved'].includes(review.status) && <button type="button" className="danger" disabled={deciding} onClick={() => reject.mutate(review.id)}>{reject.isPending ? '拒绝中…' : '拒绝操作'}</button>}
          <button type="button" disabled={deciding} onClick={() => setReview(null)}>关闭</button>
        </div>
      </div>
    </PageDialog>}

    {reviewBatch && <PageDialog title="审阅批量操作计划" size="wide" onClose={() => setReviewBatch(null)} dismissible={!batchDeciding}>
      <div className="proposal-review">
        <p>共 {reviewBatch.summary.total_steps} 步操作 · 状态：<StatusBadge status={reviewBatch.status} /></p>
        <p className="muted small">{reviewBatch.policy_note}</p>
        <ol className="activity-list">
          {reviewBatch.items.map((item) => {
            const stepResult = reviewBatch.results?.find((r) => r.seq === item.seq)
            return (
              <li className="activity-row" key={item.seq}>
                <div className="activity-main">
                  <strong>第 {item.seq} 步 · {item.human_line}</strong>
                  <p className="muted small">操作影响：{formatEffectLabel(item.effect)}</p>
                </div>
                {stepResult && <StatusBadge status={stepResult.status} />}
              </li>
            )
          })}
        </ol>
        <details className="field-help">
          <summary>校验信息（用于确认内容未被篡改）</summary>
          <p className="muted small">批次编号：<code className="mono">{reviewBatch.batch_id}</code></p>
          <p className="muted small">内容指纹：<code className="mono">{reviewBatch.binding_digest}</code></p>
        </details>
        <Failure error={approveBatch.error ?? rejectBatch.error ?? executeBatch.error} />
        <div className="card-actions">
          {reviewBatch.status === 'pending' && <button type="button" className="primary" disabled={batchDeciding} onClick={() => approveBatch.mutate(reviewBatch)}>{approveBatch.isPending ? '批准中…' : mfaRequired ? '验证身份并一次批准全部步骤' : '一次批准全部步骤'}</button>}
          {reviewBatch.status === 'approved' && <button type="button" className="primary" disabled={batchDeciding || actionsPaused} onClick={() => executeBatch.mutate(reviewBatch.batch_id)}>{executeBatch.isPending ? '执行中…' : actionsPaused ? '请先开启写操作总开关' : '按顺序执行全部步骤'}</button>}
          {['pending', 'approved'].includes(reviewBatch.status) && <button type="button" className="danger" disabled={batchDeciding} onClick={() => rejectBatch.mutate(reviewBatch.batch_id)}>{rejectBatch.isPending ? '拒绝中…' : '拒绝整批计划'}</button>}
          <button type="button" disabled={batchDeciding} onClick={() => setReviewBatch(null)}>关闭</button>
        </div>
      </div>
    </PageDialog>}
  </section>
}

export function AuditPage() {
  const filterId = useId()
  const [client, setClient] = useState('')
  const [connection, setConnection] = useState('')
  const [action, setAction] = useState('')
  const [before, setBefore] = useState('')
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.listConnections })
  const clients = useQuery({ queryKey: ['clients'], queryFn: api.listClients })
  const query = useQuery({
    queryKey: ['audit', client, connection, action, before],
    queryFn: () => productApi.audit({ client, connection, action, before }),
  })
  const connectionList = connections.data?.connections ?? []
  const clientList = clients.data?.clients ?? []
  const actionOptions = availableAuditActions(query.data?.entries)
  const rawEntries = query.data?.entries ?? []
  const visibleEntries = action ? rawEntries.filter((entry) => entry.action === action) : rawEntries
  const hasFilter = Boolean(client || connection || action)

  return <section className="product-audit">
    <div className="page-heading"><h1>审计记录</h1></div>
    <div className="panel filter-bar audit-filter-bar">
      <label htmlFor={`${filterId}-connection`}>
        连接
        <select
          id={`${filterId}-connection`}
          name="connection_id"
          value={connection}
          onChange={(e) => { setConnection(e.target.value); setBefore('') }}
        >
          <option value="">全部连接</option>
          {connectionList.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}（{resolvePlatformTitle(item)}）
            </option>
          ))}
        </select>
      </label>
      <label htmlFor={`${filterId}-client`}>
        客户端
        <select
          id={`${filterId}-client`}
          name="client_id"
          value={client}
          onChange={(e) => { setClient(e.target.value); setBefore('') }}
        >
          <option value="">全部客户端</option>
          {clientList.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}{item.revoked ? '（已撤销）' : ''}
            </option>
          ))}
        </select>
      </label>
      <label htmlFor={`${filterId}-action`}>
        操作类型
        <select
          id={`${filterId}-action`}
          name="action"
          value={action}
          onChange={(e) => { setAction(e.target.value); setBefore('') }}
        >
          <option value="">全部操作</option>
          {actionOptions.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label === item.value ? item.value : `${item.label} (${item.value})`}
            </option>
          ))}
        </select>
      </label>
      {hasFilter && (
        <button type="button" onClick={() => { setClient(''); setConnection(''); setAction(''); setBefore('') }}>
          清空筛选
        </button>
      )}
    </div>
    {query.isPending && <p className="muted" role="status">正在读取记录…</p>}
    {query.isError && <QueryFailure title="记录加载失败" error={query.error} retry={() => { void query.refetch() }} pending={query.isFetching} />}
    {query.data && visibleEntries.length === 0 && (
      <p className="muted empty-state">{before ? '没有更早的记录' : hasFilter ? '当前筛选条件下暂无审计记录' : '暂无审计记录'}</p>
    )}
    {visibleEntries.length > 0 && (
      <div className="table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>操作类型</th>
              <th>操作者</th>
              <th>目标</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            {visibleEntries.map((e) => {
              const actorText = formatAuditActor(e.client_id, clientList)
              const targetText = formatAuditTarget(e.target, connectionList, clientList)
              const actionText = formatAuditAction(e.action)
              const sanitizedDetail = sanitizeAuditValue(e.detail)
              return (
                <tr key={e.seq}>
                  <td><time className="muted small" dateTime={e.at}>{timeText(e.at)}</time></td>
                  <td>
                    <strong>{actionText}</strong>
                    {actionText !== e.action && <span className="muted small mono audit-action-code">{e.action}</span>}
                  </td>
                  <td>{actorText}</td>
                  <td>{targetText}</td>
                  <td>
                    <details className="field-help">
                      <summary>查看详情</summary>
                      <pre className="envelope">{typeof sanitizedDetail === 'string' ? sanitizedDetail : JSON.stringify(sanitizedDetail, null, 2)}</pre>
                      <p className="muted small">记录指纹：{e.entry_hash}</p>
                    </details>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )}
    <div className="card-actions">
      <button type="button" disabled={!rawEntries.length} onClick={() => setBefore(String(rawEntries.at(-1)?.seq ?? ''))}>更早的记录</button>
      {before && <button type="button" onClick={() => setBefore('')}>回到最新</button>}
    </div>
  </section>
}
