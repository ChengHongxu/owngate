import { z } from 'zod';
import type { ApprovalPolicy, CapabilityKind, Effect } from './index.js';

export type RiskTier = 0 | 1 | 2 | 3;

export type PolicyDecision = 'allow' | 'allow_with_budget' | 'require_approval' | 'deny';

export const POLICY_PREDICATE_OPS = [
  'eq',
  'neq',
  'in',
  'not_in',
  'prefix',
  'not_prefix',
  'regex',
  'lte',
  'gte',
  'path_within',
  'path_outside',
  'path_traversal',
] as const;

export type ArgumentPredicateOp = (typeof POLICY_PREDICATE_OPS)[number];

export const argumentPredicateSchema = z.object({
  /** Restricted JSONPath: '$' or property/array-index segments such as '$.path' or '$.items[0].name'. */
  path: z.string().min(1).max(200).regex(/^\$(?:\.[A-Za-z0-9_-]+|\[\d+\])*$/),
  op: z.enum(POLICY_PREDICATE_OPS),
  value: z.union([
    z.string().max(1024),
    z.number().finite(),
    z.boolean(),
    z.array(z.union([z.string().max(1024), z.number().finite()])).max(200),
  ]).optional(),
}).strict();

export type ArgumentPredicate = z.infer<typeof argumentPredicateSchema>;

export const policyBudgetSchema = z.object({
  max_calls: z.number().int().min(1).max(100_000),
  window_seconds: z.number().int().min(1).max(86_400 * 30),
  scope: z.enum(['client_connection', 'connection', 'client_capability']).optional(),
}).strict();

export type PolicyBudget = z.infer<typeof policyBudgetSchema>;

const idPattern = z.string().min(1).max(200);
const effectEnum = z.enum(['read', 'write', 'destructive', 'external_send', 'financial']);

export const policyRuleSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(100_000),
  client_ids: z.array(idPattern).max(100).optional(),
  connection_ids: z.array(idPattern).max(100).optional(),
  capability_ids: z.array(idPattern).max(100).optional(),
  effects: z.array(effectEnum).max(5).optional(),
  when_all: z.array(argumentPredicateSchema).max(32).optional(),
  when_any: z.array(argumentPredicateSchema).max(32).optional(),
  decision: z.enum(['allow', 'allow_with_budget', 'require_approval', 'deny']),
  budget: policyBudgetSchema.optional(),
  approval_channel: z.enum(['web_passkey', 'mobile_push_biometric', 'any']).optional(),
  approval_ttl_seconds: z.number().int().min(30).max(86_400).optional(),
  reason: z.string().min(1).max(500),
}).strict();

export type PolicyRule = z.infer<typeof policyRuleSchema>;

export interface PolicyEvalContext {
  actor_kind: 'client' | 'admin';
  client_id?: string | undefined;
  connection_id: string;
  capability_id: string;
  capability_kind: CapabilityKind;
  effect: Effect;
  approval: ApprovalPolicy;
  default_risk_tier?: RiskTier | undefined;
  input: unknown;
}

export interface BudgetUsageSnapshot {
  key: string;
  used: number;
  remaining: number;
  limit: number;
  window_seconds: number;
  exceeded: boolean;
}

export interface PolicyEvaluationResult {
  tier: RiskTier;
  decision: PolicyDecision;
  matched_rule_id?: string | undefined;
  reason: string;
  escalated_from?: RiskTier | undefined;
  budget?: BudgetUsageSnapshot | undefined;
  approval_channel?: 'web_passkey' | 'mobile_push_biometric' | 'any' | undefined;
  approval_ttl_seconds?: number | undefined;
}

export interface ApprovalChallenge {
  challenge_id: string;
  operation_id: string;
  client_id: string;
  connection_id: string;
  capability_id: string;
  binding_digest: string;
  human_summary: string;
  expires_at: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
}

export interface ApprovalProof {
  challenge_id: string;
  binding_digest: string;
  approver_method: 'passkey' | 'totp' | 'mobile_biometric_signature' | 'session';
  signature: string;
  approved_at: string;
}

export type BatchProposalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'running'
  | 'completed'
  | 'partial'
  | 'expired';

export interface BatchProposalItem {
  seq: number;
  connection_id: string;
  capability_id: string;
  input: Record<string, unknown>;
  effect: 'write' | 'external_send' | 'financial';
  human_line: string;
}

export interface BatchProposalItemResult {
  seq: number;
  connection_id: string;
  capability_id: string;
  status: 'pending' | 'executed' | 'failed' | 'unknown_outcome' | 'skipped';
  result?: unknown;
  error?: { code: string; message: string };
}

export interface BatchProposal {
  batch_id: string;
  client_id: string;
  summary: {
    total_steps: number;
    by_effect: Record<string, number>;
    connections: string[];
  };
  items: BatchProposalItem[];
  binding_digest: string;
  policy_note: string;
  expires_at: string;
  status: BatchProposalStatus;
  created_at: string;
  results?: BatchProposalItemResult[] | undefined;
}

export interface PinnedMcpTool {
  tool_name: string;
  definition_digest: string;
  enabled: boolean;
  kind: 'query' | 'action';
  effect: Effect;
  risk_tier: RiskTier;
  sanitized_description?: string | undefined;
  drifted?: boolean | undefined;
  drift_detected_at?: string | undefined;
  drift_observed_digest?: string | undefined;
}

export interface McpToolPinSnapshot {
  connection_id: string;
  upstream_fingerprint: string;
  pinned_at: string;
  approved_by: string;
  tools: Record<string, PinnedMcpTool>;
}
