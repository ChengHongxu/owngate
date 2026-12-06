import { DomainError } from '../domains/contract.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { err } from '@owngate/core';
import type { InvokeOptions, InvokeRequest, InvokeServices } from '@owngate/core';
import { isDomainOperation, normalizeDomainTaskEvent, unifiedTaskPage, type DomainTaskBridge } from '../tasks/page.js';
import { assertLiveClient } from '../domains/subscriptions.js';
import { TaskServiceError } from '../tasks/service.js';
import type { TaskCaller, TaskService } from '../tasks/service.js';
import { authenticateClient, extractBearerToken } from './client-scope.js';

import { requireDomainExecutor } from '../domains/catalog.js';
import type { ConnectorRegistry } from '../registry.js';

export interface TaskRoutesDeps {
  registry: Pick<ConnectorRegistry, 'getExecutionBinding'>;
  domains?: import('../domains/application.js').DomainApplication | (Pick<import('../domains/application.js').DomainApplication, 'submitTask'> & { service: DomainTaskBridge });
  tasks: TaskService;
  services: InvokeServices;
  invokeOpts: InvokeOptions;
  getAdminUserId?: (request: FastifyRequest) => string | null | Promise<string | null>;
}

const submissionSchema = {
  type: 'object', required: ['connection_id', 'capability_id'], additionalProperties: false,
  properties: { connection_id: { type: 'string', minLength: 1 }, capability_id: { type: 'string', minLength: 1 },
    input: {}, no_cache: { type: 'boolean' }, request_key: { type: 'string', minLength: 1 }, resource_id: { type: 'string', minLength: 1 } },
} as const;

export async function registerTaskRoutes(app: FastifyInstance, deps: TaskRoutesDeps): Promise<void> {
  const domainBridge = (): DomainTaskBridge | undefined => deps.domains?.service as DomainTaskBridge | undefined;
  for (const prefix of ['/api/tasks', '/admin/tasks']) {
    const admin = prefix.startsWith('/admin');
    const caller = async (request: FastifyRequest, reply: FastifyReply): Promise<TaskCaller | null> => {
      if (admin) {
        const userId = await deps.getAdminUserId?.(request);
        if (userId) return { kind: 'admin', user_id: userId };
        reply.status(401).send({ error: err('UNAUTHENTICATED', 'Admin session required') });
        return null;
      }
      const auth = authenticateClient(extractBearerToken(request.headers.authorization), deps.services.auth, deps.invokeOpts.hashToken);
      if (auth.ok) return { kind: 'client', client_id: auth.client.id };
      reply.status(401).send({ error: auth.error });
      return null;
    };
    const guarded = async (request: FastifyRequest, reply: FastifyReply, action: (actor: TaskCaller, adminUserId?: string) => Promise<unknown>): Promise<unknown> => {
      const actor = await caller(request, reply);
      if (!actor) return reply;
      try {
        const clientId = (request.query as { client_id?: unknown }).client_id;
        let effectiveActor = actor;
        if (clientId !== undefined) {
          if (actor.kind !== 'admin' || typeof clientId !== 'string' || !clientId.trim())
            throw new DomainError('COMMAND_INVALID', 400);
          assertLiveClient(deps.services.auth, clientId);
          effectiveActor = { kind: 'client', client_id: clientId };
        }
        if (actor.kind === 'admin' && effectiveActor.kind === 'client') {
          // Record the intervention before it can submit or cancel work. Ownership
          // and every result projection still use the selected client's rights.
          await deps.services.audit.append({
            client_id: effectiveActor.client_id,
            action: 'task.admin.' + request.method.toLowerCase(),
            target: (request.params as { id?: string }).id,
            detail: { admin_user_id: actor.user_id, route: request.routeOptions.url },
          });
        }
        return await action(effectiveActor, actor.kind === 'admin' ? actor.user_id : undefined);
      }
      catch (error) {
        if (error instanceof DomainError) return reply.status(error.status).send({ error: { code: error.code } });
        if (error instanceof TaskServiceError) return reply.status(error.statusCode).send({ error: error.error });
        return reply.status(500).send({ error: err('INTERNAL_ERROR', 'Task operation could not be completed') });
      }
    };
    // Authenticate before schema validation to avoid describing APIs to an
    // unknown client. The handler and service recheck current identity too.
    const authenticate = async (request: FastifyRequest, reply: FastifyReply) => { await caller(request, reply); };

    app.post<{ Body: Omit<InvokeRequest, 'token'> }>(prefix, { onRequest: authenticate, config: { stepUp: admin }, schema: { body: submissionSchema } },
      async (request, reply) => guarded(request, reply, async (actor, adminUserId) => {
        const accepted = async (ticket: { task_id: string; status: string }) => {
          if (adminUserId && actor.kind === 'client') await deps.services.audit.append({
            client_id: actor.client_id, action: 'task.admin.accepted', target: ticket.task_id,
            detail: { admin_user_id: adminUserId, connection_id: request.body.connection_id,
              capability_id: request.body.capability_id, route: request.routeOptions.url },
          });
          return reply.status(202).send(ticket);
        };
        const connection = deps.services.connections.get(request.body.connection_id);
        if (connection && deps.registry.getExecutionBinding(connection.connector_id, request.body.capability_id)?.kind === 'domain') {
          if (actor.kind !== 'client') throw new DomainError('CLIENT_IDENTITY_REQUIRED');
          const domains = requireDomainExecutor(deps.registry, deps.domains as import('../domains/application.js').DomainApplication | undefined, connection.connector_id, request.body.capability_id);
          const ticket = await domains.submitTask(actor.client_id, { action: 'invoke', connection_id: connection.id, connector_id: connection.connector_id, operation: request.body.capability_id, input: Object.hasOwn(request.body, 'input') ? request.body.input : {}, no_cache: request.body.no_cache ?? false, ...(request.body.request_key !== undefined ? { request_key: request.body.request_key } : {}), ...(request.body.resource_id !== undefined ? { resource_id: request.body.resource_id } : {}) });
          return accepted(ticket);
        }
        const submitted = await deps.tasks.submit({ connection_id: request.body.connection_id,
          capability_id: request.body.capability_id, input: Object.hasOwn(request.body, 'input') ? request.body.input : {},
          ...(request.body.no_cache !== undefined ? { no_cache: request.body.no_cache } : {}) }, actor);
        return accepted(submitted);
      }));

    app.get<{ Querystring: { limit?: string; before?: string } }>(prefix, { onRequest: authenticate },
      async (request, reply) => guarded(request, reply, async (actor) =>
        unifiedTaskPage(deps.tasks, domainBridge(), actor, request.query)));

    app.get<{ Params: { id: string } }>(`${prefix}/:id`, { onRequest: authenticate },
      async (request, reply) => guarded(request, reply, async (actor) => {
        const domainService = domainBridge();
        if (domainService && await isDomainOperation(domainService, request.params.id)) {
          await deps.tasks.authenticate(actor);
          if (actor.kind === 'admin') {
            if (!domainService.adminTask) throw new DomainError('OPERATION_NOT_FOUND', 404);
            return domainService.adminTask(request.params.id);
          }
          return domainService.task(actor.client_id, request.params.id);
        }
        return deps.tasks.get(request.params.id, actor);
      }));

    app.get<{ Params: { id: string }; Querystring: { after?: string } }>(`${prefix}/:id/events`, { onRequest: authenticate },
      async (request, reply) => guarded(request, reply, async (actor) => {
        const after = Number(request.query.after ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new DomainError('CURSOR_INVALID');
        const domainService = domainBridge();
        if (domainService && await isDomainOperation(domainService, request.params.id)) {
          await deps.tasks.authenticate(actor);
          if (actor.kind === 'admin') {
            if (!domainService.adminOperationEvents) throw new DomainError('OPERATION_NOT_FOUND', 404);
            const events = await domainService.adminOperationEvents(request.params.id, after);
            return { events: events.map((event) => normalizeDomainTaskEvent(request.params.id, event)) };
          }
          const events = await domainService.operationEvents(actor.client_id, request.params.id, after);
          return { events: events.map((event) => normalizeDomainTaskEvent(request.params.id, event)) };
        }
        return { events: await deps.tasks.events(request.params.id, actor, after) };
      }));

    app.post<{ Params: { id: string } }>(`${prefix}/:id/cancel`, { onRequest: authenticate, config: { stepUp: admin } },
      async (request, reply) => guarded(request, reply, async (actor) => {
        const domainService = domainBridge();
        if (domainService && await isDomainOperation(domainService, request.params.id)) {
          await deps.tasks.authenticate(actor);
          if (actor.kind === 'admin') {
            if (!domainService.adminCancel || !domainService.adminTask) throw new DomainError('OPERATION_NOT_FOUND', 404);
            await domainService.adminCancel(request.params.id);
            return domainService.adminTask(request.params.id);
          }
          await domainService.cancel(actor.client_id, request.params.id);
          return domainService.task(actor.client_id, request.params.id);
        }
        return deps.tasks.cancel(request.params.id, actor);
      }));
  }
}
