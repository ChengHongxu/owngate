import { describe, it, expect } from 'vitest';
import {
  evaluatePolicy,
  extractJsonPath,
  hasPathTraversal,
  matchesPredicate,
  normalizeSafePosixPath,
  SlidingWindowBudgetTracker,
  type PolicyEvalContext,
  type PolicyRule,
} from '../src/index.js';

function makeCtx(overrides: Partial<PolicyEvalContext> = {}): PolicyEvalContext {
  return {
    actor_kind: 'client',
    client_id: 'cli-1',
    connection_id: 'conn-1',
    capability_id: 'notes.write',
    capability_kind: 'action',
    effect: 'write',
    approval: 'policy',
    input: { path: '/Inbox/draft.md' },
    ...overrides,
  };
}

describe('4-tier Policy Engine', () => {
  it('detects raw, URL-encoded, double-encoded, backslash and NUL path traversals', () => {
    expect(hasPathTraversal('/Inbox/a.md')).toBe(false);
    expect(hasPathTraversal('/Inbox/../Private/secret.md')).toBe(true);
    expect(hasPathTraversal('/Inbox/%2e%2e/Private/secret.md')).toBe(true);
    expect(hasPathTraversal('/Inbox/%252e%252e/Private/secret.md')).toBe(true);
    expect(hasPathTraversal('/Inbox/./a.md')).toBe(true);
    expect(hasPathTraversal('/Inbox\\..\\Private')).toBe(true);
    expect(hasPathTraversal('/Inbox/a.md\0.txt')).toBe(true);
    expect(normalizeSafePosixPath('/Inbox//sub/')).toBe('/Inbox/sub');
    expect(normalizeSafePosixPath('/Inbox/../Private')).toBeNull();
  });

  it('extracts restricted JSONPath safely and blocks prototype traversal', () => {
    expect(extractJsonPath({ a: { b: ['x', 'y'] } }, '$.a.b[1]')).toEqual({ found: true, value: 'y' });
    expect(extractJsonPath({ a: 1 }, '$.__proto__')).toEqual({ found: false, value: undefined });
    expect(extractJsonPath({ a: 1 }, '$.constructor')).toEqual({ found: false, value: undefined });
    expect(extractJsonPath({ a: 1 }, '$.a + 1')).toEqual({ found: false, value: undefined });
  });

  it('enforces path_within / path_outside and rejects traversal attempts', () => {
    expect(matchesPredicate({ path: '/Inbox/todo.md' }, { path: '$.path', op: 'path_within', value: ['/Inbox', '/Projects'] })).toBe(true);
    expect(matchesPredicate({ path: '/InboxExtra/todo.md' }, { path: '$.path', op: 'path_within', value: ['/Inbox'] })).toBe(false);
    expect(matchesPredicate({ path: '/Inbox/../Private/key.md' }, { path: '$.path', op: 'path_within', value: ['/Inbox'] })).toBe(false);
    expect(matchesPredicate({ path: '/Inbox/../Private/key.md' }, { path: '$.path', op: 'path_outside', value: ['/Inbox'] })).toBe(true);
    expect(matchesPredicate({ path: '/Private/key.md' }, { path: '$.path', op: 'path_outside', value: ['/Inbox', '/Projects'] })).toBe(true);
  });

  it('applies strict conflict precedence: deny (Tier 3) > require_approval (Tier 2) > allow_with_budget (Tier 1) > allow (Tier 0)', () => {
    const rules: PolicyRule[] = [
      {
        id: 'allow-inbox',
        priority: 1,
        connection_ids: ['conn-1'],
        capability_ids: ['notes.*'],
        when_all: [{ path: '$.path', op: 'path_within', value: ['/Inbox'] }],
        decision: 'allow_with_budget',
        budget: { max_calls: 5, window_seconds: 60 },
        reason: 'Inbox additive writes allowed within budget',
      },
      {
        id: 'deny-secret-ext',
        priority: 100, // Lower priority number is higher priority, but deny ALWAYS wins!
        connection_ids: ['conn-1'],
        when_all: [{ path: '$.path', op: 'regex', value: '\\.env$' }],
        decision: 'deny',
        reason: 'Never allow touching .env files',
      },
    ];

    const denied = evaluatePolicy(makeCtx({ input: { path: '/Inbox/.env' } }), rules);
    expect(denied.tier).toBe(3);
    expect(denied.decision).toBe('deny');
    expect(denied.matched_rule_id).toBe('deny-secret-ext');

    const allowed = evaluatePolicy(makeCtx({ input: { path: '/Inbox/note.md' } }), rules);
    expect(allowed.tier).toBe(1);
    expect(allowed.decision).toBe('allow_with_budget');
    expect(allowed.matched_rule_id).toBe('allow-inbox');
  });

  it('tracks Tier 1 sliding-window budget and automatically escalates to Tier 2 upon exhaustion', () => {
    let now = 1_000_000;
    const tracker = new SlidingWindowBudgetTracker();
    const rules: PolicyRule[] = [
      {
        id: 'tier1-inbox',
        priority: 10,
        connection_ids: ['conn-1'],
        capability_ids: ['notes.write'],
        when_all: [{ path: '$.path', op: 'path_within', value: ['/Inbox'] }],
        decision: 'allow_with_budget',
        budget: { max_calls: 2, window_seconds: 60, scope: 'client_connection' },
        reason: 'Inbox writes up to 2/min',
      },
    ];

    const first = evaluatePolicy(makeCtx(), rules, { budgetTracker: tracker, consumeBudget: true, now: () => now });
    expect(first.tier).toBe(1);
    expect(first.decision).toBe('allow_with_budget');
    expect(first.budget).toMatchObject({ used: 1, remaining: 1, limit: 2 });

    const second = evaluatePolicy(makeCtx(), rules, { budgetTracker: tracker, consumeBudget: true, now: () => now + 10_000 });
    expect(second.tier).toBe(1);
    expect(second.decision).toBe('allow_with_budget');
    expect(second.budget).toMatchObject({ used: 2, remaining: 0, limit: 2 });

    // Third call within 60s window automatically escalates to Tier 2
    const third = evaluatePolicy(makeCtx(), rules, { budgetTracker: tracker, consumeBudget: true, now: () => now + 20_000 });
    expect(third.tier).toBe(2);
    expect(third.decision).toBe('require_approval');
    expect(third.escalated_from).toBe(1);
    expect(third.budget?.exceeded).toBe(true);

    // After sliding window passes (61s after first call), budget frees up again
    const fourth = evaluatePolicy(makeCtx(), rules, { budgetTracker: tracker, consumeBudget: true, now: () => now + 61_000 });
    expect(fourth.tier).toBe(1);
    expect(fourth.decision).toBe('allow_with_budget');
  });

  it('never downgrades approval=always capabilities or destructive default actions', () => {
    const looseRule: PolicyRule[] = [
      {
        id: 'loose',
        priority: 1,
        decision: 'allow_with_budget',
        budget: { max_calls: 100, window_seconds: 60 },
        reason: 'Try to auto-allow everything',
      },
    ];
    const alwaysRes = evaluatePolicy(makeCtx({ capability_id: 'docker.restart', approval: 'always' }), looseRule);
    expect(alwaysRes.tier).toBe(2);
    expect(alwaysRes.decision).toBe('require_approval');

    const defaultDestructive = evaluatePolicy(makeCtx({ effect: 'destructive' }), []);
    expect(defaultDestructive.tier).toBe(3);
    expect(defaultDestructive.decision).toBe('deny');

    const tier3Pinned = evaluatePolicy(makeCtx({ default_risk_tier: 3 }), looseRule);
    expect(tier3Pinned.tier).toBe(3);
    expect(tier3Pinned.decision).toBe('deny');
  });

  it('supports container whitelist and DNS domain/record_type constraints', () => {
    const rules: PolicyRule[] = [
      {
        id: 'dns-deny-root-mx-ns',
        priority: 1,
        capability_ids: ['dns.update', 'dns.delete'],
        when_any: [
          { path: '$.name', op: 'in', value: ['@', 'example.com'] },
          { path: '$.record_type', op: 'in', value: ['MX', 'NS'] },
        ],
        decision: 'deny',
        reason: 'Root domain and MX/NS records are protected',
      },
      {
        id: 'docker-deny-unlisted',
        priority: 1,
        capability_ids: ['docker.logs', 'docker.restart'],
        when_all: [{ path: '$.container', op: 'not_in', value: ['web', 'redis'] }],
        decision: 'deny',
        reason: 'Container is outside whitelist',
      },
    ];

    expect(evaluatePolicy(makeCtx({ capability_id: 'dns.update', input: { name: '@', record_type: 'A' } }), rules).decision).toBe('deny');
    expect(evaluatePolicy(makeCtx({ capability_id: 'dns.update', input: { name: 'blog.example.com', record_type: 'MX' } }), rules).decision).toBe('deny');
    expect(evaluatePolicy(makeCtx({ capability_id: 'dns.update', input: { name: 'blog.example.com', record_type: 'A' } }), rules).decision).toBe('require_approval');

    expect(evaluatePolicy(makeCtx({ capability_id: 'docker.logs', capability_kind: 'query', effect: 'read', approval: 'never', input: { container: 'postgres' } }), rules).decision).toBe('deny');
    expect(evaluatePolicy(makeCtx({ capability_id: 'docker.logs', capability_kind: 'query', effect: 'read', approval: 'never', input: { container: 'web' } }), rules).decision).toBe('allow');
  });
});
