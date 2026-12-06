import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { computeToolDefinitionDigest } from './digest.js';
import type {
  McpDiscoveredTool,
  McpStdioCallRequest,
  McpStdioListRequest,
  McpToolAnnotations,
  McpToolCallResult,
} from './types.js';

const FORBIDDEN_HOST_ENV_PREFIXES = [
  'MASTER_KEY',
  'DB_PATH',
  'OWNGATE_',
  'BROWSER_RPC_',
  'HTTP_RUNTIME_',
  'MCP_RUNTIME_',
  'SESSION_',
];

const SAFE_INHERITED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const MAX_ACTIVE_SESSIONS = 32;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 60_000;

function hasExecutable(binPath: string): boolean {
  try {
    accessSync(binPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectSandboxCapabilities(): { bwrap: boolean; prlimit: boolean } {
  return {
    bwrap: hasExecutable('/usr/bin/bwrap') || hasExecutable('/bin/bwrap'),
    prlimit: hasExecutable('/usr/bin/prlimit') || hasExecutable('/bin/prlimit'),
  };
}

function validateCommand(command: string, args: readonly string[]): void {
  if (!command || typeof command !== 'string' || command.length > 512 || /[\0\r\n]/.test(command)) {
    throw new Error('Invalid stdio MCP command');
  }
  if (args.length > 64) {
    throw new Error('Too many stdio MCP arguments');
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0')) {
      throw new Error('Invalid stdio MCP argument');
    }
  }
}

/** Build a strictly minimal environment for the isolated stdio MCP child: zero server secrets or DB paths. */
export function buildIsolatedStdioEnv(
  ephemeralHome: string,
  injectedEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env['PATH'] || SAFE_INHERITED_PATH,
    HOME: ephemeralHome,
    TMPDIR: ephemeralHome,
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
  };
  if (injectedEnv) {
    for (const [k, v] of Object.entries(injectedEnv)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || typeof v !== 'string') continue;
      if (FORBIDDEN_HOST_ENV_PREFIXES.some((prefix) => k.toUpperCase().startsWith(prefix))) continue;
      env[k] = v;
    }
  }
  return env;
}

function wrapWithSandbox(
  command: string,
  args: string[],
  ephemeralDir: string,
  sandboxMode: 'auto' | 'bwrap' | 'none',
  caps: { bwrap: boolean; prlimit: boolean },
): { command: string; args: string[] } {
  if (sandboxMode === 'none') {
    return { command, args };
  }
  if (sandboxMode === 'bwrap' && !caps.bwrap) {
    throw new Error('Requested bwrap sandbox is unavailable on this host');
  }
  if (sandboxMode === 'bwrap' && caps.bwrap) {
    // Bind only read-only system dirs and ephemeral tmp dir; hide SQLite DBs and host secrets.
    const bwrapArgs: string[] = [
      '--die-with-parent',
      '--new-session',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/bin', '/bin',
      '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind-try', '/etc', '/etc',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--bind', ephemeralDir, ephemeralDir,
      '--chdir', ephemeralDir,
      '--',
      command,
      ...args,
    ];
    return { command: hasExecutable('/usr/bin/bwrap') ? '/usr/bin/bwrap' : '/bin/bwrap', args: bwrapArgs };
  }
  // Apply resource limits via prlimit when available (limits file descriptors & virtual memory cleanly).
  if (caps.prlimit && process.platform === 'linux') {
    const prlimitBin = hasExecutable('/usr/bin/prlimit') ? '/usr/bin/prlimit' : '/bin/prlimit';
    return {
      command: prlimitBin,
      args: ['--nofile=256', '--', command, ...args],
    };
  }
  return { command, args };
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

interface ActiveStdioSession {
  connectionId: string;
  fingerprint: string;
  client: Client;
  transport: StdioClientTransport;
  ephemeralDir: string;
  lastUsedAt: number;
  inFlight: Promise<unknown>;
}

/**
 * Per-connection isolated Stdio MCP worker pool.
 * Runs exclusively inside the dedicated @owngate/runtime-mcp worker process/container.
 */
export class StdioMcpSandboxPool {
  private readonly sessions = new Map<string, ActiveStdioSession>();
  private readonly caps = detectSandboxCapabilities();
  private closed = false;

  get activeCount(): number {
    return this.sessions.size;
  }

  get capabilities(): { bwrap: boolean; prlimit: boolean } {
    return this.caps;
  }

  private configFingerprint(req: McpStdioListRequest): string {
    return JSON.stringify({
      command: req.command,
      args: req.args ?? [],
      env: req.env ? Object.entries(req.env).sort(([a], [b]) => a.localeCompare(b)) : [],
      cwd: req.cwd ?? '',
      sandbox: req.sandbox ?? 'auto',
    });
  }

  private async ensureSession(req: McpStdioListRequest, timeoutMs: number): Promise<ActiveStdioSession> {
    if (this.closed) throw new Error('Stdio MCP runtime is shutting down');
    const args = req.args ?? [];
    validateCommand(req.command, args);
    const fingerprint = this.configFingerprint(req);
    const existing = this.sessions.get(req.connection_id);
    if (existing) {
      if (existing.fingerprint === fingerprint) {
        existing.lastUsedAt = Date.now();
        return existing;
      }
      await this.closeSession(req.connection_id);
    }

    if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      // Evict oldest idle session
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (oldest) await this.closeSession(oldest.connectionId);
    }

    const ephemeralDir = await mkdtemp(join(tmpdir(), 'owngate-mcp-stdio-'));
    const env = buildIsolatedStdioEnv(ephemeralDir, req.env);
    const wrapped = wrapWithSandbox(req.command, args, ephemeralDir, req.sandbox ?? 'auto', this.caps);
    const transport = new StdioClientTransport({
      command: wrapped.command,
      args: wrapped.args,
      env,
      cwd: req.cwd && (req.sandbox ?? 'auto') !== 'bwrap' ? req.cwd : ephemeralDir,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'owngate-runtime-mcp-stdio', version: '0.1.5' });

    const session: ActiveStdioSession = {
      connectionId: req.connection_id,
      fingerprint,
      client,
      transport,
      ephemeralDir,
      lastUsedAt: Date.now(),
      inFlight: Promise.resolve(),
    };
    transport.onclose = () => {
      if (this.sessions.get(req.connection_id) === session) {
        this.sessions.delete(req.connection_id);
        void rm(ephemeralDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };

    try {
      await client.connect(transport, { signal: AbortSignal.timeout(timeoutMs) });
      this.sessions.set(req.connection_id, session);
      return session;
    } catch (error) {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await rm(ephemeralDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private enqueue<T>(session: ActiveStdioSession, fn: () => Promise<T>): Promise<T> {
    const run = session.inFlight.then(fn, fn);
    session.inFlight = run.then(() => undefined, () => undefined);
    return run;
  }

  async listTools(req: McpStdioListRequest): Promise<McpDiscoveredTool[]> {
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, req.timeout_ms ?? DEFAULT_TIMEOUT_MS));
    const session = await this.ensureSession(req, timeoutMs);
    return this.enqueue(session, async () => {
      session.lastUsedAt = Date.now();
      const tools: McpDiscoveredTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const res = await session.client.listTools(cursor ? { cursor } : undefined, { signal: AbortSignal.timeout(timeoutMs) });
        for (const tool of res.tools) {
          tools.push(normalizeDiscoveredTool(tool as unknown as Parameters<typeof normalizeDiscoveredTool>[0]));
        }
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
      return tools;
    });
  }

  async callTool(req: McpStdioCallRequest): Promise<McpToolCallResult> {
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, req.timeout_ms ?? DEFAULT_TIMEOUT_MS));
    const session = await this.ensureSession(req, timeoutMs);
    return this.enqueue(session, async () => {
      session.lastUsedAt = Date.now();
      const res = await session.client.callTool(
        { name: req.tool_name, arguments: req.arguments },
        undefined,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      const structured = (res as { structuredContent?: Record<string, unknown> }).structuredContent;
      return {
        isError: Boolean((res as { isError?: boolean }).isError),
        content: (res as { content?: unknown }).content ?? null,
        ...(structured !== undefined ? { structuredContent: structured } : {}),
      };
    });
  }

  async closeSession(connectionId: string): Promise<void> {
    const session = this.sessions.get(connectionId);
    if (!session) return;
    this.sessions.delete(connectionId);
    await session.client.close().catch(() => undefined);
    await session.transport.close().catch(() => undefined);
    await rm(session.ephemeralDir, { recursive: true, force: true }).catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }
}
