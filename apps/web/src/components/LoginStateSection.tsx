import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ConnectionHealth } from '@owngate/core'
import { api, type CookieImportResult } from '../lib/api'
import { parseCookieJson, type CookieItem } from '../lib/cookies'
import { describeAuthError } from '../lib/http'
import { invalidateConnectionStatus } from '../lib/connection-status'
import { StatusBadge } from './StatusBadge'
import { HelpTip } from './HelpTip'
import { PageDialog } from './PageDialog'

function formatProbeTime(value: string | null | undefined): string {
  if (!value) return '尚未探活'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function LoginStateSection({
  id,
  health,
  lastProbedAt,
  onUpdated,
}: {
  id: string
  health?: ConnectionHealth
  lastProbedAt?: string | null
  onUpdated: () => void
}) {
  const qc = useQueryClient()
  const cookieInputId = useId()
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [importing, setImporting] = useState(false)
  const [text, setText] = useState('')
  const [localError, setLocalError] = useState('')
  const [imported, setImported] = useState<CookieImportResult | null>(null)

  const refreshConnections = () => {
    if (!mounted.current) return
    onUpdated()
    void invalidateConnectionStatus(qc)
  }

  const probe = useMutation({
    mutationFn: () => api.probe(id),
    onSuccess: refreshConnections,
  })

  const importCookies = useMutation({
    mutationFn: (cookies: CookieItem[]) => api.importCookies(id, cookies),
    onSuccess: (r) => {
      if (!mounted.current) return
      // 导入成功后清掉输入框，cookie 值不在页面上停留
      setText('')
      setImported(r)
      refreshConnections()
    },
  })

  const closeImport = () => {
    setImporting(false)
    setText('')
    setLocalError('')
    setImported(null)
    importCookies.reset()
  }

  return (
    <div className="card connection-login">
        <div className="card-row">
          <div className="connection-inline-title"><h2 className="card-title">登录态</h2><HelpTip label="登录态说明">检测该连接在服务器浏览器中是否仍处于登录状态。需要登录时，使用上方「打开远程登录」。</HelpTip></div>
          <button aria-label="立即检测登录态" onClick={() => probe.mutate()} disabled={probe.isPending}>
            {probe.isPending ? '检测中…' : '检测登录态'}
          </button>
        </div>
        <div className="login-state-summary">
          <div className="card-row">
            <StatusBadge status={probe.data?.status ?? health?.status ?? 'unverified'} />
            <span className="muted small">
              上次探活：{lastProbedAt ? <time dateTime={lastProbedAt}>{formatProbeTime(lastProbedAt)}</time> : '尚未探活'}
            </span>
          </div>
          {(probe.data?.reason ?? health?.reason) && (
            <p className="muted small">{probe.data?.reason ?? health?.reason}</p>
          )}
        </div>
        {probe.isError && <p className="error-text">检测失败：{describeAuthError(probe.error)}</p>}
      <div className="connection-cookie-import"><button type="button" className="link" onClick={() => setImporting(true)}>导入已有登录态</button></div>
      {importing && <PageDialog title="导入已有登录态" onClose={closeImport} dismissible={!importCookies.isPending}>
      <form
        className="form connection-dialog-form"
        aria-label="导入已有登录态"
        onSubmit={(e) => {
          e.preventDefault()
          setLocalError('')
          setImported(null)
          const parsed = parseCookieJson(text)
          if (!parsed.ok) return setLocalError(parsed.error)
          importCookies.mutate(parsed.cookies)
        }}
      >
        <div>
          <div className="connection-inline-title"><p className="card-title">导入 Cookie</p><HelpTip label="导入登录态说明">
            适合服务器登录会触发异地验证的平台：在自己电脑上登录后用浏览器扩展导出 cookie（JSON 数组），粘贴到这里。需要二次验证。
          </HelpTip></div>
        </div>
        <label htmlFor={cookieInputId}>
          cookie JSON
          <textarea
            id={cookieInputId}
            name="cookies"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={6}
            spellCheck={false}
            autoComplete="off"
            disabled={importCookies.isPending}
            placeholder='[{"name": "session", "value": "…", "domain": ".example.com", "path": "/"}]'
          />
        </label>
        {localError && <p className="error-text">{localError}</p>}
        {importCookies.isError && (
          <p className="error-text">导入失败：{describeAuthError(importCookies.error)}</p>
        )}
        {imported && (
          <div>
            <p className={imported.logged_in ? 'card-title status-ok-text' : 'card-title'}>
              {imported.logged_in ? '✓ 已识别为登录状态' : '已导入，但未识别为登录状态'}
            </p>
            {!imported.logged_in && (
              <p className="muted small">下一步：确认导出时已登录，且包含清单声明的登录 cookie。</p>
            )}
            <ul className="plain-list small">
              {imported.cookies.map((c) => (
                <li key={`${c.domain}|${c.name}`} className="mono">
                  {c.name} <span className="muted">· {c.domain}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="card-actions">
          <button className="primary" type="submit" disabled={importCookies.isPending}>
            {importCookies.isPending ? '导入中…' : '导入'}
          </button>
          <button type="button" disabled={importCookies.isPending} onClick={closeImport}>{imported ? '完成' : '取消'}</button>
        </div>
      </form>
      </PageDialog>}
    </div>
  )
}
