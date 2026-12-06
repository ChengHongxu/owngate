import { useDeferredValue, useEffect, useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { api, type Connection } from '../lib/api'
import { StatusBadge } from '../components/StatusBadge'
import { SchemaFields } from '../components/SchemaFields'
import { configFields, parseFields } from '../lib/schema-fields'
import {
  availablePlatformFilters,
  connectorTransportLabel,
  filterConnections,
  filterConnectors,
  groupConnectionsByPlatform,
  invalidateConnectionStatus,
  resolveAccountIdentity,
  resolvePlatformTitle,
} from '../lib/connection-status'
import { QueryFailure } from '../components/RequestFeedback'
import { HelpTip } from '../components/HelpTip'
import { PageDialog } from '../components/PageDialog'
import { DeleteConnectionDialog } from '../components/DeleteConnectionDialog'
import { Icon } from '../components/Icon'
import './spatial-primary.css'

export function ConnectionsPage({ onOpen }: { onOpen: (id: string) => void }) {
  const qc = useQueryClient()
  const filterId = useId()
  const [initialConnectorId, setInitialConnectorId] = useState<string | undefined>(() => {
    if (typeof window === 'undefined') return undefined
    const param = new URLSearchParams(window.location.search).get('create')?.trim()
    return param || undefined
  })
  const [adding, setAdding] = useState(() => Boolean(initialConnectorId))
  const [deleting, setDeleting] = useState<Connection | null>(null)
  const [search, setSearch] = useState('')
  const [platformFilter, setPlatformFilter] = useState('')
  const [viewMode, setViewMode] = useState<'grouped' | 'flat'>('grouped')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const deferredSearch = useDeferredValue(search)

  useEffect(() => {
    if (!initialConnectorId || typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (url.searchParams.has('create')) {
      url.searchParams.delete('create')
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }
  }, [initialConnectorId])

  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: api.listConnections,
  })
  const connectors = useQuery({
    queryKey: ['connectors'],
    queryFn: api.listConnectors,
  })

  if (connections.isPending) return <p className="muted">正在读取连接…</p>
  if (connections.isError) {
    return <QueryFailure title="连接加载失败" error={connections.error} retry={() => { void connections.refetch() }} pending={connections.isFetching} />
  }

  const list = connections.data.connections
  const connectorList = connectors.data?.connectors
  const noInstalledConnectors = Boolean(connectorList && connectorList.length === 0)
  const platformOptions = availablePlatformFilters(list, connectorList)
  const activePlatforms = platformOptions.filter((option) => option.count > 0)
  const filtered = filterConnections(list, {
    query: deferredSearch,
    connectorId: platformFilter,
    ...(connectorList ? { connectors: connectorList } : {}),
  })
  const grouped = groupConnectionsByPlatform(filtered, connectorList)
  const hasFilter = Boolean(search.trim() || platformFilter)
  const openAdd = (connectorId?: string) => {
    setInitialConnectorId(connectorId)
    setAdding(true)
  }
  const toggleGroupCollapsed = (connectorId: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [connectorId]: !prev[connectorId] }))
  }

  return (
    <section className="connections-page">
      <div className="section-head">
        <h1>连接</h1>
        <button type="button" className={list.length === 0 && noInstalledConnectors ? undefined : 'primary'} onClick={() => openAdd()}>
          <Icon name="add" />添加连接
        </button>
      </div>

      {adding && (
        <AddConnectionForm
          {...(initialConnectorId ? { initialConnectorId } : {})}
          onCancel={() => { setAdding(false); setInitialConnectorId(undefined) }}
          onDone={(connection) => {
            setAdding(false)
            setInitialConnectorId(undefined)
            void invalidateConnectionStatus(qc)
            onOpen(connection.id)
          }}
        />
      )}

      {deleting && (
        <DeleteConnectionDialog
          connection={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => setDeleting(null)}
        />
      )}

      {list.length > 0 && (
        <div className="panel filter-bar connections-filter-bar">
          <label htmlFor={`${filterId}-search`}>
            搜索连接
            <input
              id={`${filterId}-search`}
              name="connection_search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="按连接名、ID、平台或账号筛选"
            />
          </label>
          <label htmlFor={`${filterId}-platform`}>
            按平台筛选
            <select
              id={`${filterId}-platform`}
              name="connector_id"
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
            >
              <option value="">全部平台（{list.length}）</option>
              {platformOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.title}{option.count > 0 ? `（${option.count}）` : ''}
                </option>
              ))}
            </select>
          </label>
          {hasFilter && (
            <button type="button" onClick={() => { setSearch(''); setPlatformFilter('') }}>
              清空筛选
            </button>
          )}
          <div className="connections-view-toggle" role="group" aria-label="连接显示方式">
            <button type="button" aria-pressed={viewMode === 'grouped'} onClick={() => setViewMode('grouped')}>
              按平台分组
            </button>
            <button type="button" aria-pressed={viewMode === 'flat'} onClick={() => setViewMode('flat')}>
              全部平铺
            </button>
          </div>
          {activePlatforms.length > 1 && activePlatforms.length <= 12 && (
            <div className="connections-platform-chips" role="group" aria-label="快速按平台切换">
              <button
                type="button"
                className="connections-platform-chip"
                aria-pressed={platformFilter === ''}
                onClick={() => setPlatformFilter('')}
              >
                全部 ({list.length})
              </button>
              {activePlatforms.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="connections-platform-chip"
                  aria-pressed={platformFilter === option.id}
                  onClick={() => setPlatformFilter(platformFilter === option.id ? '' : option.id)}
                >
                  {option.title} ({option.count})
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {list.length === 0 ? (
        noInstalledConnectors ? (
          <div className="card">
            <p className="card-title">尚未安装平台插件</p>
            <p className="muted">尚未安装任何平台插件。OwnGate 本体不内置平台，请先前往插件市场安装或导入插件。</p>
            <div className="card-actions">
              <Link className="button primary" to="/plugins">
                <Icon name="plugins" />前往插件市场
              </Link>
            </div>
          </div>
        ) : (
          <div className="card">
            <p className="card-title">还没有连接</p>
            <p className="muted">添加平台连接并完成授权，即可统一接入你的个人数字资产。</p>
          </div>
        )
      ) : filtered.length === 0 ? (
        <div className="card">
          <p className="card-title">没有匹配的连接</p>
          <p className="muted">请调整搜索关键词或平台筛选条件。</p>
          <div className="card-actions">
            <button type="button" onClick={() => { setSearch(''); setPlatformFilter('') }}>清空筛选</button>
          </div>
        </div>
      ) : viewMode === 'grouped' ? (
        <div className="connections-platform-groups">
          {grouped.map((group) => {
            const isCollapsed = collapsedGroups[group.connectorId] === true
            const canAddForPlatform = Boolean(connectorList?.some((c) => c.id === group.connectorId))
            return (
              <section className="connection-platform-group" key={group.connectorId} aria-label={`${group.title} 连接分组`}>
                <div className="connection-platform-group-head">
                  <div className="connection-platform-group-title">
                    <h2>{group.title}</h2>
                    <span className="connection-platform-count">{group.connections.length} 个连接</span>
                  </div>
                  <div className="connection-platform-group-actions">
                    {canAddForPlatform && (
                      <button type="button" onClick={() => openAdd(group.connectorId)}>
                        <Icon name="add" size={14} />添加此平台连接
                      </button>
                    )}
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleGroupCollapsed(group.connectorId)}
                    >
                      {isCollapsed ? '展开' : '收起'}
                    </button>
                  </div>
                </div>
                {!isCollapsed && (
                  <ul className="card-list connections-grid">
                    {group.connections.map((c) => (
                      <ConnectionCard
                        key={c.id}
                        conn={c}
                        platformTitle={group.title}
                        onOpen={() => onOpen(c.id)}
                        onRequestDelete={() => setDeleting(c)}
                      />
                    ))}
                  </ul>
                )}
              </section>
            )
          })}
        </div>
      ) : (
        <ul className="card-list connections-grid">
          {filtered.map((c) => (
            <ConnectionCard
              key={c.id}
              conn={c}
              platformTitle={resolvePlatformTitle(c, connectorList)}
              onOpen={() => onOpen(c.id)}
              onRequestDelete={() => setDeleting(c)}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

export function ConnectionCard({
  conn,
  platformTitle,
  onOpen,
  onRequestDelete,
}: {
  conn: Connection
  platformTitle?: string
  onOpen: () => void
  onRequestDelete: () => void
}) {
  const resolvedPlatform = platformTitle ?? resolvePlatformTitle(conn)
  const account = resolveAccountIdentity(conn)
  const subtitle = `${resolvedPlatform} · ${conn.id}`
  const fullTitle = resolvedPlatform !== conn.connector_id
    ? `${resolvedPlatform} (${conn.connector_id}) · ${conn.id}`
    : subtitle
  return (
    <li className="card">
      <div className="card-row connection-card-head">
        <div className="connection-card-meta">
          <p className="card-title">{conn.label}</p>
          <p className="muted small connection-card-subtitle" title={fullTitle}>{subtitle}</p>
          {account && (
            <p className="muted small connection-card-account" title={account}>
              <Icon name="user" size={13} />账号：{account}
            </p>
          )}
        </div>
        <StatusBadge status={conn.health.status} />
      </div>
      {conn.health.reason && <p className="muted small">{conn.health.reason}</p>}
      <div className="card-actions">
        <button type="button" onClick={onOpen}>查看<Icon name="forward" /></button>
        <button type="button" className="danger" aria-haspopup="dialog" onClick={onRequestDelete}><Icon name="trash" />删除</button>
      </div>
    </li>
  )
}

export function AddConnectionForm({
  onDone,
  onCancel,
  initialConnectorId,
}: {
  onDone: (connection: Connection) => void
  onCancel: () => void
  initialConnectorId?: string
}) {
  const formId = useId()
  const [connectorId, setConnectorId] = useState(() => initialConnectorId ?? '')
  const [connectorQuery, setConnectorQuery] = useState('')
  const [transportFilter, setTransportFilter] = useState('')
  const deferredConnectorQuery = useDeferredValue(connectorQuery)
  const [step, setStep] = useState(1)
  const [scope, setScope] = useState<'personal' | 'organization'>('personal')
  const [confirmed, setConfirmed] = useState(false)
  const [label, setLabel] = useState('')
  const [config, setConfig] = useState<Record<string, string>>({})

  const connectors = useQuery({ queryKey: ['connectors'], queryFn: api.listConnectors })
  const allConnectors = connectors.data?.connectors ?? []
  const noConnectors = Boolean(connectors.data && allConnectors.length === 0)
  const filteredConnectors = filterConnectors(allConnectors, {
    query: deferredConnectorQuery,
    transport: transportFilter,
  })
  const availableTransports = [...new Set(allConnectors.map((c) => c.transport).filter(Boolean))]
  const selectedConnector = allConnectors.find((c) => c.id === connectorId)
  const isConnectorFiltered = Boolean(connectorQuery.trim() || transportFilter)

  useEffect(() => {
    if (!connectors.data) return
    if (!allConnectors.some((connector) => connector.id === connectorId)) {
      setConnectorId(allConnectors[0]?.id ?? '')
      setConfig({})
    }
  }, [connectors.data, allConnectors, connectorId])

  useEffect(() => {
    if (!connectors.data || filteredConnectors.length === 0) return
    if (!filteredConnectors.some((connector) => connector.id === connectorId)) {
      setConnectorId(filteredConnectors[0]!.id)
      setConfig({})
    }
  }, [connectors.data, filteredConnectors, connectorId])

  // 当切换 connector 时，用默认值填充 config
  const fields = configFields(selectedConnector?.config)

  const create = useMutation({
    mutationFn: () => {
      if (!selectedConnector) throw new Error('请先选择可用的平台')
      const finalConfig = parseFields(fields, config)
      return api.createConnection({
        connector_id: connectorId,
        label: label.trim() || selectedConnector.title || connectorId,
        config: finalConfig,
        scope,
        ...(scope === 'organization' ? { confirm_organization: confirmed } : {}),
      })
    },
    onSuccess: onDone,
  })

  return (
    <PageDialog title="添加连接" onClose={onCancel} dismissible={!create.isPending}>
    <form
      className="form connection-create-form"
      aria-label="添加连接"
      onSubmit={(e) => {
        e.preventDefault()
        if (noConnectors || !selectedConnector) return
        if (step === 1) setStep(2)
        else create.mutate()
      }}
    >
      <div className="help-heading"><p className="muted small">第 {step} / 2 步</p><HelpTip label="添加连接说明">{step === 1 ? '先搜索并选择已安装的平台，再确认账户范围。' : '填写这个连接的名称与配置，下一步完成授权。'}</HelpTip></div>
      {noConnectors && (
        <div className="inline-notice" role="status">
          <p>尚未安装任何平台插件。OwnGate 本体不内置平台，请先前往插件市场安装或导入插件。</p>
        </div>
      )}
      {step === 1 && <>
      <div className="connector-picker">
        <div className="connector-picker-controls">
          <label htmlFor={`${formId}-connector-search`}>
            选择平台
            <input
              id={`${formId}-connector-search`}
              name="connector_search"
              type="search"
              value={connectorQuery}
              disabled={create.isPending || noConnectors || !connectors.data}
              onChange={(e) => setConnectorQuery(e.target.value)}
              placeholder={noConnectors ? '暂无已安装平台连接器' : '搜索已安装平台（按名称、连接方式或标识）'}
            />
          </label>
          {availableTransports.length > 1 && (
            <div className="connector-picker-chips" role="group" aria-label="按连接方式筛选平台">
              <button
                type="button"
                className="connector-picker-chip"
                aria-pressed={transportFilter === ''}
                onClick={() => setTransportFilter('')}
              >
                全部 ({allConnectors.length})
              </button>
              {availableTransports.map((transport) => {
                const count = allConnectors.filter((c) => c.transport === transport).length
                return (
                  <button
                    key={transport}
                    type="button"
                    className="connector-picker-chip"
                    aria-pressed={transportFilter === transport}
                    onClick={() => setTransportFilter(transportFilter === transport ? '' : transport)}
                  >
                    {connectorTransportLabel(transport)} ({count})
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {connectors.data && !noConnectors && (
          <>
            <div className="connector-picker-meta">
              <span>
                {isConnectorFiltered
                  ? `找到 ${filteredConnectors.length} / ${allConnectors.length} 个已安装平台`
                  : `共 ${allConnectors.length} 个已安装平台`}
              </span>
              {selectedConnector && <span>当前已选：{selectedConnector.title}</span>}
            </div>
            {filteredConnectors.length === 0 ? (
              <div className="connector-picker-empty">
                <p className="muted small">没有找到匹配的已安装平台。如果需要新平台，可前往插件市场安装。</p>
                <div className="card-actions">
                  <button type="button" onClick={() => { setConnectorQuery(''); setTransportFilter('') }}>清空搜索</button>
                  <Link className="button" to="/plugins" onClick={onCancel}>前往插件市场</Link>
                </div>
              </div>
            ) : (
              <fieldset className="connector-picker-fieldset">
                <legend>已安装平台列表</legend>
                {filteredConnectors.map((c) => {
                  const selected = c.id === connectorId
                  return (
                    <label
                      key={c.id}
                      htmlFor={`${formId}-connector-${c.id}`}
                      className={`connector-picker-item${selected ? ' is-selected' : ''}`}
                    >
                      <input
                        id={`${formId}-connector-${c.id}`}
                        name="connector_id"
                        type="radio"
                        value={c.id}
                        checked={selected}
                        disabled={create.isPending}
                        onChange={() => {
                          setConnectorId(c.id)
                          setConfig({})
                        }}
                      />
                      <span className="connector-picker-item-body">
                        <span className="connector-picker-item-head">
                          <strong>{c.title}</strong>
                          <span className="connector-picker-transport">{connectorTransportLabel(c.transport)}</span>
                        </span>
                        <span className="connector-picker-item-id">{c.id}</span>
                      </span>
                    </label>
                  )
                })}
              </fieldset>
            )}
          </>
        )}
      </div>

      <label htmlFor={`${formId}-scope`}>账户范围<select id={`${formId}-scope`} name="scope" value={scope} disabled={create.isPending || noConnectors} onChange={(e) => { setScope(e.target.value as typeof scope); setConfirmed(false) }}><option value="personal">个人账户</option><option value="organization">组织账户</option></select></label>
      {scope === 'organization' && <label htmlFor={`${formId}-confirm-org`} className="checkbox-label"><input id={`${formId}-confirm-org`} name="confirm_organization" type="checkbox" required disabled={create.isPending || noConnectors} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />我有权接入这个组织账户。组织连接不自动参与全部查询，也不会自动授权给任何客户端。</label>}
      </>}
      {step === 2 && <>
      {selectedConnector && (
        <div className="connector-selected-banner">
          <span>所选平台：<strong>{selectedConnector.title}</strong></span>
          <span className="muted small mono">{selectedConnector.id}</span>
        </div>
      )}
      <label htmlFor={`${formId}-label`}>
        名称
        <input
          id={`${formId}-label`}
          name="label"
          value={label}
          disabled={create.isPending || noConnectors}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="例如：我的主账户"
        />
      </label>
      <SchemaFields fields={fields} values={config} onChange={setConfig} disabled={create.isPending || noConnectors} />
      </>}
      {connectors.isError && <p className="error-text">无法读取可用平台，请稍后重试。</p>}
      {create.isError && (
        <p className="error-text">添加失败：{(create.error as Error).message}</p>
      )}
      <div className="card-actions">
        {noConnectors && (
          <Link className="button primary" to="/plugins" onClick={onCancel}>
            <Icon name="plugins" />前往插件市场
          </Link>
        )}
        {step === 2 && !noConnectors && <button type="button" disabled={create.isPending} onClick={() => setStep(1)}>上一步</button>}
        <button className={noConnectors ? undefined : 'primary'} type="submit" disabled={create.isPending || noConnectors || !selectedConnector || (scope === 'organization' && !confirmed)}>
          {create.isPending ? '添加中…' : step === 1 ? '继续填写配置' : '添加并继续授权'}
        </button>
        <button type="button" disabled={create.isPending} onClick={onCancel}>取消</button>
      </div>
    </form>
    </PageDialog>
  )
}
