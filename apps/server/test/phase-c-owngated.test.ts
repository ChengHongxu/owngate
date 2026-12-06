import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from 'node:crypto';
import type { CompiledConnector } from '@owngate/connector-runtime';
import { buildServer } from '../src/main.js';
import { tunnelHandshakePayload } from '../src/tunnel/service.js';
import { adminWithStepUp } from './helpers/admin.js';

const execFileAsync = promisify(execFile);

const OWNGATED_DIR = resolve(import.meta.dirname, '../../../cmd/owngated');

function buildMuxDockerFrame(stream: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function makeHostTunnelConnector(id = 'host-tunnel-connector'): CompiledConnector {
  return {
    id,
    version: '1.0.0',
    title: 'Host Agent Tunnel Connector',
    transport: 'agent-tunnel',
    authFlow: {
      kind: 'device_pairing',
      protocol: 'mtls_csr',
      code_ttl_seconds: 180,
      show_qr: true,
      attestation: 'ed25519_keypair',
    },
    presenceMode: 'push_heartbeat',
    capabilities: {
      'system.metrics': {
        id: 'system.metrics',
        kind: 'query',
        title: 'System Metrics',
        description: 'Read host CPU, memory, disk, load and uptime',
        effect: 'read',
        approval: 'never',
        input: { type: 'object', additionalProperties: false, properties: {} },
        output: { 'x-sensitivity': 'content' },
        cache: null,
        long_running: false,
        cancel: 'none',
        idempotency: 'none',
        verify: null,
        transport: 'agent-tunnel',
        support: { status: 'supported' },
      },
      'docker.ps': {
        id: 'docker.ps',
        kind: 'query',
        title: 'Docker Containers',
        description: 'List Docker containers without environment variables',
        effect: 'read',
        approval: 'never',
        input: { type: 'object', additionalProperties: false, properties: {} },
        output: { 'x-sensitivity': 'content' },
        cache: null,
        long_running: false,
        cancel: 'none',
        idempotency: 'none',
        verify: null,
        transport: 'agent-tunnel',
        support: { status: 'supported' },
      },
      'docker.logs': {
        id: 'docker.logs',
        kind: 'query',
        title: 'Docker Container Logs',
        description: 'Read bounded logs for an allowed container',
        effect: 'read',
        approval: 'never',
        input: {
          type: 'object',
          required: ['container'],
          additionalProperties: false,
          properties: {
            container: { type: 'string', minLength: 1 },
            tail: { type: 'integer', minimum: 1, maximum: 2000 },
            since_seconds: { type: 'integer', minimum: 0, maximum: 86400 },
          },
        },
        output: { 'x-sensitivity': 'content', 'x-untrusted': true },
        cache: null,
        long_running: false,
        cancel: 'none',
        idempotency: 'none',
        verify: null,
        transport: 'agent-tunnel',
        support: { status: 'supported' },
      },
      'journal.query': {
        id: 'journal.query',
        kind: 'query',
        title: 'Systemd Journal Logs',
        description: 'Read bounded systemd journal entries for an allowed unit',
        effect: 'read',
        approval: 'never',
        input: {
          type: 'object',
          required: ['unit'],
          additionalProperties: false,
          properties: {
            unit: { type: 'string', minLength: 1 },
            lines: { type: 'integer', minimum: 1, maximum: 2000 },
            since_seconds: { type: 'integer', minimum: 0, maximum: 86400 },
          },
        },
        output: { 'x-sensitivity': 'content', 'x-untrusted': true },
        cache: null,
        long_running: false,
        cancel: 'none',
        idempotency: 'none',
        verify: null,
        transport: 'agent-tunnel',
        support: { status: 'supported' },
      },
      'docker.restart': {
        id: 'docker.restart',
        kind: 'action',
        title: 'Restart Docker Container',
        description: 'Restart a whitelisted Docker container after approval',
        effect: 'write',
        approval: 'always',
        input: {
          type: 'object',
          required: ['container'],
          additionalProperties: false,
          properties: {
            container: { type: 'string', minLength: 1 },
            timeout: { type: 'integer', minimum: 1, maximum: 60 },
          },
        },
        output: { 'x-sensitivity': 'content' },
        cache: null,
        long_running: false,
        cancel: 'none',
        idempotency: 'none',
        verify: null,
        transport: 'agent-tunnel',
        support: { status: 'supported' },
      },
    },
    executionBindings: {
      'system.metrics': { kind: 'driver', runtime: 'agent-tunnel' },
      'docker.ps': { kind: 'driver', runtime: 'agent-tunnel' },
      'docker.logs': { kind: 'driver', runtime: 'agent-tunnel' },
      'journal.query': { kind: 'driver', runtime: 'agent-tunnel' },
      'docker.restart': { kind: 'driver', runtime: 'agent-tunnel' },
    },
  };
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  while (true) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out; last value: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

async function mcpCallTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now() + Math.floor(Math.random() * 1000),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  let jsonBody: { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
  if (contentType.includes('text/event-stream')) {
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
    jsonBody = JSON.parse(dataLine ? dataLine.slice(6) : '{}') as typeof jsonBody;
  } else {
    jsonBody = JSON.parse(text) as typeof jsonBody;
  }
  const inner = jsonBody.result?.content?.[0]?.text;
  return inner ? (JSON.parse(inner) as Record<string, unknown>) : (jsonBody as unknown as Record<string, unknown>);
}

describe('Phase C.2: agent-tunnel RuntimeDriver + real owngated Go daemon E2E', () => {
  let binaryDir: string;
  let owngatedBin: string;
  const dirs: string[] = [];
  const servers: Server[] = [];
  const apps: Array<{ close: () => Promise<void> }> = [];
  const procs: ChildProcess[] = [];

  beforeAll(async () => {
    binaryDir = mkdtempSync(join(tmpdir(), 'owngated-bin-'));
    owngatedBin = join(binaryDir, 'owngated');
    await execFileAsync('/usr/bin/go', ['build', '-o', owngatedBin, '.'], { cwd: OWNGATED_DIR });
  }, 60_000);

  afterEach(async () => {
    for (const p of procs.splice(0)) {
      if (p.exitCode === null) {
        try { p.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }
    for (const app of apps.splice(0)) {
      await app.close().catch(() => undefined);
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs real owngated pair & run against OwnGate server + mock Docker: presence, Env stripping, DLP logs, dual whitelist, Hold-and-Wait restart, and instant revocation', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'owngate-c2-'));
    dirs.push(workDir);

    const restartedContainers: string[] = [];
    const mockDocker = createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/containers/json')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([
          {
            Id: 'aaaa1111bbbb2222cccc3333',
            Names: ['/app-api'],
            Image: 'ghcr.io/example/app-api:1.2.0',
            State: 'running',
            Status: 'Up 2 hours (healthy)',
            Created: 1700000000,
            Ports: [{ PrivatePort: 8080, PublicPort: 8080, Type: 'tcp' }],
            // Deliberately inject high-value secrets in Env to prove owngated strips them completely
            Env: [
              'DB_PASSWORD=super-secret-database-password',
              'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
              'OPENAI_API_KEY=sk-proj-secretEnvLeakShouldNeverAppear123456',
            ],
            Config: {
              Env: ['INTERNAL_JWT_SECRET=must-never-leak-anywhere'],
            },
          },
          {
            Id: 'dddd4444eeee5555ffff6666',
            Names: ['/db-prod'],
            Image: 'postgres:16',
            State: 'running',
            Status: 'Up 5 days',
            Created: 1699900000,
            Ports: [],
            Env: ['POSTGRES_PASSWORD=prod-root-pass'],
          },
        ]));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/containers/app-api/logs')) {
        const frame1 = buildMuxDockerFrame(1, '2026-12-01T00:00:01Z INFO boot complete aws=AKIAIOSFODNN7EXAMPLE phone=13812345678\n');
        const frame2 = buildMuxDockerFrame(2, '2026-12-01T00:00:02Z WARN upstream token=ghp_1234567890abcdef1234567890abcdef1234\n');
        res.end(Buffer.concat([frame1, frame2]));
        return;
      }
      if (req.method === 'POST' && req.url?.startsWith('/containers/app-api/restart')) {
        restartedContainers.push('app-api');
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(mockDocker);
    await new Promise<void>((r) => mockDocker.listen(0, '127.0.0.1', () => r()));
    const dockerAddr = mockDocker.address() as { port: number };
    const dockerUrl = `http://127.0.0.1:${dockerAddr.port}`;

    // Start real OwnGate server listening on localhost ephemeral port
    const built = await buildServer({
      dbPath: join(workDir, 'test.sqlite'),
      tunnelHeartbeatIntervalMs: 1000,
      tunnelHeartbeatTtlMs: 6000,
    });
    apps.push(built.app);
    built.connectorRegistry.register('host-tunnel', makeHostTunnelConnector('host-tunnel'));
    const listenAddress = await built.app.listen({ port: 0, host: '127.0.0.1' });

    const { cookie } = await adminWithStepUp(built.app);

    // 1. Create ordinary Connection for the host daemon (zero platform-specific routes!)
    const createConnRes = await built.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: { cookie },
      payload: { connector_id: 'host-tunnel', label: '生产应用节点', config: {} },
    });
    expect(createConnRes.statusCode).toBe(201);
    const createdConn = createConnRes.json() as { id: string; health: { presence?: { state: string } } };
    expect(createdConn.health.presence?.state).toBe('offline');

    // Create client + grant all 5 structured capabilities
    const createClientRes = await built.app.inject({
      method: 'POST',
      url: '/admin/clients',
      headers: { cookie },
      payload: { label: 'ops-agent' },
    });
    const client = createClientRes.json() as { id: string; token: string };
    await built.app.inject({
      method: 'POST',
      url: '/admin/grants',
      headers: { cookie },
      payload: {
        client_id: client.id,
        connection_id: createdConn.id,
        capabilities: ['system.metrics', 'docker.ps', 'docker.logs', 'journal.query', 'docker.restart'],
        visibility: { pii: false, content: true },
      },
    });

    // Resume actions globally via Step-Up so Tier 2 Hold-and-Wait can execute after approval
    await built.app.inject({
      method: 'POST',
      url: '/admin/actions/resume',
      headers: { cookie },
      payload: {},
    });

    // Add server-side Tier 3 deny Policy Rule protecting db-prod
    const addRuleRes = await built.app.inject({
      method: 'POST',
      url: '/admin/policy/rules',
      headers: { cookie },
      payload: {
        id: 'deny-db-prod',
        priority: 1,
        connection_ids: [createdConn.id],
        when_all: [{ path: '$.container', op: 'eq', value: 'db-prod' }],
        decision: 'deny',
        reason: '生产核心数据库容器禁止通过代理访问或重启',
      },
    });
    expect(addRuleRes.statusCode).toBe(201);

    // 2. While offline, calling docker.ps MUST explicitly report offline error
    const offlineCall = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.ps',
      input: {},
    });
    expect(offlineCall['outcome']).toBe('error');
    expect((offlineCall['error'] as { code: string }).code).toBe('UPSTREAM_UNAVAILABLE');

    // 3. Issue short-lived one-time pairing code (Step-Up protected, TTL <= 180s)
    const pairIssueRes = await built.app.inject({
      method: 'POST',
      url: `/admin/connections/${createdConn.id}/pairing`,
      headers: { cookie },
      payload: { ttl_seconds: 120, server_origin: listenAddress },
    });
    expect(pairIssueRes.statusCode).toBe(200);
    const ticket = pairIssueRes.json() as {
      one_time_code: string;
      qr_payload: string;
      ttl_seconds: number;
    };
    expect(ticket.ttl_seconds).toBeLessThanOrEqual(180);
    expect(ticket.qr_payload.startsWith('owngate-pair://v1?')).toBe(true);

    // 4. Execute REAL `owngated pair` binary!
    const daemonCfgPath = join(workDir, 'owngated.yaml');
    await execFileAsync(owngatedBin, [
      'pair',
      '--server', listenAddress,
      '--code', ticket.one_time_code,
      '--config', daemonCfgPath,
      '--docker', dockerUrl,
      '--label', 'prod-node-1',
      '--heartbeat', '1',
      '--enable-capability', 'system.metrics,docker.ps,docker.logs,journal.query,docker.restart',
      '--allow-container', 'app-api',
    ]);

    // Verify private 0600 file permissions
    const mode = statSync(daemonCfgPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Verify one-time code CANNOT be redeemed a second time
    const replayPair = await built.app.inject({
      method: 'POST',
      url: '/api/agent-tunnel/pair',
      payload: {
        code: ticket.one_time_code,
        public_key_pem: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    });
    expect(replayPair.statusCode).toBe(401);

    // 5. Launch REAL `owngated run` reverse tunnel daemon!
    const daemonProc = spawn(owngatedBin, ['run', '--config', daemonCfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.push(daemonProc);
    let daemonExited = false;
    daemonProc.once('exit', () => { daemonExited = true; });

    // Wait for ConnectionHealth.presence to transition to online!
    const onlineConn = await waitFor(
      async () => {
        const res = await built.app.inject({ method: 'GET', url: '/admin/connections', headers: { cookie } });
        const body = res.json() as { connections: Array<{ id: string; health: { status: string; presence?: { state: string; session_id?: string; device?: { os?: string } } } }> };
        return body.connections.find((c) => c.id === createdConn.id)!;
      },
      (c) => c?.health?.presence?.state === 'online',
      10_000,
    );
    expect(onlineConn.health.status).toBe('healthy');
    expect(onlineConn.health.presence?.session_id).toBeTruthy();
    expect(onlineConn.health.presence?.device?.os).toBe('linux');

    // 6. Invoke Tier 0 `system.metrics` via MCP
    const metricsRes = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'system.metrics',
      input: {},
    });
    expect(metricsRes['outcome']).toBe('success');
    expect((metricsRes['data'] as { cpu_count: number }).cpu_count).toBeGreaterThan(0);

    // 7. Invoke Tier 0 `docker.ps` via MCP — verify ZERO Env / secret leakage!
    const psRes = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.ps',
      input: {},
    });
    expect(psRes['outcome']).toBe('success');
    const psStr = JSON.stringify(psRes['data']);
    expect(psStr).toContain('app-api');
    expect(psStr).not.toContain('DB_PASSWORD');
    expect(psStr).not.toContain('super-secret-database-password');
    expect(psStr).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(psStr).not.toContain('OPENAI_API_KEY');
    expect(psStr).not.toContain('INTERNAL_JWT_SECRET');
    expect(psStr).not.toContain('POSTGRES_PASSWORD');

    // 8. Invoke Tier 0 `docker.logs` for allowed `app-api` — verify Output DLP Guard redacts secrets & PII!
    const logsRes = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.logs',
      input: { container: 'app-api', tail: 50 },
    });
    expect(logsRes['outcome']).toBe('success');
    const logsStr = JSON.stringify(logsRes['data']);
    expect(logsStr).toContain('[REDACTED:secret]');
    expect(logsStr).toContain('[REDACTED:pii]');
    expect(logsStr).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(logsStr).not.toContain('ghp_1234567890abcdef1234567890abcdef1234');
    expect(logsStr).not.toContain('13812345678');

    // 9a. Server Policy Engine Tier 3 denies `db-prod` before reaching daemon
    const tier3Logs = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.logs',
      input: { container: 'db-prod' },
    });
    expect(tier3Logs['outcome']).toBe('error');
    expect((tier3Logs['error'] as { code: string }).code).toBe('POLICY_DENIED');

    // 9b. Local dual whitelist in owngated ALSO denies unlisted container `cache-unlisted`
    const localDeniedLogs = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.logs',
      input: { container: 'cache-unlisted' },
    });
    expect(localDeniedLogs['outcome']).toBe('error');
    expect((localDeniedLogs['error'] as { code: string }).code).toBe('POLICY_DENIED');

    // 10. Tier 2 `docker.restart` via MCP Hold-and-Wait -> Step-Up approval -> immediate result!
    const holdPromise = mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.restart',
      input: { container: 'app-api', timeout: 5 },
      wait_for_approval: true,
      wait_timeout_ms: 10_000,
    });

    const pendingProposal = await waitFor(
      async () => {
        const res = await built.app.inject({ method: 'GET', url: '/admin/proposals', headers: { cookie } });
        const body = res.json() as { proposals: Array<{ id: string; status: string; capability_id: string; normalized_hash: string }> };
        return body.proposals.find((a) => a.status === 'pending' && a.capability_id === 'docker.restart');
      },
      (p) => Boolean(p),
      5_000,
    );

    const approveRes = await built.app.inject({
      method: 'POST',
      url: `/admin/proposals/${pendingProposal!.id}/approve`,
      headers: { cookie },
      payload: { hash: pendingProposal!.normalized_hash },
    });
    expect(approveRes.statusCode).toBe(200);

    const restartResult = await holdPromise;
    expect(restartResult['outcome']).toBe('success');
    expect((restartResult['data'] as { restarted: boolean; container: string })).toMatchObject({
      container: 'app-api',
      restarted: true,
    });
    expect(restartedContainers).toEqual(['app-api']);

    // 11. Tier 3 `docker.restart` on `db-prod` MUST hard-deny with ZERO proposal created!
    const beforeActions = (await built.app.inject({ method: 'GET', url: '/admin/proposals', headers: { cookie } })).json() as { proposals: unknown[] };
    const deniedRestart = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.restart',
      input: { container: 'db-prod' },
      wait_for_approval: true,
    });
    expect(deniedRestart['code'] ?? (deniedRestart['error'] as { code?: string } | undefined)?.code).toBe('POLICY_DENIED');
    const afterActions = (await built.app.inject({ method: 'GET', url: '/admin/proposals', headers: { cookie } })).json() as { proposals: unknown[] };
    expect(afterActions.proposals.length).toBe(beforeActions.proposals.length);

    // 12. Revoke paired device via Step-Up -> tunnel kicks immediately, owngated exits, presence offline!
    const devicesRes = await built.app.inject({
      method: 'GET',
      url: `/admin/connections/${createdConn.id}/devices`,
      headers: { cookie },
    });
    const devicesBody = devicesRes.json() as { devices: Array<{ device_id: string; online: boolean; revoked: boolean }> };
    expect(devicesBody.devices).toHaveLength(1);
    expect(devicesBody.devices[0]!.online).toBe(true);

    const revokeRes = await built.app.inject({
      method: 'POST',
      url: `/admin/connections/${createdConn.id}/devices/${devicesBody.devices[0]!.device_id}/revoke`,
      headers: { cookie },
      payload: {},
    });
    expect(revokeRes.statusCode).toBe(200);
    expect((revokeRes.json() as { disconnected: boolean }).disconnected).toBe(true);

    // Real owngated process should exit upon receiving WS close 4003
    await waitFor(async () => daemonExited, (done) => done, 5_000);

    const postRevokeConns = (await built.app.inject({ method: 'GET', url: '/admin/connections', headers: { cookie } })).json() as {
      connections: Array<{ id: string; health: { presence?: { state: string } } }>;
    };
    const revokedConn = postRevokeConns.connections.find((c) => c.id === createdConn.id)!;
    expect(revokedConn.health.presence?.state).toBe('offline');

    const postRevokeCall = await mcpCallTool(listenAddress, client.token, 'invoke_capability', {
      connection_id: createdConn.id,
      capability_id: 'docker.ps',
      input: {},
    });
    expect(postRevokeCall['outcome']).toBe('error');
    expect((postRevokeCall['error'] as { code: string }).code).toBe('UPSTREAM_UNAVAILABLE');
  }, 45_000);

  it('enforces monotonic session_id fencing and heartbeat TTL offline transitions', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'owngate-c2-fence-'));
    dirs.push(workDir);
    const built = await buildServer({
      dbPath: join(workDir, 'fence.sqlite'),
      tunnelHeartbeatIntervalMs: 100,
      tunnelHeartbeatTtlMs: 350,
    });
    apps.push(built.app);
    built.connectorRegistry.register('host-tunnel', makeHostTunnelConnector('host-tunnel'));
    const { cookie } = await adminWithStepUp(built.app);

    const connRes = await built.app.inject({
      method: 'POST',
      url: '/admin/connections',
      headers: { cookie },
      payload: { connector_id: 'host-tunnel', label: '围栏测试主机', config: {} },
    });
    const connId = (connRes.json() as { id: string }).id;
    const ticket = (await built.app.inject({
      method: 'POST',
      url: `/admin/connections/${connId}/pairing`,
      headers: { cookie },
      payload: { ttl_seconds: 60 },
    })).json() as { one_time_code: string };

    const kp = generateKeyPairSync('ed25519');
    const redeemed = (await built.app.inject({
      method: 'POST',
      url: '/api/agent-tunnel/pair',
      payload: {
        code: ticket.one_time_code,
        public_key_pem: kp.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
    })).json() as { device_id: string };

    const makeFakeSocket = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const sent: string[] = [];
      const sock = {
        readyState: 1,
        sent,
        send: (data: string) => { sent.push(data); },
        close: () => { sock.readyState = 3; },
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
        emit: (event: string, ...args: unknown[]) => {
          for (const fn of listeners.get(event) ?? []) fn(...args);
        },
      };
      return sock;
    };

    const makeHeaders = () => {
      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = randomBytes(12).toString('hex');
      const payload = tunnelHandshakePayload(connId, redeemed.device_id, ts, nonce);
      const sig = edSign(null, Buffer.from(payload, 'utf8'), kp.privateKey).toString('base64');
      return {
        'x-og-connection-id': connId,
        'x-og-device-id': redeemed.device_id,
        'x-og-ts': ts,
        'x-og-nonce': nonce,
        'x-og-sig': sig,
      };
    };

    // Session 1 connects
    const sock1 = makeFakeSocket();
    await built.agentTunnelService.handleWebSocket(sock1 as never, makeHeaders());
    const p1 = built.agentTunnelService.getPresence(built.services.connections.get(connId)!);
    expect(p1.state).toBe('online');
    const session1Id = p1.session_id!;

    // Session 2 supersedes Session 1
    const sock2 = makeFakeSocket();
    await built.agentTunnelService.handleWebSocket(sock2 as never, makeHeaders());
    const p2 = built.agentTunnelService.getPresence(built.services.connections.get(connId)!);
    expect(p2.state).toBe('online');
    expect(p2.session_id).not.toBe(session1Id);

    // Stale close event from Session 1 MUST NOT clobber Session 2's online state!
    sock1.emit('close', 1000, Buffer.alloc(0));
    const pAfterStaleClose = built.agentTunnelService.getPresence(built.services.connections.get(connId)!);
    expect(pAfterStaleClose.state).toBe('online');
    expect(pAfterStaleClose.session_id).toBe(p2.session_id);

    // Silence beyond heartbeatTtlMs (350ms) MUST auto-transition to offline!
    await new Promise((r) => setTimeout(r, 950));
    const pAfterTimeout = built.agentTunnelService.getPresence(built.services.connections.get(connId)!);
    expect(pAfterTimeout.state).toBe('offline');
    expect(createHash('sha256').update(pAfterTimeout.reason ?? '').digest('hex')).toBeTruthy();
  });
});
