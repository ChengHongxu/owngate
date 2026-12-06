import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { signMcpRuntime } from './auth.js';
import type {
  McpDiscoveredTool,
  McpRuntimeStatus,
  McpStdioCallRequest,
  McpStdioListRequest,
  McpToolCallResult,
} from './types.js';

export interface McpStdioRuntimeClientOptions {
  /** Remote production runtime-mcp container URL (e.g. http://mcp-runtime:5100). */
  runtimeUrl?: string | undefined;
  /** Shared HMAC-SHA256 control secret (>= 32 chars). */
  secret?: string | undefined;
}

/**
 * Client for communicating with the isolated @owngate/runtime-mcp Stdio worker
 * over HMAC-SHA256 signed HTTP RPC.
 *
 * apps/server NEVER spawns third-party Stdio MCP binaries directly.
 * When `runtimeUrl` is omitted (local/test mode), this client lazily boots the
 * standalone `@owngate/runtime-mcp` worker daemon in an isolated child process
 * whose environment is completely stripped of DB paths, Vault keys, and server secrets.
 */
export class McpStdioRuntimeClient {
  private readonly remoteUrl: string | undefined;
  private secret: string;
  private localChild: ChildProcess | undefined;
  private localUrl: string | undefined;
  private starting: Promise<string> | undefined;
  private closed = false;

  constructor(options: McpStdioRuntimeClientOptions = {}) {
    if (options.runtimeUrl) {
      const parsed = new URL(options.runtimeUrl);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error('MCP_RUNTIME_URL must be a credential-free http(s) origin');
      }
      if (!options.secret || options.secret.length < 32) {
        throw new Error('Remote MCP runtime requires MCP_RUNTIME_SECRET (>= 32 chars)');
      }
      this.remoteUrl = parsed.origin;
      this.secret = options.secret;
    } else {
      this.secret = options.secret && options.secret.length >= 32
        ? options.secret
        : randomBytes(32).toString('hex');
    }
  }

  private async ensureBaseUrl(): Promise<string> {
    if (this.closed) throw new Error('MCP Stdio runtime client is closed');
    if (this.remoteUrl) return this.remoteUrl;
    if (this.localUrl) return this.localUrl;
    if (this.starting) return this.starting;

    this.starting = new Promise<string>((resolveReady, rejectReady) => {
      const siblingEntry = fileURLToPath(new URL('./main.js', import.meta.url));
      const distEntry = fileURLToPath(new URL('../dist/main.js', import.meta.url));
      const workerEntry = existsSync(siblingEntry) ? siblingEntry : distEntry;
      // Strictly minimal environment: ZERO MASTER_KEY_HEX, DB_PATH, or other server secrets!
      const cleanEnv: Record<string, string> = {
        PATH: process.env['PATH'] || '/usr/local/bin:/usr/bin:/bin',
        NODE_ENV: process.env['NODE_ENV'] || 'production',
        MCP_RUNTIME_HOST: '127.0.0.1',
        MCP_RUNTIME_PORT: '0',
        MCP_RUNTIME_SECRET: this.secret,
      };
      const child = fork(workerEntry, [], {
        env: cleanEnv,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      this.localChild = child;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectReady(new Error('Isolated runtime-mcp worker startup timed out'));
      }, 10_000);
      timer.unref();

      child.once('message', (msg: unknown) => {
        if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'ready') {
          const port = (msg as { port?: number }).port;
          if (typeof port === 'number' && port > 0) {
            clearTimeout(timer);
            this.localUrl = `http://127.0.0.1:${port}`;
            resolveReady(this.localUrl);
          }
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (this.localChild === child) {
          this.localChild = undefined;
          this.localUrl = undefined;
          this.starting = undefined;
        }
        rejectReady(new Error(`Isolated runtime-mcp worker exited prematurely (${code ?? 'signal'})`));
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        this.localChild = undefined;
        this.localUrl = undefined;
        this.starting = undefined;
        rejectReady(err);
      });
    });

    return this.starting;
  }

  private async rpc<T>(method: 'GET' | 'POST', path: string, bodyObj?: unknown, signal?: AbortSignal): Promise<T> {
    const baseUrl = await this.ensureBaseUrl();
    const url = new URL(path, baseUrl);
    const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
    const headers: Record<string, string> = {
      ...signMcpRuntime(this.secret, method, url.pathname, body),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    };
    const response = await fetch(url, {
      method,
      headers,
      ...(method === 'POST' ? { body } : {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(62_000)]) : AbortSignal.timeout(62_000),
    });
    const text = await response.text();
    if (!response.ok) {
      let msg = `runtime-mcp RPC failed (${response.status})`;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed?.error) msg = parsed.error;
      } catch { /* keep generic */ }
      throw new Error(msg);
    }
    return JSON.parse(text) as T;
  }

  async status(): Promise<McpRuntimeStatus> {
    try {
      return await this.rpc<McpRuntimeStatus>('GET', '/v1/runtime-status');
    } catch {
      return {
        ok: false,
        stdio_available: false,
        bwrap_available: false,
        prlimit_available: false,
        active_sessions: 0,
      };
    }
  }

  async listTools(req: McpStdioListRequest, signal?: AbortSignal): Promise<McpDiscoveredTool[]> {
    const res = await this.rpc<{ ok: boolean; tools: McpDiscoveredTool[] }>('POST', '/v1/stdio/list-tools', req, signal);
    return res.tools;
  }

  async callTool(req: McpStdioCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> {
    const res = await this.rpc<{ ok: boolean; result: McpToolCallResult }>('POST', '/v1/stdio/call-tool', req, signal);
    return res.result;
  }

  async closeConnection(connectionId: string): Promise<void> {
    if (!this.remoteUrl && !this.localUrl) return;
    await this.rpc('POST', '/v1/stdio/close', { connection_id: connectionId }).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.localChild;
    this.localChild = undefined;
    this.localUrl = undefined;
    this.starting = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolveExit();
      }, 3000);
      killTimer.unref();
      child.once('exit', () => { clearTimeout(killTimer); resolveExit(); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolveExit(); }
    });
  }
}
