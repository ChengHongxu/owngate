import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpRuntimeAuth } from './auth.js';
import { StdioMcpSandboxPool } from './stdio-sandbox.js';
import type { McpRuntimeStatus, McpStdioCallRequest, McpStdioCloseRequest, McpStdioListRequest } from './types.js';

const MAX_BODY_BYTES = 1024 * 1024;

class PayloadTooLargeError extends Error {}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of request) {
    const buf = Buffer.from(raw);
    total += buf.length;
    if (total > maxBytes) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface McpRuntimeServerOptions {
  secret: string;
  pool?: StdioMcpSandboxPool | undefined;
}

export function createMcpRuntimeServer(options: McpRuntimeServerOptions): {
  server: Server;
  pool: StdioMcpSandboxPool;
  close: () => Promise<void>;
} {
  const auth = new McpRuntimeAuth(options.secret);
  const pool = options.pool ?? new StdioMcpSandboxPool();

  const server = createServer(async (request, response) => {
    const pathname = request.url ?? '';
    if (request.method === 'GET' && pathname === '/health') {
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
      return;
    }

    if (request.method === 'GET' && pathname === '/v1/runtime-status') {
      if (!auth.verify(request.headers, 'GET', '/v1/runtime-status', '')) {
        response.writeHead(401);
        response.end();
        return;
      }
      const caps = pool.capabilities;
      const status: McpRuntimeStatus = {
        ok: true,
        stdio_available: true,
        bwrap_available: caps.bwrap,
        prlimit_available: caps.prlimit,
        active_sessions: pool.activeCount,
      };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(status));
      return;
    }

    if (request.method === 'POST' && ['/v1/stdio/list-tools', '/v1/stdio/call-tool', '/v1/stdio/close'].includes(pathname)) {
      let body: string;
      try {
        body = await readBody(request, MAX_BODY_BYTES);
      } catch (error) {
        response.writeHead(error instanceof PayloadTooLargeError ? 413 : 400);
        response.end();
        return;
      }
      if (!auth.verify(request.headers, 'POST', pathname, body)) {
        response.writeHead(401);
        response.end();
        return;
      }

      response.setHeader('content-type', 'application/json');
      try {
        if (pathname === '/v1/stdio/list-tools') {
          const req = JSON.parse(body) as McpStdioListRequest;
          if (!req?.connection_id || !req?.command) {
            response.writeHead(400);
            response.end(JSON.stringify({ error: 'Invalid list-tools request' }));
            return;
          }
          const tools = await pool.listTools(req);
          response.end(JSON.stringify({ ok: true, tools }));
          return;
        }
        if (pathname === '/v1/stdio/call-tool') {
          const req = JSON.parse(body) as McpStdioCallRequest;
          if (!req?.connection_id || !req?.command || !req?.tool_name) {
            response.writeHead(400);
            response.end(JSON.stringify({ error: 'Invalid call-tool request' }));
            return;
          }
          const result = await pool.callTool(req);
          response.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (pathname === '/v1/stdio/close') {
          const req = JSON.parse(body) as McpStdioCloseRequest;
          if (!req?.connection_id) {
            response.writeHead(400);
            response.end(JSON.stringify({ error: 'Invalid close request' }));
            return;
          }
          await pool.closeSession(req.connection_id);
          response.end(JSON.stringify({ ok: true }));
          return;
        }
      } catch (error) {
        if (!response.destroyed) {
          response.writeHead(502);
          response.end(JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : 'Stdio MCP execution failed',
          }));
        }
      }
      return;
    }

    response.writeHead(404);
    response.end();
  });

  server.headersTimeout = 5000;
  server.requestTimeout = 65_000;

  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolveClose) => {
    server.closeAllConnections();
    server.close(() => {
      void pool.closeAll().then(() => resolveClose());
    });
  });

  return { server, pool, close };
}

const entryArg = process.argv[1];
const isMain = entryArg !== undefined && import.meta.url === pathToFileURL(resolve(entryArg)).href;

if (isMain) {
  const secretFile = process.env['MCP_RUNTIME_SECRET_FILE'];
  const secret = process.env['MCP_RUNTIME_SECRET'] ?? (secretFile ? readFileSync(secretFile, 'utf8').trim() : '');
  if (secretFile) {
    const stat = statSync(secretFile);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('MCP runtime control secret file must be private (0600)');
    }
  }
  const host = process.env['MCP_RUNTIME_HOST'] ?? '127.0.0.1';
  const port = Number(process.env['MCP_RUNTIME_PORT'] ?? 5100);
  const runtime = createMcpRuntimeServer({ secret });
  runtime.server.listen(port, host, () => {
    const addr = runtime.server.address();
    if (addr && typeof addr !== 'string' && process.send) {
      process.send({ type: 'ready', port: addr.port });
    }
  });
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void runtime.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
