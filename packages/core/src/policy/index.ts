import type {
  ArgumentPredicate,
  BudgetUsageSnapshot,
  PolicyBudget,
  PolicyDecision,
  PolicyEvalContext,
  PolicyEvaluationResult,
  PolicyRule,
  RiskTier,
} from '../types/policy.js';

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_REGEX_LENGTH = 256;
const DEFAULT_TIER1_BUDGET: PolicyBudget = {
  max_calls: 30,
  window_seconds: 600,
  scope: 'client_connection',
};

const DECISION_TIER: Readonly<Record<PolicyDecision, RiskTier>> = {
  allow: 0,
  allow_with_budget: 1,
  require_approval: 2,
  deny: 3,
};

/** Detect raw or URL-encoded directory traversal, backslashes, or NUL bytes. */
export function hasPathTraversal(rawPath: string): boolean {
  if (rawPath.includes('\0') || rawPath.includes('\\')) return true;
  let candidate = rawPath;
  try {
    // Decode up to 2 rounds to catch %2e%2e and double-encoded %252e%252e.
    for (let i = 0; i < 2; i++) {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) break;
      candidate = decoded;
    }
  } catch {
    return true;
  }
  if (candidate.includes('\0') || candidate.includes('\\')) return true;
  const segments = candidate.split('/');
  return segments.some((seg) => seg === '..' || seg === '.');
}

/** Normalize a POSIX-like path, returning null if traversal or invalid characters are present. */
export function normalizeSafePosixPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
  if (hasPathTraversal(rawPath)) return null;
  let collapsed = rawPath.replace(/\/+/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    collapsed = collapsed.slice(0, -1);
  }
  return collapsed;
}

/** Extract a value from an object/array using a restricted JSONPath (property names and array indices only). */
export function extractJsonPath(input: unknown, path: string): { found: boolean; value: unknown } {
  if (path === '$') return { found: true, value: input };
  if (!path.startsWith('$')) return { found: false, value: undefined };
  const tokenPattern = /\.([A-Za-z0-9_-]+)|\[(\d+)\]/g;
  let cursor: unknown = input;
  let lastIndex = 1;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(path)) !== null) {
    if (match.index !== lastIndex) return { found: false, value: undefined };
    lastIndex = tokenPattern.lastIndex;
    const prop = match[1];
    const idx = match[2];
    if (prop !== undefined) {
      if (FORBIDDEN_PATH_KEYS.has(prop)) return { found: false, value: undefined };
      if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return { found: false, value: undefined };
      if (!Object.hasOwn(cursor, prop)) return { found: false, value: undefined };
      cursor = (cursor as Record<string, unknown>)[prop];
    } else if (idx !== undefined) {
      if (!Array.isArray(cursor)) return { found: false, value: undefined };
      const index = Number.parseInt(idx, 10);
      if (index < 0 || index >= cursor.length) return { found: false, value: undefined };
      cursor = cursor[index];
    }
  }
  if (lastIndex !== path.length) return { found: false, value: undefined };
  return { found: true, value: cursor };
}

function isSafeRegex(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_LENGTH) return false;
  // Guard against common catastrophic backtracking nested quantifiers like (a+)+ or (.+)*
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) return false;
  return true;
}

function compileSafeRegex(pattern: string): RegExp | null {
  if (!isSafeRegex(pattern)) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function stringList(value: ArgumentPredicate['value']): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

function pathMatchesPrefix(rawValue: unknown, prefixes: string[]): boolean {
  if (typeof rawValue !== 'string') return false;
  const normalized = normalizeSafePosixPath(rawValue);
  if (normalized === null) return false;
  for (const rawPrefix of prefixes) {
    const prefix = normalizeSafePosixPath(rawPrefix);
    if (prefix === null) continue;
    if (prefix === '/') {
      if (normalized.startsWith('/')) return true;
    } else if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function matchesPredicate(input: unknown, predicate: ArgumentPredicate): boolean {
  const { found, value: actual } = extractJsonPath(input, predicate.path);
  const expected = predicate.value;

  switch (predicate.op) {
    case 'path_traversal':
      return found && typeof actual === 'string' && hasPathTraversal(actual);
    case 'path_within': {
      if (!found) return false;
      const prefixes = stringList(expected);
      return prefixes.length > 0 && pathMatchesPrefix(actual, prefixes);
    }
    case 'path_outside': {
      if (!found) return false;
      if (typeof actual !== 'string') return true;
      const prefixes = stringList(expected);
      return !pathMatchesPrefix(actual, prefixes);
    }
    case 'eq':
      return found && actual === expected;
    case 'neq':
      return found && actual !== expected;
    case 'in':
      return found && Array.isArray(expected) && (typeof actual === 'string' || typeof actual === 'number') && expected.includes(actual);
    case 'not_in':
      return found && Array.isArray(expected) && (!(typeof actual === 'string' || typeof actual === 'number') || !expected.includes(actual));
    case 'prefix': {
      if (!found || typeof actual !== 'string') return false;
      const prefixes = stringList(expected);
      if (prefixes.length === 0) return false;
      if (prefixes.some((p) => p.startsWith('/')) && hasPathTraversal(actual)) return false;
      return prefixes.some((prefix) => actual.startsWith(prefix));
    }
    case 'not_prefix': {
      if (!found || typeof actual !== 'string') return false;
      const prefixes = stringList(expected);
      if (prefixes.some((p) => p.startsWith('/')) && hasPathTraversal(actual)) return true;
      return !prefixes.some((prefix) => actual.startsWith(prefix));
    }
    case 'regex': {
      if (!found || typeof actual !== 'string' || typeof expected !== 'string') return false;
      const re = compileSafeRegex(expected);
      return re !== null && re.test(actual);
    }
    case 'lte':
      return found && typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
    case 'gte':
      return found && typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
  }
}

function capabilityMatches(pattern: string, capabilityId: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1);
    return capabilityId.startsWith(prefix);
  }
  return pattern === capabilityId;
}

function matchesRule(rule: PolicyRule, ctx: PolicyEvalContext): boolean {
  if (rule.enabled === false) return false;
  if (rule.client_ids && rule.client_ids.length > 0) {
    if (!ctx.client_id || !rule.client_ids.includes(ctx.client_id)) return false;
  }
  if (rule.connection_ids && rule.connection_ids.length > 0) {
    if (!rule.connection_ids.includes(ctx.connection_id)) return false;
  }
  if (rule.capability_ids && rule.capability_ids.length > 0) {
    if (!rule.capability_ids.some((pattern) => capabilityMatches(pattern, ctx.capability_id))) return false;
  }
  if (rule.effects && rule.effects.length > 0) {
    if (!rule.effects.includes(ctx.effect)) return false;
  }
  if (rule.when_all && rule.when_all.length > 0) {
    if (!rule.when_all.every((predicate) => matchesPredicate(ctx.input, predicate))) return false;
  }
  if (rule.when_any && rule.when_any.length > 0) {
    if (!rule.when_any.some((predicate) => matchesPredicate(ctx.input, predicate))) return false;
  }
  return true;
}

/** Deterministic in-memory sliding-window budget tracker for Tier 1 auto-approved reversible writes. */
export class SlidingWindowBudgetTracker {
  private readonly windows = new Map<string, number[]>();

  private prune(key: string, windowSeconds: number, nowMs: number): number[] {
    const cutoff = nowMs - windowSeconds * 1000;
    const existing = this.windows.get(key);
    if (!existing) return [];
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.windows.delete(key);
    } else if (kept.length !== existing.length) {
      this.windows.set(key, kept);
    }
    return kept;
  }

  peek(key: string, budget: PolicyBudget, nowMs = Date.now()): BudgetUsageSnapshot {
    const entries = this.prune(key, budget.window_seconds, nowMs);
    const used = entries.length;
    const remaining = Math.max(0, budget.max_calls - used);
    return {
      key,
      used,
      remaining,
      limit: budget.max_calls,
      window_seconds: budget.window_seconds,
      exceeded: used >= budget.max_calls,
    };
  }

  consume(key: string, budget: PolicyBudget, nowMs = Date.now()): BudgetUsageSnapshot & { allowed: boolean } {
    const entries = this.prune(key, budget.window_seconds, nowMs);
    if (entries.length >= budget.max_calls) {
      return {
        key,
        used: entries.length,
        remaining: 0,
        limit: budget.max_calls,
        window_seconds: budget.window_seconds,
        exceeded: true,
        allowed: false,
      };
    }
    entries.push(nowMs);
    this.windows.set(key, entries);
    const used = entries.length;
    return {
      key,
      used,
      remaining: Math.max(0, budget.max_calls - used),
      limit: budget.max_calls,
      window_seconds: budget.window_seconds,
      exceeded: false,
      allowed: true,
    };
  }

  reset(key?: string): void {
    if (key === undefined) this.windows.clear();
    else this.windows.delete(key);
  }
}

function budgetKeyFor(ruleId: string, budget: PolicyBudget, ctx: PolicyEvalContext): string {
  const actor = ctx.client_id ?? `admin`;
  switch (budget.scope ?? 'client_connection') {
    case 'connection':
      return `${ruleId}:conn:${ctx.connection_id}`;
    case 'client_capability':
      return `${ruleId}:client:${actor}:conn:${ctx.connection_id}:cap:${ctx.capability_id}`;
    case 'client_connection':
    default:
      return `${ruleId}:client:${actor}:conn:${ctx.connection_id}`;
  }
}

export interface EvaluatePolicyOptions {
  budgetTracker?: SlidingWindowBudgetTracker | undefined;
  consumeBudget?: boolean | undefined;
  now?: (() => number) | undefined;
}

/**
 * Deterministic 4-tier Policy Evaluator:
 * - Tier 0: allow (scoped read)
 * - Tier 1: allow_with_budget (additive/reversible write within sliding-window quota; escalates to Tier 2 on exhaustion)
 * - Tier 2: require_approval (stateful mutation requiring out-of-band human approval)
 * - Tier 3: deny (hard rejection; never creates an approval proposal)
 *
 * Conflict precedence across matching rules is strictly: deny > require_approval > allow_with_budget > allow.
 */
export function evaluatePolicy(
  ctx: PolicyEvalContext,
  rules: readonly PolicyRule[],
  options: EvaluatePolicyOptions = {},
): PolicyEvaluationResult {
  const matching = rules
    .filter((rule) => matchesRule(rule, ctx))
    .sort((a, b) => {
      const tierDiff = DECISION_TIER[b.decision] - DECISION_TIER[a.decision];
      if (tierDiff !== 0) return tierDiff;
      const prioDiff = a.priority - b.priority;
      if (prioDiff !== 0) return prioDiff;
      return a.id.localeCompare(b.id);
    });

  let decision: PolicyDecision;
  let tier: RiskTier;
  let reason: string;
  let matchedRule: PolicyRule | undefined;

  if (matching.length > 0) {
    matchedRule = matching[0]!;
    decision = matchedRule.decision;
    tier = DECISION_TIER[decision];
    reason = matchedRule.reason;
  } else if (ctx.default_risk_tier !== undefined) {
    tier = ctx.default_risk_tier;
    if (tier === 3) {
      decision = 'deny';
      reason = '能力默认风险等级为 Tier 3（硬拒绝）';
    } else if (tier === 2) {
      decision = 'require_approval';
      reason = '能力默认风险等级为 Tier 2（需要人工审批）';
    } else if (tier === 1) {
      decision = 'allow_with_budget';
      reason = '能力默认风险等级为 Tier 1（配额内自动可逆写）';
    } else {
      decision = 'allow';
      reason = '能力默认风险等级为 Tier 0（受限只读放行）';
    }
  } else if (ctx.capability_kind === 'query' && ctx.effect === 'read' && ctx.approval === 'never') {
    tier = 0;
    decision = 'allow';
    reason = '默认只读查询放行 (Tier 0)';
  } else if (ctx.effect === 'destructive') {
    tier = 3;
    decision = 'deny';
    reason = '破坏性操作默认硬拒绝 (Tier 3)';
  } else {
    tier = 2;
    decision = 'require_approval';
    reason = '写操作默认需要人工审批 (Tier 2)';
  }

  // Hard security invariant: an explicit Tier 3 default_risk_tier (e.g., pinned MCP tool marked Tier 3)
  // can never be downgraded by a looser policy rule.
  if (ctx.default_risk_tier === 3 && decision !== 'deny') {
    tier = 3;
    decision = 'deny';
    reason = '该能力已被管理员定级为 Tier 3（硬拒绝）';
  }

  // Hard security invariant: capabilities declaring approval='always' can be escalated to deny (Tier 3)
  // but never downgraded below require_approval (Tier 2).
  if (ctx.approval === 'always' && (decision === 'allow' || decision === 'allow_with_budget')) {
    tier = 2;
    decision = 'require_approval';
    reason = '该能力声明强制人工审批 (approval: always)';
  }

  // Tier 0 allow cannot silently bypass write governance on non-read actions.
  if ((ctx.capability_kind === 'action' || ctx.effect !== 'read') && decision === 'allow') {
    tier = 2;
    decision = 'require_approval';
    reason = '非只读操作不可通过 Tier 0 直接放行，已转为人工审批 (Tier 2)';
  }

  if (decision === 'allow_with_budget') {
    const budget = matchedRule?.budget ?? DEFAULT_TIER1_BUDGET;
    const nowMs = (options.now ?? Date.now)();
    const ruleKey = matchedRule?.id ?? `default-tier1:${ctx.capability_id}`;
    const key = budgetKeyFor(ruleKey, budget, ctx);
    if (options.budgetTracker) {
      const usage = options.consumeBudget
        ? options.budgetTracker.consume(key, budget, nowMs)
        : options.budgetTracker.peek(key, budget, nowMs);
      const exceeded = options.consumeBudget ? !(usage as BudgetUsageSnapshot & { allowed: boolean }).allowed : usage.exceeded;
      const snapshot: BudgetUsageSnapshot = {
        key: usage.key,
        used: usage.used,
        remaining: usage.remaining,
        limit: usage.limit,
        window_seconds: usage.window_seconds,
        exceeded: exceeded || usage.exceeded,
      };
      if (exceeded) {
        return {
          tier: 2,
          decision: 'require_approval',
          ...(matchedRule ? { matched_rule_id: matchedRule.id } : {}),
          reason: `Tier 1 配额已耗尽（${snapshot.used}/${snapshot.limit} 次 / ${snapshot.window_seconds}s），自动升级为人工审批 (Tier 2)`,
          escalated_from: 1,
          budget: snapshot,
          ...(matchedRule?.approval_channel ? { approval_channel: matchedRule.approval_channel } : {}),
          ...(matchedRule?.approval_ttl_seconds ? { approval_ttl_seconds: matchedRule.approval_ttl_seconds } : {}),
        };
      }
      return {
        tier: 1,
        decision: 'allow_with_budget',
        ...(matchedRule ? { matched_rule_id: matchedRule.id } : {}),
        reason,
        budget: snapshot,
      };
    }
  }

  return {
    tier,
    decision,
    ...(matchedRule ? { matched_rule_id: matchedRule.id } : {}),
    reason,
    ...(matchedRule?.approval_channel ? { approval_channel: matchedRule.approval_channel } : {}),
    ...(matchedRule?.approval_ttl_seconds ? { approval_ttl_seconds: matchedRule.approval_ttl_seconds } : {}),
  };
}
