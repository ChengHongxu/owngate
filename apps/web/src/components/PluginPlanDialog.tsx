import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation } from '@tanstack/react-query'
import { PageDialog } from './PageDialog'
import { Icon } from './Icon'
import { describeAuthError } from '../lib/http'
import {
  EXAMPLE_OPENAPI,
  EXAMPLE_PLUGIN,
  MAX_PLUGIN_ARCHIVE_BYTES,
  formatPluginOperationEffect,
  formatPluginRuntime,
  pluginArchiveBase64,
  pluginReferencesFromError,
  pluginsApi,
  requiresExplicitRiskConsent,
  safeSelectableCapabilities,
  selectedPluginCapabilities,
  type InstalledPlugin,
  type PluginAction,
  type PluginCatalogEntry,
  type PluginConnectorMetadata,
  type PluginOperation,
  type PluginPlan,
  type PluginPlanInput,
} from '../lib/plugins-api'

export type PluginDialogSession =
  | { kind: 'catalog-install'; entry: PluginCatalogEntry }
  | { kind: 'catalog-upgrade'; entry: PluginCatalogEntry; plugin: InstalledPlugin }
  | { kind: 'reconfigure'; plugin: InstalledPlugin }
  | { kind: 'lifecycle'; action: 'disable' | 'enable' | 'remove'; plugin: InstalledPlugin }
  | { kind: 'rollback'; plugin: InstalledPlugin; targetDigest: string; targetVersion: string }
  | { kind: 'import' }
  | { kind: 'manual-replace'; action: 'upgrade' | 'replace'; plugin: InstalledPlugin }
  | { kind: 'static-plan'; plan: PluginPlan }

export const PLUGIN_ACTION_LABELS: Record<PluginAction, string> = {
  install: '安装',
  replace: '替换',
  upgrade: '升级',
  reconfigure: '调整能力',
  rollback: '回滚',
  disable: '停用',
  enable: '启用',
  remove: '移除',
}

const LIFECYCLE_DESCRIPTIONS: Record<'disable' | 'enable' | 'remove' | 'rollback', string> = {
  disable: '停用后，此插件提供的连接器能力将暂时不可用；已有连接、凭据和订阅配置会保留，可随时重新启用。',
  enable: '重新启用此插件及先前选中的能力；账号认证与客户端授权仍通过普通连接管理。',
  remove: '移除会彻底删除此插件发行版。若仍有连接或订阅等资源引用它，操作会被安全拦截并列出阻塞项。',
  rollback: '恢复所选历史发行版及其能力配置，保持当前启用/停用状态。已有连接要求契约一致，确认后会等待当前调用完成。',
}

const CAPABILITY_EDIT_ACTIONS = new Set<PluginAction>(['install', 'reconfigure', 'upgrade', 'replace'])

function isCapabilityEditable(action: PluginAction): boolean {
  return CAPABILITY_EDIT_ACTIONS.has(action)
}

function runtimeIconName(runtime: string): 'globe' | 'code' | 'link' {
  if (runtime === 'browser') return 'globe'
  if (runtime === 'code') return 'code'
  return 'link'
}

function formatOperationAccess(access: PluginConnectorMetadata['access']['capabilities'][number] | undefined) {
  if (!access) return null
  return (
    <div className="plugin-cap-access">
      {access.http && (
        <dl className="plugin-access-grid">
          <dt>目标地址模板</dt>
          <dd><code>{access.http.base}</code></dd>
          <dt>请求方法与路径</dt>
          <dd>
            <code>{access.http.method}</code>{' '}
            {access.http.paths.map(path => <code key={path} className="plugin-access-chip">{path}</code>)}
          </dd>
          {access.http.query && Object.keys(access.http.query).length > 0 && (
            <>
              <dt>查询参数映射</dt>
              <dd className="plugin-access-chips">
                {Object.entries(access.http.query).map(([field, name]) => (
                  <code key={field} className="plugin-access-chip">{field} → {name}</code>
                ))}
              </dd>
            </>
          )}
          {access.http.input && (
            <>
              <dt>输入参数约束</dt>
              <dd>
                <details className="plugin-inline-json">
                  <summary>查看输入 Schema 与默认值</summary>
                  <pre>{JSON.stringify(access.http.input, null, 2)}</pre>
                </details>
              </dd>
            </>
          )}
        </dl>
      )}
      {access.browser && (
        <dl className="plugin-access-grid">
          <dt>浏览器目标页</dt>
          <dd><code>{access.browser.target}</code></dd>
          <dt>允许访问域</dt>
          <dd className="plugin-access-chips">
            {access.browser.origins.map(origin => <code key={origin} className="plugin-access-chip">{origin}</code>)}
          </dd>
          {access.browser.navigations && access.browser.navigations.length > 0 && (
            <>
              <dt>允许导航路径</dt>
              <dd className="plugin-access-chips">
                {access.browser.navigations.map(url => <code key={url} className="plugin-access-chip">{url}</code>)}
              </dd>
            </>
          )}
          {access.browser.intercept && access.browser.intercept.url_patterns.length > 0 && (
            <>
              <dt>监听响应前缀</dt>
              <dd className="plugin-access-chips">
                {access.browser.intercept.url_patterns.map(pattern => <code key={pattern} className="plugin-access-chip">{pattern}</code>)}
              </dd>
            </>
          )}
          {access.browser.selectors.length > 0 && (
            <>
              <dt>允许读取选择器</dt>
              <dd className="plugin-access-chips">
                {access.browser.selectors.map(sel => <code key={sel} className="plugin-access-chip">{sel}</code>)}
              </dd>
            </>
          )}
          {access.browser.intercept?.scroll_selectors && access.browser.intercept.scroll_selectors.length > 0 && (
            <>
              <dt>允许滚动容器</dt>
              <dd className="plugin-access-chips">
                {access.browser.intercept.scroll_selectors.map(sel => <code key={sel} className="plugin-access-chip">{sel}</code>)}
              </dd>
            </>
          )}
        </dl>
      )}
    </div>
  )
}

export function PluginPlanDialog({
  session,
  onClose,
  onCompleted,
}: {
  session: PluginDialogSession
  onClose: () => void
  onCompleted: (result: InstalledPlugin, action: PluginAction) => void
}) {
  const formId = useId()
  const [sourceFormat, setSourceFormat] = useState<'bundle' | 'openapi'>('bundle')
  const [connectorId, setConnectorId] = useState('')
  const [source, setSource] = useState('')
  const [archive, setArchive] = useState<{ name: string; base64: string } | null>(null)
  const [archiveError, setArchiveError] = useState('')
  const [readingArchive, setReadingArchive] = useState(false)
  const [dragging, setDragging] = useState(false)
  const archiveReadRef = useRef(0)
  const archiveInputRef = useRef<HTMLInputElement>(null)
  const openapiInputRef = useRef<HTMLInputElement>(null)

  const [plan, setPlan] = useState<PluginPlan | null>(() => (session.kind === 'static-plan' ? session.plan : null))
  const [selected, setSelected] = useState<string[]>(() => (session.kind === 'static-plan' ? [...session.plan.enabled_capabilities] : []))
  const [consent, setConsent] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<unknown>(null)
  const [capSearch, setCapSearch] = useState('')
  const deferredCapSearch = useDeferredValue(capSearch.trim().toLowerCase())
  const [capFilter, setCapFilter] = useState<'all' | 'read' | 'high_risk' | 'subscribable'>('all')
  const [expandedOps, setExpandedOps] = useState<Set<string>>(() => new Set())
  const [copiedDigest, setCopiedDigest] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const syncSeqRef = useRef(0)

  const isManualSource = session.kind === 'import' || session.kind === 'manual-replace'
  const isCompactLifecycle = session.kind === 'lifecycle' || session.kind === 'rollback'

  function buildPlanInput(overrideCapabilities?: string[]): PluginPlanInput | null {
    if (session.kind === 'static-plan') return null
    if (session.kind === 'catalog-install') {
      return {
        action: 'install',
        catalog_digest: session.entry.digest,
        ...(overrideCapabilities !== undefined ? { enabled_capabilities: overrideCapabilities } : {}),
      }
    }
    if (session.kind === 'catalog-upgrade') {
      return {
        action: 'upgrade',
        plugin_id: session.plugin.id,
        release_digest: session.plugin.digest,
        catalog_digest: session.entry.digest,
        ...(overrideCapabilities !== undefined ? { enabled_capabilities: overrideCapabilities } : {}),
      }
    }
    if (session.kind === 'reconfigure') {
      return {
        action: 'reconfigure',
        plugin_id: session.plugin.id,
        release_digest: session.plugin.digest,
        ...(overrideCapabilities !== undefined ? { enabled_capabilities: overrideCapabilities } : {}),
      }
    }
    if (session.kind === 'lifecycle') {
      return { action: session.action, plugin_id: session.plugin.id, release_digest: session.plugin.digest }
    }
    if (session.kind === 'rollback') {
      return {
        action: 'rollback',
        plugin_id: session.plugin.id,
        release_digest: session.plugin.digest,
        target_release_digest: session.targetDigest,
      }
    }
    const baseAction = session.kind === 'manual-replace'
      ? { action: session.action, plugin_id: session.plugin.id, release_digest: session.plugin.digest }
      : { action: 'install' as const }
    const caps = overrideCapabilities !== undefined ? { enabled_capabilities: overrideCapabilities } : {}
    if (sourceFormat === 'openapi') {
      if (!source.trim()) return null
      return { ...baseAction, ...caps, format: 'openapi', source, ...(connectorId.trim() ? { connector_id: connectorId.trim() } : {}) }
    }
    if (archive) {
      return { ...baseAction, ...caps, archive_base64: archive.base64 }
    }
    if (source.trim()) {
      return { ...baseAction, ...caps, source }
    }
    return null
  }

  async function requestPlan(input: PluginPlanInput, opts: { syncSelected?: boolean } = {}) {
    const seq = ++syncSeqRef.current
    setSyncing(true)
    setSyncError(null)
    applyMutation.reset()
    try {
      const next = await pluginsApi.plan(input)
      if (syncSeqRef.current !== seq) return
      setPlan(next)
      if (opts.syncSelected) {
        setSelected([...next.enabled_capabilities])
        setConsent(false)
      }
    } catch (error) {
      if (syncSeqRef.current !== seq) return
      setSyncError(error)
    } finally {
      if (syncSeqRef.current === seq) setSyncing(false)
    }
  }

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (!plan) throw new Error('操作计划尚未就绪')
      return pluginsApi.apply(plan)
    },
    onSuccess: result => {
      if (plan) onCompleted(result, plan.action)
    },
  })

  // Auto-load plan immediately on dialog open for catalog / reconfigure / lifecycle / rollback flows (zero empty intermediate dialog!)
  useEffect(() => {
    if (session.kind === 'static-plan' || session.kind === 'import' || session.kind === 'manual-replace') return
    let initialCaps: string[] | undefined
    if (session.kind === 'catalog-upgrade') {
      const eligibleIds = new Set(session.entry.operations.filter(op => op.eligible).map(op => op.id))
      const preserved = session.plugin.enabled_capabilities.filter(id => eligibleIds.has(id))
      if (preserved.length > 0) initialCaps = preserved
    }
    const input = buildPlanInput(initialCaps)
    if (input) void requestPlan(input, { syncSelected: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session])

  // Track plan expiry cleanly while open
  useEffect(() => {
    if (!plan || session.kind === 'static-plan') return
    const expiresAt = Date.parse(plan.expires_at)
    if (!Number.isFinite(expiresAt)) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [plan, session.kind])

  const desiredSelection = useMemo(
    () => (plan ? selectedPluginCapabilities(plan.operations, selected) : []),
    [plan, selected],
  )

  const planSelectionMatches = useMemo(() => {
    if (!plan) return true
    return JSON.stringify(desiredSelection) === JSON.stringify(plan.enabled_capabilities)
  }, [plan, desiredSelection])

  // Silent debounced background plan sync whenever capability checkboxes change — NEVER clears `plan`, ZERO scroll jump!
  useEffect(() => {
    if (!plan || session.kind === 'static-plan') return
    if (!isCapabilityEditable(plan.action)) return
    if (!plan.runtime.available) return
    if (planSelectionMatches) return
    if (desiredSelection.length === 0) return

    const timer = window.setTimeout(() => {
      const input = buildPlanInput(desiredSelection)
      if (input) void requestPlan(input, { syncSelected: false })
    }, 220)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desiredSelection, plan?.planId, plan?.action, plan?.runtime.available, planSelectionMatches])

  function clearArchive() {
    archiveReadRef.current++
    setArchive(null)
    setArchiveError('')
    setReadingArchive(false)
    if (archiveInputRef.current) archiveInputRef.current.value = ''
    if (openapiInputRef.current) openapiInputRef.current.value = ''
  }

  async function handleArchiveFile(file: File | undefined) {
    const readId = ++archiveReadRef.current
    setArchiveError('')
    setSyncError(null)
    setSource('')
    if (!file) {
      setArchive(null)
      setReadingArchive(false)
      return
    }
    setReadingArchive(true)
    try {
      if (!file.name.toLowerCase().endsWith('.ogp')) throw new Error('请选择 .ogp 插件包文件')
      if (!file.size) throw new Error('插件文件不能为空')
      if (file.size > MAX_PLUGIN_ARCHIVE_BYTES) throw new Error('插件文件不能超过 20 MiB')
      const buffer = await file.arrayBuffer()
      if (archiveReadRef.current !== readId) return
      const base64 = pluginArchiveBase64(buffer)
      setArchive({ name: file.name, base64 })
      setReadingArchive(false)
      // Auto-parse .ogp archive right after file selection / drop!
      const baseAction = session.kind === 'manual-replace'
        ? { action: session.action, plugin_id: session.plugin.id, release_digest: session.plugin.digest }
        : { action: 'install' as const }
      void requestPlan({ ...baseAction, archive_base64: base64 }, { syncSelected: true })
    } catch (error) {
      if (archiveReadRef.current === readId) {
        setArchiveError(describeAuthError(error))
        setReadingArchive(false)
      }
    }
  }

  async function handleOpenApiFile(file: File | undefined) {
    const readId = ++archiveReadRef.current
    setArchiveError('')
    setSyncError(null)
    if (!file) {
      setReadingArchive(false)
      return
    }
    setReadingArchive(true)
    try {
      if (!file.size) throw new Error('OpenAPI 声明文件不能为空')
      if (file.size > 128 * 1024) throw new Error('OpenAPI 声明文件不能超过 128 KiB')
      const text = await file.text()
      if (archiveReadRef.current !== readId) return
      setSource(text)
      setReadingArchive(false)
      const baseAction = session.kind === 'manual-replace'
        ? { action: session.action, plugin_id: session.plugin.id, release_digest: session.plugin.digest }
        : { action: 'install' as const }
      void requestPlan(
        { ...baseAction, format: 'openapi', source: text, ...(connectorId.trim() ? { connector_id: connectorId.trim() } : {}) },
        { syncSelected: true },
      )
    } catch (error) {
      if (archiveReadRef.current === readId) {
        setArchiveError(describeAuthError(error))
        setReadingArchive(false)
      }
    }
  }

  function triggerManualPreview() {
    const input = buildPlanInput(sourceFormat === 'openapi' ? [] : undefined)
    if (input) void requestPlan(input, { syncSelected: true })
  }

  function toggleCapability(id: string, checked: boolean) {
    setSelected(prev => {
      const next = checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter(item => item !== id)
      return next
    })
    setConsent(false)
    applyMutation.reset()
  }

  function selectAllSafe(operations: readonly PluginOperation[]) {
    const safe = safeSelectableCapabilities(operations)
    // Preserve any already-selected high-risk ops while selecting all safe read-only ops
    setSelected(prev => {
      const existingHighRisk = prev.filter(id => operations.some(op => op.id === id && op.high_risk === true && op.eligible))
      return [...new Set([...safe, ...existingHighRisk])]
    })
    setConsent(false)
    applyMutation.reset()
  }

  function clearAllSelection() {
    setSelected([])
    setConsent(false)
    applyMutation.reset()
  }

  function toggleAccessPanel(opId: string) {
    setExpandedOps(prev => {
      const next = new Set(prev)
      if (next.has(opId)) next.delete(opId)
      else next.add(opId)
      return next
    })
  }

  function copyText(value: string, key: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value).then(() => {
        setCopiedDigest(key)
        window.setTimeout(() => setCopiedDigest(current => (current === key ? null : current)), 1600)
      })
    }
  }

  const busy = applyMutation.isPending || readingArchive
  const dialogTitle = (() => {
    if (session.kind === 'catalog-install') return `安装 ${session.entry.name}`
    if (session.kind === 'catalog-upgrade') return `升级 ${session.plugin.name}`
    if (session.kind === 'reconfigure') return `调整能力 · ${session.plugin.name}`
    if (session.kind === 'lifecycle') return `${PLUGIN_ACTION_LABELS[session.action]} ${session.plugin.name}`
    if (session.kind === 'rollback') return `回滚 ${session.plugin.name}`
    if (session.kind === 'manual-replace') return `${PLUGIN_ACTION_LABELS[session.action]} ${session.plugin.name}`
    if (plan) return `${PLUGIN_ACTION_LABELS[plan.action]} ${plan.plugin.name}`
    return '导入插件'
  })()

  const capabilityGroups = useMemo(() => {
    if (!plan) return []
    return plan.connectors ?? [{
      connector_id: plan.connector_id,
      local_id: plan.connector_id,
      title: plan.plugin.name,
      transport: plan.runtime.name,
      runtime: plan.runtime,
      operations: plan.operations,
      enabled_capabilities: plan.enabled_capabilities,
      access: { config_fields: [], capabilities: [] },
    }]
  }, [plan])

  const counts = useMemo(() => {
    if (!plan) return { total: 0, eligible: 0, safe: 0, highRisk: 0, subscribable: 0, selectedTotal: 0, selectedHighRisk: 0 }
    const ops = plan.operations
    const eligible = ops.filter(op => op.eligible)
    const safe = eligible.filter(op => op.high_risk !== true)
    const highRisk = ops.filter(op => op.high_risk === true)
    const subscribable = ops.filter(op => op.subscribable === true)
    const selectedHighRisk = highRisk.filter(op => desiredSelection.includes(op.id))
    return {
      total: ops.length,
      eligible: eligible.length,
      safe: safe.length,
      highRisk: highRisk.length,
      subscribable: subscribable.length,
      selectedTotal: desiredSelection.length,
      selectedHighRisk: selectedHighRisk.length,
    }
  }, [plan, desiredSelection])

  const planExpired = Boolean(plan && session.kind !== 'static-plan' && Date.parse(plan.expires_at) <= nowMs)
  const riskConsent = plan ? requiresExplicitRiskConsent(plan, desiredSelection) : { required: false, label: '' }
  const unchangedReconfigure = Boolean(
    session.kind === 'reconfigure'
    && plan
    && JSON.stringify([...session.plugin.enabled_capabilities].sort()) === JSON.stringify(desiredSelection),
  )

  const canConfirm = Boolean(
    plan
    && !busy
    && !syncing
    && !planExpired
    && (!riskConsent.required || consent)
    && (isCapabilityEditable(plan.action)
      ? (planSelectionMatches && desiredSelection.length > 0 && plan.runtime.available && !unchangedReconfigure)
      : (plan.action === 'enable' ? plan.runtime.available : true)),
  )

  const applyReferences = pluginReferencesFromError(applyMutation.error)

  const confirmLabel = (() => {
    if (!plan) return '确认'
    if (applyMutation.isPending) return `正在${PLUGIN_ACTION_LABELS[plan.action]}…`
    if (plan.action === 'reconfigure') return `保存能力配置（${desiredSelection.length} 项）`
    if (isCapabilityEditable(plan.action)) return `确认${PLUGIN_ACTION_LABELS[plan.action]}（${desiredSelection.length} 项能力）`
    return `确认${PLUGIN_ACTION_LABELS[plan.action]}`
  })()

  const footer = (
    <div className="plugin-dialog-footer-stack">
      {applyMutation.isError && (
        <div className="plugin-footer-alert" role="alert">
          <p className="error-text">{PLUGIN_ACTION_LABELS[plan?.action ?? 'install']}失败：{describeAuthError(applyMutation.error)}</p>
          {applyReferences && (
            <div className="plugin-ref-list">
              {applyReferences.connections.length > 0 && (
                <div>
                  <span className="muted small">以下连接正在使用此插件，请先处理：</span>
                  <ul>
                    {applyReferences.connections.map(conn => (
                      <li key={conn.id}>
                        <Link to="/connections/$id" params={{ id: conn.id }} onClick={onClose}>
                          {conn.label || conn.id}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {applyReferences.resources.length > 0 && (
                <p className="muted small">
                  另有 {applyReferences.resources.length} 项关联订阅/资源，请前往 <Link to="/subscriptions" onClick={onClose}>订阅管理</Link> 清理。
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {syncError !== null && (
        <div className="plugin-footer-alert" role="alert">
          <p className="error-text">计划生成失败：{describeAuthError(syncError)}</p>
          <button
            type="button"
            onClick={() => {
              const input = buildPlanInput(plan && isCapabilityEditable(plan.action) ? desiredSelection : undefined)
              if (input) void requestPlan(input, { syncSelected: !plan })
            }}
          >
            重试
          </button>
        </div>
      )}

      {plan && planExpired && (
        <div className="plugin-footer-alert" role="alert">
          <p className="error-text">当前操作计划已超过 10 分钟有效期，请刷新后再确认。</p>
          <button
            type="button"
            onClick={() => {
              const input = buildPlanInput(isCapabilityEditable(plan.action) ? desiredSelection : undefined)
              if (input) void requestPlan(input, { syncSelected: false })
            }}
          >
            刷新计划
          </button>
        </div>
      )}

      {plan && riskConsent.required && (
        <label htmlFor={`${formId}-consent`} className="plugin-consent plugin-footer-consent">
          <input
            id={`${formId}-consent`}
            name="plugin_consent"
            type="checkbox"
            checked={consent}
            disabled={busy || syncing || (isCapabilityEditable(plan.action) && !planSelectionMatches)}
            onChange={event => setConsent(event.target.checked)}
          />
          <span>{riskConsent.label}</span>
        </label>
      )}

      <div className="plugin-footer-bar">
        <div className="plugin-footer-meta" role="status" aria-live="polite">
          {syncing ? (
            <span>正在同步授权摘要…</span>
          ) : plan && isCapabilityEditable(plan.action) && desiredSelection.length === 0 ? (
            <span className="plugin-footer-hint-warn">请至少选择 1 项要启用的能力</span>
          ) : unchangedReconfigure ? (
            <span className="muted small">当前能力选择与已生效配置一致</span>
          ) : plan ? (
            <span className="muted small">
              摘要 <code>{plan.digest.slice(0, 8)}</code> · 安装不自动授予账号凭据或客户端权限
            </span>
          ) : (
            <span className="muted small">上传或粘贴插件定义后预览权限与能力</span>
          )}
        </div>
        <div className="plugin-footer-actions">
          <button type="button" disabled={busy} onClick={onClose}>取消</button>
          {plan && (
            <button
              type="button"
              className={plan.action === 'remove' ? 'danger' : 'primary'}
              disabled={!canConfirm}
              onClick={() => applyMutation.mutate()}
            >
              {confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )

  return (
    <PageDialog
      title={dialogTitle}
      size={isCompactLifecycle ? 'normal' : 'wide'}
      dismissible={!busy}
      onClose={() => { if (!busy) onClose() }}
      footer={footer}
    >
      <div className="plugin-install-flow">
        {/* Manual Import / Replace Source Inputs */}
        {isManualSource && (
          <div className="plugin-source-panel">
            {session.kind === 'manual-replace' && (
              <div className="inline-notice">
                <Icon name="upgrade" />
                <p>
                  为「{session.plugin.name}」（当前 {session.plugin.version}）选择新发行版。
                  已有连接要求连接器 ID 与编译契约兼容；确认后会等待进行中调用结束。
                </p>
              </div>
            )}
            <label htmlFor={`${formId}-format`}>
              导入格式
              <select
                id={`${formId}-format`}
                name="plugin_format"
                value={sourceFormat}
                disabled={busy}
                onChange={event => {
                  const next = event.target.value as 'bundle' | 'openapi'
                  setSourceFormat(next)
                  clearArchive()
                  setSource('')
                  setConnectorId('')
                  setPlan(null)
                  setSelected([])
                  setSyncError(null)
                }}
              >
                <option value="bundle">插件包或定义（.ogp / YAML / JSON）</option>
                <option value="openapi">OpenAPI 3.0 声明（YAML / JSON）</option>
              </select>
            </label>

            {sourceFormat === 'bundle' ? (
              <>
                <div
                  className={`plugin-dropzone${dragging ? ' is-dragging' : ''}`}
                  onDragOver={event => { event.preventDefault(); setDragging(true) }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={event => {
                    event.preventDefault()
                    setDragging(false)
                    const file = event.dataTransfer.files?.[0]
                    void handleArchiveFile(file)
                  }}
                >
                  <Icon name="upload" size={22} />
                  <div>
                    <label htmlFor={`${formId}-archive`} className="plugin-dropzone-label">
                      选择或拖入 .ogp 插件包（最大 20 MiB）
                      <input
                        id={`${formId}-archive`}
                        name="plugin_archive"
                        ref={archiveInputRef}
                        type="file"
                        accept=".ogp"
                        disabled={busy}
                        onChange={event => void handleArchiveFile(event.target.files?.[0])}
                      />
                    </label>
                    <p className="muted small">选择 .ogp 后将自动验签并解析能力，无需额外点击预览。</p>
                  </div>
                  {archive && (
                    <div className="plugin-dropzone-file" role="status">
                      <span>已选：{archive.name}</span>
                      <button type="button" disabled={busy} onClick={() => { clearArchive(); setPlan(null); setSelected([]) }}>清除</button>
                    </div>
                  )}
                </div>
                {readingArchive && <p role="status">正在读取插件文件…</p>}
                {archiveError && <p className="error-text" role="alert">{archiveError}</p>}

                <label htmlFor={`${formId}-source`}>
                  或直接粘贴插件定义（YAML / JSON）
                  <textarea
                    id={`${formId}-source`}
                    name="plugin_source"
                    rows={plan ? 5 : 9}
                    value={source}
                    spellCheck={false}
                    disabled={busy}
                    onChange={event => {
                      clearArchive()
                      setSource(event.target.value)
                      setPlan(null)
                      setSelected([])
                      setSyncError(null)
                    }}
                    placeholder="粘贴 owngate.plugin/v1 插件定义；不要包含真实凭据"
                  />
                </label>
                <div className="plugin-source-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || syncing || (!archive && !source.trim())}
                    onClick={triggerManualPreview}
                  >
                    {syncing ? '正在解析…' : plan ? '重新解析定义' : '预览安装计划'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      clearArchive()
                      setSource(EXAMPLE_PLUGIN)
                      setPlan(null)
                      setSelected([])
                    }}
                  >
                    填入插件示例
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="plugin-dropzone">
                  <Icon name="upload" size={22} />
                  <div>
                    <label htmlFor={`${formId}-openapi-file`} className="plugin-dropzone-label">
                      选择 OpenAPI 3.0 文件（.yaml / .yml / .json，最大 128 KiB）
                      <input
                        id={`${formId}-openapi-file`}
                        name="openapi_file"
                        ref={openapiInputRef}
                        type="file"
                        accept=".yaml,.yml,.json,application/json,text/yaml"
                        disabled={busy}
                        onChange={event => void handleOpenApiFile(event.target.files?.[0])}
                      />
                    </label>
                    <p className="muted small">导入后自动转换为声明式只读插件并进入统一审核流程。</p>
                  </div>
                </div>
                {readingArchive && <p role="status">正在读取声明文件…</p>}
                {archiveError && <p className="error-text" role="alert">{archiveError}</p>}
                <label htmlFor={`${formId}-connector-id`}>
                  连接器 ID（可选，留空按标题或域名自动生成）
                  <input
                    id={`${formId}-connector-id`}
                    name="connector_id"
                    value={connectorId}
                    disabled={busy}
                    pattern="[a-z][a-z0-9_-]{0,63}"
                    placeholder="例如：my_service"
                    onChange={event => { setConnectorId(event.target.value); setPlan(null); setSelected([]) }}
                  />
                </label>
                <label htmlFor={`${formId}-source`}>
                  OpenAPI 3.0 声明内容（YAML / JSON）
                  <textarea
                    id={`${formId}-source`}
                    name="plugin_source"
                    rows={plan ? 5 : 9}
                    value={source}
                    spellCheck={false}
                    disabled={busy}
                    onChange={event => { setSource(event.target.value); setPlan(null); setSelected([]); setSyncError(null) }}
                    placeholder="粘贴 OpenAPI 3.0 YAML 或 JSON 声明；不要包含真实凭据"
                  />
                </label>
                <div className="plugin-source-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || syncing || !source.trim()}
                    onClick={triggerManualPreview}
                  >
                    {syncing ? '正在解析…' : plan ? '重新解析定义' : '预览安装计划'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      clearArchive()
                      setSource(EXAMPLE_OPENAPI)
                      setPlan(null)
                      setSelected([])
                    }}
                  >
                    填入 OpenAPI 示例
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Loading Skeleton while auto-fetching initial plan */}
        {!plan && syncing && (
          <div className="plugin-skeleton-stack" aria-busy="true" role="status">
            <div className="plugin-skeleton-bar plugin-skeleton-lg" />
            <div className="plugin-skeleton-bar" />
            <div className="plugin-skeleton-bar" />
            <p className="muted small">正在校验签名与权限声明…</p>
          </div>
        )}

        {/* Loaded Plan Review View */}
        {plan && (
          <>
            {/* Compact Identity & Trust Summary Strip */}
            <div className="plugin-summary-strip">
              <div className="plugin-summary-head">
                <div className="plugin-summary-title-group">
                  <h3>{plan.plugin.name} · {plan.plugin.version}</h3>
                  <span className="muted small mono">{plan.plugin.id}</span>
                </div>
                <div className="plugin-summary-badges">
                  {plan.signed === true ? (
                    <span className="status status-ok">
                      <Icon name="verify" size={13} />
                      已验签{plan.publisher ? ` · ${plan.publisher}` : ''}
                    </span>
                  ) : (
                    <span className="status status-warn">
                      <Icon name="shieldAlert" size={13} />
                      未签名
                    </span>
                  )}
                  <span className={`status ${plan.runtime.available ? 'status-accent' : 'status-error'}`}>
                    <Icon name={runtimeIconName(plan.runtime.name)} size={13} />
                    {formatPluginRuntime(plan.runtime.name)} · {plan.runtime.available ? '就绪' : '不可用'}
                  </span>
                </div>
              </div>
              {plan.plugin.summary && <p className="muted small">{plan.plugin.summary}</p>}
              {!plan.runtime.available && (
                <div className="inline-notice plugin-risk-banner" role="alert">
                  <Icon name="blocked" />
                  <div>
                    <p>{plan.runtime.reason ?? '当前运行环境不满足此插件的隔离或版本要求。'}</p>
                    {plan.plugin.engines && (
                      <p className="small">
                        兼容的 OwnGate 版本：<code>{plan.plugin.engines.owngate}</code>
                        {plan.plugin.engines.sdk && <> · 兼容的插件 SDK 版本：<code>{plan.plugin.engines.sdk}</code></>}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Lifecycle / Rollback concise explanation */}
            {!isCapabilityEditable(plan.action) ? (
              <div className="plugin-lifecycle-card">
                <p>{LIFECYCLE_DESCRIPTIONS[plan.action as 'disable' | 'enable' | 'remove' | 'rollback']}</p>
                <p className="muted small">
                  {plan.action === 'rollback'
                    ? `目标版本：${plan.plugin.version}，将恢复当时启用的 ${plan.enabled_capabilities.length} 项能力。`
                    : `当前已启用 ${plan.enabled_capabilities.length} 项能力。`}
                </p>
              </div>
            ) : (
              <>
                {/* Conditional High-Risk Alert */}
                {counts.highRisk > 0 && (
                  <div className="inline-notice plugin-risk-banner" role="alert">
                    <Icon name="warning" />
                    <p>
                      此插件包含 {counts.highRisk} 项非只读高危能力。高危能力<strong>默认不勾选</strong>，需你核对访问范围后手动启用，且每次执行均受审批与授权策略保护。
                    </p>
                  </div>
                )}

                {/* Capability Selection Toolbar: Search, Filters, Bulk Safe Select */}
                <div className="plugin-cap-toolbar">
                  <div className="plugin-cap-toolbar-top">
                    <div className="plugin-cap-heading">
                      <h4>选择要启用的能力</h4>
                      <span className="muted small" role="status" aria-atomic="true">
                        已启用 {counts.selectedTotal} / {counts.eligible} 项
                        {counts.selectedHighRisk > 0 ? `（含 ${counts.selectedHighRisk} 项高危）` : ''}
                      </span>
                    </div>
                    <div className="plugin-cap-bulk">
                      {counts.safe > 0 && (
                        <button
                          type="button"
                          disabled={busy || !plan.runtime.available || safeSelectableCapabilities(plan.operations).every(id => desiredSelection.includes(id))}
                          onClick={() => selectAllSafe(plan.operations)}
                        >
                          全选安全能力 ({counts.safe})
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy || desiredSelection.length === 0}
                        onClick={clearAllSelection}
                      >
                        清空选择
                      </button>
                    </div>
                  </div>

                  {(counts.total > 4 || counts.highRisk > 0 || counts.subscribable > 0) && (
                    <div className="plugin-cap-filters">
                      <label className="plugin-cap-search-label" htmlFor={`${formId}-cap-search`}>
                        <span className="sr-only">筛选能力</span>
                        <input
                          id={`${formId}-cap-search`}
                          name="capability_search"
                          type="search"
                          value={capSearch}
                          onChange={event => setCapSearch(event.target.value)}
                          placeholder="搜索能力名称、ID 或路径…"
                        />
                      </label>
                      <div className="plugin-filter-chips" role="group" aria-label="按能力类型筛选">
                        <button type="button" className="plugin-chip" aria-pressed={capFilter === 'all'} onClick={() => setCapFilter('all')}>
                          全部 ({counts.total})
                        </button>
                        {counts.safe > 0 && counts.safe < counts.total && (
                          <button type="button" className="plugin-chip" aria-pressed={capFilter === 'read'} onClick={() => setCapFilter('read')}>
                            安全只读 ({counts.safe})
                          </button>
                        )}
                        {counts.highRisk > 0 && (
                          <button type="button" className="plugin-chip" aria-pressed={capFilter === 'high_risk'} onClick={() => setCapFilter('high_risk')}>
                            高危 ({counts.highRisk})
                          </button>
                        )}
                        {counts.subscribable > 0 && (
                          <button type="button" className="plugin-chip" aria-pressed={capFilter === 'subscribable'} onClick={() => setCapFilter('subscribable')}>
                            支持 RSS ({counts.subscribable})
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Responsive Capability List Grouped by Connector (header omitted for single-connector plugins to avoid 4x repetition!) */}
                {capabilityGroups.map(connector => {
                  const accessMap = new Map(connector.access.capabilities.map(item => [item.id, item]))
                  const visibleOps = connector.operations.filter(op => {
                    if (capFilter === 'read' && (op.high_risk === true || !op.eligible)) return false
                    if (capFilter === 'high_risk' && op.high_risk !== true) return false
                    if (capFilter === 'subscribable' && op.subscribable !== true) return false
                    if (!deferredCapSearch) return true
                    return `${op.title} ${op.id} ${op.path} ${op.method}`.toLowerCase().includes(deferredCapSearch)
                  })

                  return (
                    <section
                      key={connector.connector_id}
                      className="plugin-connector-group"
                      aria-label={`${connector.title} ${connector.connector_id}`}
                    >
                      {capabilityGroups.length > 1 && (
                        <div className="plugin-connector-group-head">
                          <div>
                            <h4>{connector.title}</h4>
                            <span className="muted small mono">{connector.connector_id}</span>
                          </div>
                          <span className={`status ${connector.runtime.available ? 'status-ok' : 'status-error'}`}>
                            {formatPluginRuntime(connector.runtime.name)} · {connector.runtime.available ? '可用' : '不可用'}
                          </span>
                        </div>
                      )}

                      {visibleOps.length === 0 ? (
                        <p className="muted small plugin-cap-empty">当前筛选条件下没有匹配的能力。</p>
                      ) : (
                        <div className="plugin-cap-list">
                          {visibleOps.map(operation => {
                            const checkboxId = `${formId}-op-${connector.connector_id}-${operation.id}`
                            const isHighRisk = operation.high_risk === true
                            const checked = selected.includes(operation.id)
                            const access = accessMap.get(operation.id)
                            const isExpanded = expandedOps.has(operation.id)
                            const riskBadgeLabel = `${formatPluginOperationEffect(operation)} / 高危`

                            return (
                              <div
                                key={operation.id}
                                className={`plugin-cap-item${isHighRisk ? ' is-high-risk' : ''}${checked ? ' is-selected' : ''}${!operation.eligible ? ' is-ineligible' : ''}`}
                              >
                                <div className="plugin-cap-row">
                                  <label htmlFor={checkboxId} className="plugin-cap-check">
                                    <input
                                      id={checkboxId}
                                      name={`capability_${operation.id}`}
                                      type="checkbox"
                                      aria-label={capabilityGroups.length > 1
                                        ? `启用 ${connector.title} ${connector.connector_id} ${operation.title}`
                                        : `启用 ${operation.title}`}
                                      disabled={busy || !operation.eligible}
                                      checked={checked}
                                      onChange={event => toggleCapability(operation.id, event.target.checked)}
                                    />
                                    <span className="plugin-cap-main">
                                      <span className="plugin-cap-title-line">
                                        <span className="plugin-op-title">{operation.title}</span>
                                        {isHighRisk ? (
                                          <span className="status status-error plugin-risk-badge">
                                            <Icon name="warning" size={12} />{riskBadgeLabel}
                                          </span>
                                        ) : operation.eligible ? (
                                          <span className="status status-muted">只读</span>
                                        ) : (
                                          <span className="status status-warn">不可启用</span>
                                        )}
                                        {operation.subscribable && (
                                          <span className="status status-accent">
                                            <Icon name="subscriptions" size={12} />支持 RSS
                                          </span>
                                        )}
                                      </span>
                                      <span className="plugin-cap-subline">
                                        <code>{operation.id}</code>
                                        {operation.method && operation.path && (
                                          <span className="muted small mono">{operation.method === 'ADAPTER' ? operation.path : `${operation.method} ${operation.path}`}</span>
                                        )}
                                      </span>
                                    </span>
                                  </label>

                                  {access && (
                                    <button
                                      type="button"
                                      className="plugin-access-toggle"
                                      aria-expanded={isExpanded}
                                      onClick={() => toggleAccessPanel(operation.id)}
                                    >
                                      访问范围
                                      <Icon name={isExpanded ? 'chevronDown' : 'chevronRight'} size={14} />
                                    </button>
                                  )}
                                </div>

                                {isHighRisk && (
                                  <p className="plugin-risk-warning">
                                    {operation.risk_warning?.trim() || '非只读高危能力：默认不勾选，请确认操作影响后再手动启用。'}
                                  </p>
                                )}
                                {!operation.eligible && operation.reason && (
                                  <p className="muted small plugin-cap-reason">{operation.reason}</p>
                                )}

                                {isExpanded && formatOperationAccess(access)}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </section>
                  )
                })}
              </>
            )}

            {/* Progressive Disclosure: Technical & Security Audit Details (collapsed by default!) */}
            <details className="plugin-audit-details">
              <summary>
                <span className="plugin-audit-summary-title">
                  <Icon name="chevronRight" size={14} className="plugin-audit-chevron" />
                  技术与安全审计详情
                </span>
                <span className="muted small mono">
                  发行 {plan.release_digest.slice(0, 8)} · 计划 {plan.digest.slice(0, 8)}
                </span>
              </summary>
              <div className="plugin-audit-body">
                <dl className="plugin-access-grid">
                  <dt>操作类型</dt>
                  <dd>{PLUGIN_ACTION_LABELS[plan.action]}</dd>
                  <dt>计划到期时间</dt>
                  <dd>{new Date(plan.expires_at).toLocaleString()}</dd>
                  {plan.plugin.engines && (
                    <>
                      <dt>版本兼容性</dt>
                      <dd>
                        兼容的 OwnGate 版本：<code>{plan.plugin.engines.owngate}</code>
                        {plan.plugin.engines.sdk && <> · 兼容的插件 SDK 版本：<code>{plan.plugin.engines.sdk}</code></>}
                      </dd>
                    </>
                  )}
                  {plan.previous_release_digest && (
                    <>
                      <dt>变更前发行摘要</dt>
                      <dd className="plugin-digest-row">
                        <code className="plugin-digest">{plan.previous_release_digest}</code>
                        <button type="button" className="text-button" onClick={() => copyText(plan.previous_release_digest!, 'prev')}>
                          {copiedDigest === 'prev' ? '已复制' : '复制'}
                        </button>
                      </dd>
                    </>
                  )}
                  <dt>{plan.previous_release_digest ? '目标发行摘要' : '发行摘要'}</dt>
                  <dd className="plugin-digest-row">
                    <code className="plugin-digest">{plan.release_digest}</code>
                    <button type="button" className="text-button" onClick={() => copyText(plan.release_digest, 'release')}>
                      {copiedDigest === 'release' ? '已复制' : '复制'}
                    </button>
                  </dd>
                  <dt>计划摘要</dt>
                  <dd className="plugin-digest-row">
                    <code className="plugin-digest">{plan.digest}</code>
                    <button type="button" className="text-button" onClick={() => copyText(plan.digest, 'plan')}>
                      {copiedDigest === 'plan' ? '已复制' : '复制'}
                    </button>
                  </dd>
                </dl>

                {capabilityGroups.some(c => c.access.config_fields.length > 0) && (
                  <div className="plugin-audit-block">
                    <h5>代码可读取的非秘密配置字段</h5>
                    {capabilityGroups.filter(c => c.access.config_fields.length > 0).map(c => (
                      <p key={c.connector_id} className="muted small">
                        <code>{c.connector_id}</code>：{c.access.config_fields.join('、')}
                      </p>
                    ))}
                  </div>
                )}

                <div className="plugin-audit-block">
                  <h5>宿主运行时隔离边界</h5>
                  <p className="muted small">
                    以下执行边界由宿主直接生成，并非插件自声明。安装不会授予连接认证或客户端访问权限。
                  </p>
                  {capabilityGroups.map(connector => (
                    <div key={connector.connector_id} className="plugin-boundary-card">
                      <p className="small">
                        <strong>{connector.title}</strong> <code>{connector.connector_id}</code> · {formatPluginRuntime(connector.runtime.name)}：{connector.runtime.available ? '可用' : connector.runtime.reason ?? '不可用'}
                      </p>
                      {connector.runtime.boundary ? (
                        <pre>{JSON.stringify(connector.runtime.boundary, null, 2)}</pre>
                      ) : (
                        <p className="muted small">未提供可核验的运行时边界。</p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </details>
          </>
        )}
      </div>
    </PageDialog>
  )
}
