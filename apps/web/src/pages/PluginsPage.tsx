import { useDeferredValue, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PageDialog } from '../components/PageDialog'
import { PluginPlanDialog, PLUGIN_ACTION_LABELS, type PluginDialogSession } from '../components/PluginPlanDialog'
import { Icon } from '../components/Icon'
import { describeAuthError } from '../lib/http'
import {
  comparePluginVersions,
  formatPluginRuntime,
  latestCatalogReleases,
  pluginsApi,
  type InstalledPlugin,
  type PluginAction,
  type PluginCatalogEntry,
  type PluginOperation,
  type PluginPlan,
} from '../lib/plugins-api'
import './spatial-secondary.css'

const PLUGIN_TABS = [
  { id: 'all', label: '全部' },
  { id: 'installed', label: '已安装' },
  { id: 'uninstalled', label: '未安装' },
] as const

type PluginTab = (typeof PLUGIN_TABS)[number]['id']

function pluginRuntimes(entry: Pick<PluginCatalogEntry, 'runtime' | 'connectors'>): string[] {
  return [...new Set((entry.connectors ?? [{ runtime: entry.runtime }]).map(connector => connector.runtime.name))]
}

function runtimeIcon(name: string): 'globe' | 'code' | 'link' {
  if (name === 'browser') return 'globe'
  if (name === 'code') return 'code'
  return 'link'
}

export function PluginsPage({ initialPlan = null }: { initialPlan?: PluginPlan | null }) {
  const qc = useQueryClient()
  const formId = useId()
  const catalog = useQuery({ queryKey: ['plugin-catalog'], queryFn: pluginsApi.catalog })
  const installed = useQuery({ queryKey: ['plugins'], queryFn: pluginsApi.list })

  const [search, setSearch] = useState('')
  const query = useDeferredValue(search.trim().toLowerCase())
  const [tab, setTab] = useState<PluginTab>('all')
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([])
  const [runtimeFilter, setRuntimeFilter] = useState<'all' | 'browser' | 'code' | 'http'>('all')
  const [onlyRss, setOnlyRss] = useState(false)
  const [session, setSession] = useState<PluginDialogSession | null>(() => (
    initialPlan ? { kind: 'static-plan', plan: initialPlan } : null
  ))
  const [historyPlugin, setHistoryPlugin] = useState<InstalledPlugin | null>(null)
  const [notice, setNotice] = useState<{ text: string; connectorId?: string; pluginName?: string } | null>(null)

  const history = useQuery({
    queryKey: ['plugin-releases', historyPlugin?.id],
    queryFn: () => pluginsApi.history(historyPlugin!.id),
    enabled: Boolean(historyPlugin),
  })

  const refresh = useMutation({
    mutationFn: pluginsApi.refreshCatalog,
    onSuccess: result => {
      qc.setQueryData(['plugin-catalog'], result)
      setNotice({ text: '插件目录已刷新。' })
    },
  })

  const installedById = useMemo(
    () => new Map((installed.data?.plugins ?? []).map(plugin => [plugin.id, plugin])),
    [installed.data?.plugins],
  )

  const catalogById = useMemo(
    () => latestCatalogReleases(catalog.data?.plugins ?? []),
    [catalog.data?.plugins],
  )

  const allCatalog = [...catalogById.values()]
  const allInstalled = [...installedById.values()]
  const installedOutsideCatalog = allInstalled.filter(plugin => !catalogById.has(plugin.id))
  const uninstalledCatalog = installed.data ? allCatalog.filter(entry => !installedById.has(entry.id)) : []
  const counts = {
    all: catalog.data && installed.data ? allCatalog.length + installedOutsideCatalog.length : undefined,
    installed: installed.data ? installedById.size : undefined,
    uninstalled: catalog.data && installed.data ? uninstalledCatalog.length : undefined,
  }
  const catalogEntries = tab === 'installed' ? [] : tab === 'uninstalled' ? uninstalledCatalog : allCatalog
  const installedEntries = tab === 'installed' ? allInstalled : tab === 'all' ? installedOutsideCatalog : []
  const catalogCards = catalogEntries.map(value => ({ value, runtimes: pluginRuntimes(value), operations: value.operations }))
  const installedCards = installedEntries.map(value => {
    const connectors = value.connectors ?? []
    return {
      value,
      runtimes: [...new Set(connectors.map(connector => connector.runtime.name))],
      operations: connectors.flatMap(connector => connector.operations),
    }
  })
  const cards = [...catalogCards, ...installedCards]
  const availableRuntimes = (['browser', 'code', 'http'] as const).filter(runtime =>
    runtimeFilter === runtime || cards.some(card => card.runtimes.includes(runtime)),
  )
  const anyRss = onlyRss || cards.some(card => card.operations.some(operation => operation.subscribable === true))

  function matchesFilters({ value, runtimes, operations }: {
    value: Pick<PluginCatalogEntry, 'name' | 'id' | 'publisher' | 'summary'>
    runtimes: string[]
    operations: PluginOperation[]
  }) {
    if (runtimeFilter !== 'all' && !runtimes.includes(runtimeFilter)) return false
    if (onlyRss && !operations.some(operation => operation.subscribable === true)) return false
    return [value.name, value.id, value.publisher, value.summary, ...operations.map(operation => `${operation.title} ${operation.id}`)]
      .join(' ').toLowerCase().includes(query)
  }

  const filteredCatalog = catalogCards.filter(matchesFilters)
  const filteredInstalled = installedCards.filter(matchesFilters)

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % PLUGIN_TABS.length; break
      case 'ArrowLeft': next = (index + PLUGIN_TABS.length - 1) % PLUGIN_TABS.length; break
      case 'Home': next = 0; break
      case 'End': next = PLUGIN_TABS.length - 1; break
      default: return
    }
    event.preventDefault()
    setTab(PLUGIN_TABS[next]!.id)
    tabButtons.current[next]?.focus()
  }

  function handleCompleted(result: InstalledPlugin, action: PluginAction) {
    const verb = PLUGIN_ACTION_LABELS[action]
    if (action === 'install') {
      setNotice({
        text: `已安装「${result.name}」${result.version}（已启用 ${result.enabled_capabilities.length} 项能力）。`,
        connectorId: result.connector_id,
        pluginName: result.name,
      })
    } else if (action === 'reconfigure') {
      setNotice({
        text: `已更新「${result.name}」的启用能力（当前 ${result.enabled_capabilities.length} 项）。`,
        connectorId: result.connector_id,
        pluginName: result.name,
      })
    } else {
      setNotice({ text: `已${verb}「${result.name}」${result.version}。` })
    }
    setSession(null)
    void qc.invalidateQueries({ queryKey: ['plugin-releases'] })
    void qc.invalidateQueries({ queryKey: ['plugins'] })
    void qc.invalidateQueries({ queryKey: ['connectors'] })
    void qc.invalidateQueries({ queryKey: ['connections'] })
  }

  const hasFilters = Boolean(query || runtimeFilter !== 'all' || onlyRss)
  const showEmpty = (tab === 'installed' ? installed.data : catalog.data && installed.data)
    && filteredCatalog.length === 0 && filteredInstalled.length === 0
  const emptyMessage = {
    all: '暂无插件。刷新目录或导入插件后即可查看。',
    installed: '暂无已安装插件。可切换到「未安装」安装插件，或直接导入插件。',
    uninstalled: '暂无未安装的插件。',
  }[tab]

  return (
    <section className="plugins-page">
      <div className="section-head">
        <div>
          <h1>插件市场</h1>
          <p className="muted">安装并管理平台连接器插件；安装后可在「连接」中为同一平台添加多个账号并配置授权。</p>
        </div>
        <button type="button" className="primary" onClick={() => setSession({ kind: 'import' })}>
          <Icon name="upload" />导入插件
        </button>
      </div>

      {notice && (
        <div className="inline-notice plugin-success-notice" role="status">
          <Icon name="check" />
          <p>{notice.text}</p>
          {notice.connectorId ? (
            <Link
              className="button primary"
              to="/connections"
              search={{ create: notice.connectorId }}
            >
              <Icon name="add" />为「{notice.pluginName ?? '此平台'}」创建连接
            </Link>
          ) : (
            <Link to="/connections">前往连接</Link>
          )}
        </div>
      )}

      <div className="plugin-tabs" role="tablist" aria-label="插件安装状态">
        {PLUGIN_TABS.map(({ id, label }, index) => (
          <button
            key={id}
            id={`${formId}-tab-${id}`}
            ref={element => { tabButtons.current[index] = element }}
            type="button"
            role="tab"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            className="plugin-tab-btn"
            onClick={() => setTab(id)}
            onKeyDown={event => moveTab(event, index)}
          >
            {label}
            {counts[id] !== undefined && <span className="plugin-tab-count">{counts[id]}</span>}
          </button>
        ))}
      </div>

      <div className="plugin-panel" role="tabpanel" aria-labelledby={`${formId}-tab-${tab}`}>
        <div className="plugin-toolbar">
          <label className="plugin-search" htmlFor={`${formId}-search`}>
            搜索插件
            <input
              id={`${formId}-search`}
              name="plugin_search"
              type="search"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder="搜索名称、发布者或能力"
            />
          </label>
          <button
            type="button"
            className="plugin-refresh-btn"
            disabled={refresh.isPending || catalog.isFetching}
            onClick={() => refresh.mutate()}
          >
            <Icon name="refresh" />{refresh.isPending ? '正在刷新目录…' : '刷新目录'}
          </button>
        </div>

        {(availableRuntimes.length > 1 || anyRss || hasFilters) && (
          <div className="plugin-filter-chips" role="group" aria-label="筛选插件">
            <button
              type="button"
              className="plugin-chip"
              aria-pressed={runtimeFilter === 'all'}
              onClick={() => setRuntimeFilter('all')}
            >
              全部运行时
            </button>
            {availableRuntimes.map(rt => (
              <button
                key={rt}
                type="button"
                className="plugin-chip"
                aria-pressed={runtimeFilter === rt}
                onClick={() => setRuntimeFilter(current => (current === rt ? 'all' : rt))}
              >
                <Icon name={runtimeIcon(rt)} size={13} />
                {formatPluginRuntime(rt)}
              </button>
            ))}
            {anyRss && (
              <button
                type="button"
                className="plugin-chip"
                aria-pressed={onlyRss}
                onClick={() => setOnlyRss(v => !v)}
              >
                <Icon name="subscriptions" size={13} />支持 RSS
              </button>
            )}
            {hasFilters && (
              <button
                type="button"
                className="text-button"
                onClick={() => { setSearch(''); setRuntimeFilter('all'); setOnlyRss(false) }}
              >
                清空筛选
              </button>
            )}
          </div>
        )}

        {refresh.isPending && <p role="status">正在刷新插件目录…</p>}
        {refresh.isError && <p className="error-text" role="alert">刷新目录失败：{describeAuthError(refresh.error)}</p>}
        {tab !== 'installed' && catalog.isPending && <p role="status">正在读取目录…</p>}
        {catalog.data?.catalog_error && (
          <p className="error-text" role="alert">
            插件目录加载失败：{catalog.data.catalog_error.error}。已安装插件仍可使用，请检查目录后点击“刷新目录”。
          </p>
        )}
        {catalog.isError && (
          <p className="error-text" role="alert">
            读取目录失败：{describeAuthError(catalog.error)}{' '}
            <button type="button" onClick={() => void catalog.refetch()}>重试</button>
          </p>
        )}

        {installed.isPending && <p role="status">正在读取插件安装状态…</p>}
        {installed.isError && <p className="error-text" role="alert">
          读取安装状态失败：{describeAuthError(installed.error)}{' '}
          <button type="button" onClick={() => void installed.refetch()}>重试</button>
        </p>}
        {showEmpty && (
          <div className="card">
            <p className="muted">{hasFilters ? '当前搜索或筛选条件下没有匹配的插件。' : emptyMessage}</p>
          </div>
        )}

        <div className="secondary-extension-grid">
          {filteredCatalog.map(({ value, runtimes }) => {
            const installedMatch = installedById.get(value.id)
            const hasUpgrade = Boolean(installedMatch && comparePluginVersions(value.version, installedMatch.version) > 0)
            const hasHighRisk = value.operations.some(op => op.high_risk === true)
            const hasRss = value.operations.some(op => op.subscribable === true)
            const eligibleCount = value.operations.filter(op => op.eligible).length

            return (
              <article className="card plugin-card" key={value.id}>
                <div className="plugin-card-head">
                  <div className="plugin-card-title-wrap">
                    <h2 className="card-title">{value.name}</h2>
                    <p className="muted small mono">{value.id} · v{value.version}</p>
                  </div>
                  <div className="plugin-card-badges">
                    {installedMatch && <span className="status status-ok">已安装 v{installedMatch.version}</span>}
                    {hasUpgrade && <span className="status status-accent">可升级</span>}
                    {value.signed === true ? (
                      <span className="status status-ok" title="签名已通过主机信任验证">
                        <Icon name="verify" size={12} />已验签
                      </span>
                    ) : value.signed === false ? (
                      <span className="status status-warn">未签名</span>
                    ) : null}
                  </div>
                </div>

                {value.summary && <p className="plugin-card-summary">{value.summary}</p>}

                <div className="plugin-card-meta">
                  {runtimes.map(rt => (
                    <span key={rt} className={`status ${value.runtime.available ? 'status-muted' : 'status-error'}`}>
                      <Icon name={runtimeIcon(rt)} size={12} />
                      {formatPluginRuntime(rt)}
                    </span>
                  ))}
                  <span className="status status-muted">{eligibleCount} 项能力</span>
                  {hasRss && (
                    <span className="status status-accent">
                      <Icon name="subscriptions" size={12} />支持 RSS
                    </span>
                  )}
                  {hasHighRisk && (
                    <span className="status status-warn">
                      <Icon name="warning" size={12} />含高危能力
                    </span>
                  )}
                </div>

                {!value.runtime.available && (
                  <p className="error-text small">{value.runtime.reason ?? '运行时不可用'}</p>
                )}

                <div className="plugin-card-footer">
                  <span className="muted small">
                    {value.publisher ? `发布者：${value.publisher}` : '本地目录发行版'}
                  </span>
                  <div className="plugin-card-actions">
                    {!installedMatch ? (
                      <button
                        type="button"
                        className="primary"
                        disabled={!installed.data}
                        onClick={() => setSession({ kind: 'catalog-install', entry: value })}
                      >
                        安装
                      </button>
                    ) : hasUpgrade ? (
                      <>
                        <button
                          type="button"
                          className="primary"
                          onClick={() => setSession({ kind: 'catalog-upgrade', entry: value, plugin: installedMatch })}
                        >
                          <Icon name="upgrade" size={14} />升级到 {value.version}
                        </button>
                        <button
                          type="button"
                          onClick={() => setSession({ kind: 'reconfigure', plugin: installedMatch })}
                        >
                          调整能力
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => setSession({ kind: 'reconfigure', plugin: installedMatch })}
                        >
                          <Icon name="sliders" size={14} />调整能力
                        </button>
                        <Link
                          className="button"
                          to="/connections"
                          search={{ create: installedMatch.connector_id }}
                        >
                          <Icon name="add" size={14} />新建连接
                        </Link>
                      </>
                    )}
                  </div>
                </div>
              </article>
            )
          })}
          {filteredInstalled.map(({ value, runtimes }) => {
            const catalogMatch = catalogById.get(value.id)
            const catalogUpgrade = catalogMatch && comparePluginVersions(catalogMatch.version, value.version) > 0 ? catalogMatch : null
            const totalEligible = value.connectors
              ? value.connectors.reduce((sum, c) => sum + c.operations.filter(op => op.eligible).length, 0)
              : value.enabled_capabilities.length

            return (
              <article className="card plugin-card" key={value.id}>
                <div className="plugin-card-head">
                  <div className="plugin-card-title-wrap">
                    <h2 className="card-title">{value.name}</h2>
                    <p className="muted small mono">{value.id} · v{value.version}</p>
                  </div>
                  <div className="plugin-card-badges">
                    <span className={`status ${value.status === 'active' ? 'status-ok' : value.status === 'disabled' ? 'status-warn' : 'status-error'}`}>
                      {value.status === 'active' ? '已启用' : value.status === 'disabled' ? '已停用' : '已隔离'}
                    </span>
                    {value.signed === true && (
                      <span className="status status-ok">
                        <Icon name="verify" size={12} />已验签
                      </span>
                    )}
                  </div>
                </div>

                <div className="plugin-card-meta">
                  {runtimes.map(rt => (
                    <span key={rt} className="status status-muted">
                      <Icon name={runtimeIcon(rt)} size={12} />{formatPluginRuntime(rt)}
                    </span>
                  ))}
                  <span className="status status-accent">
                    已启用 {value.enabled_capabilities.length}{totalEligible > 0 ? ` / ${totalEligible}` : ''} 项能力
                  </span>
                  {value.publisher && <span className="muted small">发布者：{value.publisher}</span>}
                </div>

                {catalogUpgrade && value.status !== 'quarantined' && (
                  <div className="inline-notice">
                    <Icon name="upgrade" />
                    <p>目录已有新版本 {catalogUpgrade.version} 可升级。</p>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => setSession({ kind: 'catalog-upgrade', entry: catalogUpgrade, plugin: value })}
                    >
                      升级到 {catalogUpgrade.version}
                    </button>
                  </div>
                )}

                {value.status === 'quarantined' && (
                  <p className="error-text small">此发行版未通过完整性或信任验证，无法启用。请清理关联连接或资源后移除。</p>
                )}
                {value.error && <p className="error-text small">{value.error}</p>}

                <details className="plugin-installed-details">
                  <summary>连接器与发行摘要</summary>
                  <p className="plugin-digest mono small">{value.digest}</p>
                  {(value.connectors ?? [{ connector_id: value.connector_id, title: value.name }]).map(connector => (
                    <p key={connector.connector_id} className="small">
                      {connector.title} <code>{connector.connector_id}</code>
                    </p>
                  ))}
                </details>

                <div className="plugin-installed-actions">
                  <div className="plugin-card-actions">
                    {value.status !== 'quarantined' && (
                      <button
                        type="button"
                        className="primary"
                        onClick={() => setSession({ kind: 'reconfigure', plugin: value })}
                      >
                        <Icon name="sliders" size={14} />调整能力
                      </button>
                    )}
                    {value.status === 'active' && (
                      <Link
                        className="button"
                        to="/connections"
                        search={{ create: value.connector_id }}
                      >
                        <Icon name="add" size={14} />新建连接
                      </Link>
                    )}
                  </div>
                  <div className="plugin-card-actions">
                    {value.status === 'active' && (
                      <button type="button" onClick={() => setSession({ kind: 'lifecycle', action: 'disable', plugin: value })}>
                        停用
                      </button>
                    )}
                    {value.status === 'disabled' && (
                      <button type="button" onClick={() => setSession({ kind: 'lifecycle', action: 'enable', plugin: value })}>
                        启用
                      </button>
                    )}
                    {value.status !== 'quarantined' && (
                      <>
                        <button type="button" onClick={() => setSession({ kind: 'manual-replace', action: 'upgrade', plugin: value })}>
                          手动升级/替换
                        </button>
                        <button type="button" onClick={() => setHistoryPlugin(value)}>
                          历史版本
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="danger"
                      onClick={() => setSession({ kind: 'lifecycle', action: 'remove', plugin: value })}
                    >
                      移除
                    </button>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      </div>

      <details className="plugin-boundaries field-help">
        <summary>安全边界说明</summary>
        <ul className="plugin-boundary-list">
          <li>能力与格式：YAML/JSON 源文件包与 OpenAPI 3.0 导入仅支持单个声明式只读 HTTP 连接器；经签名验证的 .ogp 归档包可包含 HTTP、沙箱代码或受控浏览器连接器。</li>
          <li>签名与信任：目录签名信任与发布者签名信任相互独立；手动粘贴的源文件包其发布者名称仅为自声明。</li>
          <li>运行隔离与权限：代码插件在 Linux 隔离沙箱中运行，浏览器插件经隔离代理执行；安装插件不会自动授予连接凭据或客户端权限。</li>
          <li>计划与变更：操作计划 10 分钟内有效且不跨重启保留；高危非只读能力默认不勾选且受审批策略保护；被连接引用的发行版无法直接移除，最多保留 5 个历史版本。</li>
        </ul>
      </details>

      {historyPlugin && (
        <PageDialog title={`${historyPlugin.name} 历史版本`} onClose={() => setHistoryPlugin(null)}>
          <p className="muted small">
            最多保留 5 个历史发行版。已有连接要求能力选择、运行时声明与编译契约一致，仅允许顶层版本号不同；确认后会等待当前调用结束。
          </p>
          {history.isPending && <p role="status">正在读取历史版本…</p>}
          {history.isError && (
            <p className="error-text" role="alert">
              读取失败：{describeAuthError(history.error)}{' '}
              <button type="button" onClick={() => void history.refetch()}>重试</button>
            </p>
          )}
          {history.data?.releases.length === 0 && <p className="muted">暂无可回滚的历史发行版。</p>}
          <div className="plugin-history-list">
            {history.data?.releases.map(release => (
              <article className="card plugin-history-item" key={release.digest}>
                <div className="card-row">
                  <h3>v{release.version}</h3>
                  <span className="status status-muted">{release.enabled_capabilities.length} 项能力</span>
                </div>
                <p className="plugin-digest mono small muted">{release.digest}</p>
                <button
                  type="button"
                  onClick={() => {
                    const target = historyPlugin
                    setHistoryPlugin(null)
                    setSession({
                      kind: 'rollback',
                      plugin: target,
                      targetDigest: release.digest,
                      targetVersion: release.version,
                    })
                  }}
                >
                  <Icon name="rollback" size={14} />回滚到此版本
                </button>
              </article>
            ))}
          </div>
        </PageDialog>
      )}

      {session && (
        <PluginPlanDialog
          session={session}
          onClose={() => setSession(null)}
          onCompleted={handleCompleted}
        />
      )}
    </section>
  )
}
