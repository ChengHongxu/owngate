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
import { DomainApplication } from './application.js';
import { DomainError } from './contract.js';
import type { FeedDocument, FeedItem, FeedMediaItem } from './service.js';

const stripXmlInvalid = (s: unknown) =>
  String(s ?? '').replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f￾￿]/g,
    '',
  );

const xml = (s: unknown) =>
  stripXmlInvalid(s).replace(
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

const html = (s: unknown) =>
  stripXmlInvalid(s).replace(
    /[<>&"']/g,
    (c) =>
      ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&#39;',
      })[c]!,
  );

const safeUrl = (s: string | undefined) => {
  if (typeof s !== 'string') return '';
  const trimmed = s.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch {
    return '';
  }
};

const MEDIA_EXT_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

const MIME_PATTERN = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

function resolveMediaMime(media: FeedMediaItem, href: string): string {
  if (typeof media.mime === 'string' && MIME_PATTERN.test(media.mime.trim())) {
    return media.mime.trim().toLowerCase();
  }
  if (typeof media.type === 'string' && MIME_PATTERN.test(media.type.trim())) {
    return media.type.trim().toLowerCase();
  }
  try {
    const pathname = new URL(href).pathname.toLowerCase();
    const dot = pathname.lastIndexOf('.');
    if (dot >= 0) {
      const ext = pathname.slice(dot);
      if (MEDIA_EXT_MIME[ext]) return MEDIA_EXT_MIME[ext]!;
    }
  } catch {
    // Ignore pathname parse errors after URL validation.
  }
  const coarse =
    typeof media.type === 'string' ? media.type.trim().toLowerCase() : '';
  if (coarse === 'image') return 'image/jpeg';
  if (coarse === 'video') return 'video/mp4';
  if (coarse === 'audio') return 'audio/mpeg';
  return 'application/octet-stream';
}

interface NormalizedMedia {
  href: string;
  mime: string;
  length: number;
  title: string;
  isPreviewImage: boolean;
}

function normalizeMediaList(media: FeedMediaItem[] | undefined): NormalizedMedia[] {
  if (!Array.isArray(media) || !media.length) return [];
  const seen = new Set<string>();
  const out: NormalizedMedia[] = [];
  for (const entry of media) {
    if (out.length >= 20) break;
    const href = safeUrl(entry.url);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const mime = resolveMediaMime(entry, href);
    const length =
      typeof entry.length === 'number' &&
      Number.isSafeInteger(entry.length) &&
      entry.length >= 0
        ? entry.length
        : 0;
    out.push({
      href,
      mime,
      length,
      title: typeof entry.title === 'string' ? entry.title.trim() : '',
      isPreviewImage: mime.startsWith('image/') && mime !== 'image/svg+xml',
    });
  }
  return out;
}

function resolveItemCategories(item: FeedItem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (item.source) {
    push(item.source.connection_label);
    push(item.source.connector_id);
    push(item.source.operation);
  }
  if (Array.isArray(item.categories)) {
    for (const category of item.categories) push(category);
  }
  return out;
}

function buildMediaHtml(
  text: string,
  images: NormalizedMedia[],
  itemTitle: string,
): string {
  const parts: string[] = [];
  if (text.trim()) {
    parts.push(`<p>${html(text).replace(/\r\n|\r|\n/g, '<br/>')}</p>`);
  }
  for (const image of images) {
    const alt = image.title || itemTitle || '';
    parts.push(`<p><img src="${html(image.href)}" alt="${html(alt)}"/></p>`);
  }
  return parts.join('');
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const target = stripWeakPrefix(etag);
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === ','))
      i++;
    if (i >= raw.length) break;
    if (raw[i] === '*') {
      const rest = raw.slice(i + 1).trim();
      if (rest === '' || rest.startsWith(',')) return true;
    }
    let token = '';
    if (raw.startsWith('W/', i)) {
      token += 'W/';
      i += 2;
    }
    if (raw[i] === '"') {
      token += '"';
      i++;
      while (i < raw.length && raw[i] !== '"') {
        token += raw[i];
        i++;
      }
      if (i < raw.length && raw[i] === '"') {
        token += '"';
        i++;
      }
    } else {
      while (i < raw.length && raw[i] !== ',') {
        token += raw[i];
        i++;
      }
    }
    if (stripWeakPrefix(token) === target) return true;
    while (i < raw.length && raw[i] !== ',') i++;
  }
  return false;
}

function parseSafeOrigin(raw: string | undefined): string {
  if (!raw) return '';
  try {
    const u = new URL(raw.trim());
    if (
      (u.protocol !== 'http:' && u.protocol !== 'https:') ||
      u.username ||
      u.password
    )
      return '';
    return u.origin;
  } catch {
    return '';
  }
}

function resolveFeedUrls(request: {
  protocol: string;
  headers: { host?: string | undefined };
  params: { token: string; format: string };
}): { baseUrl: string; selfUrl: string } {
  const protocol = request.protocol === 'https' ? 'https:' : 'http:';
  const rawHost =
    typeof request.headers.host === 'string' ? request.headers.host.trim() : '';
  const validHost =
    rawHost && /^[A-Za-z0-9.\-:\[\]]+$/.test(rawHost) ? rawHost : '';
  const origin =
    (validHost ? parseSafeOrigin(`${protocol}//${validHost}`) : '') ||
    parseSafeOrigin(process.env['OWNGATE_ORIGIN']);
  if (!origin) return { baseUrl: '', selfUrl: '' };
  const baseUrl = origin + '/';
  const selfPath = `/feeds/${encodeURIComponent(request.params.token)}/${encodeURIComponent(request.params.format)}`;
  return { baseUrl, selfUrl: safeUrl(origin + selfPath) };
}

export interface RenderFeedOptions {
  feedId: string;
  baseUrl?: string | undefined;
  selfUrl?: string | undefined;
}

export function renderFeed(
  feed: FeedDocument,
  atom: boolean,
  optionsOrFeedId: string | RenderFeedOptions,
) {
  const options: RenderFeedOptions =
    typeof optionsOrFeedId === 'string'
      ? { feedId: optionsOrFeedId }
      : optionsOrFeedId;
  const title = feed.label.trim() || 'OwnGate 订阅';
  const description = feed.description.trim() || 'OwnGate 聚合订阅内容';
  const safeBaseUrl = safeUrl(options.baseUrl);
  const safeSelfUrl = safeUrl(options.selfUrl);
  const channelLink = safeBaseUrl || safeSelfUrl;
  const docUpdatedMs = feed.updated_at ? Date.parse(feed.updated_at) : NaN;
  const itemUpdatedMs = feed.items
    .map((i) => Date.parse(i.published_at ?? ''))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0];
  const updatedMs = Math.max(
    Number.isFinite(docUpdatedMs) ? docUpdatedMs : 0,
    itemUpdatedMs ?? 0,
  );
  const entries = feed.items
    .map((i) => {
      const itemLink = safeUrl(i.url);
      const parsedPub = i.published_at ? Date.parse(i.published_at) : NaN;
      const pubMs = Number.isFinite(parsedPub) ? parsedPub : null;
      const author = typeof i.author === 'string' ? i.author.trim() : '';
      const categories = resolveItemCategories(i);
      const mediaItems = normalizeMediaList(i.media);
      const previewImages = mediaItems.filter((m) => m.isPreviewImage);
      const richHtml = previewImages.length
        ? buildMediaHtml(i.text, previewImages, i.title)
        : '';
      if (atom) {
        const categoryTags = categories
          .map((cat) => `<category term="${xml(cat)}"/>`)
          .join('');
        const enclosureLinks = mediaItems
          .map(
            (m) =>
              `<link href="${xml(m.href)}" rel="enclosure" type="${xml(m.mime)}"${m.length > 0 ? ` length="${m.length}"` : ''}/>`,
          )
          .join('');
        const summaryTag =
          previewImages.length && i.text.trim()
            ? `<summary type="text">${xml(i.text)}</summary>`
            : '';
        const contentTag = previewImages.length
          ? `<content type="html">${xml(richHtml)}</content>`
          : `<content type="text">${xml(i.text)}</content>`;
        return `<entry><id>${xml(i.id)}</id><title>${xml(i.title)}</title><updated>${new Date(pubMs ?? updatedMs).toISOString()}</updated>${pubMs !== null ? `<published>${new Date(pubMs).toISOString()}</published>` : ''}${author ? `<author><name>${xml(author)}</name></author>` : ''}${categoryTags}${itemLink ? `<link href="${xml(itemLink)}" rel="alternate"/>` : ''}${enclosureLinks}${summaryTag}${contentTag}</entry>`;
      }
      const categoryTags = categories
        .map((cat) => `<category>${xml(cat)}</category>`)
        .join('');
      const enclosureTags = mediaItems
        .map(
          (m) =>
            `<enclosure url="${xml(m.href)}" length="${m.length}" type="${xml(m.mime)}"/>`,
        )
        .join('');
      const descriptionBody = previewImages.length ? richHtml : i.text;
      return `<item><guid isPermaLink="false">${xml(i.id)}</guid><title>${xml(i.title)}</title>${itemLink ? `<link>${xml(itemLink)}</link>` : ''}${author ? `<dc:creator>${xml(author)}</dc:creator>` : ''}${categoryTags}<description>${xml(descriptionBody)}</description>${enclosureTags}${pubMs !== null ? `<pubDate>${new Date(pubMs).toUTCString()}</pubDate>` : ''}</item>`;
    })
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    (atom
      ? `<feed xmlns="http://www.w3.org/2005/Atom"><id>urn:owngate:${xml(options.feedId)}</id><title>${xml(title)}</title><subtitle>${xml(description)}</subtitle><author><name>OwnGate</name></author><updated>${new Date(updatedMs).toISOString()}</updated>${safeSelfUrl ? `<link href="${xml(safeSelfUrl)}" rel="self" type="application/atom+xml"/>` : ''}${safeBaseUrl ? `<link href="${xml(safeBaseUrl)}" rel="alternate" type="text/html"/>` : ''}${entries}</feed>`
      : `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${xml(title)}</title>${channelLink ? `<link>${xml(channelLink)}</link>` : ''}${safeSelfUrl ? `<atom:link href="${xml(safeSelfUrl)}" rel="self" type="application/rss+xml"/>` : ''}<description>${xml(description)}</description>${updatedMs > 0 ? `<lastBuildDate>${new Date(updatedMs).toUTCString()}</lastBuildDate>` : ''}${entries}</channel></rss>`)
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
      if (error instanceof DomainError) {
        const body: { code: string; message?: string } = { code: error.code };
        if (error.message && error.message !== error.code)
          body.message = error.message;
        return reply.code(error.status).send({ error: body });
      }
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
    const adminCommandWrapper = z
      .object({ client_id: z.string().min(1), command: z.unknown() })
      .strict();
    const reads = new Set(['discover', 'list', 'read', 'status', 'events']);
    for (const mode of ['inspect', 'command'] as const) {
      api.post(
        `/admin/domains/${mode}`,
        { bodyLimit: 2 * 1024 * 1024, config: { stepUp: mode === 'command' } },
        async (request) => {
          const parsed = adminCommandWrapper.safeParse(request.body);
          if (!parsed.success) throw new DomainError('COMMAND_INVALID');
          const { client_id } = parsed.data;
          const command = application.parseCommand(parsed.data.command);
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
        const atom = request.params.format === 'atom';
        const feed = await service.feed(request.params.token);
        const { baseUrl, selfUrl } = resolveFeedUrls(request);
        const body = renderFeed(feed, atom, {
          feedId: hash(request.params.token),
          baseUrl,
          selfUrl,
        });
        const etag = `"${hash(body)}"`;
        const headers = {
          'cache-control': 'private, no-cache, must-revalidate',
          etag,
          'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; sandbox",
        };
        if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
          return reply.code(304).headers(headers).send();
        }
        return reply
          .headers(headers)
          .type(
            atom
              ? 'application/atom+xml; charset=utf-8'
              : 'application/rss+xml; charset=utf-8',
          )
          .send(body);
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
        const command = application.parseCommand(request.body);
        if (
          ![
            'subscribe',
            'read',
            'enable',
            'feed_token',
            'revoke_feed',
            'update_subscription',
            'delete_subscription',
          ].includes(command.action)
        )
          throw new DomainError('COMMAND_INVALID');
        if (
          'resource_id' in command && command.resource_id !== undefined &&
          (await service.store.resource(command.resource_id)).kind !==
            'subscription'
        )
          throw new DomainError('SUBSCRIPTION_REQUIRED');
        return application.call(ACCOUNT, command);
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
