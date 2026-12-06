import {
  CODE_CLASSIFICATION, ERROR_TEXT, err, fail, isResultEnvelope,
  type ErrorCode, type ResultEnvelope, type TaskCancellation, type TaskStatus, type TaskView,
} from '@owngate/core';
import { DomainError } from './contract.js';
import type { OperationAttempt, OperationResultMetadata, OperationRow, ResourceRow } from './store.js';
import { ACCOUNT } from './subscriptions.js';

const statuses: Readonly<Record<string, TaskStatus>> = {
  pending: 'pending', running: 'running', reconciling: 'running',
  success: 'success', failed: 'failed', cancelled: 'cancelled',
  unknown: 'unknown_outcome', needs_auth: 'failed', needs_human: 'failed', revoked: 'failed',
};

function cancellation(operation: OperationRow): TaskCancellation | null {
  // The existing common contract describes local cancellation only.
  if (operation.error !== 'LOCAL_CANCEL_REMOTE_UNCONFIRMED') return null;
  return operation.attempt === 0
    ? { state: 'cancelled_before_send', remote_confirmed: false, may_continue_remote: false }
    : { state: 'cancelled_local', remote_confirmed: false, may_continue_remote: true };
}

function failure(operation: OperationRow, source: ResultEnvelope['source']): ResultEnvelope {
  const code: ErrorCode = operation.state === 'unknown' ? 'OUTCOME_UNKNOWN'
    : operation.error && Object.hasOwn(CODE_CLASSIFICATION, operation.error) ? operation.error as ErrorCode
    : operation.state === 'needs_auth' ? 'AUTH_EXPIRED' : 'INTERNAL_ERROR';
  const message = operation.state === 'needs_human'
    ? '该任务需要人工处理；请检查连接状态后恢复。' : ERROR_TEXT[code].what_happened;
  return fail(err(code, message, { retryable: false,
    ...(operation.error ? { details: { operation_code: operation.error } } : {}),
  }), source);
}

/** Format an authorized, currently projected snapshot without executing or fabricating a result. */
export function domainTaskView(input: {
  operation: OperationRow;
  resource: ResourceRow;
  attempts: OperationAttempt[];
  state_at: number | null;
  max_attempts: number;
  input: unknown;
  output: unknown;
  result_metadata: OperationResultMetadata | null;
  source: ResultEnvelope['source'];
}): TaskView {
  const { operation, resource, attempts } = input;
  let status = Object.hasOwn(statuses, operation.state) ? statuses[operation.state] : undefined;
  if (!status) throw new DomainError('TASK_STATE_INVALID', 500);
  const first = attempts[0];
  const last = attempts.find(attempt => attempt.number === operation.attempt);
  const queried = new Date(last?.started ?? operation.created).toISOString();
  const ongoing = status === 'pending' || status === 'running';
  let result: ResultEnvelope | null = null;
  if (status === 'success' && operation.result !== null && input.result_metadata) {
    if (input.result_metadata.kind === 'host-envelope') {
      if (!isResultEnvelope(input.output)) throw new DomainError('TASK_RESULT_INVALID', 500);
      result = input.output;
      status = result.outcome === 'partial' ? 'partial' : result.outcome === 'error'
        ? result.status === 'unknown_outcome' ? 'unknown_outcome' : 'failed' : 'success';
    } else {
      result = { status: 'ok', outcome: 'success', data: input.output, error: null,
        source: input.source, fields: {}, queried_at: new Date(input.result_metadata.queried_at).toISOString(),
        data_time: new Date(input.result_metadata.data_time).toISOString(), cache: null, warnings: [] };
    }
  } else if (status === 'failed' || status === 'unknown_outcome') {
    result = failure(operation, input.source);
    // Polling history never turns its observation time into a new execution time.
    result.queried_at = queried;
    result.data_time = queried;
  }
  const isAccount = operation.owner === ACCOUNT;
  return {
    id: operation.id, task_id: operation.id,
    client_id: isAccount ? '' : operation.owner,
    actor_kind: isAccount ? 'admin' : 'client',
    actor_id: isAccount ? 'system' : operation.owner,
    connection_id: resource.connection_id, capability_id: input.source.capability_id,
    input: input.input, status, created_at: new Date(operation.created).toISOString(),
    ...(first ? { started_at: new Date(first.started).toISOString() } : {}),
    ...(!ongoing && input.state_at !== null ? { finished_at: new Date(input.state_at).toISOString() } : {}),
    attempts: operation.attempt, max_attempts: input.max_attempts,
    result, cancellation: cancellation(operation),
  };
}
