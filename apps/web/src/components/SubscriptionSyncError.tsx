import { Link } from '@tanstack/react-router';
import { HelpTip } from './HelpTip';

const recovery: Record<string, { reason: string; action: string }> = {
  RISK_CONTROL_DETECTED: { reason: '平台触发了安全验证，采集已停止', action: '打开来源连接，在远程浏览器完成验证码或安全验证，再返回点击“重试同步”。' },
  LOGIN_REQUIRED: { reason: '来源登录已失效', action: '打开来源连接重新登录，再返回点击“重试同步”。' },
  AUTH_REQUIRED: { reason: '来源需要身份认证', action: '打开来源连接检查登录或凭据，再返回点击“重试同步”。' },
  RATE_LIMITED: { reason: '平台请求过于频繁', action: '请稍后重试；可在编辑订阅时增大同步间隔。' },
  UPSTREAM_TIMEOUT: { reason: '来源响应超时', action: '请稍后重试；持续失败时检查来源网站是否可访问。' },
  CONNECTION_NOT_FOUND: { reason: '来源连接不存在', action: '请编辑订阅，移除该来源或选择其他连接。' },
};
export function SubscriptionSyncError({ code, connectionId }: { code: string; connectionId?: string | undefined }) {
  const info = recovery[code] ?? { reason: '来源同步失败', action: '打开来源连接检查状态；如持续失败，请提供错误代码以便排查。' };
  const status = code === 'RISK_CONTROL_DETECTED' ? '需要安全验证' : code === 'LOGIN_REQUIRED' || code === 'AUTH_REQUIRED' ? '需要登录' : code === 'RATE_LIMITED' ? '请求受限' : '同步失败';
  return <div className="subscription-sync-error small" role="status">
    <span className="error-text">{status} · <code>{code}</code></span>
    <HelpTip label="同步失败原因与处理方法">
      <p>{info.reason}</p>
      <p>{info.action}</p>
      {connectionId && <Link to="/connections/$id" params={{ id: connectionId }}>打开来源连接</Link>}
    </HelpTip>
  </div>;
}
