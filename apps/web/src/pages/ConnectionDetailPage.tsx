import { DurableCapabilityCard } from '../components/DurableCapabilityCard'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useId, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import type { AuthFlow, ConnectionPresence } from '@owngate/core'
import { api, type Capability, type Connection, type Connector, type Envelope, type IssuedPairingTicket, type McpToolPinInput, type VerificationResult } from '../lib/api'
import { describeAuthError } from '../lib/http'
import { LoginStateSection } from '../components/LoginStateSection'
import { StatusBadge } from '../components/StatusBadge'
import { QueryFailure } from '../components/RequestFeedback'
import { QueryRequestFailure, QueryResult } from '../components/QueryResult'
import { SchemaFields } from '../components/SchemaFields'
import { CapabilityInput } from '../components/CapabilityInput'
import { initialCapabilityInput, parseCapabilityInput, usesInputFields } from '../lib/capability-input'
import { HelpTip } from '../components/HelpTip'
import { PageDialog } from '../components/PageDialog'
import { DeleteConnectionDialog } from '../components/DeleteConnectionDialog'
import { Icon } from '../components/Icon'
import { configFields, fieldText, initialFields, inputFields, parseFields, type FormField } from '../lib/schema-fields'
import { productApi } from '../lib/product-api'
import { connectionMigrationTargets, pluginsApi, type ConnectionMigrationPlan } from '../lib/plugins-api'
import { QueryRequestError } from '../lib/execution'
import { routeHref } from '../lib/routing'
import {
  invalidateConnectionStatus,
  isLegacyBuiltinConnector,
  resolveAccountIdentity,
  resolveLastProbedAt,
  resolvePlatformTitle,
} from '../lib/connection-status'
import './connection-detail.css'

interface ConnectionDetailProps {
  id: string
  onBack: () => void
  onOpenScreen: (id: string) => void
}

const STATE_HELP: Record<string, string> = {
  unverified: '尚未在此连接上验证，试查后会更新状态。',
  unavailable: '最近调用未成功，可查看失败原因并重试。',
  needs_auth: '该能力需要有效的登录态或访问凭据。',
  needs_adapter: '最近返回的数据未通过适配解析，可查看失败节点。',
}

export function ConnectionDetailPage(props: ConnectionDetailProps) {
  // A detail URL can change without unmounting the route. Never carry draft
  // values or an in-flight result across connection identities.
  return <ConnectionDetail key={props.id} {...props} />
}

function useMounted() {
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  return mounted
}

function ConnectionDetail({ id, onBack, onOpenScreen }: ConnectionDetailProps) {
  const connections = useQuery({ queryKey: ['connections'], queryFn: api.listConnections })
  const conn = connections.data?.connections.find((c) => c.id === id)
  const connectors = useQuery({ queryKey: ['connectors'], queryFn: api.listConnectors })
  const connector = connectors.data?.connectors.find((entry) => entry.id === conn?.connector_id)
  const qc = useQueryClient()
  const verificationIdentityId = useId()
  const [verificationClientId, setVerificationClientId] = useState('')
  const clients = useQuery({ queryKey: ['clients'], queryFn: api.listClients })
  const availableClients = clients.data?.clients.filter(client => !client.revoked && (!client.expires_at || Date.parse(client.expires_at) > Date.now())) ?? []
  const verificationIdentityValid = !verificationClientId || availableClients.some(client => client.id === verificationClientId)
  const showVerificationIdentity = availableClients.length > 0 || Boolean(verificationClientId)

  const capabilities = useQuery({
    queryKey: ['capabilities', conn?.connector_id, conn?.id, conn?.config],
    queryFn: () => api.listCapabilities(conn!.connector_id, id),
    enabled: conn !== undefined,
  })

  const mounted = useMounted()
  const deleteButtonRef = useRef<HTMLButtonElement>(null)
  const [deleting, setDeleting] = useState(false)
  const resultEpoch = useRef(0)
  const [resetVersion, setResetVersion] = useState(0)
  const [results, setResults] = useState<Record<string, Envelope>>({})
  const [verification, setVerification] = useState<{ result: VerificationResult; saved: boolean } | null>(null)
  const [verificationError, setVerificationError] = useState<unknown>(null)

  const applyVerification = (result: VerificationResult, saved: boolean) => {
    setVerificationError(null)
    setVerification({ result, saved })
    setResults((current) => ({ ...current, ...result.results }))
  }

  const verify = useMutation({
    mutationFn: async () => {
      const epoch = resultEpoch.current
      if (!verificationIdentityValid) throw new Error('所选客户端当前不可用，请重新选择调用身份。')
      return { result: await api.verifyConnection(id, undefined, verificationClientId || undefined), epoch }
    },
    onMutate: () => resultEpoch.current,
    onSuccess: ({ result, epoch }) => {
      if (mounted.current && epoch === resultEpoch.current) applyVerification(result, false)
    },
    onError: (error, _variables, epoch) => {
      if (mounted.current && epoch === resultEpoch.current) setVerificationError(error)
    },
    onSettled: () => { void invalidateConnectionStatus(qc) },
  })
  const clearResults = () => {
    resultEpoch.current++
    setResetVersion(resultEpoch.current)
    setResults({})
    setVerification(null)
    setVerificationError(null)
    verify.reset()
  }
  useEffect(() => {
    if (!verificationIdentityValid) clearResults()
  }, [verificationIdentityValid])
  const pause = useMutation({ mutationFn: () => productApi.connectionState(id, { paused: !conn?.paused }), onSuccess: () => { clearResults(); void invalidateConnectionStatus(qc) } })

  const isBrowser = connector?.has_login === true

  if (connections.isPending) return <p className="muted">正在读取…</p>
  if (connections.isError && !connections.data) return <QueryFailure title="无法读取连接" error={connections.error} retry={() => { void connections.refetch() }} pending={connections.isFetching} />
  if (!conn) {
    return (
      <div className="card error-card">
        <p className="card-title">连接不存在</p>
        <p className="muted">下一步：返回连接列表确认它是否已被删除。</p>
        <button type="button" onClick={onBack}>返回</button>
      </div>
    )
  }

  const platformTitle = resolvePlatformTitle(conn, connectors.data?.connectors)
  const account = resolveAccountIdentity(conn)
  const lastProbedAt = resolveLastProbedAt(conn)
  const showMigration = isLegacyBuiltinConnector(conn.connector_id)

  return (
    <section className="connection-detail">
      <div className="section-head connection-detail-header">
        <div className="connection-detail-identity">
          <button type="button" className="link" onClick={onBack}><Icon name="back" size={14} />返回</button>
          <div className="connection-detail-title-row">
            <h1>{conn.label}</h1>
            <span className="status status-muted connection-platform-badge">{platformTitle}</span>
            <StatusBadge status={conn.health.status} />
            {conn.health.presence && (
              <span className={`status ${conn.health.presence.state === 'online' ? 'status-ok' : 'status-muted'}`} data-presence-state={conn.health.presence.state}>
                {presenceLabel(conn.health.presence.state)}
              </span>
            )}
          </div>
          <p className="muted small connection-detail-meta">
            <span>{conn.connector_id} · {conn.id}</span>
            {account && <span>账号：{account}</span>}
            {conn.health.presence ? (
              <span>
                在线状态：{presenceLabel(conn.health.presence.state)}
                {conn.health.presence.device?.hostname ? ` · ${conn.health.presence.device.hostname}` : ''}
                {conn.health.presence.device?.os ? ` (${conn.health.presence.device.os}${conn.health.presence.device.arch ? `/${conn.health.presence.device.arch}` : ''})` : ''}
                {conn.health.presence.last_seen_at ? <> · 最近心跳：<time dateTime={conn.health.presence.last_seen_at}>{formatDateTime(conn.health.presence.last_seen_at)}</time></> : ''}
              </span>
            ) : (
              <span>
                上次探活：{lastProbedAt ? <time dateTime={lastProbedAt}>{formatDateTime(lastProbedAt)}</time> : '尚未探活'}
              </span>
            )}
          </p>
        </div>
        <div className="connection-detail-actions">
          {isBrowser && (
            <button type="button" className="primary" onClick={() => onOpenScreen(id)}>
              <Icon name="login" />
              打开远程登录
            </button>
          )}
          <div className={`connection-verify-group${showVerificationIdentity ? ' has-identity' : ''}`}>
            {showVerificationIdentity && (
              <label htmlFor={`${verificationIdentityId}-select`} className="connection-verify-identity">
                <span id={verificationIdentityId} className="muted small">调用身份</span>
                <select
                  id={`${verificationIdentityId}-select`}
                  name="verification_client_id"
                  aria-labelledby={verificationIdentityId}
                  value={verificationClientId}
                  disabled={verify.isPending}
                  onChange={event => { clearResults(); setVerificationClientId(event.target.value) }}
                >
                  <option value="">管理员</option>
                  {verificationClientId && !verificationIdentityValid && <option value={verificationClientId}>已选客户端当前不可用</option>}
                  {availableClients.map(client => <option key={client.id} value={client.id}>{client.label}</option>)}
                </select>
              </label>
            )}
            <button type="button" className="connection-verify" onClick={() => verify.mutate()} disabled={verify.isPending || !verificationIdentityValid}>
              <Icon name="verify" />{verify.isPending ? '验证中…' : '验证连接'}
            </button>
          </div>
          <button type="button" disabled={pause.isPending} onClick={() => pause.mutate()}>
            <Icon name={conn.paused ? 'play' : 'pause'} />{conn.paused ? '恢复连接' : '暂停连接'}
          </button>
          <Link className="button" to="/clients" search={{ connection_id: id }}><Icon name="clients" />客户端与权限</Link>
          <button type="button" className="danger" aria-haspopup="dialog" onClick={() => setDeleting(true)}>
            <Icon name="trash" size={14} />删除
          </button>
        </div>
      </div>

      {connections.isRefetchError && <div className="inline-notice" role="alert"><p>连接信息刷新失败，当前显示上次数据。</p><button type="button" onClick={() => { void connections.refetch() }} disabled={connections.isFetching}>{connections.isFetching ? '刷新中…' : '重试刷新连接'}</button></div>}
      {verificationError != null && <p className="error-text" role="alert">验证失败：{describeAuthError(verificationError)}</p>}
      {pause.isError && <p className="error-text">状态修改失败：{describeAuthError(pause.error)}</p>}
      {conn.paused && <p className="muted"><Icon name="pause" /> 连接已暂停，恢复后才能查询。</p>}
      {verification && <VerificationSummary result={verification.result} saved={verification.saved} />}

      <div className="connection-overview-grid">
      <div className="card connection-settings" aria-label="连接信息">
        <div className="card-row"><h2 className="card-title">连接信息</h2><HelpTip label="接入说明">配置连接、完成授权并验证能力后，通过「客户端与权限」分配查询权限。未授权的连接仅在后台可用。连接 ID：{id}</HelpTip></div>
        <ConnectionScope key={`${id}:${conn.scope}:${conn.tags?.join(',')}`} connection={conn} onUpdated={clearResults} />
        {connector && <ConfigurationSection key={`${id}:${conn.connector_id}`} connection={conn} connector={connector} onUpdated={clearResults} />}
        <ConnectionMigration key={id} connection={conn} visible={showMigration} onUpdated={clearResults} />
        <div className="connection-setting-section">
          <div className="connection-setting-row">
            <div className="connection-setting-content">
              <span className="muted small">危险操作</span>
              <p className="muted small">永久删除此连接，并清理关联授权、订阅源与本地浏览器会话</p>
            </div>
            <div className="connection-danger-action">
              <button
                ref={deleteButtonRef}
                className="danger"
                type="button"
                aria-haspopup="dialog"
                onClick={() => setDeleting(true)}
              >
                <Icon name="trash" size={14} />删除连接
              </button>
            </div>
          </div>
        </div>
      </div>

      {deleting && (
        <DeleteConnectionDialog
          connection={conn}
          returnFocusRef={deleteButtonRef}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false)
            onBack()
          }}
        />
      )}

      {(isBrowser || connector?.has_auth) && <div className="connection-access-summary">
      {isBrowser && <LoginStateSection id={id} health={conn.health} lastProbedAt={lastProbedAt} onUpdated={clearResults} />}

      {connector && <CredentialsSection key={`${id}:${conn.connector_id}:${JSON.stringify(conn.config)}`} connectionId={id} connector={connector} onUpdated={(result) => {
        clearResults()
        applyVerification(result, true)
      }} />}
      </div>}
      </div>
      {connector?.transport === 'mcp' && <McpToolPinningSection connectionId={id} />}
      {connector?.authFlow?.kind === 'device_pairing' && (
        <DevicePairingSection connectionId={id} authFlow={connector.authFlow} presence={conn.health.presence} />
      )}
      {connectors.isError && <p className="error-text">连接器配置读取失败，请刷新页面后重试。</p>}

      <h2>能力</h2>
      {capabilities.isPending && <p className="muted">正在读取能力…</p>}
      {capabilities.isError && (
        <div className="card error-card">
          <p className="card-title">读取能力失败</p>
          <p className="muted">发生了什么：{(capabilities.error as Error).message}</p>
          <p className="muted">下一步：确认连接器清单已加载（CONNECTORS_DIR）。</p>
        </div>
      )}
      {capabilities.data?.capabilities.length === 0 && (
        <div className="card">
          <p className="muted">该连接器尚未声明任何能力。</p>
        </div>
      )}

      <ul className="card-list connection-capabilities">
        {capabilities.data?.capabilities.map((cap) => {
          const state = conn.capability_states[cap.id] ?? cap.support
          if (cap.execution?.mode === 'durable') return <DurableCapabilityCard key={`${cap.id}:${resetVersion}`} connection={id} connector={conn.connector_id} capability={cap} state={state} paused={conn.paused === true} />
          return (
            <CapabilityCard key={`${cap.id}:${resetVersion}`} connectionId={id} capability={cap} state={state} paused={conn.paused === true} result={results[cap.id]}
              onStart={() => setResults((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== cap.id)))}
              onResult={(env) => { if (resultEpoch.current === resetVersion) setResults((current) => ({ ...current, [cap.id]: env })) }} />
          )
        })}
      </ul>

    </section>
  )
}

function ConnectionMigration({ connection, visible, onUpdated }: { connection: Connection; visible: boolean; onUpdated: () => void }) {
  const qc = useQueryClient()
  const formId = useId()
  const [open, setOpen] = useState(false)
  const [target, setTarget] = useState('')
  const [plan, setPlan] = useState<ConnectionMigrationPlan | null>(null)
  const [notice, setNotice] = useState('')
  useEffect(() => { setPlan(null) }, [connection.connector_id, connection.updated_at])
  const installed = useQuery({ queryKey: ['plugins'], queryFn: pluginsApi.list, enabled: open })
  const targets = connectionMigrationTargets(installed.data?.plugins ?? [])
  const check = useMutation({ mutationFn: () => pluginsApi.migrationPlan(connection.id, target), onSuccess: setPlan })
  const apply = useMutation({ mutationFn: () => {
    if (!plan) throw new Error('请先检查迁移条件')
    return pluginsApi.migrate(plan)
  }, onSuccess: async () => {
    onUpdated()
    setNotice('连接器已迁移，连接仍保持暂停。恢复连接后请重新验证能力。')
    setPlan(null)
    await invalidateConnectionStatus(qc)
    await qc.invalidateQueries({ queryKey: ['plugins'] })
  } })
  const busy = check.isPending || apply.isPending
  if (!visible && !open) return null
  return <div className="connection-setting-section">
    {visible && <div className="connection-setting-row">
      <div className="connection-setting-content"><span className="muted small">连接器迁移</span><p className="muted small">迁移到已安装插件中契约一致的连接器</p></div>
      <button className="link" type="button" onClick={() => { setNotice(''); setPlan(null); check.reset(); apply.reset(); setOpen(true) }}>迁移连接器</button>
    </div>}
    {open && <PageDialog title="迁移连接器" dismissible={!busy} onClose={() => setOpen(false)}>
      <div className="form connection-dialog-form">
      <p>将暂停的内置连接迁移到已安装插件中的等价连接器。连接 ID、配置、凭据与授权会保留，能力验证记录会重置。</p>
      <p className="muted">已有资源、未结束任务或未解决操作会阻止迁移。目标契约必须完全匹配；可执行连接还要求运行时声明及包内容一致。检查计划有效期为 10 分钟。</p>
      {!connection.paused && <p role="alert">请先暂停连接，再检查迁移条件。</p>}
      {installed.isPending && <p>正在读取已安装插件…</p>}
      {installed.isError && <p role="alert">{describeAuthError(installed.error)}</p>}
      {installed.isSuccess && targets.length === 0 && <p>没有运行时可用的插件连接器，请先在插件市场安装并启用插件。</p>}
      <label htmlFor={`${formId}-target`}>目标连接器<select id={`${formId}-target`} name="target_connector_id" value={target} disabled={busy} onChange={event => { setTarget(event.target.value); setPlan(null); check.reset(); apply.reset() }}>
        <option value="">请选择已安装的连接器</option>
        {targets.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>
      {!plan && <button disabled={!connection.paused || !target || busy} onClick={() => check.mutate()}>{check.isPending ? '正在检查…' : '检查迁移条件'}</button>}
      {plan && <div>
        <p>从 {plan.source_connector_id} 迁移到 {plan.target_connector_id}。完成后连接仍保持暂停。</p>
        <p>计划有效至 {new Date(plan.expires_at).toLocaleString()}。过期后请重新检查。</p>
        <div className="card-actions"><button disabled={busy} onClick={() => apply.mutate()}>{apply.isPending ? '正在迁移…' : '确认迁移'}</button><button disabled={busy} onClick={() => { setPlan(null); apply.reset(); check.reset() }}>重新检查</button></div>
      </div>}
      {(check.isError || apply.isError) && <p role="alert" className="error-text">{describeAuthError(apply.error ?? check.error)}</p>}
      {notice && <p role="status">{notice}</p>}
      </div>
    </PageDialog>}
  </div>
}

function ConnectionScope({ connection, onUpdated }: { connection: Connection; onUpdated: () => void }) {
  const qc = useQueryClient()
  const formId = useId()
  const mounted = useMounted()
  const [editing, setEditing] = useState(false)
  const [scope, setScope] = useState(connection.scope ?? 'personal')
  const [tags, setTags] = useState((connection.tags ?? []).join(', '))
  const [confirmed, setConfirmed] = useState(false)
  const save = useMutation({
    mutationFn: () => productApi.connectionState(connection.id, {
      scope, tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
      ...(scope === 'organization' ? { confirm_organization: confirmed } : {}),
    }),
    onSuccess: () => {
      if (!mounted.current) return
      setEditing(false)
      onUpdated()
      void invalidateConnectionStatus(qc)
      void qc.invalidateQueries({ queryKey: ['grants'] })
    },
  })
  function beginEdit() {
    setScope(connection.scope ?? 'personal')
    setTags((connection.tags ?? []).join(', '))
    setConfirmed(false)
    save.reset()
    setEditing(true)
  }
  return <div className="connection-setting-section">
    <div className="connection-setting-row">
      <div className="connection-setting-content"><span className="muted small">范围与标签</span><div className="connection-summary-values"><span>{connection.scope === 'organization' ? '组织账户' : '个人账户'}</span>{connection.tags?.length ? connection.tags.map((tag) => <span className="connection-tag" key={tag}>{tag}</span>) : <span className="muted small">暂无标签</span>}</div></div>
      <button className="link" aria-label="编辑范围与标签" onClick={beginEdit}><Icon name="edit" size={14} />编辑</button>
    </div>
    {editing && <PageDialog title="编辑范围与标签" onClose={() => { setEditing(false); save.reset() }} dismissible={!save.isPending}><form className="form connection-dialog-form" aria-label="编辑范围与标签" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
      <label htmlFor={`${formId}-scope`}>账户范围<select id={`${formId}-scope`} name="scope" value={scope} disabled={save.isPending} onChange={(event) => { save.reset(); setConfirmed(false); setScope(event.target.value as typeof scope) }}><option value="personal">个人</option><option value="organization">组织</option></select></label>
      <label htmlFor={`${formId}-tags`}>标签（逗号分隔）<input id={`${formId}-tags`} name="tags" value={tags} disabled={save.isPending} onChange={(event) => { save.reset(); setTags(event.target.value) }} placeholder="例如：社交, 工作" /></label>
      {scope === 'organization' && <label htmlFor={`${formId}-confirm-org`} className="checkbox-label"><input id={`${formId}-confirm-org`} name="confirm_organization" type="checkbox" required disabled={save.isPending} checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />我有权接入此组织账户；首次改为组织范围会撤销现有客户端授权，组织账户始终排除在默认汇总之外。</label>}
      {save.isError && <p className="error-text" role="alert">保存失败：{describeAuthError(save.error)}</p>}
      <div className="card-actions"><button type="submit" disabled={save.isPending || (scope === 'organization' && !confirmed)}>{save.isPending ? '保存中…' : '保存范围与标签'}</button><button type="button" disabled={save.isPending} onClick={() => { setEditing(false); save.reset() }}>取消</button></div>
    </form></PageDialog>}
  </div>
}

function presenceLabel(state: ConnectionPresence['state']): string {
  if (state === 'online') return '实时在线'
  if (state === 'offline') return '当前离线'
  if (state === 'degraded') return '状态降级'
  if (state === 'auth_required') return '需要重新配对'
  return '状态未知'
}

function DevicePairingSection({
  connectionId,
  authFlow,
  presence,
}: {
  connectionId: string
  authFlow: Extract<AuthFlow, { kind: 'device_pairing' }>
  presence?: ConnectionPresence | undefined
}) {
  const qc = useQueryClient()
  const [ticket, setTicket] = useState<IssuedPairingTicket | null>(null)
  const devicesQuery = useQuery({
    queryKey: ['connection-devices', connectionId],
    queryFn: () => api.listConnectionDevices(connectionId),
  })

  const issuePairing = useMutation({
    mutationFn: () => api.issueDevicePairing(connectionId, {
      ttl_seconds: Math.min(180, Math.max(30, authFlow.code_ttl_seconds)),
      ...(typeof window !== 'undefined' && window.location?.origin ? { server_origin: window.location.origin } : {}),
    }),
    onSuccess: (issued) => {
      setTicket(issued)
    },
  })

  const revokeDevice = useMutation({
    mutationFn: (deviceId: string) => api.revokeConnectionDevice(connectionId, deviceId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['connection-devices', connectionId] })
      void invalidateConnectionStatus(qc)
    },
  })

  const effectivePresence = devicesQuery.data?.presence ?? presence
  const devices = devicesQuery.data?.devices ?? []

  return (
    <section className="card" aria-label="设备配对与在线状态">
      <div className="card-row">
        <div className="connection-inline-title">
          <h2 className="card-title">设备配对与反向隧道</h2>
          <HelpTip label="设备配对说明">通过二次验证签发一次性短效配对码（最长 180 秒），在目标设备上绑定独立非对称密钥。吊销设备会立即断开当前反向隧道。</HelpTip>
        </div>
        <div className="card-actions">
          <button type="button" className="primary" onClick={() => issuePairing.mutate()} disabled={issuePairing.isPending}>
            {issuePairing.isPending ? '签发中…' : '生成一次性配对码'}
          </button>
          <button type="button" onClick={() => { void devicesQuery.refetch(); void invalidateConnectionStatus(qc) }} disabled={devicesQuery.isFetching}>
            刷新在线状态
          </button>
        </div>
      </div>

      {effectivePresence && (
        <p className="muted small">
          实时在线态：<strong>{presenceLabel(effectivePresence.state)}</strong>
          {effectivePresence.device?.hostname ? ` · 主机 ${effectivePresence.device.hostname}` : ''}
          {effectivePresence.device?.agent_version ? ` · 版本 ${effectivePresence.device.agent_version}` : ''}
          {effectivePresence.last_seen_at ? <> · 最近心跳 <time dateTime={effectivePresence.last_seen_at}>{formatDateTime(effectivePresence.last_seen_at)}</time></> : ''}
          {effectivePresence.reason ? ` · ${effectivePresence.reason}` : ''}
        </p>
      )}

      {issuePairing.isError && <p className="error-text" role="alert">签发配对码失败：{describeAuthError(issuePairing.error)}</p>}
      {revokeDevice.isError && <p className="error-text" role="alert">吊销设备失败：{describeAuthError(revokeDevice.error)}</p>}

      {ticket && (
        <div className="device-pairing-ticket" role="status">
          <div className="device-pairing-ticket-info">
            <p><strong>一次性配对码已生成</strong>（有效至 <time dateTime={ticket.expires_at}>{formatDateTime(ticket.expires_at)}</time>，使用一次后自动失效）</p>
            <p className="muted small">配对码：<code className="mono">{ticket.one_time_code}</code></p>
            <p className="muted small">在目标设备上填入以下参数：<code className="mono">--server {ticket.server_url} --code {ticket.one_time_code}</code></p>
            <p className="muted small">服务端核验指纹：<code className="mono">{ticket.server_fingerprint.slice(0, 24)}…</code></p>
          </div>
          {authFlow.show_qr && (
            <div className="device-pairing-qr" aria-label="设备配对二维码">
              <QRCodeSVG value={ticket.qr_payload} size={144} level="M" />
            </div>
          )}
        </div>
      )}

      {devicesQuery.isPending ? (
        <p className="muted small">正在读取已配对设备…</p>
      ) : devices.length === 0 ? (
        <p className="muted small">尚未配对任何设备。点击「生成一次性配对码」完成首次绑定。</p>
      ) : (
        <ul className="activity-list">
          {devices.map((dev) => (
            <li className="activity-row" key={dev.device_id}>
              <div className="activity-main">
                <strong>{dev.label || dev.device_id}</strong>
                <p className="muted small">
                  设备 ID：<code className="mono">{dev.device_id}</code> · 公钥指纹：<code className="mono">{dev.key_fingerprint.slice(0, 16)}…</code>
                  {dev.device?.os ? ` · ${dev.device.os}${dev.device.arch ? `/${dev.device.arch}` : ''}` : ''}
                </p>
                <p className="muted small">
                  配对时间：<time dateTime={dev.paired_at}>{formatDateTime(dev.paired_at)}</time>
                  {dev.last_seen_at ? <> · 最近心跳：<time dateTime={dev.last_seen_at}>{formatDateTime(dev.last_seen_at)}</time></> : ''}
                  {dev.revoked ? ' · 已吊销' : dev.online ? ' · 在线' : ' · 离线'}
                </p>
              </div>
              <div className="card-actions">
                <StatusBadge status={dev.revoked ? 'disabled' : dev.online ? 'supported' : 'unavailable'} />
                {!dev.revoked && (
                  <button
                    type="button"
                    className="danger"
                    disabled={revokeDevice.isPending}
                    onClick={() => revokeDevice.mutate(dev.device_id)}
                  >
                    吊销设备
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function transportLabel(transport: string): string {
  if (transport === 'browser') return '浏览器'
  if (transport === 'http') return 'HTTP'
  if (transport === 'mcp') return 'MCP'
  if (transport === 'agent-tunnel') return '反向隧道'
  return transport
}

function McpToolPinningSection({ connectionId }: { connectionId: string }) {
  const qc = useQueryClient()
  const formId = useId()
  const state = useQuery({
    queryKey: ['mcp-host-tools', connectionId],
    queryFn: () => api.getMcpTools(connectionId),
  })
  const [drafts, setDrafts] = useState<Record<string, McpToolPinInput>>({})

  const discover = useMutation({
    mutationFn: () => api.discoverMcpTools(connectionId),
    onSuccess: (next) => {
      qc.setQueryData(['mcp-host-tools', connectionId], next)
      void invalidateConnectionStatus(qc)
    },
  })

  const pin = useMutation({
    mutationFn: () => {
      const discovered = state.data?.discovered ?? []
      const snapshotTools = state.data?.snapshot?.tools ?? {}
      const payload: McpToolPinInput[] = discovered.map((tool) => {
        const existingDraft = drafts[tool.name]
        if (existingDraft) return { ...existingDraft, expected_digest: tool.definition_digest }
        const existingPin = snapshotTools[tool.name]
        return {
          tool_name: tool.name,
          expected_digest: tool.definition_digest,
          enabled: existingPin ? existingPin.enabled && !existingPin.drifted : false,
          kind: existingPin?.kind ?? 'action',
          effect: existingPin?.effect ?? 'write',
          risk_tier: existingPin?.risk_tier ?? 3,
          ...(existingPin?.sanitized_description ? { sanitized_description: existingPin.sanitized_description } : {}),
        }
      })
      return api.pinMcpTools(connectionId, payload)
    },
    onSuccess: () => {
      setDrafts({})
      void qc.invalidateQueries({ queryKey: ['mcp-host-tools', connectionId] })
      void qc.invalidateQueries({ queryKey: ['capabilities'] })
      void invalidateConnectionStatus(qc)
    },
  })

  const discovered = state.data?.discovered ?? []
  const snapshotTools = state.data?.snapshot?.tools ?? {}

  const draftFor = (name: string, digest: string): McpToolPinInput => {
    const existingDraft = drafts[name]
    if (existingDraft) return existingDraft
    const existingPin = snapshotTools[name]
    return {
      tool_name: name,
      expected_digest: digest,
      enabled: existingPin ? existingPin.enabled && !existingPin.drifted : false,
      kind: existingPin?.kind ?? 'action',
      effect: existingPin?.effect ?? 'write',
      risk_tier: existingPin?.risk_tier ?? 3,
      ...(existingPin?.sanitized_description ? { sanitized_description: existingPin.sanitized_description } : {}),
    }
  }

  const updateDraft = (name: string, digest: string, patch: Partial<McpToolPinInput>) => {
    setDrafts((current) => {
      const base = current[name] ?? draftFor(name, digest)
      const merged: McpToolPinInput = { ...base, ...patch, expected_digest: digest }
      if (merged.kind === 'query') merged.effect = 'read'
      else if (merged.effect === 'read') merged.effect = 'write'
      return { ...current, [name]: merged }
    })
  }

  return (
    <section className="card" aria-label="上游工具发现与锁定">
      <div className="card-row">
        <div className="connection-inline-title">
          <h2 className="card-title">上游工具审阅与锁定</h2>
          <HelpTip label="工具审阅说明">新发现的工具默认全部关闭，不会自动开放给外部应用。请核对每一项工具的操作类型和审批级别，验证身份并锁定快照后才会生效；如果上游悄悄改动工具定义，系统会自动冻结并提醒你重新核对。</HelpTip>
        </div>
        <div className="card-actions">
          <button type="button" onClick={() => discover.mutate()} disabled={discover.isPending}>
            {discover.isPending ? '拉取中…' : '拉取并校验工具列表'}
          </button>
          {discovered.length > 0 && (
            <button type="button" className="primary" onClick={() => pin.mutate()} disabled={pin.isPending}>
              {pin.isPending ? '锁定中…' : '验证身份并锁定快照'}
            </button>
          )}
        </div>
      </div>
      {state.data?.upstream_fingerprint && (
        <p className="muted small">当前校验指纹：<code className="mono">{state.data.upstream_fingerprint.slice(0, 16)}…</code></p>
      )}
      {discover.isError && <p className="error-text" role="alert">拉取工具列表失败：{describeAuthError(discover.error)}</p>}
      {pin.isError && <p className="error-text" role="alert">锁定快照失败：{describeAuthError(pin.error)}</p>}
      {discovered.length === 0 ? (
        <p className="muted small">还没有拉取上游工具。点击右上角「拉取并校验工具列表」即可查看并逐项审核。</p>
      ) : (
        <ul className="activity-list">
          {discovered.map((tool) => {
            const pinned = snapshotTools[tool.name]
            const row = draftFor(tool.name, tool.definition_digest)
            const isDrifted = Boolean(pinned?.drifted || (pinned && pinned.definition_digest !== tool.definition_digest))
            return (
              <li className="mcp-tool-item" key={tool.name}>
                <div className="mcp-tool-head">
                  <div className="activity-main">
                    <strong>{tool.name}</strong>
                    {tool.description && <p className="muted small">原始说明：{tool.description}</p>}
                    <p className="muted small">校验指纹：<code className="mono">{tool.definition_digest.slice(0, 12)}</code></p>
                  </div>
                  <StatusBadge status={isDrifted ? 'disabled' : row.enabled ? 'supported' : 'disabled'} />
                </div>
                {isDrifted && (
                  <p className="error-text small" role="alert">检测到上游定义已变更，已自动冻结（TOOL_DRIFT_DETECTED），请核对无误后重新锁定。</p>
                )}
                <div className="mcp-tool-controls">
                  <label htmlFor={`${formId}-${tool.name}-enabled`} className="mcp-tool-toggle">
                    <input id={`${formId}-${tool.name}-enabled`} name={`mcp_enabled_${tool.name}`} type="checkbox" checked={row.enabled} onChange={(e) => updateDraft(tool.name, tool.definition_digest, { enabled: e.target.checked })} />
                    允许开放
                  </label>
                  <label htmlFor={`${formId}-${tool.name}-kind`}>
                    操作类型
                    <select id={`${formId}-${tool.name}-kind`} name={`mcp_kind_${tool.name}`} value={row.kind} onChange={(e) => updateDraft(tool.name, tool.definition_digest, { kind: e.target.value as 'query' | 'action' })}>
                      <option value="query">只读查询</option>
                      <option value="action">修改操作</option>
                    </select>
                  </label>
                  <label htmlFor={`${formId}-${tool.name}-effect`}>
                    影响范围
                    <select id={`${formId}-${tool.name}-effect`} name={`mcp_effect_${tool.name}`} value={row.effect} onChange={(e) => updateDraft(tool.name, tool.definition_digest, { effect: e.target.value as McpToolPinInput['effect'] })}>
                      {row.kind === 'query'
                        ? <option value="read">仅读取</option>
                        : <>
                            <option value="write">普通修改</option>
                            <option value="external_send">对外发送</option>
                            <option value="financial">涉及资金</option>
                            <option value="destructive">删除或高危</option>
                          </>}
                    </select>
                  </label>
                  <label htmlFor={`${formId}-${tool.name}-tier`}>
                    审批级别
                    <select id={`${formId}-${tool.name}-tier`} name={`mcp_tier_${tool.name}`} value={String(row.risk_tier)} onChange={(e) => updateDraft(tool.name, tool.definition_digest, { risk_tier: Number(e.target.value) as 0 | 1 | 2 | 3 })}>
                      <option value="0">直接放行（只读）</option>
                      <option value="1">限额内自动执行</option>
                      <option value="2">需要我确认</option>
                      <option value="3">直接禁止</option>
                    </select>
                  </label>
                  <label htmlFor={`${formId}-${tool.name}-desc`} className="mcp-tool-desc">
                    自定义展示说明（可选）
                    <input
                      id={`${formId}-${tool.name}-desc`}
                      name={`mcp_desc_${tool.name}`}
                      type="text"
                      placeholder="留空则不向外部应用暴露上游原始说明"
                      value={row.sanitized_description ?? ''}
                      onChange={(e) => updateDraft(tool.name, tool.definition_digest, { sanitized_description: e.target.value })}
                    />
                  </label>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function formatDateTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function VerificationSummary({ result, saved = false }: { result: VerificationResult; saved?: boolean }) {
  const checked = Object.values(result.results)
  const failed = checked.filter((entry) => entry.outcome === 'error').length
  return <div className="inline-notice connection-verification" role="status">
    <p>{saved ? '凭据已保存。' : ''}{result.verified ? `已验证 ${checked.length} 项能力。` : failed ? `${failed} 项验证失败。` : '连接尚未通过验证。'}结果已显示在对应能力中。</p>
  </div>
}

function configurationValue(field: FormField, config: Record<string, unknown>): string {
  const value = config[field.name] ?? field.schema.default
  if (value === undefined || value === null || value === '') return '未设置'
  if (field.schema.secret) return '已设置'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (field.schema.format === 'uri' || field.schema.format === 'url') {
    // A site may include a query token in its URL. The overview needs only
    // the destination; edit mode retains the configured value.
    try { const parsed = new URL(String(value)); return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname) } catch { return '网址待确认' }
  }
  return fieldText(value)
}

function ConfigurationSection({ connection, connector, onUpdated }: { connection: Connection; connector: Connector; onUpdated: () => void }) {
  const qc = useQueryClient()
  const formId = useId()
  const mounted = useMounted()
  const fields = configFields(connector.config)
  const [editing, setEditing] = useState(false)
  const [values, setValues] = useState(() => initialFields(fields, connection.config))
  const [label, setLabel] = useState(connection.label)
  const save = useMutation({
    mutationFn: () => {
      if (!label.trim()) throw new Error('请填写连接名称')
      return api.updateConnection(connection.id, { label: label.trim(), config: parseFields(fields, values) })
    },
    onSuccess: (updated) => {
      if (!mounted.current) return
      setValues(initialFields(fields, updated.config))
      setLabel(updated.label)
      setEditing(false)
      void invalidateConnectionStatus(qc)
      void qc.invalidateQueries({ queryKey: ['credentials', connection.id] })
      onUpdated()
    },
  })
  return <div className="connection-setting-section">
    <div className="connection-setting-row">
      <div className="connection-setting-content"><span className="muted small">连接配置</span>{fields.length > 0 ? <dl className="connection-config-summary">{fields.map((field) => <div key={field.name}><dt>{field.schema.label ?? field.schema.title ?? field.name}</dt><dd>{configurationValue(field, connection.config)}</dd></div>)}</dl> : <p className="small">使用平台默认配置</p>}</div>
      <button className="link" aria-label="编辑连接配置" onClick={() => { setValues(initialFields(fields, connection.config)); setLabel(connection.label); save.reset(); setEditing(true) }}><Icon name="edit" size={14} />编辑</button>
    </div>
    {editing && <PageDialog title="编辑连接配置" onClose={() => { setEditing(false); save.reset() }} dismissible={!save.isPending}><form className="form connection-dialog-form" aria-label="编辑连接配置" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
        <label htmlFor={`${formId}-label`}>名称<input id={`${formId}-label`} name="label" value={label} required disabled={save.isPending} onChange={(event) => { save.reset(); setLabel(event.target.value) }} /></label>
        <SchemaFields fields={fields} values={values} onChange={(next) => { save.reset(); setValues(next) }} disabled={save.isPending} />
        {connector.has_auth && fields.some((field) => field.name === 'base_url') && <p className="muted small">更换服务地址会清除旧凭据，需要重新填写并验证。</p>}
        {save.isError && <p className="error-text" role="alert">保存失败：{describeAuthError(save.error)}</p>}
        <div className="card-actions"><button type="submit" disabled={save.isPending}>{save.isPending ? '保存中…' : '保存配置'}</button><button type="button" disabled={save.isPending} onClick={() => { setEditing(false); save.reset() }}>取消</button></div>
      </form></PageDialog>}
  </div>
}

function CapabilityCard({ connectionId, capability, state, paused, result, onStart, onResult }: {
  connectionId: string
  capability: Capability
  state: { status: string; reason?: string; probed_at?: string }
  paused: boolean
  result: Envelope | undefined
  onStart: () => void
  onResult: (result: Envelope) => void
}) {
  const qc = useQueryClient()
  const mounted = useMounted()
  const fields = inputFields(capability.input)
  const opener = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [inputValue, setInputValue] = useState(() => initialCapabilityInput(capability.input))
  const isReadQuery = capability.kind === 'query' && capability.effect === 'read'
  const supported = state.status === 'supported' || state.status === 'partial'
  const canProbe = isReadQuery && !paused && !['disabled', 'unsupported'].includes(state.status)
  const hasInputForm = !usesInputFields(capability.input) || fields.length > 0
  const stateHelp = STATE_HELP[state.status]
  const run = useMutation({
    mutationFn: async () => {
      if (!canProbe) throw new Error(paused ? '连接已暂停，恢复后才能查询。' : '此能力当前不可执行。')
      const inputStarted = Date.now()
      let input: unknown
      try { input = parseCapabilityInput(capability.input, inputValue) }
      catch (error) { throw new QueryRequestError(error, 'input', inputStarted) }
      const requestStarted = Date.now()
      try {
        if (!supported) {
          const result = await api.verifyConnection(connectionId, { capability_id: capability.id, input })
          const envelope = result.results[capability.id]
          if (!envelope) throw new Error('验证未返回查询结果')
          return envelope
        }
        return await api.invoke({ connection_id: connectionId, capability_id: capability.id, input, no_cache: true })
      } catch (error) {
        throw new QueryRequestError(error, 'request', requestStarted)
      }
    },
    onMutate: onStart,
    onSuccess: (envelope) => { if (mounted.current) onResult(envelope) },
    onSettled: () => { void invalidateConnectionStatus(qc) },
  })
  useEffect(() => {
    // A connection-wide verification can replace a previous transport error
    // in this card. Its new envelope is now the current observed result.
    if (result && run.isError) run.reset()
  }, [result])
  const task = useMutation({ mutationFn: () => {
    if (!canProbe || !supported) throw new Error('此能力当前不能作为任务查询。')
    return productApi.submitTask({ connection_id: connectionId, capability_id: capability.id, input: parseCapabilityInput(capability.input, inputValue) })
  } })
  const pending = run.isPending || task.isPending
  const hasFeedback = result !== undefined || run.isError || task.isError || task.data !== undefined
  const canAutoRun = canProbe && !hasInputForm && !pending && !hasFeedback
  const openLabel = pending ? '查看进度' : hasFeedback ? '查看结果' : !canProbe ? '查看详情' : hasInputForm ? '填参试查' : '试一下'
  const submitLabel = run.isPending ? '查询中…' : hasFeedback ? '重新查询' : supported ? '试一下' : '验证并试查'
  const summary = run.isPending ? '正在查询…' : task.isPending ? '正在提交任务…' : run.isError ? '调用失败' : task.isError ? '任务提交失败' : result ? ({ success: '最近查询成功', partial: '最近查询部分成功', error: '最近查询失败' }[result.outcome]) : task.data ? '任务已排队' : !canProbe ? (paused ? '连接已暂停' : '当前不可试查') : !usesInputFields(capability.input) ? 'JSON 输入' : fields.length > 0 ? `${fields.length} 项参数` : '无需参数'
  const failed = !pending && (run.isError || result?.outcome === 'error' || task.isError)
  const subscribable = Boolean(capability.subscribable)
  const subscribeHref = routeHref({ name: 'subscriptions', create: true, connectionId, capabilityId: capability.id })
  return <li className="card capability-card" data-capability-id={capability.id} aria-label={capability.title}>
    <div className="capability-card-heading">
      <div className="connection-inline-title capability-card-title"><h3 className="card-title" title={capability.title}>{capability.title}</h3><HelpTip label={`${capability.title}说明`}>{capability.description}<p className="mono small">{capability.id} · {transportLabel(capability.transport)}</p>{stateHelp && <p>{stateHelp}</p>}{state.reason && <p>{state.reason}</p>}</HelpTip></div>
      <div className="capability-card-badges">
        {subscribable && <span className="status status-accent capability-subscribable-badge"><Icon name="subscriptions" size={13} />可订阅</span>}
        <StatusBadge status={state.status} />
      </div>
    </div>
    <div className="capability-card-footer">
      <p className={`small capability-query-summary ${failed ? 'error-text' : 'muted'}`} role="status" title={summary}>{summary}</p>
      <div className="capability-card-actions">
        {subscribable && <Link className="button capability-subscribe-link" to={subscribeHref}><Icon name="subscriptions" size={14} />创建订阅</Link>}
        <button
          ref={opener}
          className="capability-open"
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            setOpen(true)
            if (canAutoRun) run.mutate()
          }}
        ><Icon name={pending ? 'clock' : hasFeedback || !canProbe ? 'view' : 'play'} />{openLabel}</button>
      </div>
    </div>
    {open && <PageDialog title={capability.title} size="wide" onClose={() => setOpen(false)} returnFocusRef={opener}>
      <div className="capability-workspace" data-capability-workspace={capability.id}>
        {(!isReadQuery || hasInputForm) && (
          <div className="capability-workspace-status">
            <div className="capability-card-badges">
              {subscribable && <span className="status status-accent capability-subscribable-badge"><Icon name="subscriptions" size={13} />可订阅</span>}
              <StatusBadge status={state.status} />
            </div>
            <HelpTip label={`${capability.title}查询说明`}>{capability.description}<p className="mono small">{capability.id} · {transportLabel(capability.transport)}</p>{stateHelp && <p>{stateHelp}</p>}{state.reason && <p>{state.reason}</p>}</HelpTip>
          </div>
        )}
        {paused ? <p className="muted small">连接已暂停，恢复后才能查询。</p> : !canProbe ? <p className="muted small">{state.reason ?? '此能力当前不可执行。'}</p> : !result && !run.isPending && state.probed_at && state.reason ? <p className="error-text capability-status-reason">上次验证：{state.reason}</p> : null}
        {isReadQuery && <form className="form tight" aria-label={`${capability.title}查询`} onSubmit={(event) => { event.preventDefault(); if (canProbe && !pending) run.mutate() }}>
          {hasInputForm && <div className="capability-fields"><CapabilityInput schema={capability.input} value={inputValue} onChange={setInputValue} disabled={pending || !canProbe} /></div>}
          <div className={hasInputForm ? 'card-actions' : 'capability-toolbar'}>
            {!hasInputForm && (
              <div className="capability-workspace-status">
                <div className="capability-card-badges">
                  {subscribable && <span className="status status-accent capability-subscribable-badge"><Icon name="subscriptions" size={13} />可订阅</span>}
                  <StatusBadge status={state.status} />
                </div>
                <HelpTip label={`${capability.title}查询说明`}>{capability.description}<p className="mono small">{capability.id} · {transportLabel(capability.transport)}</p>{stateHelp && <p>{stateHelp}</p>}{state.reason && <p>{state.reason}</p>}</HelpTip>
              </div>
            )}
            <div className="card-actions">
              <button className="primary" type="submit" disabled={pending || !canProbe}><Icon name={hasFeedback && !run.isPending ? 'refresh' : 'play'} />{submitLabel}</button>
              {supported && <button type="button" disabled={pending || !canProbe} onClick={() => { if (!pending) task.mutate() }}><Icon name="tasks" />{task.isPending ? '提交中…' : '作为任务查询'}</button>}
              {subscribable && <Link className="button" to={subscribeHref}><Icon name="subscriptions" size={14} />创建订阅</Link>}
            </div>
          </div>
        </form>}
        {run.isPending && <p className="muted small" role="status">正在执行此能力…</p>}
        {run.isError && <QueryRequestFailure error={run.error} />}
        {task.isError && <p className="error-text" role="alert">任务提交失败：{describeAuthError(task.error)}</p>}
        {task.data && <p className="small" role="status">任务已排队 · <Link to={routeHref({ name: 'tasks', id: task.data.task_id })}>查看任务</Link></p>}
        {result && <div className="capability-result"><QueryResult envelope={result} capability={capability} title="最近结果" /></div>}
      </div>
    </PageDialog>}
  </li>
}

function CredentialsSection({ connectionId, connector, onUpdated }: { connectionId: string; connector: Connector; onUpdated: (result: VerificationResult) => void }) {
  const qc = useQueryClient()
  const formId = useId()
  const mounted = useMounted()
  const [editing, setEditing] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const credentials = useQuery({
    queryKey: ['credentials', connectionId],
    queryFn: () => api.getCredentials(connectionId),
    enabled: connector.has_auth,
  })
  const saved = new Set(credentials.data?.fields.map((field) => field.key) ?? [])
  const fields = configFields(connector.auth?.fields).map((field) => ({
    ...field,
    schema: { ...field.schema, secret: field.schema.secret !== false },
    required: field.schema.required !== false && !saved.has(field.name),
  }))
  const save = useMutation({
    mutationFn: () => {
      const parsed = parseFields(fields, values)
      if (Object.keys(parsed).length === 0) throw new Error('请填写需要更新的凭据；检查现有凭据请使用「验证连接」')
      const next = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]))
      return api.setCredentials(connectionId, next)
    },
    onSuccess: (result) => {
      if (!mounted.current) return
      setValues({})
      setEditing(false)
      onUpdated(result)
      void qc.invalidateQueries({ queryKey: ['credentials', connectionId] })
      void invalidateConnectionStatus(qc)
    },
  })
  if (!connector.has_auth) return null
  return <div className="card connection-credentials">
    <div className="card-row">
      <div className="connection-inline-title"><h2 className="card-title">凭据</h2><HelpTip label="凭据说明">仅显示已设置状态。编辑时无需重新填写未修改的凭据；保存后会自动验证连接。</HelpTip></div>
      {credentials.data && <button className="link" onClick={() => { setValues({}); save.reset(); setEditing(true) }}><Icon name="key" size={14} />{saved.size ? '编辑凭据' : '配置凭据'}</button>}
    </div>
    {credentials.isPending && <p className="muted">正在读取凭据状态…</p>}
    {credentials.isError && <p className="error-text">无法读取凭据状态：{describeAuthError(credentials.error)}</p>}
    {credentials.data && <div className="connection-summary-values small">{saved.size ? credentials.data.fields.map((field) => <span key={field.key} title={`更新于 ${new Date(field.updated_at).toLocaleString()}`}>{fields.find((entry) => entry.name === field.key)?.schema.label ?? field.key} · 已设置</span>) : <span className="muted">尚未设置凭据</span>}</div>}
    {editing && fields.length > 0 ? <PageDialog title="编辑凭据" onClose={() => { setValues({}); setEditing(false); save.reset() }} dismissible={!save.isPending}><form className="form connection-dialog-form" aria-label="编辑凭据" onSubmit={(event) => { event.preventDefault(); save.mutate() }}>
      {fields.some((field) => field.schema.secret) && <input id={`${formId}-username`} type="text" name="username" autoComplete="username" value={connectionId} readOnly hidden tabIndex={-1} aria-hidden="true" />}
      <SchemaFields fields={fields} values={values} onChange={(next) => { save.reset(); setValues(next) }} disabled={save.isPending || credentials.isPending} />
      {save.isError && <p className="error-text" role="alert">保存失败：{describeAuthError(save.error)}</p>}
      <div className="card-actions"><button className="primary" type="submit" disabled={save.isPending || credentials.isPending}>{save.isPending ? '保存并验证中…' : '保存并验证'}</button><button type="button" disabled={save.isPending} onClick={() => { setValues({}); setEditing(false); save.reset() }}>取消</button></div>
    </form></PageDialog> : fields.length === 0 ? <p className="error-text">连接器未提供凭据字段，请检查清单。</p> : null}
  </div>
}
