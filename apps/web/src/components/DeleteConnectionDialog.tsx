import { useEffect, useRef, type RefObject } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type Connection, type Grant } from '../lib/api'
import { subscriptionsApi, type Subscription } from '../lib/subscriptions-api'
import { describeAuthError } from '../lib/http'
import { invalidateConnectionStatus } from '../lib/connection-status'
import { PageDialog } from './PageDialog'
import { Icon } from './Icon'
import './DeleteConnectionDialog.css'

export interface DeleteConnectionDialogProps {
  connection: Pick<Connection, 'id' | 'label' | 'connector_id'>
  onClose: () => void
  onDeleted: () => void
  returnFocusRef?: RefObject<HTMLElement | null>
}

export function connectionDeletionImpact(
  connectionId: string,
  grants?: readonly Grant[],
  subscriptions?: readonly Subscription[],
): { grantCount: number | undefined; subscriptionCount: number | undefined } {
  const grantCount = grants?.filter(
    (grant) => grant.connection_id === connectionId && grant.capabilities.length > 0,
  ).length
  const subscriptionCount = subscriptions?.filter(
    (subscription) =>
      subscription.connection_id === connectionId
      || subscription.synchronization?.sources?.some((source) => source.connection_id === connectionId),
  ).length
  return { grantCount, subscriptionCount }
}

/**
 * 删除连接的统一二次确认弹窗。
 * 确认提交走 api.deleteConnection -> http.ts withStepUp，
 * 若后端返回 403 STEP_UP_REQUIRED 会自动拉起 StepUpDialog，通过后自动重试删除。
 */
export function DeleteConnectionDialog({
  connection,
  onClose,
  onDeleted,
  returnFocusRef,
}: DeleteConnectionDialogProps) {
  const qc = useQueryClient()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const grants = useQuery({ queryKey: ['grants'], queryFn: api.listGrants })
  const subscriptions = useQuery({ queryKey: ['subscriptions'], queryFn: subscriptionsApi.list })
  const impact = connectionDeletionImpact(
    connection.id,
    grants.data?.grants,
    subscriptions.data?.subscriptions,
  )

  const remove = useMutation({
    mutationFn: () => api.deleteConnection(connection.id),
    onSuccess: async () => {
      await Promise.all([
        invalidateConnectionStatus(qc),
        qc.invalidateQueries({ queryKey: ['grants'] }),
        qc.invalidateQueries({ queryKey: ['subscriptions'] }),
        qc.invalidateQueries({ queryKey: ['mcp-tools'] }),
      ])
      if (mounted.current) onDeleted()
    },
  })

  return (
    <PageDialog
      title="删除连接"
      onClose={onClose}
      dismissible={!remove.isPending}
      {...(returnFocusRef ? { returnFocusRef } : {})}
    >
      <div className="delete-connection-body">
        <p>
          确定要永久删除连接 <strong>{connection.label}</strong>（
          <span className="mono small">{connection.connector_id} · {connection.id}</span>）吗？
        </p>
        <div className="delete-connection-impact" role="note">
          <p className="delete-connection-impact-title">
            <Icon name="warning" size={16} />删除后的影响范围
          </p>
          <ul>
            <li>该连接的凭据与配置将被永久移除，无法恢复。</li>
            <li>
              关联的客户端授权将被清理
              {impact.grantCount !== undefined ? `（当前涉及 ${impact.grantCount} 项客户端授权）` : ''}。
            </li>
            <li>
              引用此连接的订阅源将被停用或清理
              {impact.subscriptionCount !== undefined ? `（当前涉及 ${impact.subscriptionCount} 个订阅）` : ''}。
            </li>
            <li>该连接的本地浏览器会话与登录态目录将被清理。</li>
          </ul>
        </div>
        <p className="muted small">
          此操作受二次验证保护；若当前会话尚未通过验证，点击确认后将先弹出身份验证。
        </p>
        {remove.isPending && (
          <p className="muted small" role="status">正在验证身份并删除连接…</p>
        )}
        {remove.isError && (
          <p className="error-text" role="alert">删除失败：{describeAuthError(remove.error)}</p>
        )}
        <div className="card-actions">
          <button type="button" disabled={remove.isPending} onClick={onClose}>取消</button>
          <button
            type="button"
            className="danger"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            <Icon name="trash" />{remove.isPending ? '删除中…' : '确认删除'}
          </button>
        </div>
      </div>
    </PageDialog>
  )
}
