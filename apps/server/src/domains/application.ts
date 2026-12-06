import { z } from 'zod';
import {
  DEFAULT_MIN_SYNC_INTERVAL_MS,
  syncIntervalError,
  type DomainService,
} from './service.js';
import { DomainError } from './contract.js';

const id = z.string().min(1).max(200);
export const subscriptionSourceSchema = z.object({
  connection_id: id,
  connector_id: id,
  operation: id.optional(),
  capability_id: id.optional(),
  config: z.record(z.unknown()).optional(),
}).strict();
export function createDomainCommand(
  minIntervalMs: number = DEFAULT_MIN_SYNC_INTERVAL_MS,
) {
  const intervalSchema = z
    .number()
    .int()
    .min(
      minIntervalMs,
      `同步间隔不能小于 ${Math.ceil(minIntervalMs / 1000)} 秒（${minIntervalMs}ms）`,
    )
    .optional();
  return z.discriminatedUnion('action', [
  z.object({ action: z.literal('discover') }).strict(),
  z
    .object({ action: z.literal('list'), connection_id: id.optional() })
    .strict(),
  z
    .object({
      action: z.literal('invoke'),
      connection_id: id,
      connector_id: id,
      operation: id,
      input: z.unknown().default({}),
      request_key: id.optional(),
      no_cache: z.boolean().default(false),
      resource_id: id.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('subscribe'),
      connection_id: id.optional(),
      connector_id: id.optional(),
      operation: id.optional(),
      capability_id: id.optional(),
      sources: z.array(subscriptionSourceSchema).min(1).max(50).optional(),
      label: z.string().trim().min(1).max(200).optional(),
      description: z.string().trim().max(1000).optional(),
      config: z.record(z.unknown()).optional(),
      interval_ms: intervalSchema,
      contains: z.string().max(1000).optional(),
      author: z.string().max(200).optional(),
    })
    .strict(),
  z.object({ action: z.literal('read'), resource_id: id }).strict(),
  z
    .object({
      action: z.literal('submit'),
      resource_id: id,
      operation: id,
      input: z.unknown().default({}),
      request_key: id.optional(),
    })
    .strict(),
  z.object({ action: z.literal('status'), operation_id: id }).strict(),
  z.object({ action: z.literal('cancel'), operation_id: id }).strict(),
  z.object({ action: z.literal('reconcile'), operation_id: id }).strict(),
  z.object({ action: z.literal('retry'), operation_id: id }).strict(),
  z
    .object({
      action: z.literal('resolve'),
      operation_id: id,
      decision: z.enum(['completed', 'abandoned']),
      reason: z.string().min(1).max(1000),
    })
    .strict(),
  z
    .object({
      action: z.literal('events'),
      resource_id: id,
      after: z.number().int().min(0).default(0),
    })
    .strict(),
  z
    .object({
      action: z.literal('enable'),
      resource_id: id,
      enabled: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal('feed_token'),
      resource_id: id,
      label: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('update_subscription'),
      resource_id: id,
      patch: z
        .object({
          label: z.string().trim().min(1).max(200).optional(),
          description: z.string().trim().max(1000).optional(),
          contains: z.string().max(1000).optional(),
          author: z.string().max(200).optional(),
          interval_ms: intervalSchema,
          feed_enabled: z.boolean().optional(),
          sources: z.array(subscriptionSourceSchema).min(1).max(50).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({ action: z.literal('delete_subscription'), resource_id: id })
    .strict(),
  z.object({ action: z.literal('revoke_feed'), token_id: id }).strict(),
  ]);
}
export const domainCommand = createDomainCommand(DEFAULT_MIN_SYNC_INTERVAL_MS);
export type DomainCommand = z.infer<typeof domainCommand>;

/** Transport-independent application entry point. Both MCP and HTTP call here. */
export class DomainApplication {
  readonly commandSchema: ReturnType<typeof createDomainCommand>;
  constructor(readonly service: DomainService) {
    this.commandSchema = createDomainCommand(service.minSyncIntervalMs);
  }
  parseCommand(input: unknown): DomainCommand {
    const parsed = this.commandSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    if (
      parsed.error.issues.length > 0 &&
      parsed.error.issues.every(
        (issue) => issue.path[issue.path.length - 1] === 'interval_ms',
      )
    ) {
      const raw =
        input && typeof input === 'object'
          ? (input as Record<string, unknown>)
          : undefined;
      const patch =
        raw?.['patch'] && typeof raw['patch'] === 'object'
          ? (raw['patch'] as Record<string, unknown>)
          : undefined;
      const candidate = raw?.['interval_ms'] ?? patch?.['interval_ms'];
      throw syncIntervalError(
        this.service.minSyncIntervalMs,
        typeof candidate === 'number' ? candidate : undefined,
      );
    }
    throw new DomainError('COMMAND_INVALID');
  }
  /** Project native operation acceptance into the gateway task contract. */
  async submitTask(owner: string, input: unknown): Promise<import('@owngate/core').TaskTicket> {
    const c = this.parseCommand(input);
    if (c.action !== 'invoke') throw new DomainError('COMMAND_INVALID');
    const ticket = await this.service.invoke(owner, c.connection_id, c.connector_id,
      c.operation, c.input, c.request_key, c.no_cache, c.resource_id);
    return { task_id: ticket.id, status: 'pending', resource_id: ticket.resource_id };
  }
  async call(owner: string, input: unknown): Promise<unknown> {
    // Parsing supplies defaults and rejects unknown keys before domain dispatch.
    const c = this.parseCommand(input);
    switch (c['action']) {
      case 'discover':
        return this.service.discover(owner);
      case 'list':
        return this.service.list(owner, c['connection_id']);
      case 'invoke':
        return this.service.invoke(
          owner,
          c.connection_id,
          c.connector_id,
          c.operation,
          c.input,
          c.request_key,
          c.no_cache,
          c.resource_id,
        );
      case 'subscribe': {
        const { action, ...body } = c;
        return this.service.subscribe(owner, body);
      }
      case 'read':
        return this.service.read(owner, c['resource_id']);
      case 'submit':
        return this.service.submit(
          owner,
          c['resource_id'],
          c['operation'],
          c['input'],
          c['request_key'],
        );
      case 'status':
        return this.service.operation(owner, c['operation_id']);
      case 'cancel':
        return this.service.cancel(owner, c['operation_id']);
      case 'reconcile':
        return this.service.reconcile(owner, c['operation_id']);
      case 'retry':
        return this.service.retry(owner, c['operation_id']);
      case 'resolve':
        return this.service.resolve(
          owner,
          c['operation_id'],
          c['decision'],
          c['reason'],
        );
      case 'events':
        return this.service.events(owner, c['resource_id'], c['after']);
      case 'enable':
        await this.service.setEnabled(owner, c['resource_id'], c['enabled']);
        return { ok: true };
      case 'feed_token':
        return this.service.feedToken(owner, c['resource_id'], c.label);
      case 'update_subscription':
        return this.service.subscriptionUpdate(owner, c.resource_id, c.patch);
      case 'delete_subscription':
        return this.service.subscriptionDelete(owner, c.resource_id);
      case 'revoke_feed':
        await this.service.revokeFeed(owner, c['token_id']);
        return { ok: true };
      default:
        throw new DomainError('COMMAND_INVALID');
    }
  }
}
