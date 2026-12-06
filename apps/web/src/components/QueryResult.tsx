import { useEffect, useState } from 'react'
import type { Envelope } from '../lib/api'
import { useResultCapability, type ResultCapability } from '../lib/use-result-capability'
import { StatusBadge } from './StatusBadge'
import { ExecutionTrace } from './ExecutionTrace'
import { QueryRequestError } from '../lib/execution'
import { describeAuthError } from '../lib/http'
import { ResultData } from './ResultData'
import { Icon } from './Icon'
import './QueryResult.css'

function timeText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function detailTimeText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value || '时间未知' : date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

function CopyJsonButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const timer = window.setTimeout(() => setState('idle'), 1800)
    return () => window.clearTimeout(timer)
  }, [state])

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setState('copied')
    } catch {
      setState('failed')
    }
  }

  return (
    <button
      type="button"
      className="result-copy-button"
      aria-label={label}
      onClick={() => void copy()}
    >
      <Icon name={state === 'copied' ? 'check' : 'copy'} size={13} />
      {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
    </button>
  )
}

export function QueryResult({ envelope, title, capability, showData = true }: { envelope: Envelope; title?: string; capability?: ResultCapability; showData?: boolean }) {
  const definition = useResultCapability(envelope, capability, showData)
  const details = envelope.error?.details
  const nextStep = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>)['next_step'] : undefined
  const hasData = envelope.outcome !== 'error' && envelope.data !== undefined && envelope.data !== null
  const dataJson = hasData ? JSON.stringify(envelope.data, null, 2) : ''
  const fieldCount = Object.keys(envelope.fields).length
  const fieldsJson = fieldCount > 0 ? JSON.stringify(envelope.fields, null, 2) : ''
  const hasBody = Boolean(envelope.error || envelope.outcome === 'error' || (showData && hasData) || envelope.warnings.length > 0)

  return <div className="query-result result-summary" role="group" aria-label="查询结果">
    <div className="query-result-surface">
      <div className={`query-result-head${hasBody ? ' has-body' : ''}`}>
        <div className="query-result-heading">
          <strong>{title ?? envelope.source.connection_label}</strong>
          <p className="query-result-meta">
            {title ? `${envelope.source.connection_label} · ` : ''}
            {hasData ? '数据于' : '查询于'} {timeText(hasData ? envelope.data_time : envelope.queried_at)} · {envelope.cache?.hit ? '缓存' : '本次查询'}
          </p>
        </div>
        <StatusBadge status={envelope.outcome === 'success' ? 'ok' : envelope.outcome} />
      </div>
      {hasBody && <div className="query-result-body">
        {envelope.error && <div className="query-error" role="alert"><p className="error-text">{envelope.error.message || '查询未完成，请查看执行过程。'}</p><code className="query-error-code">{envelope.error.code}</code>{typeof nextStep === 'string' && nextStep.trim() && <p className="muted small">下一步：{nextStep}</p>}</div>}
        {envelope.outcome === 'error' && !envelope.error && <p className="error-text" role="alert">查询失败，服务未返回具体原因。</p>}
        {showData && <ResultData key={`data:${envelope.execution?.id ?? envelope.queried_at}`} envelope={envelope}
          {...(definition ? { schema: definition.output } : {})}
          {...(definition?.presentation ? { presentation: definition.presentation } : {})} />}
        {envelope.warnings.length === 1 ? <p className="muted small">{envelope.warnings[0]}</p> : envelope.warnings.length > 1 ? <details className="result-warnings"><summary>{envelope.warnings.length} 条提示</summary>{envelope.warnings.map((warning, index) => <p className="muted small" key={index}>{warning}</p>)}</details> : null}
      </div>}
    </div>
    <div className="query-result-diagnostics">
      <ExecutionTrace key={`trace:${envelope.execution?.id ?? envelope.queried_at}`} {...(envelope.execution ? { trace: envelope.execution } : {})} failed={envelope.outcome === 'error'} />
      <details className="result-details" open={definition?.presentation?.type === 'json'}>
        <summary>
          <span>详细数据</span>
          <span className="muted small mono">{envelope.source.capability_id}</span>
        </summary>
        <div className="result-details-body">
          <div className="result-details-meta">
            <span className="result-details-meta-item">
              <span className="result-details-meta-label">能力</span>
              <code className="result-details-meta-value mono">{envelope.source.capability_id}</code>
            </span>
            <span className="result-details-meta-item">
              <span className="result-details-meta-label">数据时间</span>
              <time className="result-details-meta-value" dateTime={envelope.data_time} title={envelope.data_time}>{detailTimeText(envelope.data_time)}</time>
            </span>
            <span className="result-details-meta-item">
              <span className="result-details-meta-label">查询时间</span>
              <time className="result-details-meta-value" dateTime={envelope.queried_at} title={envelope.queried_at}>{detailTimeText(envelope.queried_at)}</time>
            </span>
            {envelope.error && (
              <span className="result-details-meta-item">
                <span className="result-details-meta-label">错误码</span>
                <code className="result-details-meta-value mono">{envelope.error.code}</code>
              </span>
            )}
          </div>
          {hasData ? (
            <div className="result-json-block">
              <div className="result-json-head">
                <span className="result-json-title">返回数据 (JSON)</span>
                <CopyJsonButton text={dataJson} label="复制返回数据" />
              </div>
              <pre className="envelope">{dataJson}</pre>
            </div>
          ) : (
            <p className="muted small">此次查询未产生数据。</p>
          )}
          {fieldCount > 0 && (
            <details className="result-fields-meta">
              <summary>
                <span>字段元信息（{fieldCount} 项）</span>
                <span className="muted small">敏感度 / 来源 / 状态</span>
              </summary>
              <div className="result-fields-meta-body">
                <div className="result-json-block">
                  <div className="result-json-head">
                    <span className="result-json-title">字段元信息 (JSON)</span>
                    <CopyJsonButton text={fieldsJson} label="复制字段元信息" />
                  </div>
                  <pre className="envelope">{fieldsJson}</pre>
                </div>
              </div>
            </details>
          )}
        </div>
      </details>
    </div>
  </div>
}

export function QueryRequestFailure({ error }: { error: unknown }) {
  const requestError = error instanceof QueryRequestError ? error : undefined
  return <div className="query-request-failure">
    <div className="query-error" role="alert"><p className="error-text">调用失败：{describeAuthError(error)}</p>
      {requestError?.code && <code className="query-error-code">{requestError.code}</code>}
      {requestError?.nextStep && <p className="muted small">下一步：{requestError.nextStep}</p>}
    </div>
    <ExecutionTrace {...(requestError ? { trace: requestError.execution } : {})} failed />
  </div>
}
