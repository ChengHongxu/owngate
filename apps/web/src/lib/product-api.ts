import { request, type Connection, type Envelope } from './api'

import type { BatchProposal, PolicyRule, TaskEvent, TaskView } from '@owngate/core'
export type { BatchProposal, PolicyRule, TaskView } from '@owngate/core'
export interface Proposal {
  id: string; connection_id: string; capability_id: string; normalized_hash: string; status: string;
  input: unknown; result: unknown; target: { label: string; connector_id: string }; effect: string; expires_at: string;
  production_execution_enabled?: boolean;
  binding_digest?: string;
  human_summary?: string;
}
export interface ActionsStatus {
  paused: boolean;
  production_execution_enabled: boolean;
}
export interface DlpRule {
  id: string;
  connection_id: string;
  name: string;
  pattern: string;
  flags?: string;
  category: 'secret' | 'pii';
  updated_at: string;
}
export interface Batch { status: string; results: Envelope[]; pending: { connection_id: string; capability_id: string; task_id: string; resource_id?: string; status: 'pending' | 'running' }[]; items?: { source: Envelope['source']; item: unknown }[] }
function taskSearch(clientId?: string, options: { before?: string; after?: number } = {}): string {
  const search = new URLSearchParams()
  if (clientId) search.set('client_id', clientId)
  if (options.before) search.set('before', options.before)
  if (options.after !== undefined) search.set('after', String(options.after))
  return search.size ? `?${search}` : ''
}
export interface OverviewConnection {
  id: string
  label: string
  connector_id?: string
  connector_title?: string
  paused?: boolean
  health: Connection['health']
  last_probed_at?: string | null
}
export interface OverviewTask {
  id: string
  connection_id: string
  capability_id: string
  status: string
  created_at: string
  actor_kind?: string
}
export interface OverviewCounts {
  connections: number
  plugins: number
  clients: number
  subscriptions: number
}
export interface OverviewData {
  connections: OverviewConnection[]
  tasks: OverviewTask[]
  counts?: Partial<OverviewCounts>
  pending_proposals: number
  running_tasks?: number
  actions_enabled?: boolean
}
export interface AuditEntry {
  seq: number
  action: string
  target: string | null
  client_id: string | null
  at: string
  detail: unknown
  entry_hash: string
}
export const productApi = {
  overview: () => request<OverviewData>('/admin/overview'),
  tasks: (clientId?: string, before?: string) => request<{ tasks: TaskView[]; next_cursor?: string | null }>(`/admin/tasks${taskSearch(clientId, before ? { before } : {})}`),
  task: (id: string, clientId?: string) => request<TaskView>(`/admin/tasks/${encodeURIComponent(id)}${taskSearch(clientId)}`),
  taskEvents: (id: string, clientId?: string, after?: number) => request<{ events: TaskEvent[] }>(`/admin/tasks/${encodeURIComponent(id)}/events${taskSearch(clientId, after !== undefined ? { after } : {})}`),
  submitTask: (body: { connection_id: string; capability_id: string; input: unknown; request_key?: string; resource_id?: string }, clientId?: string) => request<{ task_id: string; status: string; resource_id?: string }>(`/admin/tasks${taskSearch(clientId)}`, { method: 'POST', body }),
  cancelTask: (id: string, clientId?: string) => request<TaskView>(`/admin/tasks/${encodeURIComponent(id)}/cancel${taskSearch(clientId)}`, { method: 'POST' }),
  queryMany: (body: { connection_ids?: string[]; capability_id: string; input: unknown; wait_ms?: number }) => request<Batch>('/admin/query', { method: 'POST', body }),
  proposals: () => request<{ proposals: Proposal[] }>('/admin/proposals'),
  approve: (proposal: Proposal) => request<Proposal>(`/admin/proposals/${encodeURIComponent(proposal.id)}/approve`, { method: 'POST', body: { hash: proposal.normalized_hash } }),
  reject: (id: string) => request<Proposal>(`/admin/proposals/${encodeURIComponent(id)}/reject`, { method: 'POST' }),
  executeProposal: (id: string) => request<Proposal>(`/admin/proposals/${encodeURIComponent(id)}/execute`, { method: 'POST' }),
  batchProposals: () => request<{ batches: BatchProposal[] }>('/admin/batch-proposals'),
  approveBatch: (batch: BatchProposal) => request<BatchProposal>(`/admin/batch-proposals/${encodeURIComponent(batch.batch_id)}/approve`, { method: 'POST', body: { binding_digest: batch.binding_digest } }),
  rejectBatch: (id: string) => request<BatchProposal>(`/admin/batch-proposals/${encodeURIComponent(id)}/reject`, { method: 'POST' }),
  executeBatch: (id: string) => request<BatchProposal>(`/admin/batch-proposals/${encodeURIComponent(id)}/execute`, { method: 'POST' }),
  policyRules: () => request<{ rules: PolicyRule[] }>('/admin/policy/rules'),
  savePolicyRule: (rule: PolicyRule) => request<{ rule: PolicyRule }>('/admin/policy/rules', { method: 'POST', body: rule }),
  deletePolicyRule: (id: string) => request<{ ok: boolean }>(`/admin/policy/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  dlpRules: (connectionId?: string) => request<{ rules: DlpRule[] }>(`/admin/dlp/rules${connectionId ? `?connection_id=${encodeURIComponent(connectionId)}` : ''}`),
  saveDlpRule: (rule: { connection_id: string; name: string; pattern: string; category: 'secret' | 'pii' }) => request<{ rule: DlpRule }>('/admin/dlp/rules', { method: 'POST', body: rule }),
  deleteDlpRule: (id: string) => request<{ ok: boolean }>(`/admin/dlp/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  actionsStatus: () => request<ActionsStatus>('/admin/actions/status'),
  pauseActions: () => request<ActionsStatus>('/admin/actions/pause', { method: 'POST' }),
  resumeActions: () => request<ActionsStatus>('/admin/actions/resume', { method: 'POST' }),
  connectionState: (id: string, body: { paused?: boolean; scope?: 'personal' | 'organization'; confirm_organization?: boolean; tags?: string[] }) => request(`/admin/connections/${encodeURIComponent(id)}/state`, { method: 'PATCH', body }),
  audit: (query: { client?: string; connection?: string; action?: string; before?: string }) => {
    const search = new URLSearchParams()
    if (query.client) search.set('client_id', query.client)
    if (query.connection) search.set('connection_id', query.connection)
    if (query.action) search.set('action', query.action)
    if (query.before) search.set('before', query.before)
    return request<{ entries: AuditEntry[] }>(`/admin/audit?${search}`)
  },
}
