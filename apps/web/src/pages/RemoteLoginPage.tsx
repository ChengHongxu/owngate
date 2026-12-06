import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, WheelEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api, openScreenSocket } from '../lib/api'
import { ApiError, STEP_UP_CANCELLED, describeAuthError } from '../lib/http'
import { isTerminalPhase, nextScreenPhase, screenPhaseAfterClose, screenPoint, SCREEN_POLL_INTERVAL_MS, type ScreenPhase } from '../lib/screen'
import { HelpTip } from '../components/HelpTip'
import { PageDialog } from '../components/PageDialog'
import { invalidateConnectionStatus } from '../lib/connection-status'

type Frame =
  | { type: 'frame'; data: string; ts: number; width: number; height: number }
  | { type: 'qr'; data: string | null; ts: number }

/**
 * 远程登录画面（设计方案 §4.4.3、§4.4.5）
 * - 登录页地址只取清单的 login.url，这里不能另填
 * - 交互帧：CDP screencast 的 JPEG 帧，画在主 canvas 上
 * - 二维码：独立的高清 PNG 快照，放大显示在旁边，便于手机扫码
 * - 每 2 秒轮询登录状态，success 时关闭画面
 */
export function RemoteLoginPage({ id, onBack }: { id: string; onBack: () => void }) {
  const qc = useQueryClient()
  const remoteInputId = useId()
  const [phase, setPhase] = useState<ScreenPhase>('connecting')
  const [message, setMessage] = useState('')
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [pageHealth, setPageHealth] = useState<string>('尚未检查')
  const [inputError, setInputError] = useState<{ code?: string; message: string } | null>(null)
  const [pageStatus, setPageStatus] = useState<{ origin: string; closed: boolean; pages: number } | null>(null)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [qrImage, setQrImage] = useState<string | null>(null)
  const [inputText, setInputText] = useState('')
  const attemptRef = useRef(0)
  const frameSequenceRef = useRef(0)
  const drawnFrameSequenceRef = useRef(0)
  const startRef = useRef<() => Promise<void>>(async () => {})

  function closeSocket() {
    const ws = wsRef.current
    wsRef.current = null
    if (ws) {
      ws.onclose = null
      ws.onerror = null
      ws.onmessage = null
      ws.close()
    }
  }

  // 进入页面自动打开远程登录画面；通过 0ms 定时器避开 StrictMode 双重挂载重复建流，并确保 StepUpDialog 已完成注册
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void startRef.current()
    }, 0)
    return () => {
      window.clearTimeout(timer)
      attemptRef.current++
      closeSocket()
    }
  }, [id])

  useEffect(() => {
    if (pageHealth !== '检查中…') return
    const timer = window.setTimeout(() => setPageHealth('诊断请求超时：未收到浏览器服务的结果。请重试；这不代表网页本身没有响应。'), 7_000)
    return () => window.clearTimeout(timer)
  }, [pageHealth])

  function checkPageHealth() {
    if (wsRef.current?.readyState !== WebSocket.OPEN) {
      setPageHealth('画面连接已断开，请重新打开远程登录。')
      return
    }
    setPageHealth('检查中…')
    wsRef.current.send(JSON.stringify({ type: 'diagnose' }))
  }

  // 画面打开后轮询登录状态
  useEffect(() => {
    if (phase !== 'live') return
    let stopped = false
    const timer = window.setInterval(() => {
      api
        .screenStatus(id)
        .then((s) => {
          if (stopped) return
          if (s.reason !== undefined) setMessage(s.reason)
          setPhase((p) => nextScreenPhase(p, s.status))
        })
        .catch(() => {
          // 单次轮询失败不打断画面，下一轮再试；401 由 api 层处理
        })
    }, SCREEN_POLL_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [phase, id])

  // 进入终态：关闭 socket；登录成功则刷新连接状态
  useEffect(() => {
    if (!isTerminalPhase(phase)) return
    closeSocket()
    if (phase === 'success') void invalidateConnectionStatus(qc)
  }, [phase, qc])

  async function start() {
    const attempt = ++attemptRef.current
    closeSocket()
    setPhase('connecting')
    setMessage('')
    setInputError(null)
    setPageStatus(null)
    setPageHealth('尚未检查')
    setQrImage(null)
    try {
      const { ws_path } = await api.openScreen(id)
      if (attemptRef.current !== attempt) return
      const ws = openScreenSocket(ws_path)
      wsRef.current = ws

      const isCurrentSocket = () => attemptRef.current === attempt && wsRef.current === ws
      ws.onopen = () => {
        if (isCurrentSocket()) setPhase((p) => (p === 'connecting' ? 'live' : p))
      }
      ws.onerror = () => {
        if (!isCurrentSocket()) return
        setPhase('error')
        setMessage('画面连接失败。下一步：检查 server 与 browser 容器是否都在运行。')
      }
      ws.onclose = () => {
        if (wsRef.current !== ws || attemptRef.current !== attempt) return
        wsRef.current = null
        setPhase((p) => (p === 'live' || p === 'connecting' ? 'checking' : p))
        void api.screenStatus(id).then((status) => {
          if (attemptRef.current !== attempt) return
          if (status.reason) setMessage(status.reason)
          setPhase((p) => p === 'checking' ? screenPhaseAfterClose(status.status) : p)
        }).catch(() => {
          if (attemptRef.current === attempt) setPhase((p) => p === 'checking' ? 'ended' : p)
        })
      }
      ws.onmessage = (ev) => {
        if (!isCurrentSocket()) return
        try {
          const msg = JSON.parse(ev.data as string) as { type: 'page_health'; state: string; ready?: string } | Frame | { type: 'input_error'; code?: string; message: string } | { type: 'page_status'; origin: string; closed: boolean; pages: number }
          if (msg.type === 'frame') drawFrame(msg, attempt, ws)
          else if (msg.type === 'qr') setQrImage(msg.data ? `data:image/png;base64,${msg.data}` : null)
          else if (msg.type === 'input_error') setInputError(msg)
          else if (msg.type === 'page_status') setPageStatus(msg)
          else if (msg.type === 'page_health') setPageHealth(msg.state === 'responsive' ? `页面响应正常（${msg.ready}）` : msg.state === 'unresponsive' ? '页面未响应：3 秒内无法读取页面状态。画面通道连接不代表网页正常。请结束后重新打开远程登录；刷新可能同样无响应。' : '页面无法访问，可能正在跳转或已关闭')
        } catch { /* Ignore malformed frames without interrupting login. */ }
      }
    } catch (e) {
      if (attemptRef.current !== attempt) return
      if (e instanceof ApiError && e.code === STEP_UP_CANCELLED) {
        setPhase('idle')
        setMessage('已取消二次验证，尚未打开登录画面。')
        return
      }
      setPhase('error')
      setMessage(describeAuthError(e))
    }
  }
  startRef.current = start

  function drawFrame(frame: Extract<Frame, { type: 'frame' }>, attempt: number, ws: WebSocket) {
    if (!Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height) ||
        frame.width <= 0 || frame.height <= 0 || typeof frame.data !== 'string') return
    const sequence = ++frameSequenceRef.current
    const img = new Image()
    img.onload = () => {
      // QR snapshots can cause Chromium to emit a cropped screencast image.
      // Keep the last complete viewport instead of enlarging a crop to fill it.
      if (attemptRef.current !== attempt || wsRef.current !== ws ||
          sequence <= drawnFrameSequenceRef.current ||
          img.naturalWidth !== frame.width || img.naturalHeight !== frame.height) return
      const canvas = canvasRef.current
      if (!canvas) return
      if (canvas.width !== frame.width) canvas.width = frame.width
      if (canvas.height !== frame.height) canvas.height = frame.height
      canvas.getContext('2d')?.drawImage(img, 0, 0)
      drawnFrameSequenceRef.current = sequence
    }
    img.src = `data:image/jpeg;base64,${frame.data}`
  }

  async function stop() {
    attemptRef.current++
    closeSocket()
    setPhase('ended')
    try {
      await api.stopScreen(id)
    } catch {
      // 画面已关闭；worker 侧 15 分钟无操作也会自动回收
    }
  }

  function sendInput(event: Record<string, unknown>) {
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ type: 'input', event }))
  }

  function pointer(event: PointerEvent<HTMLCanvasElement>, kind: 'mousePressed' | 'mouseReleased' | 'mouseMoved') {
    const canvas = event.currentTarget
    const point = screenPoint(event.clientX, event.clientY, canvas.getBoundingClientRect(), canvas)
    if (!point) return
    if (kind === 'mousePressed') {
      canvas.focus()
      canvas.setPointerCapture(event.pointerId)
      event.preventDefault()
    }
    sendInput({ type: 'mouse', event: kind, ...point, button: ['left', 'middle', 'right'][event.button] ?? 'none', buttons: event.buttons, clickCount: kind === 'mouseMoved' ? 0 : 1 })
  }

  function keyboard(event: KeyboardEvent<HTMLCanvasElement>, kind: 'keyDown' | 'keyUp') {
    if (event.nativeEvent.isComposing) return
    event.preventDefault()
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
    sendInput({ type: 'key', event: kind, key: event.key, code: event.code, keyCode: event.keyCode, modifiers, text: kind === 'keyDown' && event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey ? event.key : '' })
  }

  function wheel(event: WheelEvent<HTMLCanvasElement>) {
    const point = screenPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect(), event.currentTarget)
    if (point) sendInput({ type: 'wheel', ...point, deltaX: Math.max(-10_000, Math.min(10_000, event.deltaX)), deltaY: Math.max(-10_000, Math.min(10_000, event.deltaY)) })
  }

  const canStart = phase === 'idle' || phase === 'timeout' || phase === 'ended' || phase === 'error'

  return (
    <section>
      <div className="section-head">
        <div>
          <button className="link" onClick={onBack}>← 返回</button>
          <div className="help-heading"><h1>远程登录</h1><HelpTip label="远程登录说明">登录页由连接器配置指定，在服务器上的独立浏览器中打开。使用下方画面扫码或输入账号，二维码会单独放大显示。登录成功后自动关闭画面并保存登录态。</HelpTip></div>
          <p className="muted small">连接 {id}</p>
        </div>
        <div className="card-actions">
          {phase !== 'idle' && <button onClick={() => setDiagnosticsOpen(true)}>诊断</button>}
          {phase === 'live' && <button className="danger" onClick={() => void stop()}>结束</button>}
        </div>
      </div>

      {phase === 'idle' && (
        <div className="card">
          <p className="muted small">{message || '尚未打开远程登录画面。'}</p>
          <div className="card-actions">
            <button className="primary" onClick={() => void start()}>打开登录窗口</button>
          </div>
        </div>
      )}

      {phase === 'connecting' && <p className="muted">正在启动浏览器…</p>}
      {phase === 'checking' && <p className="muted">正在确认登录结果…</p>}
      {phase === 'live' && <p className={`small ${inputError ? 'error-text' : 'muted'}`} role={inputError ? 'alert' : 'status'}>
        {inputError ? <><code>{inputError.code ?? 'SCREEN_INPUT_FAILED'}</code> · 操作失败 <button className="link" onClick={() => setDiagnosticsOpen(true)}>查看诊断</button></> : '等待登录完成…'}
      </p>}

      {phase === 'success' && (
        <div className="card">
          <p className="card-title status-ok-text">✓ 登录成功</p>
          {message && <p className="muted">{message}</p>}
          <p className="muted small">画面已关闭，登录态已保存。</p>
          <div className="card-actions">
            <button className="primary" onClick={onBack}>返回连接</button>
          </div>
        </div>
      )}

      {phase === 'timeout' && (
        <div className="card error-card">
          <p className="card-title">登录等待超时</p>
          {message && <p className="muted">{message}</p>}
          <p className="muted">下一步：点「重新打开」再试一次。</p>
        </div>
      )}

      {phase === 'ended' && (
        <div className="card">
          <p className="muted">画面已关闭。</p>
        </div>
      )}

      {phase === 'error' && (
        <div className="card error-card">
          <p className="card-title">无法打开画面</p>
          <p className="muted">{message}</p>
          {message.includes('ERR_TUNNEL_CONNECTION_FAILED') && (
            <p className="small muted">
              提示：出口代理拒绝或无法连通目标平台。若宿主机开启了透明代理的 Fake-IP（198.18.0.0/15）模式，请在部署环境变量中显式启用 <code>EGRESS_ALLOW_FAKE_IP=true</code> 并重启服务，或查看 egress 日志确认拦截原因。
            </p>
          )}
        </div>
      )}

      {canStart && phase !== 'idle' && (
        <div className="card-actions">
          <button className={phase === 'timeout' ? 'primary' : ''} onClick={() => void start()}>
            重新打开
          </button>
        </div>
      )}

      {diagnosticsOpen && <PageDialog title="远程登录诊断" onClose={() => setDiagnosticsOpen(false)}>
        {inputError && <div className="error-text"><code>{inputError.code}</code><p>{inputError.message}</p></div>}
        <div><button disabled={phase !== 'live' || pageHealth === '检查中…'} onClick={checkPageHealth}>检查页面响应</button><p className="small" role="status">{pageHealth}</p></div>
        <dl className="small">
          <dt>连接 ID</dt><dd>{id}</dd>
          <dt>画面连接</dt><dd>{phase === 'live' ? '已连接' : '未连接'}</dd>
          <dt>登录状态详情</dt><dd>{message || '暂无'}</dd>
          <dt>当前页面</dt><dd>{pageStatus?.origin ?? '等待页面信息'}</dd>
          <dt>页面状态</dt><dd>{pageStatus ? (pageStatus.closed ? '已关闭' : '页面打开') : '未知'}</dd>
          <dt>窗口数量</dt><dd>{pageStatus?.pages ?? '未知'}</dd>
        </dl>
        {pageStatus?.origin === 'about:blank' && <p className="small muted">页面尚未导航到目标平台，或跳转未完成。</p>}
        {pageStatus && pageStatus.pages > 1 && <p className="small muted">目标平台打开了其他窗口，当前画面可能没有跟随登录窗口。请结束后重新打开；若重复出现，请反馈此诊断。</p>}
        <p className="small muted">进一步排查时查看浏览器服务日志中的 remote login input failed，按连接 ID 对照错误码。</p>
      </PageDialog>}
      <div className={phase === 'live' ? 'screen-layout' : 'screen-layout hidden'}>
        <div>
          <canvas ref={canvasRef} className="screen-canvas" tabIndex={0} aria-label="远程登录页面，点击后可使用键盘输入"
            onPointerDown={(e) => pointer(e, 'mousePressed')} onPointerUp={(e) => pointer(e, 'mouseReleased')} onPointerMove={(e) => pointer(e, 'mouseMoved')}
            onKeyDown={(e) => keyboard(e, 'keyDown')} onKeyUp={(e) => keyboard(e, 'keyUp')} onWheel={wheel}
            onContextMenu={(e) => e.preventDefault()} onPaste={(e) => { e.preventDefault(); sendInput({ type: 'text', text: e.clipboardData.getData('text').slice(0, 4096) }) }} />
          <div className="card-actions">
            <button onClick={() => sendInput({ type: 'reload' })}>刷新登录页</button>
            <input id={remoteInputId} name="remote_text" aria-label="输入到远程页面的文字" placeholder="中文或粘贴文字" value={inputText} maxLength={4096} onChange={(e) => setInputText(e.target.value)} />
            <button disabled={!inputText} onClick={() => { sendInput({ type: 'text', text: inputText }); setInputText('') }}>输入到页面</button>
          </div>
        </div>
        <aside className="qr-panel">
          <p className="card-title">二维码</p>
          {qrImage ? (
            <img src={qrImage} alt="登录二维码（放大）" className="qr-image" />
          ) : (
            <p className="muted small">尚未检测到二维码</p>
          )}
        </aside>
      </div>
    </section>
  )
}
