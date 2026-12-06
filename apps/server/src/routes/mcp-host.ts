import type { FastifyInstance, FastifyRequest } from 'fastify';
import { McpHostError, type McpHostService, type McpToolPinDecision } from '../mcp/host-service.js';

export interface McpHostRouteDeps {
  mcpHost: McpHostService;
  getAdminUserId: (request: FastifyRequest) => Promise<string | null>;
}

export async function registerMcpHostRoutes(app: FastifyInstance, deps: McpHostRouteDeps): Promise<void> {
  app.get<{ Params: { id: string } }>('/admin/connections/:id/mcp/tools', async (request, reply) => {
    try {
      return deps.mcpHost.getState(request.params.id);
    } catch (error) {
      if (error instanceof McpHostError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>('/admin/connections/:id/mcp/discover', async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    try {
      return await deps.mcpHost.discoverTools(request.params.id, userId);
    } catch (error) {
      if (error instanceof McpHostError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  app.post<{
    Params: { id: string };
    Body: { tools: McpToolPinDecision[] };
  }>('/admin/connections/:id/mcp/pin', {
    config: { stepUp: true },
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['tools'],
        properties: {
          tools: {
            type: 'array',
            minItems: 1,
            maxItems: 200,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['tool_name', 'expected_digest', 'enabled', 'kind', 'effect', 'risk_tier'],
              properties: {
                tool_name: { type: 'string', minLength: 1, maxLength: 200 },
                expected_digest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
                enabled: { type: 'boolean' },
                kind: { type: 'string', enum: ['query', 'action'] },
                effect: { type: 'string', enum: ['read', 'write', 'destructive', 'external_send', 'financial'] },
                risk_tier: { type: 'integer', enum: [0, 1, 2, 3] },
                sanitized_description: { type: 'string', maxLength: 1000 },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION' });
    try {
      return await deps.mcpHost.pinTools(request.params.id, request.body.tools, userId);
    } catch (error) {
      if (error instanceof McpHostError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });
}
