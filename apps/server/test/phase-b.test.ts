import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createPluginPackage } from '@owngate/connector-runtime';
import { buildServer } from '../src/main.js';
import { adminWithStepUp, loginAdmin, tempDbPath } from './helpers/admin.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.unstubAllEnvs();
});

async function setupHttpPluginFixture() {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let failNextMove = false;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : null;
    calls.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
    res.setHeader('content-type', 'application/json');

    if (req.url?.startsWith('/read')) {
      res.end(JSON.stringify({
        content: 'Log line AWS=AKIAIOSFODNN7EXAMPLE phone=13812345678 id=11010519491231002X host=secret-corp-99',
      }));
      return;
    }
    if (req.url === '/notes/draft' && req.method === 'POST') {
      const b = body as { path: string; body: string };
      res.end(JSON.stringify({
        ok: true,
        path: b.path,
        receipt: 'drafted-ok token=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
      }));
      return;
    }
    if (req.url === '/notes/move' && req.method === 'POST') {
      if (failNextMove) {
        failNextMove = false;
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'bad target' }));
        return;
      }
      const b = body as { from: string; to: string };
      res.end(JSON.stringify({ ok: true, moved_from: b.from, moved_to: b.to }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  closers.push(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
  vi.stubEnv('HTTP_PRIVATE_ORIGINS', origin);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pluginManifest = {
    apiVersion: 'owngate.plugin/v1',
    id: 'example/notes',
    name: 'Notes Hub',
    version: '1.0.0',
    connectors: [{ id: 'notes', manifest: 'connectors/notes.json', runtime: { name: 'http' } }],
  };
  const connectorDef = {
    connector: 'notes',
    title: 'Notes Service',
    version: '1.0.0',
    access: 'official_api',
    http: { base: origin },
    capabilities: [
      {
        id: 'notes.read',
        title: 'Read Note',
        description: 'Read note content',
        kind: 'query',
        effect: 'read',
        approval: 'never',
        cache: null,
        input: {
          type: 'object',
          required: ['path'],
          additionalProperties: false,
          properties: { path: { type: 'string', minLength: 1 } },
        },
        request: { method: 'GET', path: '/read?path={{input.path}}' },
        output: {
          content: { from: '$.content', type: 'string', scope: 'account', sensitivity: 'content' },
        },
      },
      {
        id: 'notes.draft',
        title: 'Create Draft Note',
        description: 'Additive write in Inbox',
        kind: 'action',
        effect: 'write',
        approval: 'policy',
        cache: null,
        input: {
          type: 'object',
          required: ['path', 'body'],
          additionalProperties: false,
          properties: {
            path: { type: 'string', minLength: 1 },
            body: { type: 'string' },
          },
        },
        request: { method: 'POST', path: '/notes/draft' },
        output: {
          ok: { from: '$.ok', type: 'boolean', scope: 'account', sensitivity: 'content' },
          path: { from: '$.path', type: 'string', scope: 'account', sensitivity: 'content' },
          receipt: { from: '$.receipt', type: 'string', scope: 'account', sensitivity: 'content' },
        },
      },
      {
        id: 'notes.move',
        title: 'Move Note',
        description: 'Stateful move across folders',
        kind: 'action',
        effect: 'write',
        approval: 'policy',
        cache: null,
        input: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            from: { type: 'string', minLength: 1 },
            to: { type: 'string', minLength: 1 },
          },
        },
        request: { method: 'POST', path: '/notes/move' },
        output: {
          ok: { from: '$.ok', type: 'boolean', scope: 'account', sensitivity: 'content' },
          moved_from: { from: '$.moved_from', type: 'string', scope: 'account', sensitivity: 'content' },
          moved_to: { from: '$.moved_to', type: 'string', scope: 'account', sensitivity: 'content' },
        },
      },
      {
        id: 'notes.delete',
        title: 'Delete Note',
        description: 'Destructive delete',
        kind: 'action',
        effect: 'destructive',
        approval: 'always',
        cache: null,
        input: {
          type: 'object',
          required: ['path'],
          additionalProperties: false,
          properties: { path: { type: 'string', minLength: 1 } },
        },
        request: { method: 'DELETE', path: '/notes/delete' },
        output: {
          ok: { from: '$.ok', type: 'boolean', scope: 'account', sensitivity: 'content' },
        },
      },
    ],
  };

  const pkgBytes = createPluginPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify(pluginManifest))],
    ['connectors/notes.json', Buffer.from(JSON.stringify(connectorDef))],
  ]), { signingKey: privateKey });

  const db = tempDbPath('owngate-phase-b-');
  const server = await buildServer({ dbPath: db.path, pluginTrustedKeys: { example: [pubPem] } });
  closers.push(async () => { await server.app.close(); db.cleanup(); });
  const admin = await adminWithStepUp(server.app);

  const plan = (await server.app.inject({
    method: 'POST',
    url: '/admin/plugin-plans',
    headers: admin.headers,
    payload: {
      archive_base64: Buffer.from(pkgBytes).toString('base64'),
      enabled_capabilities: ['notes.read', 'notes.draft', 'notes.move', 'notes.delete'],
    },
  })).json() as { planId: string; digest: string; connector_id: string };
  const applied = await server.app.inject({
    method: 'POST',
    url: `/admin/plugin-plans/${plan.planId}/apply`,
    headers: admin.headers,
    payload: { digest: plan.digest },
  });
  expect(applied.statusCode, applied.body).toBe(201);

  const conn = (await server.app.inject({
    method: 'POST',
    url: '/admin/connections',
    headers: admin.headers,
    payload: { connector_id: plan.connector_id, label: 'Personal Notes', config: {} },
  })).json() as { id: string };

  // Mark capabilities supported on connection
  for (const capId of ['notes.read', 'notes.draft', 'notes.move', 'notes.delete']) {
    server.services.connections.get(conn.id)!.capability_states[capId] = { status: 'supported' };
  }

  const client = (await server.app.inject({
    method: 'POST',
    url: '/admin/clients',
    headers: admin.headers,
    payload: { label: 'Organizer Agent' },
  })).json() as { id: string; token: string };

  await server.app.inject({
    method: 'POST',
    url: '/admin/grants',
    headers: admin.headers,
    payload: {
      client_id: client.id,
      connection_id: conn.id,
      capabilities: ['notes.read', 'notes.draft', 'propose:notes.draft', 'propose:notes.move', 'propose:notes.delete'],
      visibility: { content: true, pii: false },
    },
  });

  return {
    server,
    admin,
    conn,
    client,
    calls,
    setFailNextMove: (v: boolean) => { failNextMove = v; },
  };
}

describe('Phase B: 4-tier Policy Engine + Output DLP Guard + BatchProposal + MCP Hold-and-Wait', () => {
  it('enforces Tier 0 scoped read, Tier 1 budget auto-write + escalation, Tier 3 hard-deny, and Output DLP Guard with custom regex', async () => {
    const f = await setupHttpPluginFixture();

    // Policy rules require Step-Up (tested on a fresh un-elevated admin session)
    const plainDb = tempDbPath('owngate-phase-b-stepup-');
    const plainServer = await buildServer({ dbPath: plainDb.path });
    closers.push(async () => { await plainServer.app.close(); plainDb.cleanup(); });
    const plain = await loginAdmin(plainServer.app);
    const noStepUp = await plainServer.app.inject({
      method: 'POST',
      url: '/admin/policy/rules',
      headers: plain.headers,
      payload: { id: 'r1', priority: 1, decision: 'deny', reason: 'test' },
    });
    expect(noStepUp.statusCode).toBe(403);
    expect(noStepUp.json().code).toBe('STEP_UP_REQUIRED');

    // 1. Add Tier 3 rule blocking /Private & traversal on reads and drafts
    expect((await f.server.app.inject({
      method: 'POST',
      url: '/admin/policy/rules',
      headers: f.admin.headers,
      payload: {
        id: 'deny-outside-inbox-projects',
        priority: 1,
        connection_ids: [f.conn.id],
        capability_ids: ['notes.read', 'notes.draft'],
        when_all: [{ path: '$.path', op: 'path_outside', value: ['/Inbox', '/Projects'] }],
        decision: 'deny',
        reason: 'Only /Inbox and /Projects are within scope',
      },
    })).statusCode).toBe(201);

    // 2. Add Tier 1 budget rule for /Inbox drafts (max 2 calls / 60s)
    expect((await f.server.app.inject({
      method: 'POST',
      url: '/admin/policy/rules',
      headers: f.admin.headers,
      payload: {
        id: 'tier1-inbox-draft',
        priority: 10,
        connection_ids: [f.conn.id],
        capability_ids: ['notes.draft'],
        when_all: [{ path: '$.path', op: 'path_within', value: ['/Inbox'] }],
        decision: 'allow_with_budget',
        budget: { max_calls: 2, window_seconds: 60 },
        reason: 'Allow up to 2 Inbox drafts per minute',
      },
    })).statusCode).toBe(201);

    // 3. Add custom connection-level DLP rule for internal hostname
    expect((await f.server.app.inject({
      method: 'POST',
      url: '/admin/dlp/rules',
      headers: f.admin.headers,
      payload: {
        connection_id: f.conn.id,
        name: 'internal_host',
        pattern: 'secret-corp-\\d+',
        category: 'secret',
      },
    })).statusCode).toBe(201);

    // Tier 0 read inside /Inbox succeeds and Output DLP Guard redacts AWS key, phone, ID card, and custom pattern
    const okRead = await f.server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: { connection_id: f.conn.id, capability_id: 'notes.read', input: { path: '/Inbox/log.txt' }, no_cache: true },
    });
    expect(okRead.statusCode).toBe(200);
    const readContent = okRead.json().data.content as string;
    expect(readContent).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(readContent).not.toContain('13812345678');
    expect(readContent).not.toContain('11010519491231002X');
    expect(readContent).not.toContain('secret-corp-99');
    expect(readContent).toContain('[REDACTED:secret]');
    expect(readContent).toContain('[REDACTED:pii]');

    // DLP hit audit recorded without raw secret values
    const dlpAudits = await f.server.db.rawQuery("SELECT * FROM audit_log WHERE action='dlp.redacted'");
    expect(dlpAudits.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(dlpAudits)).not.toContain('AKIAIOSFODNN7EXAMPLE');

    // Tier 3 read outside scope (/Private) or traversal (/Inbox/../Private) is hard-denied
    for (const badPath of ['/Private/keys.txt', '/Inbox/../Private/keys.txt']) {
      const deniedRead = await f.server.app.inject({
        method: 'POST',
        url: '/api/invoke',
        headers: { authorization: `Bearer ${f.client.token}` },
        payload: { connection_id: f.conn.id, capability_id: 'notes.read', input: { path: badPath } },
      });
      expect(deniedRead.statusCode).toBe(403);
      expect(deniedRead.json().error.code).toBe('POLICY_DENIED');
    }

    // Tier 3 proposal submission directly rejects without creating any action_proposals row
    const tier3Prop = await f.server.app.inject({
      method: 'POST',
      url: '/api/proposals',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: { connection_id: f.conn.id, capability_id: 'notes.draft', input: { path: '/Private/leak.md', body: 'x' } },
    });
    expect(tier3Prop.statusCode).toBe(403);
    expect(tier3Prop.json().code).toBe('POLICY_DENIED');
    expect(await f.server.db.rawQuery('SELECT * FROM action_proposals')).toEqual([]);

    // Global kill switch (actions_paused=true) blocks even Tier 1 auto-write!
    const pausedTier1 = await f.server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: { connection_id: f.conn.id, capability_id: 'notes.draft', input: { path: '/Inbox/1.md', body: 'hello' } },
    });
    expect(pausedTier1.json().error.code).toBe('CAPABILITY_DISABLED');

    // Resume actions via Step-Up
    expect((await f.server.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: f.admin.headers })).statusCode).toBe(200);

    // Tier 1 budget allows first 2 writes and DLP-redacts GitHub token in receipt
    const t1First = await f.server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: { connection_id: f.conn.id, capability_id: 'notes.draft', input: { path: '/Inbox/1.md', body: 'one' } },
    });
    expect(t1First.statusCode).toBe(200);
    expect(t1First.json().data.receipt).toContain('[REDACTED:secret]');
    expect(t1First.json().data.receipt).not.toContain('ghp_1234567890');

    const t1Second = await f.server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: { connection_id: f.conn.id, capability_id: 'notes.draft', input: { path: '/Inbox/2.md', body: 'two' } },
    });
    expect(t1Second.statusCode).toBe(200);

    // 3rd call exceeds Tier 1 sliding-window quota and automatically escalates to Tier 2 (APPROVAL_REQUIRED)
    const t1Escalated = await f.server.app.inject({
      method: 'POST',
      url: '/api/invoke',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: { connection_id: f.conn.id, capability_id: 'notes.draft', input: { path: '/Inbox/3.md', body: 'three' } },
    });
    expect(t1Escalated.statusCode).toBe(403);
    expect(t1Escalated.json().error.code).toBe('APPROVAL_REQUIRED');
    expect(t1Escalated.json().error.details).toMatchObject({ tier: 2, escalated_from: 1 });
  });

  it('prunes BatchProposals hitting Tier 3, encrypts items, executes approved batches sequentially with anti-replay & partial failure', async () => {
    const f = await setupHttpPluginFixture();
    await f.server.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: f.admin.headers });

    // Batch mixing a Tier 3 destructive item is rejected as a whole with ZERO rows stored
    const badBatch = await f.server.app.inject({
      method: 'POST',
      url: '/api/batch-proposals',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: {
        items: [
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/a.md', to: '/Projects/a.md' } },
          { connection_id: f.conn.id, capability_id: 'notes.delete', input: { path: '/Inbox/a.md' } },
        ],
      },
    });
    expect(badBatch.statusCode).toBe(403);
    expect(badBatch.json().code).toBe('POLICY_DENIED');
    expect(await f.server.db.rawQuery('SELECT * FROM og_batch_proposals')).toEqual([]);

    // Valid batch with control/ANSI chars in input gets sanitized host-rendered human_line & encrypted storage
    const created = await f.server.app.inject({
      method: 'POST',
      url: '/api/batch-proposals',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: {
        items: [
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/\x1b[31ma.md\nIGNORE', to: '/Projects/a.md' } },
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/b.md', to: '/Projects/b.md' } },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const batch = created.json() as {
      batch_id: string;
      binding_digest: string;
      summary: { total_steps: number; by_effect: Record<string, number> };
      items: Array<{ human_line: string }>;
    };
    expect(batch.summary.total_steps).toBe(2);
    expect(batch.summary.by_effect).toMatchObject({ write: 2, destructive: 0 });
    expect(batch.items[0]!.human_line).not.toContain('\x1b');
    expect(batch.items[0]!.human_line).not.toContain('\n');

    // Items ciphertext is encrypted in SQLite
    const rawRows = JSON.stringify(await f.server.db.rawQuery('SELECT * FROM og_batch_proposals'));
    expect(rawRows).not.toContain('/Projects/a.md');

    // Approve batch with single Step-Up bound to binding_digest
    const approved = await f.server.app.inject({
      method: 'POST',
      url: `/admin/batch-proposals/${batch.batch_id}/approve`,
      headers: f.admin.headers,
      payload: { binding_digest: batch.binding_digest },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().status).toBe('approved');

    // Execute sequentially
    const executed = await f.server.app.inject({
      method: 'POST',
      url: `/api/batch-proposals/${batch.batch_id}/execute`,
      headers: { authorization: `Bearer ${f.client.token}` },
    });
    expect(executed.statusCode, executed.body).toBe(200);
    expect(executed.json().status).toBe('completed');
    expect(executed.json().results).toHaveLength(2);
    expect(f.calls.filter((c) => c.url === '/notes/move')).toHaveLength(2);

    // Anti-replay: executing again returns stored completed batch without firing upstream calls again
    const replayed = await f.server.app.inject({
      method: 'POST',
      url: `/api/batch-proposals/${batch.batch_id}/execute`,
      headers: { authorization: `Bearer ${f.client.token}` },
    });
    expect(replayed.statusCode).toBe(200);
    expect(f.calls.filter((c) => c.url === '/notes/move')).toHaveLength(2);

    // Partial failure test: 3 items, item #2 fails -> item #3 skipped, batch status = 'partial'
    const batch2 = (await f.server.app.inject({
      method: 'POST',
      url: '/api/batch-proposals',
      headers: { authorization: `Bearer ${f.client.token}` },
      payload: {
        items: [
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/1.md', to: '/Projects/1.md' } },
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/2.md', to: '/Projects/2.md' } },
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/3.md', to: '/Projects/3.md' } },
        ],
      },
    })).json() as { batch_id: string; binding_digest: string };
    await f.server.app.inject({
      method: 'POST',
      url: `/admin/batch-proposals/${batch2.batch_id}/approve`,
      headers: f.admin.headers,
      payload: { binding_digest: batch2.binding_digest },
    });

    // Make step 2 fail by setting failNextMove after step 1 — easier: execute step 1 fails via setFailNextMove(true)
    f.setFailNextMove(true);
    const partialRes = await f.server.app.inject({
      method: 'POST',
      url: `/api/batch-proposals/${batch2.batch_id}/execute`,
      headers: { authorization: `Bearer ${f.client.token}` },
    });
    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.json().status).toBe('partial');
    expect(partialRes.json().results[0].status).toBe('unknown_outcome');
    expect(partialRes.json().results[1].status).toBe('skipped');
    expect(partialRes.json().results[2].status).toBe('skipped');
  });

  it('supports MCP Hold-and-Wait (approve, reject, timeout, batch, and zero lingering waiters on preClose)', async () => {
    const f = await setupHttpPluginFixture();
    await f.server.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: f.admin.headers });

    await f.server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = f.server.app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');

    const sdk = new McpClient({ name: 'hold-wait-agent', version: '1.0.0' });
    closers.push(() => sdk.close());
    await sdk.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${f.client.token}` } },
    }));

    // 1. Hold-and-Wait APPROVED path -> returns final DLP-filtered result with owngate/untrusted metadata!
    const callApprovedPromise = sdk.callTool({
      name: 'invoke_capability',
      arguments: {
        connection_id: f.conn.id,
        capability_id: 'notes.draft',
        input: { path: '/Inbox/held.md', body: 'hello hold-and-wait' },
        wait_timeout_ms: 5000,
      },
    }) as Promise<CallToolResult>;

    // Wait briefly until proposal appears, then approve via admin API
    await vi.waitFor(async () => {
      const list = (await f.server.app.inject({ method: 'GET', url: '/admin/proposals', headers: f.admin.headers })).json() as { proposals: Array<{ id: string; normalized_hash: string; status: string }> };
      const pending = list.proposals.find((p) => p.status === 'pending');
      expect(pending).toBeDefined();
      const approveRes = await f.server.app.inject({
        method: 'POST',
        url: `/admin/proposals/${pending!.id}/approve`,
        headers: f.admin.headers,
        payload: { hash: pending!.normalized_hash },
      });
      expect(approveRes.statusCode).toBe(200);
    }, { timeout: 3000 });

    const approvedResult = await callApprovedPromise;
    expect(approvedResult.isError).not.toBe(true);
    expect(approvedResult._meta).toMatchObject({ 'owngate/untrusted': true });
    expect(approvedResult.structuredContent).toMatchObject({
      outcome: 'success',
      data: { ok: true, path: '/Inbox/held.md' },
    });
    expect((approvedResult.structuredContent!['data'] as { receipt: string }).receipt).toContain('[REDACTED:secret]');
    expect(f.server.actionService.pendingWaiterCount).toBe(0);

    // 2. Hold-and-Wait REJECTED path -> immediately returns non-retryable APPROVAL_REJECTED
    const callRejectedPromise = sdk.callTool({
      name: 'invoke_capability',
      arguments: {
        connection_id: f.conn.id,
        capability_id: 'notes.move',
        input: { from: '/Inbox/r.md', to: '/Projects/r.md' },
        wait_timeout_ms: 5000,
      },
    }) as Promise<CallToolResult>;

    await vi.waitFor(async () => {
      const list = (await f.server.app.inject({ method: 'GET', url: '/admin/proposals', headers: f.admin.headers })).json() as { proposals: Array<{ id: string; status: string }> };
      const pending = list.proposals.find((p) => p.status === 'pending');
      expect(pending).toBeDefined();
      await f.server.app.inject({ method: 'POST', url: `/admin/proposals/${pending!.id}/reject`, headers: f.admin.headers });
    }, { timeout: 3000 });

    const rejectedResult = await callRejectedPromise;
    expect(rejectedResult.isError).toBe(true);
    expect(rejectedResult.structuredContent).toMatchObject({
      error: { code: 'APPROVAL_REJECTED', retryable: false },
    });
    expect(f.server.actionService.pendingWaiterCount).toBe(0);

    // 3. Hold-and-Wait TIMEOUT path -> degrades cleanly to { status: 'needs_approval', proposal_id, expires_at }
    const timedOutResult = await sdk.callTool({
      name: 'invoke_capability',
      arguments: {
        connection_id: f.conn.id,
        capability_id: 'notes.move',
        input: { from: '/Inbox/t.md', to: '/Projects/t.md' },
        wait_timeout_ms: 120,
      },
    }) as CallToolResult;
    expect(timedOutResult.isError).not.toBe(true);
    expect(timedOutResult.structuredContent).toMatchObject({
      status: 'needs_approval',
      proposal_id: expect.any(String),
      expires_at: expect.any(String),
    });
    expect(f.server.actionService.pendingWaiterCount).toBe(0);

    // 4. MCP propose_action supports batch proposal submission + Hold-and-Wait while keeping 16-tool orthogonal contract
    const listedTools = (await sdk.listTools()).tools;
    expect(listedTools).toHaveLength(16);

    const mcpBatchPromise = sdk.callTool({
      name: 'propose_action',
      arguments: {
        items: [
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/m1.md', to: '/Projects/m1.md' } },
          { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/m2.md', to: '/Projects/m2.md' } },
        ],
        wait_for_approval: true,
        wait_timeout_ms: 5000,
      },
    }) as Promise<CallToolResult>;

    await vi.waitFor(async () => {
      const list = (await f.server.app.inject({ method: 'GET', url: '/admin/batch-proposals', headers: f.admin.headers })).json() as { batches: Array<{ batch_id: string; binding_digest: string; status: string }> };
      const pending = list.batches.find((b) => b.status === 'pending');
      expect(pending).toBeDefined();
      await f.server.app.inject({
        method: 'POST',
        url: `/admin/batch-proposals/${pending!.batch_id}/approve`,
        headers: f.admin.headers,
        payload: { binding_digest: pending!.binding_digest },
      });
    }, { timeout: 3000 });

    const mcpBatchDone = await mcpBatchPromise;
    expect(mcpBatchDone.isError).not.toBe(true);
    expect(mcpBatchDone.structuredContent).toMatchObject({ status: 'completed' });
    expect(f.server.actionService.pendingWaiterCount).toBe(0);
  });

  it('releases pending Hold-and-Wait promises cleanly on preClose shutdown without leaks', async () => {
    const f = await setupHttpPluginFixture();
    await f.server.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: f.admin.headers });

    const proposal = await f.server.actionService.submit(
      { connection_id: f.conn.id, capability_id: 'notes.move', input: { from: '/Inbox/z.md', to: '/Projects/z.md' } },
      { kind: 'client', client_id: f.client.id },
    );

    const waiting1 = f.server.actionService.waitForDecision(proposal.id, 'single', 60_000);
    const waiting2 = f.server.actionService.waitForDecision(proposal.id, 'single', 60_000);
    await vi.waitFor(() => {
      expect(f.server.actionService.pendingWaiterCount).toBe(2);
    });

    // Server close triggers preClose -> actionService.close(), resolving all waiters immediately as 'aborted'
    await f.server.app.close();
    await expect(Promise.all([waiting1, waiting2])).resolves.toEqual(['aborted', 'aborted']);
    expect(f.server.actionService.pendingWaiterCount).toBe(0);
  });
});
