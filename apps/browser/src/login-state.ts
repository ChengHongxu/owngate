// Per-connection login status for the remote-login flow (design §4.4.3).
//
// State machine:
//   idle ──begin──▶ pending ──settle(success)──▶ success
//                      │    └─settle(failure)──▶ timeout
//                      └─stop──▶ idle
//   any ──begin──▶ pending (a new attempt supersedes and aborts the old one)
//   any ──markSuccess──▶ success (cookie import that verified)
//   any ──clear──▶ idle
//
// A failed or timed-out wait never reads as success or as "no data": it ends in
// `timeout` with a reason (design: 登录失效显示 needs_auth，不返回空数据).

import { loginConditionSchema, loginConditionsSchema, type LoginCondition } from '@owngate/core'
import type { LoginResult } from '@owngate/browser-runtime'

export { MAX_LOGIN_CONDITIONS } from '@owngate/core'

export type LoginStatus = 'pending' | 'success' | 'timeout' | 'idle'

export interface LoginStateSnapshot {
  status: LoginStatus
  reason?: string
  /** ISO time of the last transition. */
  since: string
}

interface Attempt {
  id: number
  controller: AbortController
}

export class LoginStateTracker {
  private readonly states = new Map<string, LoginStateSnapshot>()
  private readonly attempts = new Map<string, Attempt>()
  private nextAttemptId = 1
  private readonly startedAt: string

  constructor(private readonly now: () => Date = () => new Date()) {
    this.startedAt = now().toISOString()
  }

  /** Start a wait. Aborts any earlier attempt for the same connection. */
  begin(connectionId: string): { attemptId: number; signal: AbortSignal } {
    this.abortAttempt(connectionId)
    const attempt: Attempt = { id: this.nextAttemptId++, controller: new AbortController() }
    this.attempts.set(connectionId, attempt)
    this.set(connectionId, 'pending', 'waiting for login')
    return { attemptId: attempt.id, signal: attempt.controller.signal }
  }

  /**
   * Record a wait's outcome. Ignored when the attempt was superseded or
   * stopped; returns whether it was recorded.
   */
  settle(connectionId: string, attemptId: number, result: LoginResult): boolean {
    if (this.attempts.get(connectionId)?.id !== attemptId) return false
    this.attempts.delete(connectionId)
    this.set(connectionId, result.success ? 'success' : 'timeout', result.reason)
    return true
  }

  /** A login wait is running for this connection. */
  isPending(connectionId: string): boolean {
    return this.attempts.has(connectionId)
  }

  /** Success observed outside a wait (cookie import). Ends any pending wait. */
  markSuccess(connectionId: string, reason: string): void {
    this.abortAttempt(connectionId)
    this.set(connectionId, 'success', reason)
  }

  /** Login window closed. A pending wait becomes idle; a settled result is kept. */
  stop(connectionId: string): void {
    const pending = this.attempts.has(connectionId)
    this.abortAttempt(connectionId)
    if (pending) this.set(connectionId, 'idle', 'login stopped')
  }

  /** Session closed: forget the result. */
  clear(connectionId: string): void {
    this.abortAttempt(connectionId)
    this.set(connectionId, 'idle', 'session closed')
  }

  clearAll(): void {
    for (const id of Array.from(this.attempts.keys())) this.abortAttempt(id)
    this.states.clear()
  }

  get(connectionId: string): LoginStateSnapshot {
    return this.states.get(connectionId) ?? { status: 'idle', since: this.startedAt }
  }

  private set(connectionId: string, status: LoginStatus, reason: string): void {
    this.states.set(connectionId, { status, reason, since: this.now().toISOString() })
  }

  private abortAttempt(connectionId: string): void {
    const attempt = this.attempts.get(connectionId)
    if (!attempt) return
    this.attempts.delete(connectionId)
    attempt.controller.abort()
  }
}

/**
 * Validate the normalized `success_when` sent by the server. Compilation and RPC
 * use the same condition shapes, required strings and array limits.
 */
export function parseLoginConditions(
  input: unknown,
): { ok: true; conditions: LoginCondition[] } | { ok: false; error: string } {
  const parsed = loginConditionsSchema.safeParse(input)
  if (parsed.success) return { ok: true, conditions: parsed.data }
  const issue = parsed.error.issues[0]!
  const path = issue.path.map(part => typeof part === 'number' ? `[${part}]` : `.${part}`).join('')
  return { ok: false, error: `success_when${path}: ${issue.message}` }
}

/** Validate one normalized condition through the shared contract. */
export function parseLoginCondition(
  input: unknown,
): { ok: true; condition: LoginCondition } | { ok: false; error: string } {
  const parsed = loginConditionSchema.safeParse(input)
  return parsed.success
    ? { ok: true, condition: parsed.data }
    : { ok: false, error: parsed.error.issues[0]!.message }
}
