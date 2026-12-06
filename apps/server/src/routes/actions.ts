import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authenticateClient, extractBearerToken } from './client-scope.js';
import type { InvokeOptions, InvokeServices } from '@owngate/core';
import { ActionError, type ActionApprovalMethod, type ActionCaller, type ActionService } from '../actions/service.js';

export async function registerActionRoutes(app: FastifyInstance, deps: {
  actions: ActionService; services: InvokeServices; invokeOpts: InvokeOptions;
  getAdminUserId: (request: FastifyRequest) => Promise<string | null>;
  approvalMethod: (request: FastifyRequest) => Promise<ActionApprovalMethod | null>;
}) {
  for (const prefix of ['/api', '/admin']) {
    const admin = prefix === '/admin';
    const caller = async (req: FastifyRequest): Promise<ActionCaller> => {
      if (admin) {
        const user = await deps.getAdminUserId(req);
        if (!user) throw new ActionError('UNAUTHENTICATED', '请登录后台', 401);
        return { kind: 'admin', user_id: user };
      }
      const auth = authenticateClient(extractBearerToken(req.headers.authorization), deps.services.auth, deps.invokeOpts.hashToken);
      if (!auth.ok) throw new ActionError(auth.error.code, auth.error.message, 401);
      return { kind: 'client', client_id: auth.client.id };
    };
    const run = (fn: (req: FastifyRequest) => Promise<unknown>) => async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
      try { return await fn(req); } catch (e) {
        if (e instanceof ActionError) return reply.status(e.status).send({ code: e.code, error: e.message });
        req.log.error({ err: 'Action operation failed' });
        return reply.status(500).send({ code: 'INTERNAL_ERROR', error: '提案操作失败，请稍后重试' });
      }
    };
    app.get(`${prefix}/proposals`, run(async (req) => ({ proposals: await deps.actions.list(await caller(req)) })));
    app.post(`${prefix}/proposals`, { schema: { body: { type: 'object', additionalProperties: false, required: ['connection_id', 'capability_id'], properties: { connection_id: { type: 'string' }, capability_id: { type: 'string' }, input: {} } } } }, run(async (req) => {
      const body = req.body as { connection_id: string; capability_id: string; input?: unknown };
      return deps.actions.submit({ ...body, input: Object.hasOwn(body, 'input') ? body.input : {} }, await caller(req));
    }));
    app.get(`${prefix}/proposals/:id`, run(async (req) => deps.actions.get((req.params as { id: string }).id, await caller(req))));
    app.patch(`${prefix}/proposals/:id`, { schema: { body: { type: 'object', additionalProperties: false, required: ['input'], properties: { input: {} } } } }, run(async (req) => deps.actions.update((req.params as { id: string }).id, (req.body as { input: unknown }).input, await caller(req))));
    app.post(`${prefix}/proposals/:id/execute`, run(async (req) => deps.actions.execute((req.params as { id: string }).id, await caller(req))));
    app.post(`${prefix}/actions/pause`, run(async (req) => deps.actions.pause(await caller(req))));

    // Batch proposals (ADR §5.3)
    app.get(`${prefix}/batch-proposals`, run(async (req) => ({ batches: await deps.actions.listBatches(await caller(req)) })));
    app.post(`${prefix}/batch-proposals`, {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['connection_id', 'capability_id'],
                properties: {
                  connection_id: { type: 'string', minLength: 1 },
                  capability_id: { type: 'string', minLength: 1 },
                  input: {},
                },
              },
            },
          },
        },
      },
    }, run(async (req) => {
      const body = req.body as { items: Array<{ connection_id: string; capability_id: string; input?: unknown }> };
      return deps.actions.submitBatch(body, await caller(req));
    }));
    app.get(`${prefix}/batch-proposals/:id`, run(async (req) => deps.actions.getBatch((req.params as { id: string }).id, await caller(req))));
    app.post(`${prefix}/batch-proposals/:id/execute`, run(async (req) => deps.actions.executeBatch((req.params as { id: string }).id, await caller(req))));
  }

  app.get('/admin/actions/status', async (req, reply) => {
    const user = await deps.getAdminUserId(req);
    if (!user) return reply.status(401).send({ code: 'UNAUTHENTICATED' });
    return deps.actions.status();
  });
  app.post('/admin/actions/resume', { config: { stepUp: true } }, async (req, reply) => {
    const user = await deps.getAdminUserId(req), method = await deps.approvalMethod(req);
    if (!user || !method) return reply.status(403).send({ code: 'STEP_UP_REQUIRED', error: '恢复写操作需要重新验证身份；已注册 Passkey 时必须使用 Passkey' });
    try { return await deps.actions.resume({ kind: 'admin', user_id: user }, method); }
    catch (e) { if (e instanceof ActionError) return reply.status(e.status).send({ code: e.code, error: e.message }); throw e; }
  });
  app.post('/admin/proposals/:id/approve', { config: { stepUp: true }, schema: { body: { type: 'object', additionalProperties: false, required: ['hash'], properties: { hash: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } } }, async (req, reply) => {
    const user = await deps.getAdminUserId(req), method = await deps.approvalMethod(req);
    if (!user || !method) return reply.status(403).send({ code: 'STEP_UP_REQUIRED', error: '批准需要重新验证身份；已注册 Passkey 时必须使用 Passkey' });
    try { return await deps.actions.approve((req.params as { id: string }).id, (req.body as { hash: string }).hash, user, method); }
    catch (e) { if (e instanceof ActionError) return reply.status(e.status).send({ code: e.code, error: e.message }); throw e; }
  });
  app.post('/admin/proposals/:id/reject', async (req, reply) => {
    const user = await deps.getAdminUserId(req);
    if (!user) return reply.status(401).send({ code: 'UNAUTHENTICATED' });
    try { return await deps.actions.reject((req.params as { id: string }).id, { kind: 'admin', user_id: user }); }
    catch (e) { if (e instanceof ActionError) return reply.status(e.status).send({ code: e.code, error: e.message }); throw e; }
  });

  app.post('/admin/batch-proposals/:id/approve', {
    config: { stepUp: true },
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['binding_digest'],
        properties: { binding_digest: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
      },
    },
  }, async (req, reply) => {
    const user = await deps.getAdminUserId(req), method = await deps.approvalMethod(req);
    if (!user || !method) return reply.status(403).send({ code: 'STEP_UP_REQUIRED', error: '批准批量提案需要重新验证身份；已注册 Passkey 时必须使用 Passkey' });
    try { return await deps.actions.approveBatch((req.params as { id: string }).id, (req.body as { binding_digest: string }).binding_digest, user, method); }
    catch (e) { if (e instanceof ActionError) return reply.status(e.status).send({ code: e.code, error: e.message }); throw e; }
  });
  app.post('/admin/batch-proposals/:id/reject', async (req, reply) => {
    const user = await deps.getAdminUserId(req);
    if (!user) return reply.status(401).send({ code: 'UNAUTHENTICATED' });
    try { return await deps.actions.rejectBatch((req.params as { id: string }).id, { kind: 'admin', user_id: user }); }
    catch (e) { if (e instanceof ActionError) return reply.status(e.status).send({ code: e.code, error: e.message }); throw e; }
  });
}
