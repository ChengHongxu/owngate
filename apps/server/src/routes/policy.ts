import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Connection, InvokeServices } from '@owngate/core';
import { PolicyError, type PolicyService } from '../policy/service.js';

export interface PolicyRouteDeps {
  policy: PolicyService;
  services: InvokeServices;
  connections: ReadonlyMap<string, Connection>;
  getAdminUserId: (request: FastifyRequest) => Promise<string | null>;
}

export async function registerPolicyRoutes(app: FastifyInstance, deps: PolicyRouteDeps): Promise<void> {
  app.get('/admin/policy/rules', async () => {
    return { rules: deps.policy.listRules() };
  });

  app.post('/admin/policy/rules', {
    config: { stepUp: true },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    try {
      const rule = await deps.policy.upsertRule(request.body, userId);
      return reply.status(201).send({ rule });
    } catch (error) {
      if (error instanceof PolicyError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  app.delete<{ Params: { id: string } }>('/admin/policy/rules/:id', {
    config: { stepUp: true },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    const removed = await deps.policy.deleteRule(request.params.id, userId);
    if (!removed) return reply.status(404).send({ code: 'NOT_FOUND', error: '策略规则不存在' });
    return { ok: true };
  });

  app.post<{
    Body: { connection_id: string; capability_id: string; client_id?: string; input?: unknown };
  }>('/admin/policy/evaluate', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['connection_id', 'capability_id'],
        properties: {
          connection_id: { type: 'string', minLength: 1 },
          capability_id: { type: 'string', minLength: 1 },
          client_id: { type: 'string', minLength: 1 },
          input: {},
        },
      },
    },
  }, async (request, reply) => {
    const conn = deps.connections.get(request.body.connection_id);
    if (!conn) return reply.status(404).send({ code: 'CONNECTION_NOT_FOUND', error: '连接不存在' });
    const cap = deps.services.capabilities.get(conn.connector_id, request.body.capability_id, conn);
    if (!cap) return reply.status(404).send({ code: 'CAPABILITY_NOT_FOUND', error: '能力不存在' });
    const evaluation = deps.policy.evaluate({
      actor_kind: request.body.client_id ? 'client' : 'admin',
      ...(request.body.client_id ? { client_id: request.body.client_id } : {}),
      connection_id: conn.id,
      capability_id: cap.id,
      capability_kind: cap.kind,
      effect: cap.effect,
      approval: cap.approval,
      input: Object.hasOwn(request.body, 'input') ? request.body.input : {},
    }, { consumeBudget: false });
    return { evaluation };
  });

  app.get<{ Querystring: { connection_id?: string } }>('/admin/dlp/rules', async (request) => {
    return { rules: deps.policy.listDlpRules(request.query.connection_id) };
  });

  app.post<{
    Body: { id?: string; connection_id: string; name: string; pattern: string; flags?: string; category?: 'secret' | 'pii' };
  }>('/admin/dlp/rules', {
    config: { stepUp: true },
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['connection_id', 'name', 'pattern'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 128 },
          connection_id: { type: 'string', minLength: 1, maxLength: 200 },
          name: { type: 'string', minLength: 1, maxLength: 80 },
          pattern: { type: 'string', minLength: 1, maxLength: 256 },
          flags: { type: 'string', maxLength: 16 },
          category: { type: 'string', enum: ['secret', 'pii'] },
        },
      },
    },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    if (!deps.connections.has(request.body.connection_id)) {
      return reply.status(404).send({ code: 'CONNECTION_NOT_FOUND', error: '连接不存在' });
    }
    try {
      const rule = await deps.policy.upsertDlpRule({
        ...(request.body.id ? { id: request.body.id } : {}),
        connection_id: request.body.connection_id,
        name: request.body.name,
        pattern: request.body.pattern,
        ...(request.body.flags ? { flags: request.body.flags } : {}),
        category: request.body.category ?? 'secret',
      }, userId);
      return reply.status(201).send({ rule });
    } catch (error) {
      if (error instanceof PolicyError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  app.delete<{ Params: { id: string } }>('/admin/dlp/rules/:id', {
    config: { stepUp: true },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    const removed = await deps.policy.deleteDlpRule(request.params.id, userId);
    if (!removed) return reply.status(404).send({ code: 'NOT_FOUND', error: 'DLP 规则不存在' });
    return { ok: true };
  });
}
