import { randomUUID } from 'node:crypto';
import type { DbClient } from '@owngate/db';
import {
  evaluatePolicy,
  policyRuleSchema,
  SlidingWindowBudgetTracker,
  type Connection,
  type PolicyEvalContext,
  type PolicyEvaluationResult,
  type PolicyRule,
  type RiskTier,
} from '@owngate/core';
import {
  isSafeDlpPattern,
  scanAndRedactDlp,
  type DlpCategory,
  type DlpCustomRule,
  type DlpScanResult,
} from '@owngate/vault';

export interface StoredDlpRule extends DlpCustomRule {
  id: string;
  connection_id: string;
  updated_at: string;
}

export class PolicyError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface PolicyServiceDeps {
  db: DbClient;
  audit: (entry: { action: string; target?: string | undefined; client_id?: string | undefined; detail?: unknown }) => Promise<void> | void;
  getConnection?: (connectionId: string) => Connection | undefined;
  resolveDefaultRiskTier?: (connectionId: string, capabilityId: string) => RiskTier | undefined;
  now?: () => number;
}

export class PolicyService {
  private readonly rules = new Map<string, PolicyRule>();
  private readonly dlpRules = new Map<string, StoredDlpRule>();
  private readonly budgetTracker = new SlidingWindowBudgetTracker();
  private riskTierResolver: ((connectionId: string, capabilityId: string) => RiskTier | undefined) | undefined;

  constructor(private readonly deps: PolicyServiceDeps) {
    this.riskTierResolver = deps.resolveDefaultRiskTier;
  }

  /** Allow late binding of risk-tier providers (e.g. MCP Tool Pinning snapshots). */
  setRiskTierResolver(resolver: (connectionId: string, capabilityId: string) => RiskTier | undefined): void {
    this.riskTierResolver = resolver;
  }

  async init(): Promise<void> {
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_policy_rules (
      id TEXT PRIMARY KEY,
      rule TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_dlp_rules (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      name TEXT NOT NULL,
      pattern TEXT NOT NULL,
      flags TEXT,
      category TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);

    this.rules.clear();
    const ruleRows = await this.deps.db.rawQuery('SELECT id, rule FROM og_policy_rules ORDER BY id ASC') as Array<{ id: string; rule: string }>;
    for (const row of ruleRows) {
      try {
        const parsed = policyRuleSchema.safeParse(JSON.parse(row.rule));
        if (parsed.success) this.rules.set(parsed.data.id, parsed.data);
      } catch {
        // Ignore malformed legacy rows
      }
    }

    this.dlpRules.clear();
    const dlpRows = await this.deps.db.rawQuery('SELECT id, connection_id, name, pattern, flags, category, updated_at FROM og_dlp_rules ORDER BY id ASC') as Array<{
      id: string; connection_id: string; name: string; pattern: string; flags: string | null; category: string; updated_at: string;
    }>;
    for (const row of dlpRows) {
      if (!isSafeDlpPattern(row.pattern)) continue;
      this.dlpRules.set(row.id, {
        id: row.id,
        connection_id: row.connection_id,
        name: row.name,
        pattern: row.pattern,
        ...(row.flags ? { flags: row.flags } : {}),
        category: row.category === 'pii' ? 'pii' : 'secret',
        updated_at: row.updated_at,
      });
    }
  }

  listRules(): PolicyRule[] {
    return [...this.rules.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  }

  async upsertRule(rawRule: unknown, actorId: string): Promise<PolicyRule> {
    const parsed = policyRuleSchema.safeParse(rawRule);
    if (!parsed.success) {
      throw new PolicyError('INVALID_PARAMS', `策略规则不合法: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'rule'}: ${i.message}`).join('; ')}`, 400);
    }
    const rule = parsed.data;
    const now = new Date().toISOString();
    await this.deps.db.rawRun(
      'INSERT OR REPLACE INTO og_policy_rules(id, rule, updated_at) VALUES (?, ?, ?)',
      [rule.id, JSON.stringify(rule), now],
    );
    this.rules.set(rule.id, rule);
    await this.deps.audit({
      action: 'policy.rule_saved',
      target: rule.id,
      detail: { actor: actorId, priority: rule.priority, decision: rule.decision, enabled: rule.enabled !== false },
    });
    return rule;
  }

  async deleteRule(id: string, actorId: string): Promise<boolean> {
    if (!this.rules.has(id)) return false;
    await this.deps.db.rawRun('DELETE FROM og_policy_rules WHERE id = ?', [id]);
    this.rules.delete(id);
    await this.deps.audit({
      action: 'policy.rule_deleted',
      target: id,
      detail: { actor: actorId },
    });
    return true;
  }

  listDlpRules(connectionId?: string): StoredDlpRule[] {
    const all = [...this.dlpRules.values()];
    return connectionId ? all.filter((r) => r.connection_id === connectionId) : all;
  }

  async upsertDlpRule(
    input: { id?: string | undefined; connection_id: string; name: string; pattern: string; flags?: string | undefined; category: DlpCategory },
    actorId: string,
  ): Promise<StoredDlpRule> {
    const name = input.name.trim();
    if (!name || name.length > 80) throw new PolicyError('INVALID_PARAMS', 'DLP 规则名称长度须在 1–80 之间');
    if (!input.connection_id.trim()) throw new PolicyError('INVALID_PARAMS', '必须指定 connection_id');
    if (!isSafeDlpPattern(input.pattern)) throw new PolicyError('INVALID_PARAMS', 'DLP 正则模式不合法或存在回溯风险');
    const category: DlpCategory = input.category === 'pii' ? 'pii' : 'secret';
    const flags = input.flags ? input.flags.replace(/[^imsu]/g, '') : undefined;
    const id = input.id?.trim() || `dlp_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const stored: StoredDlpRule = {
      id,
      connection_id: input.connection_id,
      name,
      pattern: input.pattern,
      ...(flags ? { flags } : {}),
      category,
      updated_at: now,
    };
    await this.deps.db.rawRun(
      'INSERT OR REPLACE INTO og_dlp_rules(id, connection_id, name, pattern, flags, category, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [stored.id, stored.connection_id, stored.name, stored.pattern, stored.flags ?? null, stored.category, stored.updated_at],
    );
    this.dlpRules.set(stored.id, stored);
    await this.deps.audit({
      action: 'dlp.rule_saved',
      target: stored.connection_id,
      detail: { actor: actorId, rule_id: stored.id, name: stored.name, category: stored.category },
    });
    return stored;
  }

  async deleteDlpRule(id: string, actorId: string): Promise<boolean> {
    const existing = this.dlpRules.get(id);
    if (!existing) return false;
    await this.deps.db.rawRun('DELETE FROM og_dlp_rules WHERE id = ?', [id]);
    this.dlpRules.delete(id);
    await this.deps.audit({
      action: 'dlp.rule_deleted',
      target: existing.connection_id,
      detail: { actor: actorId, rule_id: id, name: existing.name },
    });
    return true;
  }

  async cleanupConnection(connectionId: string): Promise<void> {
    await this.deps.db.rawRun('DELETE FROM og_dlp_rules WHERE connection_id = ?', [connectionId]);
    for (const [id, rule] of this.dlpRules) {
      if (rule.connection_id === connectionId) this.dlpRules.delete(id);
    }
  }

  evaluate(
    ctx: PolicyEvalContext,
    options: { consumeBudget?: boolean | undefined; now?: (() => number) | undefined } = {},
  ): PolicyEvaluationResult {
    const defaultTier = ctx.default_risk_tier ?? this.riskTierResolver?.(ctx.connection_id, ctx.capability_id);
    return evaluatePolicy(
      { ...ctx, ...(defaultTier !== undefined ? { default_risk_tier: defaultTier } : {}) },
      this.listRules(),
      {
        budgetTracker: this.budgetTracker,
        consumeBudget: options.consumeBudget ?? false,
        now: options.now ?? this.deps.now,
      },
    );
  }

  resetBudgets(): void {
    this.budgetTracker.reset();
  }

  private connectionCustomDlpRules(connectionId: string): DlpCustomRule[] {
    const rules: DlpCustomRule[] = this.listDlpRules(connectionId);
    const conn = this.deps.getConnection?.(connectionId);
    const configPatterns = conn?.config?.['dlp_patterns'];
    if (Array.isArray(configPatterns)) {
      for (let i = 0; i < configPatterns.length; i++) {
        const entry = configPatterns[i];
        if (typeof entry === 'string' && isSafeDlpPattern(entry)) {
          rules.push({ name: `config_${i}`, pattern: entry, category: 'secret' });
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>;
          if (typeof rec['pattern'] === 'string' && isSafeDlpPattern(rec['pattern'])) {
            rules.push({
              name: typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : `config_${i}`,
              pattern: rec['pattern'],
              ...(typeof rec['flags'] === 'string' ? { flags: rec['flags'] } : {}),
              category: rec['category'] === 'pii' ? 'pii' : 'secret',
            });
          }
        }
      }
    }
    return rules;
  }

  scanOutput<T>(
    data: T,
    context: { connection_id: string; capability_id: string; client_id?: string | undefined; includePii: boolean },
  ): DlpScanResult<T> {
    const customRules = this.connectionCustomDlpRules(context.connection_id);
    const result = scanAndRedactDlp(data, {
      includePii: context.includePii,
      customRules,
    });
    if (result.findings.length > 0) {
      const ruleNames = [...new Set(result.findings.map((f) => f.rule))];
      const paths = [...new Set(result.findings.map((f) => f.path))].slice(0, 32);
      void Promise.resolve(this.deps.audit({
        action: 'dlp.redacted',
        target: context.connection_id,
        ...(context.client_id ? { client_id: context.client_id } : {}),
        detail: {
          capability_id: context.capability_id,
          secret_hits: result.redacted_secret_count,
          pii_hits: result.redacted_pii_count,
          rules: ruleNames,
          paths,
        },
      })).catch(() => undefined);
    }
    return result;
  }
}
