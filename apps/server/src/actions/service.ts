import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DbClient } from '@owngate/db';
import type { Vault } from '@owngate/vault';
import { vaultContext } from '@owngate/vault';
import type {
  ApprovalProof,
  BatchProposal,
  BatchProposalItem,
  BatchProposalItemResult,
  BatchProposalStatus,
  Capability,
  Connection,
  InvokeOptions,
  InvokeServices,
  PolicyEvaluationResult,
  ResultEnvelope,
} from '@owngate/core';
import {
  connectionAdmission,
  filterResultEnvelope,
  isClientExpired,
  isResultEnvelope,
  sanitizeResultEnvelope,
  validateCapabilityInput,
} from '@owngate/core';
import type { PolicyService } from '../policy/service.js';

export type ActionApprovalMethod = 'passkey' | 'totp' | 'session';
export type ActionCaller = { kind: 'client'; client_id: string } | { kind: 'admin'; user_id: string };
export class ActionError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

interface StoredProposal {
  id: string; client_id: string; connection_id: string; capability_id: string;
  input: string; normalized_hash: string; status: string; created_at: string;
  revision: string; expires_at: string; result: string | null;
}

export interface ProposalView extends Omit<StoredProposal, 'input' | 'result'> {
  input: unknown; result: unknown; target: { label: string; connector_id: string };
  effect: string; production_execution_enabled: boolean;
  binding_digest: string;
  human_summary: string;
}

interface StoredBatchProposal {
  batch_id: string;
  client_id: string;
  summary: string;
  items_ciphertext: string;
  revisions: string;
  binding_digest: string;
  policy_note: string;
  status: BatchProposalStatus;
  expires_at: string;
  created_at: string;
  results_ciphertext: string | null;
}

export type ApprovalWaitOutcome = 'approved' | 'rejected' | 'timeout' | 'aborted';

export type ActionExecutor = (
  connection: Connection,
  capability: Capability,
  input: unknown,
  idempotencyKey: string,
) => Promise<ResultEnvelope | unknown>;

interface ActionDeps {
  db: DbClient; vault: Vault; services: InvokeServices; invokeOpts: InvokeOptions;
  policy?: PolicyService | undefined;
  /** Real or test action executor invoked only after approval, unpaused gate, and claim checks pass. */
  executor?: ActionExecutor;
}

/** Definite pre-send local rejections that never reached the remote target. */
const PRE_SEND_ERROR_CODES = new Set([
  'INVALID_PARAMS',
  'AUTH_MISSING',
  'GRANT_REVOKED',
  'CAPABILITY_DISABLED',
  'CAPABILITY_UNSUPPORTED',
  'PERMISSION_DENIED',
  'CONNECTION_NOT_FOUND',
  'CAPABILITY_NOT_FOUND',
  'POLICY_DENIED',
  'TOOL_DRIFT_DETECTED',
]);

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]));
  return value;
}

function future(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && time > Date.now();
}

export function proposalHash(connection: string, capability: string, input: unknown, revision: string): string {
  return createHash('sha256').update(JSON.stringify([connection, capability, sorted(input), revision])).digest('hex');
}

export function batchBindingDigest(
  items: ReadonlyArray<Pick<BatchProposalItem, 'seq' | 'connection_id' | 'capability_id' | 'input' | 'effect'>>,
  revisions: Record<string, string>,
): string {
  return createHash('sha256').update(JSON.stringify({
    items: items.map((item) => ({
      seq: item.seq,
      connection_id: item.connection_id,
      capability_id: item.capability_id,
      effect: item.effect,
      input: sorted(item.input),
    })),
    revisions: sorted(revisions),
  })).digest('hex');
}

/** Strip ANSI escapes, control characters, and newlines to prevent UI/terminal injection in approval summaries. */
export function sanitizeHumanText(raw: string, maxLength = 80): string {
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
}

/** Host-template summary renderer: only renders schema-declared non-secret fields, never raw untrusted blobs. */
export function renderHumanLine(connection: Connection, capability: Capability, input: unknown): string {
  const connLabel = sanitizeHumanText(connection.label, 40);
  const capTitle = sanitizeHumanText(capability.title || capability.id, 40);
  const props = (typeof capability.input['properties'] === 'object' && capability.input['properties'] !== null && !Array.isArray(capability.input['properties']))
    ? capability.input['properties'] as Record<string, Record<string, unknown>>
    : {};
  const parts: string[] = [];
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const declaredKeys = Object.keys(props).sort();
    for (const key of declaredKeys) {
      if (!Object.hasOwn(rec, key)) continue;
      const schema = props[key];
      if (schema?.['writeOnly'] === true || schema?.['x-secret'] === true || /secret|password|token|key/i.test(key)) {
        parts.push(`${key}=[已隐藏]`);
        continue;
      }
      const val = rec[key];
      if (typeof val === 'string') parts.push(`${key}=${sanitizeHumanText(val, 48)}`);
      else if (typeof val === 'number' || typeof val === 'boolean') parts.push(`${key}=${String(val)}`);
      else if (Array.isArray(val)) parts.push(`${key}=[${val.length}项]`);
      else if (val !== null && typeof val === 'object') parts.push(`${key}={...}`);
      if (parts.length >= 4) break;
    }
  }
  const detail = parts.length > 0 ? ` · ${parts.join(', ')}` : '';
  return `[${connLabel}] ${capTitle} (${capability.id})${detail}`;
}

function hasActionGrant(capabilities: readonly string[], capabilityId: string): boolean {
  return capabilities.includes(`propose:${capabilityId}`) || capabilities.includes(capabilityId);
}

export class ActionService {
  private proofKeyHex: string | undefined;
  private readonly waiters = new Map<string, Set<(outcome: ApprovalWaitOutcome) => void>>();
  private closed = false;

  constructor(private readonly deps: ActionDeps) {}

  get pendingWaiterCount(): number {
    let total = 0;
    for (const set of this.waiters.values()) total += set.size;
    return total;
  }

  async init() {
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_action_meta (
      proposal_id TEXT PRIMARY KEY REFERENCES action_proposals(id) ON DELETE CASCADE,
      revision TEXT NOT NULL, expires_at TEXT NOT NULL, result TEXT)`);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_action_approvals (
      proposal_id TEXT PRIMARY KEY, method TEXT NOT NULL, expires_at TEXT NOT NULL, proof TEXT)`);
    await this.deps.db.rawRun(`ALTER TABLE og_action_approvals ADD COLUMN proof TEXT`).catch(() => undefined);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_action_claims (
      proposal_id TEXT PRIMARY KEY REFERENCES action_proposals(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL DEFAULT 0, token TEXT, claimed_at TEXT NOT NULL)`);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    await this.deps.db.rawRun(`INSERT OR IGNORE INTO og_settings(key,value) VALUES ('actions_paused','true')`);

    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_batch_proposals (
      batch_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      items_ciphertext TEXT NOT NULL,
      revisions TEXT NOT NULL,
      binding_digest TEXT NOT NULL,
      policy_note TEXT NOT NULL,
      status TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      results_ciphertext TEXT)`);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_batch_approvals (
      batch_id TEXT PRIMARY KEY REFERENCES og_batch_proposals(batch_id) ON DELETE CASCADE,
      approved_by TEXT NOT NULL,
      approved_digest TEXT NOT NULL,
      method TEXT NOT NULL,
      proof TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      at TEXT NOT NULL)`);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_batch_claims (
      batch_id TEXT PRIMARY KEY REFERENCES og_batch_proposals(batch_id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL DEFAULT 0,
      token TEXT,
      claimed_at TEXT NOT NULL)`);

    // Persist a Vault-encrypted HMAC key for signing ApprovalProofs across restarts.
    await this.ensureProofKey();

    // Recover interrupted single proposals.
    const interrupted = await this.deps.db.rawQuery("SELECT id FROM action_proposals WHERE status='running'") as Array<{ id: string }>;
    for (const { id } of interrupted) {
      const result = JSON.stringify(this.deps.vault.encryptJSON({ code: 'OUTCOME_UNKNOWN', retryable: false, reason: 'interrupted_execution' }, vaultContext.action(id, 'result')));
      const [changed] = await this.deps.db.rawTransaction([
        { sql: "UPDATE action_proposals SET status='unknown_outcome' WHERE id=? AND status='running'", params: [id] },
        { sql: 'UPDATE og_action_meta SET result=? WHERE proposal_id=? AND changes()=1', params: [result, id] },
        { sql: "UPDATE og_action_claims SET token=NULL WHERE proposal_id=? AND EXISTS (SELECT 1 FROM action_proposals WHERE id=? AND status='unknown_outcome')", params: [id, id] },
      ]);
      if ((changed as { changes: number }).changes === 1) await this.audit('action.unknown_outcome', id, { kind: 'admin', user_id: 'system:startup' }, { reason: 'interrupted_execution', retryable: false });
    }

    // Recover interrupted batch proposals.
    const interruptedBatches = await this.deps.db.rawQuery("SELECT batch_id FROM og_batch_proposals WHERE status='running'") as Array<{ batch_id: string }>;
    for (const { batch_id } of interruptedBatches) {
      const [changed] = await this.deps.db.rawTransaction([
        { sql: "UPDATE og_batch_proposals SET status='partial' WHERE batch_id=? AND status='running'", params: [batch_id] },
        { sql: "UPDATE og_batch_claims SET token=NULL WHERE batch_id=? AND EXISTS (SELECT 1 FROM og_batch_proposals WHERE batch_id=? AND status='partial')", params: [batch_id, batch_id] },
      ]);
      if ((changed as { changes: number }).changes === 1) {
        await this.audit('batch_action.interrupted', batch_id, { kind: 'admin', user_id: 'system:startup' }, { reason: 'interrupted_execution' });
      }
    }
  }

  /** Gracefully wake and release all pending Hold-and-Wait waiters on server shutdown. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [key, set] of this.waiters) {
      for (const resolve of [...set]) resolve('aborted');
      set.clear();
      this.waiters.delete(key);
    }
  }

  private async ensureProofKey(): Promise<string> {
    if (this.proofKeyHex) return this.proofKeyHex;
    const [keyRow] = await this.deps.db.rawQuery("SELECT value FROM og_settings WHERE key='approval_proof_key'") as Array<{ value: string }>;
    if (keyRow) {
      try {
        this.proofKeyHex = this.deps.vault.decrypt(JSON.parse(keyRow.value), vaultContext.action('approval_proof_key', 'input'));
        return this.proofKeyHex;
      } catch {
        // Re-create if corrupted or key rotated
      }
    }
    const generated = randomBytes(32).toString('hex');
    const encryptedKey = JSON.stringify(this.deps.vault.encrypt(generated, vaultContext.action('approval_proof_key', 'input')));
    await this.deps.db.rawRun("INSERT OR IGNORE INTO og_settings(key,value) VALUES ('approval_proof_key',?)", [encryptedKey]);
    const [stored] = await this.deps.db.rawQuery("SELECT value FROM og_settings WHERE key='approval_proof_key'") as Array<{ value: string }>;
    this.proofKeyHex = stored
      ? this.deps.vault.decrypt(JSON.parse(stored.value), vaultContext.action('approval_proof_key', 'input'))
      : generated;
    return this.proofKeyHex;
  }

  private async signProof(challengeId: string, bindingDigest: string, method: ApprovalProof['approver_method'], approvedAt: string): Promise<ApprovalProof> {
    const keyHex = await this.ensureProofKey();
    const signature = createHmac('sha256', Buffer.from(keyHex, 'hex'))
      .update(JSON.stringify([challengeId, bindingDigest, method, approvedAt]))
      .digest('hex');
    return {
      challenge_id: challengeId,
      binding_digest: bindingDigest,
      approver_method: method,
      signature,
      approved_at: approvedAt,
    };
  }

  private async verifyProof(proof: ApprovalProof, expectedChallengeId: string, expectedDigest: string): Promise<boolean> {
    if (proof.challenge_id !== expectedChallengeId || proof.binding_digest !== expectedDigest) return false;
    if (!/^[a-f0-9]{64}$/.test(proof.signature)) return false;
    const keyHex = await this.ensureProofKey();
    const expected = createHmac('sha256', Buffer.from(keyHex, 'hex'))
      .update(JSON.stringify([proof.challenge_id, proof.binding_digest, proof.approver_method, proof.approved_at]))
      .digest();
    const actual = Buffer.from(proof.signature, 'hex');
    return actual.length === expected.length && timingSafeEqual(expected, actual);
  }

  private notifyDecision(kind: 'single' | 'batch', id: string, outcome: 'approved' | 'rejected'): void {
    const key = `${kind}:${id}`;
    const set = this.waiters.get(key);
    if (!set) return;
    this.waiters.delete(key);
    for (const cb of [...set]) cb(outcome);
  }

  /** Suspend until an approval/rejection arrives, timeout expires, signal aborts, or server closes. */
  async waitForDecision(
    id: string,
    kind: 'single' | 'batch',
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ApprovalWaitOutcome> {
    if (this.closed || signal?.aborted) return 'aborted';
    // Recheck persisted status first to eliminate race with an approval that happened before wait registration.
    const statusQuery = kind === 'single'
      ? await this.deps.db.rawQuery('SELECT status FROM action_proposals WHERE id=?', [id]) as Array<{ status: string }>
      : await this.deps.db.rawQuery('SELECT status FROM og_batch_proposals WHERE batch_id=?', [id]) as Array<{ status: string }>;
    const currentStatus = statusQuery[0]?.status;
    if (currentStatus === 'approved' || currentStatus === 'executed' || currentStatus === 'completed') return 'approved';
    if (currentStatus === 'rejected') return 'rejected';
    if (currentStatus !== 'pending') return 'aborted';

    const boundedMs = Math.max(50, Math.min(timeoutMs, 300_000));
    const key = `${kind}:${id}`;
    return new Promise<ApprovalWaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        signal?.removeEventListener('abort', onAbort);
        const set = this.waiters.get(key);
        if (set) {
          set.delete(onDecision);
          if (set.size === 0) this.waiters.delete(key);
        }
      };
      const settle = (outcome: ApprovalWaitOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };
      const onDecision = (outcome: ApprovalWaitOutcome) => settle(outcome);
      const onAbort = () => settle('aborted');

      let set = this.waiters.get(key);
      if (!set) { set = new Set(); this.waiters.set(key, set); }
      set.add(onDecision);

      if (signal) {
        if (signal.aborted) { settle('aborted'); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (this.closed) { settle('aborted'); return; }
      timer = setTimeout(() => settle('timeout'), boundedMs);
      timer.unref();
    });
  }

  private sanitize<T>(v: T): T { return (this.deps.invokeOpts.sanitize?.(v) ?? v) as T; }

  private access(connectionId: string, capabilityId: string, caller: ActionCaller): { connection: Connection; capability: Capability } {
    const { services } = this.deps;
    if (caller.kind === 'client') {
      const client = services.auth.getClientById?.(caller.client_id);
      if (!client || client.revoked || isClientExpired(client)) throw new ActionError('CLIENT_REVOKED', '客户端已失效', 401);
      const grant = services.auth.getGrants(client.id).find((g) => g.connection_id === connectionId);
      if (!grant || !hasActionGrant(grant.capabilities, capabilityId)) throw new ActionError('PERMISSION_DENIED', '没有此能力的提案权限', 403);
    }
    const connection = services.connections.get(connectionId);
    if (!connection) throw new ActionError('CONNECTION_NOT_FOUND', '连接不存在', 404);
    const capability = services.capabilities.get(connection.connector_id, capabilityId, connection);
    if (!capability || capability.kind !== 'action' || capability.effect === 'read') throw new ActionError('CAPABILITY_NOT_FOUND', '此能力不是操作能力', 404);
    return { connection, capability };
  }

  private assertExecutableCapability(connection: Connection, capability: Capability): void {
    const { services } = this.deps;
    const effective = connection.capability_states[capability.id] ?? capability.support;
    const driftReason = effective.reason ?? capability.support.reason;
    if (services.capabilities.permits?.(connection.connector_id, capability.id, connection) === false) {
      if (driftReason?.includes('TOOL_DRIFT_DETECTED')) {
        throw new ActionError('TOOL_DRIFT_DETECTED', driftReason, 409);
      }
      throw new ActionError('CAPABILITY_DISABLED', '该能力未在插件安装许可中启用', 409);
    }
    if (['disabled', 'unsupported'].includes(capability.support.status) || ['disabled', 'unsupported'].includes(effective.status)) {
      if (driftReason?.includes('TOOL_DRIFT_DETECTED')) {
        throw new ActionError('TOOL_DRIFT_DETECTED', driftReason, 409);
      }
      throw new ActionError('CAPABILITY_DISABLED', effective.reason ?? '该操作能力当前未启用或不受支持', 409);
    }
  }

  private async stored(id: string): Promise<StoredProposal> {
    const [row] = await this.deps.db.rawQuery(`SELECT p.*,m.revision,m.expires_at,m.result FROM action_proposals p JOIN og_action_meta m ON m.proposal_id=p.id WHERE p.id=?`, [id]);
    if (!row) throw new ActionError('PROPOSAL_NOT_FOUND', '提案不存在', 404);
    return row as StoredProposal;
  }

  private checkOwner(row: StoredProposal, caller: ActionCaller) {
    if (caller.kind === 'client' && row.client_id !== caller.client_id) throw new ActionError('PERMISSION_DENIED', '不可访问其他客户端的提案', 403);
    return this.access(row.connection_id, row.capability_id, caller);
  }

  private projectResult(rawResult: unknown, connection: Connection, capability: Capability, caller: ActionCaller): unknown {
    if (rawResult === null || rawResult === undefined) return null;
    if (isResultEnvelope(rawResult)) {
      const { services, invokeOpts } = this.deps;
      if (caller.kind === 'client') {
        const client = services.auth.getClientById?.(caller.client_id);
        const grant = client ? services.auth.getGrants(client.id).find((g) => g.connection_id === connection.id) : undefined;
        return filterResultEnvelope(rawResult, capability, 'client', invokeOpts, client, grant);
      }
      return filterResultEnvelope(rawResult, capability, 'admin', invokeOpts);
    }
    if (this.deps.policy) {
      const includePii = caller.kind === 'admin'
        || (this.deps.services.auth.getGrants(caller.client_id).find((g) => g.connection_id === connection.id)?.visibility?.pii === true);
      const dlp = this.deps.policy.scanOutput(rawResult, {
        connection_id: connection.id,
        capability_id: capability.id,
        ...(caller.kind === 'client' ? { client_id: caller.client_id } : {}),
        includePii,
      });
      return this.sanitize(dlp.data);
    }
    return this.sanitize(rawResult);
  }

  private decode(row: StoredProposal, connection: Connection, capability: Capability, caller: ActionCaller): ProposalView {
    const decryptedInput = this.deps.vault.decryptJSON(JSON.parse(row.input), vaultContext.action(row.id, 'input'));
    const decryptedResult = row.result ? this.deps.vault.decryptJSON(JSON.parse(row.result), vaultContext.action(row.id, 'result')) : null;
    return this.sanitize({
      ...row,
      input: decryptedInput,
      result: this.projectResult(decryptedResult, connection, capability, caller),
      target: { label: connection.label, connector_id: connection.connector_id },
      effect: capability.effect,
      production_execution_enabled: Boolean(this.deps.executor),
      binding_digest: row.normalized_hash,
      human_summary: renderHumanLine(connection, capability, decryptedInput),
    });
  }

  private async admitted<T>(connectionId: string, operation: () => Promise<T>): Promise<T> {
    const release = connectionAdmission(this.deps.services).enter(connectionId);
    if (!release) throw new ActionError('CONNECTION_MAINTENANCE', '连接正在维护', 409);
    try { return await operation(); } finally { release(); }
  }

  private async admittedMany<T>(connectionIds: string[], operation: () => Promise<T>): Promise<T> {
    const unique = [...new Set(connectionIds)].sort();
    const releases: Array<() => void> = [];
    const admission = connectionAdmission(this.deps.services);
    try {
      for (const connId of unique) {
        const release = admission.enter(connId);
        if (!release) throw new ActionError('CONNECTION_MAINTENANCE', '连接正在维护', 409);
        releases.push(release);
      }
      return await operation();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  async status(): Promise<{ paused: boolean; production_execution_enabled: boolean }> {
    const [setting] = await this.deps.db.rawQuery("SELECT value FROM og_settings WHERE key='actions_paused'");
    return {
      paused: (setting as { value: string } | undefined)?.value !== 'false',
      production_execution_enabled: Boolean(this.deps.executor),
    };
  }

  /** Evaluate Policy Engine for an action without creating a proposal. */
  evaluateActionPolicy(
    connection: Connection,
    capability: Capability,
    input: unknown,
    caller: ActionCaller,
    consumeBudget = false,
  ): PolicyEvaluationResult | undefined {
    if (!this.deps.policy) return undefined;
    return this.deps.policy.evaluate({
      actor_kind: caller.kind,
      ...(caller.kind === 'client' ? { client_id: caller.client_id } : {}),
      connection_id: connection.id,
      capability_id: capability.id,
      capability_kind: capability.kind,
      effect: capability.effect,
      approval: capability.approval,
      input,
    }, { consumeBudget });
  }

  /**
   * Execute a Tier 1 additive/reversible write directly when Policy Engine grants `allow_with_budget`
   * and the global kill switch (`actions_paused`) is disabled.
   * Escalates transparently if budget is exhausted.
   */
  async executeTier1(
    req: { connection_id: string; capability_id: string; input: unknown },
    caller: ActionCaller,
  ): Promise<
    | { outcome: 'executed'; result: unknown; evaluation: PolicyEvaluationResult }
    | { outcome: 'escalated'; evaluation: PolicyEvaluationResult }
  > {
    return this.admitted(req.connection_id, async () => {
      const { connection, capability } = this.access(req.connection_id, req.capability_id, caller);
      if (validateCapabilityInput(capability, req.input)) throw new ActionError('INVALID_PARAMS', '参数不符合能力定义');
      if (!this.deps.executor) throw new ActionError('CAPABILITY_DISABLED', '当前实例未配置写操作执行器', 409);
      const currentStatus = await this.status();
      if (currentStatus.paused) throw new ActionError('CAPABILITY_DISABLED', '全部写操作已停止，请先在后台二次验证恢复', 409);
      if (connection.paused) throw new ActionError('CAPABILITY_DISABLED', '连接已暂停', 409);
      this.assertExecutableCapability(connection, capability);

      const evaluation = this.evaluateActionPolicy(connection, capability, req.input, caller, true);
      if (!evaluation) throw new ActionError('APPROVAL_REQUIRED', '需要人工批准', 409);
      if (evaluation.decision === 'deny') {
        await this.audit('action.policy_denied', connection.id, caller, { capability_id: capability.id, reason: evaluation.reason, matched_rule_id: evaluation.matched_rule_id });
        throw new ActionError('POLICY_DENIED', evaluation.reason, 403);
      }
      if (evaluation.decision !== 'allow_with_budget') {
        return { outcome: 'escalated', evaluation };
      }

      const idempotencyKey = proposalHash(connection.id, capability.id, { input: req.input, nonce: randomUUID() }, connection.updated_at);
      const raw = await this.deps.executor(connection, capability, req.input, idempotencyKey);
      const projected = this.projectResult(raw, connection, capability, caller);
      await this.audit('action.tier1_executed', connection.id, caller, {
        capability_id: capability.id,
        matched_rule_id: evaluation.matched_rule_id,
        budget: evaluation.budget,
      });
      return { outcome: 'executed', result: projected, evaluation };
    });
  }

  async submit(req: { connection_id: string; capability_id: string; input: unknown }, caller: ActionCaller) {
    return this.admitted(req.connection_id, () => this.submitAccepted(req, caller));
  }

  private async submitAccepted(req: { connection_id: string; capability_id: string; input: unknown }, caller: ActionCaller) {
    const { connection, capability } = this.access(req.connection_id, req.capability_id, caller);
    if (validateCapabilityInput(capability, req.input)) throw new ActionError('INVALID_PARAMS', '参数不符合能力定义');

    // Tier 3 hard-deny MUST reject immediately before creating any proposal or notification.
    const policyEval = this.evaluateActionPolicy(connection, capability, req.input, caller, false);
    if (policyEval?.decision === 'deny') {
      await this.audit('action.policy_denied', connection.id, caller, {
        capability_id: capability.id,
        tier: 3,
        matched_rule_id: policyEval.matched_rule_id,
        reason: policyEval.reason,
      });
      throw new ActionError('POLICY_DENIED', policyEval.reason, 403);
    }

    const ttlMs = (policyEval?.approval_ttl_seconds ?? 15 * 60) * 1000;
    const id = randomUUID(), now = new Date().toISOString(), expires = new Date(Date.now() + ttlMs).toISOString();
    const hash = proposalHash(connection.id, capability.id, req.input, connection.updated_at);
    await this.deps.db.rawTransaction([
      { sql: `INSERT INTO action_proposals(id,client_id,connection_id,capability_id,input,normalized_hash,status,created_at) VALUES (?,?,?,?,?,?,'pending',?)`, params: [id, caller.kind === 'client' ? caller.client_id : `admin:${caller.user_id}`, connection.id, capability.id, JSON.stringify(this.deps.vault.encryptJSON(req.input, vaultContext.action(id, 'input'))), hash, now] },
      { sql: `INSERT INTO og_action_meta(proposal_id,revision,expires_at) VALUES (?,?,?)`, params: [id, connection.updated_at, expires] },
    ]);
    await this.audit('action.proposed', id, caller, { hash, ...(policyEval?.matched_rule_id ? { matched_rule_id: policyEval.matched_rule_id } : {}) });
    return this.get(id, caller);
  }

  async get(id: string, caller: ActionCaller) {
    let row = await this.stored(id);
    this.checkOwner(row, caller);
    if ((row.status === 'pending' || row.status === 'approved') && !future(row.expires_at)) {
      await this.deps.db.rawRun(`UPDATE action_proposals SET status='expired' WHERE id=? AND status IN ('pending','approved')
        AND EXISTS (SELECT 1 FROM og_action_meta WHERE proposal_id=? AND (julianday(expires_at) IS NULL OR julianday(expires_at)<=julianday('now')))`, [id, id]);
      row = await this.stored(id);
    }
    const { connection, capability } = this.checkOwner(row, caller);
    return this.decode(row, connection, capability, caller);
  }

  async list(caller: ActionCaller) {
    const rows = await this.deps.db.rawQuery(`SELECT id FROM action_proposals ${caller.kind === 'client' ? 'WHERE client_id=?' : ''} ORDER BY created_at DESC LIMIT 100`, caller.kind === 'client' ? [caller.client_id] : []);
    const out: ProposalView[] = [];
    for (const row of rows as { id: string }[]) { try { out.push(await this.get(row.id, caller)); } catch (e) { if (!(e instanceof ActionError)) throw e; } }
    return out;
  }

  async update(id: string, input: unknown, caller: ActionCaller) {
    const row = await this.stored(id);
    this.checkOwner(row, caller);
    return this.admitted(row.connection_id, () => this.updateAccepted(id, input, caller));
  }

  private async updateAccepted(id: string, input: unknown, caller: ActionCaller) {
    const row = await this.stored(id), { connection, capability } = this.checkOwner(row, caller);
    if (!['pending', 'approved', 'stale'].includes(row.status)) throw new ActionError('INVALID_STATE', '当前提案不能修改', 409);
    if (validateCapabilityInput(capability, input)) throw new ActionError('INVALID_PARAMS', '参数不符合能力定义');
    const policyEval = this.evaluateActionPolicy(connection, capability, input, caller, false);
    if (policyEval?.decision === 'deny') {
      await this.audit('action.policy_denied', connection.id, caller, { capability_id: capability.id, tier: 3, reason: policyEval.reason });
      throw new ActionError('POLICY_DENIED', policyEval.reason, 403);
    }
    const hash = proposalHash(connection.id, capability.id, input, connection.updated_at);
    const [changed] = await this.deps.db.rawTransaction([
      { sql: `UPDATE action_proposals SET input=?,normalized_hash=?,status='pending' WHERE id=? AND normalized_hash=? AND status IN ('pending','approved','stale')`, params: [JSON.stringify(this.deps.vault.encryptJSON(input, vaultContext.action(id, 'input'))), hash, id, row.normalized_hash], expectChanges: 1 },
      { sql: `UPDATE og_action_meta SET revision=?,expires_at=? WHERE proposal_id=? AND EXISTS (SELECT 1 FROM action_proposals WHERE id=? AND normalized_hash=? AND status='pending')`, params: [connection.updated_at, new Date(Date.now() + 900_000).toISOString(), id, id, hash] },
      { sql: `DELETE FROM approvals WHERE proposal_id=? AND EXISTS (SELECT 1 FROM action_proposals WHERE id=? AND normalized_hash=? AND status='pending')`, params: [id, id, hash] },
      { sql: `DELETE FROM og_action_approvals WHERE proposal_id=? AND EXISTS (SELECT 1 FROM action_proposals WHERE id=? AND normalized_hash=? AND status='pending')`, params: [id, id, hash] },
    ]).catch(() => { throw new ActionError('INVALID_STATE', '提案已变更，请重新读取', 409); });
    if ((changed as { changes: number }).changes !== 1) throw new ActionError('INVALID_STATE', '提案已被其他请求修改，请重新读取', 409);
    await this.audit('action.content_changed', id, caller, { hash });
    return this.get(id, caller);
  }

  async approve(id: string, expectedHash: string, userId: string, method: ActionApprovalMethod) {
    const row = await this.stored(id), caller: ActionCaller = { kind: 'admin', user_id: userId };
    const { connection } = this.checkOwner(row, caller);
    if (connection.paused) throw new ActionError('CAPABILITY_DISABLED', '连接已暂停', 409);
    if (row.status !== 'pending') throw new ActionError('INVALID_STATE', '提案不在待批准状态', 409);
    if (!future(row.expires_at)) throw new ActionError('APPROVAL_EXPIRED', '提案已过期', 409);
    if (row.normalized_hash !== expectedHash || row.revision !== connection.updated_at) throw new ActionError('APPROVAL_CONTENT_CHANGED', '内容或连接配置已变更，请重新提交', 409);
    const approvedAt = new Date().toISOString();
    const expires = new Date(Date.now() + 900_000).toISOString();
    const proof = await this.signProof(id, expectedHash, method, approvedAt);
    const [changed] = await this.deps.db.rawTransaction([
      { sql: `UPDATE action_proposals SET status='approved' WHERE id=? AND normalized_hash=? AND status='pending'
        AND EXISTS (SELECT 1 FROM connections WHERE id=? AND updated_at=? AND paused=0)
        AND EXISTS (SELECT 1 FROM og_action_meta WHERE proposal_id=? AND revision=? AND julianday(expires_at)>julianday('now'))`, params: [id, expectedHash, connection.id, row.revision, id, row.revision], expectChanges: 1 },
      { sql: `INSERT INTO approvals(proposal_id,approved_by,approved_hash) SELECT id,?,normalized_hash FROM action_proposals WHERE id=? AND status='approved' AND normalized_hash=?`, params: [userId, id, expectedHash], expectChanges: 1 },
      { sql: `INSERT OR REPLACE INTO og_action_approvals(proposal_id,method,expires_at,proof) VALUES (?,?,?,?)`, params: [id, method, expires, JSON.stringify(proof)], expectChanges: 1 },
    ]).catch(() => { throw new ActionError('APPROVAL_CONTENT_CHANGED', '提案或连接已变更，请重新读取', 409); });
    if ((changed as { changes: number }).changes !== 1) throw new ActionError('APPROVAL_CONTENT_CHANGED', '提案已变更，请重新读取', 409);
    await this.audit('action.approved', id, caller, { hash: expectedHash, method });
    this.notifyDecision('single', id, 'approved');
    return this.get(id, caller);
  }

  async reject(id: string, caller: ActionCaller) {
    const row = await this.stored(id); this.checkOwner(row, caller);
    if (caller.kind !== 'admin') throw new ActionError('PERMISSION_DENIED', '只能在后台拒绝提案', 403);
    await this.deps.db.rawRun(`UPDATE action_proposals SET status='rejected' WHERE id=? AND status IN ('pending','approved')`, [id]);
    await this.audit('action.rejected', id, caller, {});
    this.notifyDecision('single', id, 'rejected');
    return this.get(id, caller);
  }

  async pause(caller: ActionCaller) {
    await this.deps.db.rawRun(`INSERT OR REPLACE INTO og_settings(key,value) VALUES ('actions_paused','true')`);
    await this.audit('actions.paused', 'all', caller, {});
    return { paused: true, production_execution_enabled: Boolean(this.deps.executor) };
  }

  async resume(caller: ActionCaller, method: ActionApprovalMethod) {
    if (caller.kind !== 'admin') throw new ActionError('PERMISSION_DENIED', '只能在后台恢复写操作', 403);
    if (!this.deps.executor) throw new ActionError('CAPABILITY_DISABLED', '当前实例未配置写操作执行器', 409);
    await this.deps.db.rawRun(`INSERT OR REPLACE INTO og_settings(key,value) VALUES ('actions_paused','false')`);
    await this.audit('actions.resumed', 'all', caller, { method });
    return { paused: false, production_execution_enabled: true };
  }

  async execute(id: string, caller: ActionCaller) {
    const row = await this.stored(id), { connection, capability } = this.checkOwner(row, caller);
    if (!this.deps.executor) throw new ActionError('CAPABILITY_DISABLED', '当前实例未配置写操作执行器', 409);
    if (row.status === 'executed' || row.status === 'unknown_outcome' || row.status === 'failed') return this.get(id, caller);
    const [setting] = await this.deps.db.rawQuery("SELECT value FROM og_settings WHERE key='actions_paused'");
    if ((setting as { value: string } | undefined)?.value !== 'false') throw new ActionError('CAPABILITY_DISABLED', '全部写操作已停止，请先在后台二次验证恢复', 409);
    const [approval] = await this.deps.db.rawQuery(`SELECT a.id,a.approved_hash,m.expires_at,m.proof FROM approvals a JOIN og_action_approvals m ON m.proposal_id=a.proposal_id WHERE a.proposal_id=? ORDER BY a.id DESC LIMIT 1`, [id]);
    const signed = approval as { id: number; approved_hash: string; expires_at: string; proof?: string | null } | undefined;
    if (!signed || row.status !== 'approved') throw new ActionError('APPROVAL_REQUIRED', '需要人工批准', 409);
    if (!future(signed.expires_at) || !future(row.expires_at)) throw new ActionError('APPROVAL_EXPIRED', '提案或批准已过期', 409);
    const input = this.deps.vault.decryptJSON(JSON.parse(row.input), vaultContext.action(id, 'input'));
    if (signed.approved_hash !== row.normalized_hash || row.revision !== connection.updated_at || signed.approved_hash !== proposalHash(row.connection_id, row.capability_id, input, connection.updated_at)) throw new ActionError('APPROVAL_CONTENT_CHANGED', '批准绑定的内容或连接已变更', 409);
    if (signed.proof) {
      let parsedProof: ApprovalProof | null = null;
      try { parsedProof = JSON.parse(signed.proof) as ApprovalProof; } catch { parsedProof = null; }
      if (!parsedProof || !(await this.verifyProof(parsedProof, id, row.normalized_hash))) {
        throw new ActionError('APPROVAL_CONTENT_CHANGED', '批准签名凭证校验失败', 409);
      }
    }
    if (connection.paused) throw new ActionError('CAPABILITY_DISABLED', '连接已暂停', 409);
    this.assertExecutableCapability(connection, capability);
    this.checkOwner(row, caller);
    const token = randomUUID();
    const clientGate = caller.kind === 'client' ? `AND EXISTS (
      SELECT 1 FROM clients c JOIN grants g ON g.client_id=c.id JOIN json_each(g.capabilities) permission
      WHERE c.id=? AND c.revoked=0 AND (c.expires_at IS NULL OR julianday(c.expires_at)>julianday('now'))
        AND g.connection_id=action_proposals.connection_id AND permission.value IN (?, ?))` : '';
    const [, claimed] = await this.deps.db.rawTransaction([
      { sql: `UPDATE action_proposals SET status='running' WHERE id=? AND status='approved' AND connection_id=? AND capability_id=? AND normalized_hash=? AND input=?
        AND EXISTS (SELECT 1 FROM og_settings WHERE key='actions_paused' AND value='false')
        AND EXISTS (SELECT 1 FROM connections WHERE id=action_proposals.connection_id AND updated_at=? AND paused=0)
        AND EXISTS (SELECT 1 FROM og_action_meta WHERE proposal_id=action_proposals.id AND revision=? AND julianday(expires_at)>julianday('now'))
        AND EXISTS (SELECT 1 FROM approvals a JOIN og_action_approvals m ON m.proposal_id=a.proposal_id
          WHERE a.proposal_id=action_proposals.id AND a.id=? AND a.approved_hash=action_proposals.normalized_hash
            AND a.id=(SELECT MAX(latest.id) FROM approvals latest WHERE latest.proposal_id=action_proposals.id)
            AND m.method IN ('passkey','totp') AND julianday(m.expires_at)>julianday('now')) ${clientGate}`,
        params: [id, connection.id, capability.id, row.normalized_hash, row.input, row.revision, row.revision, signed.id,
          ...(caller.kind === 'client' ? [caller.client_id, `propose:${capability.id}`, capability.id] : [])], expectChanges: 1 },
      { sql: `INSERT INTO og_action_claims(proposal_id,attempt,token,claimed_at) VALUES (?,1,?,?)
          ON CONFLICT(proposal_id) DO UPDATE SET attempt=og_action_claims.attempt+1,token=excluded.token,claimed_at=excluded.claimed_at
          RETURNING attempt`, params: [id, token, new Date().toISOString()], mode: 'get' },
    ]).catch(() => { throw new ActionError('INVALID_STATE', '提案、批准或执行开关已变更，请重新读取', 409); });
    const attempt = (claimed as { attempt: number }).attempt;
    let status: string, result: unknown;
    try {
      const raw = await this.deps.executor(connection, capability, input, row.normalized_hash);
      if (isResultEnvelope(raw)) {
        const sanitizedEnvelope = sanitizeResultEnvelope(raw, this.deps.invokeOpts.sanitize);
        if (sanitizedEnvelope.outcome === 'error') {
          const errCode = sanitizedEnvelope.error?.code ?? 'INTERNAL_ERROR';
          if (PRE_SEND_ERROR_CODES.has(errCode)) {
            status = 'failed';
            result = sanitizedEnvelope;
          } else {
            status = 'unknown_outcome';
            result = { code: 'OUTCOME_UNKNOWN', retryable: false, upstream_code: errCode };
          }
        } else {
          status = 'executed';
          result = sanitizedEnvelope;
        }
      } else {
        status = 'executed';
        result = raw;
      }
    } catch {
      status = 'unknown_outcome';
      result = { code: 'OUTCOME_UNKNOWN', retryable: false };
    }
    let encrypted: string;
    try { encrypted = JSON.stringify(this.deps.vault.encryptJSON(this.sanitize(result ?? null), vaultContext.action(id, 'result'))); }
    catch { status = 'unknown_outcome'; encrypted = JSON.stringify(this.deps.vault.encryptJSON({ code: 'OUTCOME_UNKNOWN', retryable: false }, vaultContext.action(id, 'result'))); }
    const [completed] = await this.deps.db.rawTransaction([
      { sql: `UPDATE action_proposals SET status=? WHERE id=? AND status='running' AND normalized_hash=?
        AND EXISTS (SELECT 1 FROM og_action_meta WHERE proposal_id=? AND revision=?)
        AND EXISTS (SELECT 1 FROM og_action_claims WHERE proposal_id=? AND attempt=? AND token=?)`, params: [status, id, row.normalized_hash, id, row.revision, id, attempt, token] },
      { sql: `UPDATE og_action_meta SET result=? WHERE proposal_id=? AND changes()=1`, params: [encrypted, id] },
      { sql: `UPDATE og_action_claims SET token=NULL WHERE proposal_id=? AND attempt=? AND token=? AND changes()=1`, params: [id, attempt, token] },
    ]);
    if ((completed as { changes: number }).changes === 1) await this.audit(`action.${status}`, id, caller, { hash: row.normalized_hash, attempt });
    return this.get(id, caller);
  }

  // ── BatchProposal (ADR §5.3) ───────────────────────────────────────────────

  private async storedBatch(batchId: string): Promise<StoredBatchProposal> {
    const [row] = await this.deps.db.rawQuery('SELECT * FROM og_batch_proposals WHERE batch_id=?', [batchId]);
    if (!row) throw new ActionError('PROPOSAL_NOT_FOUND', '批量提案不存在', 404);
    return row as StoredBatchProposal;
  }

  private decodeBatch(row: StoredBatchProposal, caller: ActionCaller): BatchProposal {
    if (caller.kind === 'client' && row.client_id !== caller.client_id) {
      throw new ActionError('PERMISSION_DENIED', '不可访问其他客户端的批量提案', 403);
    }
    const items = this.deps.vault.decryptJSON<BatchProposalItem[]>(
      JSON.parse(row.items_ciphertext),
      vaultContext.batchAction(row.batch_id, 'items'),
    );
    const rawResults = row.results_ciphertext
      ? this.deps.vault.decryptJSON<BatchProposalItemResult[]>(
        JSON.parse(row.results_ciphertext),
        vaultContext.batchAction(row.batch_id, 'results'),
      )
      : undefined;
    const projectedResults = rawResults?.map((itemRes) => {
      const conn = this.deps.services.connections.get(itemRes.connection_id);
      const cap = conn ? this.deps.services.capabilities.get(conn.connector_id, itemRes.capability_id, conn) : undefined;
      return {
        ...itemRes,
        ...(itemRes.result !== undefined && conn && cap
          ? { result: this.projectResult(itemRes.result, conn, cap, caller) }
          : {}),
      };
    });
    return this.sanitize({
      batch_id: row.batch_id,
      client_id: row.client_id,
      summary: JSON.parse(row.summary) as BatchProposal['summary'],
      items,
      binding_digest: row.binding_digest,
      policy_note: row.policy_note,
      expires_at: row.expires_at,
      status: row.status,
      created_at: row.created_at,
      ...(projectedResults ? { results: projectedResults } : {}),
    });
  }

  async submitBatch(
    req: { items: ReadonlyArray<{ connection_id: string; capability_id: string; input?: unknown }> },
    caller: ActionCaller,
  ): Promise<BatchProposal> {
    if (!Array.isArray(req.items) || req.items.length === 0 || req.items.length > 100) {
      throw new ActionError('INVALID_PARAMS', '批量提案必须包含 1 至 100 条操作子项', 400);
    }
    const connectionIds = req.items.map((item) => item.connection_id);
    return this.admittedMany(connectionIds, async () => {
      const preparedItems: BatchProposalItem[] = [];
      const revisions: Record<string, string> = {};
      const byEffect: Record<string, number> = { write: 0, external_send: 0, financial: 0, destructive: 0 };
      const uniqueConnections = new Set<string>();
      const policyNotes: string[] = [];

      for (let i = 0; i < req.items.length; i++) {
        const rawItem = req.items[i]!;
        const seq = i + 1;
        const { connection, capability } = this.access(rawItem.connection_id, rawItem.capability_id, caller);
        const input = Object.hasOwn(rawItem, 'input') ? rawItem.input : {};
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          throw new ActionError('INVALID_PARAMS', `第 ${seq} 项参数必须为 JSON 对象`, 400);
        }
        if (validateCapabilityInput(capability, input)) {
          throw new ActionError('INVALID_PARAMS', `第 ${seq} 项参数不符合能力定义`, 400);
        }

        // Pre-submission Tier 3 pruning: ANY item hitting Tier 3 rejects the entire batch immediately.
        const policyEval = this.evaluateActionPolicy(connection, capability, input, caller, false);
        if (policyEval?.decision === 'deny' || capability.effect === 'destructive') {
          const reason = policyEval?.decision === 'deny' ? policyEval.reason : '破坏性操作不可进入批量提案 (Tier 3)';
          await this.audit('batch_action.policy_denied', connection.id, caller, {
            failed_seq: seq,
            capability_id: capability.id,
            tier: 3,
            reason,
            ...(policyEval?.matched_rule_id ? { matched_rule_id: policyEval.matched_rule_id } : {}),
          });
          throw new ActionError('POLICY_DENIED', `批量提案第 ${seq} 项命中 Tier 3 硬拒绝，整批已拒绝：${reason}`, 403);
        }
        if (policyEval?.matched_rule_id) policyNotes.push(`#${seq}:${policyEval.matched_rule_id}`);

        const effect = capability.effect as 'write' | 'external_send' | 'financial';
        byEffect[effect] = (byEffect[effect] ?? 0) + 1;
        revisions[connection.id] = connection.updated_at;
        uniqueConnections.add(connection.id);

        preparedItems.push({
          seq,
          connection_id: connection.id,
          capability_id: capability.id,
          input: structuredClone(input) as Record<string, unknown>,
          effect,
          human_line: renderHumanLine(connection, capability, input),
        });
      }

      const batchId = `batch_${randomUUID()}`;
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      const digest = batchBindingDigest(preparedItems, revisions);
      const summary: BatchProposal['summary'] = {
        total_steps: preparedItems.length,
        by_effect: byEffect,
        connections: [...uniqueConnections].sort(),
      };
      const policyNote = policyNotes.length > 0
        ? `已通过 Tier 3 前置剪枝（0 项破坏性操作）；命中规则：${policyNotes.slice(0, 8).join(', ')}`
        : '已通过 Tier 3 前置剪枝（0 项破坏性操作），待管理员二次验证审批';
      const itemsCiphertext = JSON.stringify(
        this.deps.vault.encryptJSON(preparedItems, vaultContext.batchAction(batchId, 'items')),
      );
      const clientId = caller.kind === 'client' ? caller.client_id : `admin:${caller.user_id}`;

      await this.deps.db.rawRun(
        `INSERT INTO og_batch_proposals(batch_id,client_id,summary,items_ciphertext,revisions,binding_digest,policy_note,status,expires_at,created_at)
         VALUES (?,?,?,?,?,?,?,'pending',?,?)`,
        [batchId, clientId, JSON.stringify(summary), itemsCiphertext, JSON.stringify(revisions), digest, policyNote, expiresAt, now],
      );
      await this.audit('batch_action.proposed', batchId, caller, {
        binding_digest: digest,
        total_steps: summary.total_steps,
        by_effect: summary.by_effect,
        connections: summary.connections,
      });
      return this.getBatch(batchId, caller);
    });
  }

  async getBatch(batchId: string, caller: ActionCaller): Promise<BatchProposal> {
    let row = await this.storedBatch(batchId);
    if (caller.kind === 'client' && row.client_id !== caller.client_id) {
      throw new ActionError('PERMISSION_DENIED', '不可访问其他客户端的批量提案', 403);
    }
    if ((row.status === 'pending' || row.status === 'approved') && !future(row.expires_at)) {
      await this.deps.db.rawRun(
        `UPDATE og_batch_proposals SET status='expired' WHERE batch_id=? AND status IN ('pending','approved')
         AND (julianday(expires_at) IS NULL OR julianday(expires_at)<=julianday('now'))`,
        [batchId],
      );
      row = await this.storedBatch(batchId);
    }
    return this.decodeBatch(row, caller);
  }

  async listBatches(caller: ActionCaller): Promise<BatchProposal[]> {
    const rows = await this.deps.db.rawQuery(
      `SELECT batch_id FROM og_batch_proposals ${caller.kind === 'client' ? 'WHERE client_id=?' : ''} ORDER BY created_at DESC LIMIT 100`,
      caller.kind === 'client' ? [caller.client_id] : [],
    ) as Array<{ batch_id: string }>;
    const out: BatchProposal[] = [];
    for (const row of rows) {
      try { out.push(await this.getBatch(row.batch_id, caller)); }
      catch (e) { if (!(e instanceof ActionError)) throw e; }
    }
    return out;
  }

  async approveBatch(batchId: string, expectedDigest: string, userId: string, method: ActionApprovalMethod): Promise<BatchProposal> {
    const caller: ActionCaller = { kind: 'admin', user_id: userId };
    const row = await this.storedBatch(batchId);
    if (row.status !== 'pending') throw new ActionError('INVALID_STATE', '批量提案不在待批准状态', 409);
    if (!future(row.expires_at)) throw new ActionError('APPROVAL_EXPIRED', '批量提案已过期', 409);
    if (row.binding_digest !== expectedDigest) throw new ActionError('APPROVAL_CONTENT_CHANGED', '批量提案摘要不匹配，请重新读取', 409);

    const revisions = JSON.parse(row.revisions) as Record<string, string>;
    for (const [connId, rev] of Object.entries(revisions)) {
      const conn = this.deps.services.connections.get(connId);
      if (!conn) throw new ActionError('CONNECTION_NOT_FOUND', `连接 ${connId} 已不存在`, 409);
      if (conn.paused) throw new ActionError('CAPABILITY_DISABLED', `连接 ${conn.label} 已暂停`, 409);
      if (conn.updated_at !== rev) throw new ActionError('APPROVAL_CONTENT_CHANGED', `连接 ${conn.label} 配置已变更，请重新提交批量提案`, 409);
    }

    const approvedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    const proof = await this.signProof(batchId, expectedDigest, method, approvedAt);
    const [changed] = await this.deps.db.rawTransaction([
      {
        sql: `UPDATE og_batch_proposals SET status='approved' WHERE batch_id=? AND binding_digest=? AND status='pending'
          AND julianday(expires_at)>julianday('now')`,
        params: [batchId, expectedDigest],
        expectChanges: 1,
      },
      {
        sql: `INSERT OR REPLACE INTO og_batch_approvals(batch_id,approved_by,approved_digest,method,proof,expires_at,at) VALUES (?,?,?,?,?,?,?)`,
        params: [batchId, userId, expectedDigest, method, JSON.stringify(proof), expiresAt, approvedAt],
        expectChanges: 1,
      },
    ]).catch(() => { throw new ActionError('APPROVAL_CONTENT_CHANGED', '批量提案已变更，请重新读取', 409); });
    if ((changed as { changes: number }).changes !== 1) {
      throw new ActionError('APPROVAL_CONTENT_CHANGED', '批量提案已变更，请重新读取', 409);
    }
    await this.audit('batch_action.approved', batchId, caller, { binding_digest: expectedDigest, method });
    this.notifyDecision('batch', batchId, 'approved');
    return this.getBatch(batchId, caller);
  }

  async rejectBatch(batchId: string, caller: ActionCaller): Promise<BatchProposal> {
    await this.storedBatch(batchId);
    if (caller.kind !== 'admin') throw new ActionError('PERMISSION_DENIED', '只能在后台拒绝批量提案', 403);
    await this.deps.db.rawRun(`UPDATE og_batch_proposals SET status='rejected' WHERE batch_id=? AND status IN ('pending','approved')`, [batchId]);
    await this.audit('batch_action.rejected', batchId, caller, {});
    this.notifyDecision('batch', batchId, 'rejected');
    return this.getBatch(batchId, caller);
  }

  async executeBatch(batchId: string, caller: ActionCaller): Promise<BatchProposal> {
    const row = await this.storedBatch(batchId);
    if (caller.kind === 'client' && row.client_id !== caller.client_id) {
      throw new ActionError('PERMISSION_DENIED', '不可访问其他客户端的批量提案', 403);
    }
    if (!this.deps.executor) throw new ActionError('CAPABILITY_DISABLED', '当前实例未配置写操作执行器', 409);
    // Anti-replay: once finished, never re-execute.
    if (row.status === 'completed' || row.status === 'partial') {
      return this.getBatch(batchId, caller);
    }
    const [setting] = await this.deps.db.rawQuery("SELECT value FROM og_settings WHERE key='actions_paused'");
    if ((setting as { value: string } | undefined)?.value !== 'false') {
      throw new ActionError('CAPABILITY_DISABLED', '全部写操作已停止，请先在后台二次验证恢复', 409);
    }
    const [approvalRow] = await this.deps.db.rawQuery('SELECT * FROM og_batch_approvals WHERE batch_id=?', [batchId]);
    const approval = approvalRow as { approved_digest: string; method: string; proof: string; expires_at: string } | undefined;
    if (!approval || row.status !== 'approved') throw new ActionError('APPROVAL_REQUIRED', '需要人工批准', 409);
    if (!future(approval.expires_at) || !future(row.expires_at)) throw new ActionError('APPROVAL_EXPIRED', '批量提案或批准已过期', 409);

    const items = this.deps.vault.decryptJSON<BatchProposalItem[]>(
      JSON.parse(row.items_ciphertext),
      vaultContext.batchAction(batchId, 'items'),
    );
    const revisions = JSON.parse(row.revisions) as Record<string, string>;
    const currentRevisions: Record<string, string> = {};
    for (const item of items) {
      const { connection, capability } = this.access(item.connection_id, item.capability_id, caller);
      if (connection.paused) throw new ActionError('CAPABILITY_DISABLED', `连接 ${connection.label} 已暂停`, 409);
      if (connection.updated_at !== revisions[connection.id]) {
        throw new ActionError('APPROVAL_CONTENT_CHANGED', `连接 ${connection.label} 配置已变更`, 409);
      }
      this.assertExecutableCapability(connection, capability);
      currentRevisions[connection.id] = connection.updated_at;
    }
    const recomputedDigest = batchBindingDigest(items, currentRevisions);
    if (approval.approved_digest !== row.binding_digest || recomputedDigest !== row.binding_digest) {
      throw new ActionError('APPROVAL_CONTENT_CHANGED', '批量提案绑定摘要已变更', 409);
    }
    let parsedProof: ApprovalProof | null = null;
    try { parsedProof = JSON.parse(approval.proof) as ApprovalProof; } catch { parsedProof = null; }
    if (!parsedProof || !(await this.verifyProof(parsedProof, batchId, row.binding_digest))) {
      throw new ActionError('APPROVAL_CONTENT_CHANGED', '批量批准签名凭证校验失败', 409);
    }

    const token = randomUUID();
    const [, claimed] = await this.deps.db.rawTransaction([
      {
        sql: `UPDATE og_batch_proposals SET status='running' WHERE batch_id=? AND status='approved' AND binding_digest=?
          AND EXISTS (SELECT 1 FROM og_settings WHERE key='actions_paused' AND value='false')
          AND julianday(expires_at)>julianday('now')
          AND EXISTS (SELECT 1 FROM og_batch_approvals WHERE batch_id=og_batch_proposals.batch_id AND approved_digest=og_batch_proposals.binding_digest AND julianday(expires_at)>julianday('now'))`,
        params: [batchId, row.binding_digest],
        expectChanges: 1,
      },
      {
        sql: `INSERT INTO og_batch_claims(batch_id,attempt,token,claimed_at) VALUES (?,1,?,?)
          ON CONFLICT(batch_id) DO UPDATE SET attempt=og_batch_claims.attempt+1,token=excluded.token,claimed_at=excluded.claimed_at
          RETURNING attempt`,
        params: [batchId, token, new Date().toISOString()],
        mode: 'get',
      },
    ]).catch(() => { throw new ActionError('INVALID_STATE', '批量提案状态或执行开关已变更', 409); });
    const attempt = (claimed as { attempt: number }).attempt;

    const itemResults: BatchProposalItemResult[] = [];
    let aborted = false;

    for (const item of items) {
      if (aborted) {
        itemResults.push({
          seq: item.seq,
          connection_id: item.connection_id,
          capability_id: item.capability_id,
          status: 'skipped',
          error: { code: 'BATCH_SHORT_CIRCUITED', message: '前序步骤失败或写操作已暂停，已跳过' },
        });
        continue;
      }

      // Recheck global kill switch and connection state before every single step!
      const [liveSwitch] = await this.deps.db.rawQuery("SELECT value FROM og_settings WHERE key='actions_paused'");
      const conn = this.deps.services.connections.get(item.connection_id);
      const cap = conn ? this.deps.services.capabilities.get(conn.connector_id, item.capability_id, conn) : undefined;
      if ((liveSwitch as { value: string } | undefined)?.value !== 'false' || !conn || conn.paused || !cap || conn.updated_at !== revisions[conn.id]) {
        aborted = true;
        itemResults.push({
          seq: item.seq,
          connection_id: item.connection_id,
          capability_id: item.capability_id,
          status: 'failed',
          error: { code: 'CAPABILITY_DISABLED', message: '执行期间写操作已暂停或连接状态已变化' },
        });
        await this.audit('batch_action.item_failed', batchId, caller, { seq: item.seq, connection_id: item.connection_id, capability_id: item.capability_id, code: 'CAPABILITY_DISABLED' });
        continue;
      }

      try {
        const raw = await this.deps.executor(conn, cap, item.input, `${row.binding_digest}:${item.seq}`);
        if (isResultEnvelope(raw)) {
          const sanitizedEnvelope = sanitizeResultEnvelope(raw, this.deps.invokeOpts.sanitize);
          if (sanitizedEnvelope.outcome === 'error') {
            const errCode = sanitizedEnvelope.error?.code ?? 'INTERNAL_ERROR';
            const stepStatus = PRE_SEND_ERROR_CODES.has(errCode) ? 'failed' : 'unknown_outcome';
            aborted = true;
            itemResults.push({
              seq: item.seq,
              connection_id: item.connection_id,
              capability_id: item.capability_id,
              status: stepStatus,
              result: stepStatus === 'failed' ? sanitizedEnvelope : { code: 'OUTCOME_UNKNOWN', retryable: false, upstream_code: errCode },
              error: { code: errCode, message: sanitizedEnvelope.error?.message ?? '执行失败' },
            });
            await this.audit(`batch_action.item_${stepStatus}`, batchId, caller, { seq: item.seq, connection_id: item.connection_id, capability_id: item.capability_id, code: errCode });
          } else {
            itemResults.push({
              seq: item.seq,
              connection_id: item.connection_id,
              capability_id: item.capability_id,
              status: 'executed',
              result: sanitizedEnvelope,
            });
            await this.audit('batch_action.item_executed', batchId, caller, { seq: item.seq, connection_id: item.connection_id, capability_id: item.capability_id });
          }
        } else {
          itemResults.push({
            seq: item.seq,
            connection_id: item.connection_id,
            capability_id: item.capability_id,
            status: 'executed',
            result: raw,
          });
          await this.audit('batch_action.item_executed', batchId, caller, { seq: item.seq, connection_id: item.connection_id, capability_id: item.capability_id });
        }
      } catch {
        aborted = true;
        itemResults.push({
          seq: item.seq,
          connection_id: item.connection_id,
          capability_id: item.capability_id,
          status: 'unknown_outcome',
          result: { code: 'OUTCOME_UNKNOWN', retryable: false },
          error: { code: 'OUTCOME_UNKNOWN', message: '操作结果未知，已停止后续步骤' },
        });
        await this.audit('batch_action.item_unknown_outcome', batchId, caller, { seq: item.seq, connection_id: item.connection_id, capability_id: item.capability_id });
      }
    }

    const finalStatus: BatchProposalStatus = itemResults.every((r) => r.status === 'executed') ? 'completed' : 'partial';
    const encryptedResults = JSON.stringify(
      this.deps.vault.encryptJSON(this.sanitize(itemResults), vaultContext.batchAction(batchId, 'results')),
    );
    const [completed] = await this.deps.db.rawTransaction([
      {
        sql: `UPDATE og_batch_proposals SET status=?, results_ciphertext=? WHERE batch_id=? AND status='running' AND binding_digest=?
          AND EXISTS (SELECT 1 FROM og_batch_claims WHERE batch_id=? AND attempt=? AND token=?)`,
        params: [finalStatus, encryptedResults, batchId, row.binding_digest, batchId, attempt, token],
      },
      {
        sql: `UPDATE og_batch_claims SET token=NULL WHERE batch_id=? AND attempt=? AND token=? AND changes()=1`,
        params: [batchId, attempt, token],
      },
    ]);
    if ((completed as { changes: number }).changes === 1) {
      await this.audit(`batch_action.${finalStatus}`, batchId, caller, {
        binding_digest: row.binding_digest,
        attempt,
        executed: itemResults.filter((r) => r.status === 'executed').length,
        total: itemResults.length,
      });
    }
    return this.getBatch(batchId, caller);
  }

  private async audit(action: string, id: string, caller: ActionCaller, detail: unknown) {
    await this.deps.services.audit.append({ action, target: id, client_id: caller.kind === 'client' ? caller.client_id : undefined, detail: this.sanitize({ actor: caller, detail }) });
  }
}
