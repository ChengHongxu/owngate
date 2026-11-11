import { z } from 'zod';
import type { DomainService } from './service.js';
import { DomainError } from './contract.js';

const id = z.string().min(1).max(200);
export const subscriptionSourceSchema = z.object({
  connection_id: id, connector_id: id, operation: id.optional(), config: z.record(z.unknown()).optional(),
}).strict();
export const domainCommand = z.discriminatedUnion('action', [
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
      input: z.record(z.unknown()).default({}),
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
      sources: z.array(subscriptionSourceSchema).min(1).max(50).optional(),
      label: z.string().trim().min(1).max(200).optional(),
      config: z.record(z.unknown()).optional(),
      interval_ms: z.number().int().min(1000).optional(),
      contains: z.string().max(1000).optional(),
      author: z.string().max(200).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('open_conversation'),
      connection_id: id,
      connector_id: id,
      label: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('attachment'),
      connection_id: id,
      connector_id: id,
      name: z.string().min(1).max(200),
      mime: z.string().min(1).max(200),
      base64: z.string().max(1400000),
    })
    .strict(),
  z.object({ action: z.literal('read'), resource_id: id }).strict(),
  z
    .object({
      action: z.literal('submit'),
      resource_id: id,
      operation: id,
      input: z.record(z.unknown()).default({}),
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
      action: z.literal('transfer'),
      from: id,
      to: id,
      request_key: id,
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
          contains: z.string().max(1000).optional(),
          author: z.string().max(200).optional(),
          interval_ms: z.number().int().min(1000).optional(),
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

/** Transport-independent application entry point. Both MCP and HTTP call here. */
export class DomainApplication {
  constructor(readonly service: DomainService) {}
  async call(owner: string, input: unknown): Promise<unknown> {
    const parsed = domainCommand.safeParse(input);
    if (!parsed.success) throw new DomainError('COMMAND_INVALID');
    // Parsing supplies defaults and rejects unknown keys before domain dispatch.
    const c = parsed.data;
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
      case 'open_conversation':
        return this.service.openConversation(
          owner,
          c.connection_id,
          c.connector_id,
          c.label,
        );
      case 'attachment':
        return this.service.create(owner, {
          connection_id: c.connection_id,
          connector_id: c.connector_id,
          kind: 'attachment',
          config: { name: c.name, mime: c.mime, base64: c.base64 },
        });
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
      case 'transfer':
        return this.service.transfer(
          owner,
          c['from'],
          c['to'],
          c['request_key'],
        );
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
