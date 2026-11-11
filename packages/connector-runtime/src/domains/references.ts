import { chatgptConnector } from './chatgpt.js';
// Trusted reference connector factories. No platform selection occurs in domain services.
import {
  DomainError,
  type DomainConnector,
  type OperationDefinition,
  type ExecutionContext,
} from './contract.js';
const object = { type: 'object', additionalProperties: true };
const base = (
  id: string,
  domain: OperationDefinition['domain'],
  execution: OperationDefinition['execution'] = 'request',
): OperationDefinition => ({
  id,
  domain,
  execution,
  effect: domain === 'conversation' ? 'remote_mutation' : 'read',
  idempotency: 'none',
  cancel: 'local',
  concurrency: 'resource',
  runtime: 'http',
  cache: null,
  input: object,
  output: object,
  retry: { max_attempts: domain === 'conversation' ? 1 : 3, delay_ms: 1000 },
  features: domain === 'conversation' ? ['models'] : ['backfill'],
});
function endpoint(c: ExecutionContext): string {
  const endpoint = c.state.config['endpoint'];
  if (typeof endpoint !== 'string') throw new DomainError('ENDPOINT_REQUIRED');
  return endpoint;
}
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
export function jsonFeedConnector(): DomainConnector {
  return {
    definition: {
      contract: 2,
      id: 'json-feed',
      version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'content', identity: 'upstream id', pagination: 'cursor' }],
      operations: [base('sync', 'sync'), { ...base('push', 'sync', 'receive'), features: ['push'] }],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(op, c) {
      // Push is an authenticated operation; the declared normalized format is validated below.
      const url = new URL(op.execution === 'receive' ? 'https://unused.invalid/' : endpoint(c));
      const cursor = c.input['backfill_cursor'] ?? c.state.cursor;
      if (cursor !== undefined) url.searchParams.set('cursor', String(cursor));
      const raw =
        op.execution === 'receive'
          ? c.input
          : ((await (await c.request(url.href)).json()) as Record<string, unknown>);
      if (!Array.isArray(raw['items'])) throw new DomainError('UPSTREAM_FORMAT');
      const items = raw['items'].map((entry: Record<string, unknown>) => {
        if (typeof entry['id'] !== 'string' && typeof entry['id'] !== 'number')
          throw new DomainError('CONTENT_ID_REQUIRED');
        return {
          id: String(entry['id']),
          title: text(entry['title']),
          text: text(entry['content_text']) || text(entry['content_html']),
          url: text(entry['url']),
          author:
            text(entry['author']) ||
            text((Array.isArray(entry['authors']) ? entry['authors'][0] : entry['author'])?.name),
          published_at: text(entry['date_published']),
          deleted: entry['_deleted'] === true,
          revision: text(entry['_revision']),
        };
      });
      return {
        items,
        ...(Object.hasOwn(raw, 'next_cursor') ? { cursor: raw['next_cursor'] } : {}),
        output: { count: items.length },
      };
    },
  };
}
export function wordpressConnector(): DomainConnector {
  const operation = base('sync', 'sync');
  return {
    definition: {
      contract: 2,
      id: 'wordpress-rest',
      version: '1.0.0',
      auth: { kind: 'none', recovery: 'none', refresh: 'none' },
      resources: [{ type: 'post', identity: 'WordPress post id', pagination: 'offset' }],
      operations: [operation],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const url = new URL(endpoint(c));
      const page = Number(c.input['backfill_cursor'] ?? c.state.cursor ?? 1);
      url.searchParams.set('page', String(page));
      url.searchParams.set('per_page', '100');
      const response = await c.request(url.href);
      const raw = await response.json();
      if (!Array.isArray(raw)) throw new DomainError('UPSTREAM_FORMAT');
      const items = raw.map((v: Record<string, unknown>) => ({
        id: String(v['id']),
        title: text((v['title'] as Record<string, unknown>)?.['rendered']),
        text: text((v['content'] as Record<string, unknown>)?.['rendered']),
        url: text(v['link']),
        published_at: text(v['date_gmt']) + 'Z',
        revision: text(v['modified_gmt']),
      }));
      const pages = Number(response.headers.get('x-wp-totalpages') ?? page);
      return { items, cursor: page < pages ? page + 1 : 1, output: { count: items.length } };
    },
  };
}
/** Stateful local history; OpenAI SSE and Ollama NDJSON differ only in connector parsing. */
export function chatConnector(format: 'openai-sse' | 'ollama-ndjson'): DomainConnector {
  const send = base('send', 'conversation', 'stream');
  send.input = {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', minLength: 1, maxLength: 100000 },
      model: { type: 'string', maxLength: 200 },
      ...(format === 'openai-sse'
        ? { attachments: { type: 'array', maxItems: 10, items: { type: 'string' } } }
        : {}),
    },
  };
  if (format === 'openai-sse') send.features.push('attachments');
  return {
    definition: {
      contract: 2,
      id: format,
      version: '1.0.0',
      auth: { kind: format === 'openai-sse' ? 'bearer' : 'none', recovery: 'manual', refresh: 'none' },
      resources: [
        {
          type: 'conversation',
          identity: 'OwnGate history; upstream request id where available',
          pagination: 'none',
        },
      ],
      operations: [send],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const model = c.input['model'] ?? c.state.config['model'];
      if (typeof model !== 'string' || !model) throw new DomainError('MODEL_REQUIRED');
      const messages = await Promise.all(
        (c.state.messages ?? [])
          .filter((m) => m.id !== c.operation_id)
          .map(async (m) => {
            if (!m.attachments?.length) return { role: m.role, content: m.text };
            if (format !== 'openai-sse') throw new DomainError('ATTACHMENTS_UNSUPPORTED');
            const images = await Promise.all(
              m.attachments.map(async (id) => {
                const a = await c.attachment(id);
                if (!['image/png', 'image/jpeg', 'image/webp'].includes(a.mime))
                  throw new DomainError('ATTACHMENT_MIME_UNSUPPORTED');
                return { type: 'image_url', image_url: { url: 'data:' + a.mime + ';base64,' + a.base64 } };
              }),
            );
            return { role: m.role, content: [{ type: 'text', text: m.text }, ...images] };
          }),
      );
      const response = await c.request(endpoint(c), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': c.idempotency_key },
        body: JSON.stringify({ model, messages, stream: true }),
      });
      const reader = response.body?.getReader();
      if (!reader) throw new DomainError('STREAM_MISSING');
      const decoder = new TextDecoder();
      let buffer = '',
        answer = '',
        done = false;
      const record = async (line: string) => {
        if (!line.trim() || line.startsWith(':')) return;
        if (format === 'openai-sse') {
          if (!line.startsWith('data:')) return;
          line = line.slice(5).trim();
          if (line === '[DONE]') {
            done = true;
            return;
          }
        }
        const value = JSON.parse(line) as Record<string, unknown>;
        if (value['error']) throw new DomainError('REMOTE_GENERATION_ERROR');
        let delta = '';
        if (format === 'openai-sse') {
          const choice = (
            value['choices'] as Array<{ delta?: { content?: string }; finish_reason?: string }>
          )?.[0];
          delta = choice?.delta?.content ?? '';
          if (choice?.finish_reason) done = true;
        } else {
          delta = text((value['message'] as Record<string, unknown>)?.['content']);
          if (value['done'] === true) done = true;
        }
        if (typeof value['id'] === 'string') await c.emit('mapping', { last_request_id: value['id'] });
        if (delta) {
          answer += delta;
          await c.emit('delta', delta);
        }
      };
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          buffer += decoder.decode(part.value, { stream: true });
          if (buffer.length > 1000000) throw new DomainError('STREAM_FRAME_LIMIT');
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end).replace(/\r$/, '');
            buffer = buffer.slice(end + 1);
            await record(line);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) await record(buffer);
        if (!done) throw new DomainError('STREAM_INTERRUPTED');
      } finally {
        await reader.cancel();
      }
      return { output: { text: answer, model } };
    },
  };
}
export function jsonAssetConnector(): DomainConnector {
  return {
    definition: {
      contract: 2,
      id: 'http-json-asset',
      version: '1.0.0',
      auth: { kind: 'bearer', recovery: 'manual', refresh: 'none' },
      resources: [
        { type: 'asset', identity: 'configured endpoint and remote resource id', pagination: 'cursor' },
      ],
      operations: [{ ...base('query', 'query'), cache: { ttl_ms: 5000, coalesce: true } }],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const url = new URL(endpoint(c));
      for (const [k, v] of Object.entries(c.input))
        if (['string', 'number', 'boolean'].includes(typeof v)) url.searchParams.set(k, String(v));
      const result = await (await c.request(url.href)).json();
      if (!result || typeof result !== 'object' || Array.isArray(result))
        throw new DomainError('ASSET_OBJECT_REQUIRED');
      return { output: result };
    },
  };
}
export const referenceConnectors = () => [
  chatgptConnector(),
  jsonFeedConnector(),
  wordpressConnector(),
  chatConnector('openai-sse'),
  chatConnector('ollama-ndjson'),
  jsonAssetConnector(),
  managedQueryConnector(),
  responsesConnector(),
];

/** Reuses the existing isolated HTTP/browser query pipeline, including its grants and cache. */
export function managedQueryConnector(): DomainConnector {
  const query = { ...base('query', 'query'), runtime: 'managed-query', features: [] };
  return {
    definition: {
      contract: 2,
      id: 'managed-query',
      version: '1.0.0',
      auth: { kind: 'managed_session', recovery: 'manual', refresh: 'runtime' },
      resources: [{ type: 'asset', identity: 'managed capability resource', pagination: 'cursor' }],
      operations: [query],
      config: {
        type: 'object',
        required: ['capability_id'],
        additionalProperties: false,
        properties: { capability_id: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      return { output: await c.protocol({ capability_id: c.state.config['capability_id'], input: c.input }) };
    },
  };
}

/** OpenAI Responses background API: remote request identity enables safe retrieval/cancel. */
export function responsesConnector(): DomainConnector {
  const send = {
    ...base('send', 'conversation', 'stream'),
    idempotency: 'reconcile' as const,
    cancel: 'remote' as const,
    features: ['models'] as OperationDefinition['features'],
  };
  send.input = {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: {
      text: { type: 'string', minLength: 1, maxLength: 100000 },
      model: { type: 'string', maxLength: 200 },
    },
  };
  const remote = (c: ExecutionContext) => {
    const id = c.state.remote?.['response:' + c.operation_id];
    if (!id || !/^resp_[a-zA-Z0-9_-]+$/.test(id)) throw new DomainError('REMOTE_ID_UNKNOWN', 409);
    return endpoint(c).replace(/\/$/, '') + '/' + id;
  };
  const output = (value: Record<string, unknown>) => {
    const list = value['output'];
    if (!Array.isArray(list)) throw new DomainError('UPSTREAM_FORMAT');
    return list
      .flatMap((v) => (Array.isArray(v?.content) ? v.content : []))
      .filter((v) => v?.type === 'output_text')
      .map((v) => text(v.text))
      .join('');
  };
  return {
    definition: {
      contract: 2,
      id: 'openai-responses',
      version: '1.0.0',
      auth: { kind: 'bearer', recovery: 'manual', refresh: 'none' },
      resources: [{ type: 'conversation', identity: 'OwnGate history and response id', pagination: 'none' }],
      operations: [send],
      config: {
        type: 'object',
        required: ['endpoint'],
        additionalProperties: false,
        properties: { endpoint: { type: 'string' }, model: { type: 'string' } },
      },
      extensions: {},
    },
    async execute(_op, c) {
      const model = c.input['model'] ?? c.state.config['model'];
      if (typeof model !== 'string' || !model) throw new DomainError('MODEL_REQUIRED');
      const input = (c.state.messages ?? [])
        .filter((m) => m.id !== c.operation_id)
        .map((m) => ({ role: m.role, content: m.text }));
      const response = await c.request(endpoint(c), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input, background: true, store: true, stream: true }),
      });
      const reader = response.body?.getReader();
      if (!reader) throw new DomainError('STREAM_MISSING');
      let buffer = '',
        answer = '',
        done = false;
      const decoder = new TextDecoder();
      const frame = async (line: string) => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        const value = JSON.parse(data) as Record<string, unknown>;
        const r = value['response'] as Record<string, unknown> | undefined;
        if (r && typeof r['id'] === 'string')
          await c.emit('mapping', { ['response:' + c.operation_id]: r['id'] });
        if (value['type'] === 'response.output_text.delta') {
          const delta = text(value['delta']);
          answer += delta;
          if (delta) await c.emit('delta', delta);
        }
        if (value['type'] === 'response.completed') done = true;
        if (['error', 'response.failed', 'response.incomplete'].includes(String(value['type'])))
          throw new DomainError('REMOTE_GENERATION_ERROR');
      };
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          buffer += decoder.decode(part.value, { stream: true });
          if (buffer.length > 1000000) throw new DomainError('STREAM_FRAME_LIMIT');
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            await frame(buffer.slice(0, end).replace(/\r$/, ''));
            buffer = buffer.slice(end + 1);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) await frame(buffer);
        if (!done) throw new DomainError('STREAM_INTERRUPTED');
      } finally {
        await reader.cancel();
      }
      return { output: { text: answer, model }, reply: answer };
    },
    async reconcile(_op, c) {
      const value = (await (await c.request(remote(c))).json()) as Record<string, unknown>;
      if (value['status'] !== 'completed') return null;
      const reply = output(value);
      return { output: { text: reply, remote_id: value['id'] }, reply };
    },
    async cancel(_op, c) {
      const value = (await (
        await c.request(remote(c) + '/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).json()) as Record<string, unknown>;
      return value['status'] === 'cancelled';
    },
  };
}
