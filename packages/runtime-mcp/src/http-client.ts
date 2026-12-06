import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { checkedAddress, fakeIpEnabled, fakeIpHostnameEligible } from '@owngate/network-policy';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { computeToolDefinitionDigest } from './digest.js';
import type { McpDiscoveredTool, McpHttpConnectionConfig, McpToolAnnotations, McpToolCallResult } from './types.js';

export type AddressResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface HttpMcpClientOptions {
  privateOrigins?: ReadonlySet<string> | undefined;
  resolveAddress?: AddressResolver | undefined;
  allowFakeIp?: boolean | undefined;
}

/** Validate remote MCP HTTP endpoint URL (http/https, credential-free). */
export function validateMcpHttpUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid MCP HTTP URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('MCP HTTP URL must be a credential-free http(s) URL');
  }
  return url;
}

/**
 * Create a DNS-pinned FetchLike guarded by @owngate/network-policy to prevent SSRF
 * and DNS rebinding attacks while honoring explicit HTTP_PRIVATE_ORIGINS allowlists.
 */
export function createPinnedMcpFetch(
  allowedOrigin: string,
  injectedHeaders: Record<string, string>,
  options: HttpMcpClientOptions = {},
): { fetch: FetchLike; close: () => Promise<void> } {
  const agents = new Set<Agent>();
  const resolveAddr = options.resolveAddress ?? ((hostname: string) => lookup(hostname, { all: true }));
  const allowFakeIp = options.allowFakeIp ?? fakeIpEnabled();

  const pinnedFetch: FetchLike = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const url = validateMcpHttpUrl(rawUrl);
    if (url.origin !== allowedOrigin) {
      throw new Error('MCP HTTP egress denied: cross-origin request blocked');
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(hostname);
    const addresses = family ? [{ address: hostname, family }] : await resolveAddr(hostname);
    const allowPrivate = options.privateOrigins?.has(url.origin) === true;
    const fakeIpOk = !family && allowFakeIp && fakeIpHostnameEligible(hostname);
    let address: { address: string; family: number };
    try {
      address = checkedAddress(addresses, { allowPrivate, allowFakeIp: fakeIpOk });
    } catch {
      throw new Error('MCP HTTP egress denied: target address blocked by network policy');
    }

    const agent = new Agent({
      connect: {
        lookup: (_host, opts, cb) => {
          if (opts.all) cb(null, [address]);
          else cb(null, address.address, address.family);
        },
      },
    });
    agents.add(agent);

    const headers = new Headers(init?.headers);
    for (const [k, v] of Object.entries(injectedHeaders)) {
      headers.set(k, v);
    }

    try {
      const response = await undiciFetch(url, {
        ...(init ?? {}),
        headers,
        redirect: 'error',
        dispatcher: agent,
      } as unknown as Parameters<typeof undiciFetch>[1]);
      return response as unknown as Response;
    } catch (error) {
      agents.delete(agent);
      await agent.destroy().catch(() => undefined);
      throw error;
    }
  };

  return {
    fetch: pinnedFetch,
    close: async () => {
      const list = [...agents];
      agents.clear();
      await Promise.all(list.map((a) => a.destroy().catch(() => undefined)));
    },
  };
}

function normalizeDiscoveredTool(raw: {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
  annotations?: Record<string, unknown> | undefined;
}): McpDiscoveredTool {
  const inputSchema = raw.inputSchema && typeof raw.inputSchema === 'object' && !Array.isArray(raw.inputSchema)
    ? raw.inputSchema
    : { type: 'object', properties: {} };
  const annotations = raw.annotations as McpToolAnnotations | undefined;
  return {
    name: raw.name,
    ...(raw.title !== undefined ? { title: raw.title } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    inputSchema,
    ...(annotations !== undefined ? { annotations } : {}),
    definition_digest: computeToolDefinitionDigest({
      name: raw.name,
      title: raw.title,
      description: raw.description,
      inputSchema,
      annotations: raw.annotations,
    }),
  };
}

async function withHttpMcpClient<T>(
  config: McpHttpConnectionConfig,
  options: HttpMcpClientOptions,
  signal: AbortSignal | undefined,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const url = validateMcpHttpUrl(config.url);
  const timeoutMs = Math.min(60_000, Math.max(1000, config.timeout_ms ?? 20_000));
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  const pinned = createPinnedMcpFetch(url.origin, config.headers ?? {}, options);
  const client = new Client({ name: 'owngate-runtime-mcp', version: '0.1.5' });
  const transport = config.transport === 'sse'
    ? new SSEClientTransport(url, { fetch: pinned.fetch })
    : new StreamableHTTPClientTransport(url, { fetch: pinned.fetch });

  try {
    combinedSignal.throwIfAborted();
    await client.connect(transport, { signal: combinedSignal });
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
    await pinned.close();
  }
}

/** Discover upstream tools via Streamable HTTP / SSE MCP with DNS-pinned SSRF protection. */
export async function listHttpMcpTools(
  config: McpHttpConnectionConfig,
  options: HttpMcpClientOptions = {},
  signal?: AbortSignal,
): Promise<McpDiscoveredTool[]> {
  return withHttpMcpClient(config, options, signal, async (client) => {
    const tools: McpDiscoveredTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await client.listTools(cursor ? { cursor } : undefined);
      for (const tool of res.tools) {
        tools.push(normalizeDiscoveredTool(tool as unknown as Parameters<typeof normalizeDiscoveredTool>[0]));
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return tools;
  });
}

/** Invoke a single tool on a remote Streamable HTTP / SSE MCP server. */
export async function callHttpMcpTool(
  config: McpHttpConnectionConfig,
  toolName: string,
  args: Record<string, unknown>,
  options: HttpMcpClientOptions = {},
  signal?: AbortSignal,
): Promise<McpToolCallResult> {
  return withHttpMcpClient(config, options, signal, async (client) => {
    const res = await client.callTool({ name: toolName, arguments: args });
    const structured = (res as { structuredContent?: Record<string, unknown> }).structuredContent;
    return {
      isError: Boolean((res as { isError?: boolean }).isError),
      content: (res as { content?: unknown }).content ?? null,
      ...(structured !== undefined ? { structuredContent: structured } : {}),
    };
  });
}
