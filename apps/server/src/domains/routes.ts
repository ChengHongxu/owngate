import {
  ACCOUNT,
  assertLiveClient,
  subscriptionRights,
} from './subscriptions.js';
import { connectionPermissions } from './catalog.js';
import { hash } from './store.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { InvokeServices, InvokeOptions } from '@owngate/core';
import {
  authenticateClient,
  extractBearerToken,
} from '../routes/client-scope.js';
import { DomainApplication, domainCommand } from './application.js';
import { DomainError } from './contract.js';

const xml = (s: unknown) =>
  String(s ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(
      /[<>&"']/g,
      (c) =>
        ({
          '<': '&lt;',
          '>': '&gt;',
          '&': '&amp;',
          '"': '&quot;',
          "'": '&apos;',
        })[c]!,
    );
const safeUrl = (s: string | undefined) => {
  try {
    const u = new URL(s ?? '');
    return ['https:', 'http:'].includes(u.protocol) ? u.href : '';
  } catch {
    return '';
  }
};
export function renderFeed(
  items: Awaited<ReturnType<DomainApplication['service']['feed']>>,
  atom: boolean,
  feedId: string,
) {
  const updated =
    items
      .map((i) => Date.parse(i.published_at ?? ''))
      .filter(Number.isFinite)
      .sort((a, b) => b - a)[0] ?? 0;
  const entries = items
    .map((i) =>
      atom
        ? `<entry><id>${xml(i.id)}</id><title>${xml(i.title)}</title><updated>${new Date(Number.isFinite(Date.parse(i.published_at ?? '')) ? Date.parse(i.published_at!) : updated).toISOString()}</updated>${safeUrl(i.url) ? `<link href="${xml(safeUrl(i.url))}"/>` : ''}<content type="text">${xml(i.text)}</content></entry>`
        : `<item><guid isPermaLink="false">${xml(i.id)}</guid><title>${xml(i.title)}</title>${safeUrl(i.url) ? `<link>${xml(safeUrl(i.url))}</link>` : ''}<description>${xml(i.text)}</description>${Number.isFinite(Date.parse(i.published_at ?? '')) ? `<pubDate>${new Date(i.published_at!).toUTCString()}</pubDate>` : ''}</item>`,
    )
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    (atom
      ? `<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:owngate:${xml(feedId)}</id><title>OwnGate</title><updated>${new Date(updated).toISOString()}</updated>${entries}</feed>`
      : `<rss version="2.0"><channel><title>OwnGate</title><link>https://github.com/ChengHongxu/owngate</link><description>Subscribed content</description>${entries}</channel></rss>`)
  );
}
export async function registerDomainRoutes(
  app: FastifyInstance,
  deps: {
    application: DomainApplication;
    services: InvokeServices;
    invokeOpts: InvokeOptions;
    audit: (action: string, target: string) => Promise<void>;
  },
) {
  const { application } = deps,
    service = application.service;
  await app.register(async (api) => {
    const streams = new Set<import('node:http').ServerResponse>();
    api.addHook('preClose', async () => {
      for (const stream of streams) stream.end();
    });
    api.setErrorHandler((error, _request, reply) => {
      if (error instanceof DomainError)
        return reply.code(error.status).send({ error: { code: error.code } });
      api.log.error(error);
      return reply.code(500).send({ error: { code: 'INTERNAL_ERROR' } });
    });
    const owner = (authorization: string | undefined) => {
      const auth = authenticateClient(
        extractBearerToken(authorization),
        deps.services.auth,
        deps.invokeOpts.hashToken,
      );
      if (!auth.ok) throw new DomainError(auth.error.code, 401);
      return auth.client.id;
    };
    // Admin sessions may inspect a client's view without extracting its bearer token.
    // Keep the same resource authorization and application dispatch as HTTP/MCP.
    const adminCommand = z
      .object({ client_id: z.string().min(1), command: domainCommand })
      .strict();
    const reads = new Set(['discover', 'list', 'read', 'status', 'events']);
    for (const mode of ['inspect', 'command'] as const) {
      api.post(
        `/admin/domains/${mode}`,
        { bodyLimit: 2 * 1024 * 1024, config: { stepUp: mode === 'command' } },
        async (request) => {
          const parsed = adminCommand.safeParse(request.body);
          if (!parsed.success) throw new DomainError('COMMAND_INVALID');
          const { client_id, command } = parsed.data;
          if (mode === 'inspect' && !reads.has(command.action))
            throw new DomainError('READ_ONLY_COMMAND_REQUIRED', 403);
          const client = deps.services.auth.getClientById?.(client_id);
          if (
            !client ||
            client.revoked ||
            (client.expires_at && Date.parse(client.expires_at) <= Date.now())
          )
            throw new DomainError('CLIENT_REVOKED', 403);
          const result = await application.call(client_id, command);
          if (mode === 'command')
            await deps.audit('domain.admin.' + command.action, client_id);
          return result;
        },
      );
    }
    api.post('/api/domains', { bodyLimit: 2 * 1024 * 1024 }, async (request) =>
      application.call(owner(request.headers.authorization), request.body),
    );
    api.get<{
      Params: { id: string };
      Querystring: { after?: string; once?: string };
    }>('/api/resources/:id/events', async (request, reply) => {
      const client = owner(request.headers.authorization),
        resource = request.params.id,
        after = Number(
          request.headers['last-event-id'] ?? request.query.after ?? 0,
        );
      let cursor = after;
      const initial = await service.events(client, resource, cursor);
      if (request.query.once === 'true')
        return { events: initial, next: initial.at(-1)?.cursor ?? cursor };
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      });
      streams.add(reply.raw);
      let closed = false;
      reply.raw.on('close', () => {
        closed = true;
        streams.delete(reply.raw);
      });
      const write = async (value: string) => {
        if (closed) return;
        if (!reply.raw.write(value))
          await new Promise<void>((resolve) => {
            const done = () => {
              reply.raw.off('drain', done);
              reply.raw.off('close', done);
              resolve();
            };
            reply.raw.once('drain', done);
            reply.raw.once('close', done);
          });
      };
      const batch = async (events: typeof initial) => {
        for (const event of events) {
          if (closed) break;
          const r = await service.store.resource(resource);
          await service.authorize(client, r, 'events');
          await service.authorize(client, r, 'read');
          if (r.kind === 'conversation')
            await service.authorize(client, r, 'history');
          await write(
            `id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          );
          cursor = event.cursor;
        }
      };
      try {
        await batch(initial);
        while (!closed) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 500);
            timer.unref();
          });
          if (closed) break;
          const events = await service.events(client, resource, cursor);
          await batch(events);
          if (!events.length) await write(': keepalive\n\n');
        }
      } catch {
        if (!closed) await write('event: access.closed\ndata: {}\n\n');
      } finally {
        reply.raw.end();
      }
    });
    api.get<{ Params: { token: string; format: string } }>(
      '/feeds/:token/:format',
      { logLevel: 'silent' },
      async (request, reply) => {
        if (!['rss', 'atom'].includes(request.params.format))
          throw new DomainError('FEED_FORMAT_INVALID');
        const items = await service.feed(request.params.token);
        return reply
          .headers({
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'content-security-policy': "default-src 'none'; sandbox",
          })
          .type(
            request.params.format === 'atom'
              ? 'application/atom+xml'
              : 'application/rss+xml',
          )
          .send(
            renderFeed(
              items,
              request.params.format === 'atom',
              hash(request.params.token),
            ),
          );
      },
    );
    // Account-owned subscriptions use the authenticated administrator session, never an impersonated client.
    api.get('/admin/subscriptions', async () => ({
      subscriptions: (await service.list(ACCOUNT)).filter(
        (r) => r.kind === 'subscription',
      ),
    }));
    api.post(
      '/admin/subscriptions/command',
      { config: { stepUp: true } },
      async (request) => {
        const command = domainCommand.safeParse(request.body);
        if (
          !command.success ||
          ![
            'subscribe',
            'read',
            'enable',
            'feed_token',
            'revoke_feed',
            'update_subscription',
            'delete_subscription',
          ].includes(command.data.action)
        )
          throw new DomainError('COMMAND_INVALID');
        if (
          'resource_id' in command.data && command.data.resource_id !== undefined &&
          (await service.store.resource(command.data.resource_id)).kind !==
            'subscription'
        )
          throw new DomainError('SUBSCRIPTION_REQUIRED');
        return application.call(ACCOUNT, command.data);
      },
    );
    api.get('/admin/subscription-grants', async () => ({
      grants: await service.store.db.rawQuery(
        'SELECT subscription_id,client_id,right FROM og_subscription_grants',
      ),
    }));
    api.put(
      '/admin/subscription-grants',
      { config: { stepUp: true } },
      async (request) => {
        const parsed = z
          .object({
            client_id: z.string().min(1),
            subscription_id: z.string().min(1),
            rights: z.array(z.enum(subscriptionRights)).max(3),
          })
          .strict()
          .safeParse(request.body);
        if (!parsed.success) throw new DomainError('GRANT_INVALID');
        const { client_id, subscription_id, rights } = parsed.data;
        assertLiveClient(deps.services.auth, client_id);
        const row = await service.store.resource(subscription_id);
        if (row.kind !== 'subscription')
          throw new DomainError('SUBSCRIPTION_REQUIRED');
        await service.authorize(ACCOUNT, row, 'manage');
        await service.store.db.rawTransaction([
          {
            sql: 'DELETE FROM og_subscription_grants WHERE client_id=? AND subscription_id=?',
            params: [client_id, subscription_id],
          },
          ...Array.from(new Set(rights)).map((right) => ({
            sql: 'INSERT INTO og_subscription_grants(client_id,subscription_id,right) VALUES(?,?,?)',
            params: [client_id, subscription_id, right],
          })),
          ...(!rights.includes('feed')
            ? [
                {
                  sql: 'UPDATE og_feed_tokens SET revoked=1 WHERE owner=? AND subscription_id=?',
                  params: [client_id, subscription_id],
                },
              ]
            : []),
          service.store.event(subscription_id, null, 'subscription.granted', {
            client_id,
            rights,
          }),
        ]);
        await deps.audit('subscription.granted', subscription_id);
        return { ok: true };
      },
    );
    api.post<{ Params: { id: string } }>(
      '/admin/subscriptions/:id/delegation',
      { config: { stepUp: true } },
      async (request) => {
        const parsed = z
          .object({ enabled: z.boolean() })
          .strict()
          .safeParse(request.body);
        if (!parsed.success) throw new DomainError('COMMAND_INVALID');
        return service.subscriptionDelegation(
          ACCOUNT,
          request.params.id,
          parsed.data.enabled,
        );
      },
    );
    api.get('/admin/domains/connectors', async () => ({
      contract: 2,
      connectors: service.registry.list().map((definition) => ({
        ...definition,
        permissions: connectionPermissions(definition),
      })),
    }));
  });
}
