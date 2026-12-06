import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AgentTunnelService, TunnelError, type TunnelHandshakeHeaders, type TunnelWebSocket } from '../tunnel/service.js';

export interface TunnelRouteDeps {
  tunnel: AgentTunnelService;
  getAdminUserId: (request: FastifyRequest) => Promise<string | null>;
}

function resolveOrigin(request: FastifyRequest): string | undefined {
  const host = request.headers.host;
  if (!host) return undefined;
  const protoHeader = request.headers['x-forwarded-proto'];
  const proto = typeof protoHeader === 'string' ? protoHeader.split(',')[0]!.trim() : request.protocol || 'http';
  if (!['http', 'https'].includes(proto)) return undefined;
  return `${proto}://${host}`;
}

export async function registerTunnelRoutes(app: FastifyInstance, deps: TunnelRouteDeps): Promise<void> {
  if (!app.hasPlugin('@fastify/websocket')) {
    const { default: fastifyWebsocket } = await import('@fastify/websocket');
    await app.register(fastifyWebsocket);
  }

  // ── Admin: Issue one-time device pairing code (Step-Up required) ─────────
  app.post<{
    Params: { id: string };
    Body?: { ttl_seconds?: number; server_origin?: string };
  }>('/admin/connections/:id/pairing', {
    config: { stepUp: true },
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ttl_seconds: { type: 'integer', minimum: 30, maximum: 180 },
          server_origin: { type: 'string', minLength: 1, maxLength: 256 },
        },
      },
    },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION', error: 'Not authenticated' });
    try {
      const origin = request.body?.server_origin ?? resolveOrigin(request);
      return await deps.tunnel.issuePairingCode(request.params.id, userId, {
        ...(origin ? { serverOrigin: origin } : {}),
        ...(request.body?.ttl_seconds !== undefined ? { ttlSeconds: request.body.ttl_seconds } : {}),
      });
    } catch (error) {
      if (error instanceof TunnelError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  // ── Admin: List paired devices & live ConnectionPresence ─────────────────
  app.get<{ Params: { id: string } }>('/admin/connections/:id/devices', async (request, reply) => {
    try {
      return await deps.tunnel.listDevices(request.params.id);
    } catch (error) {
      if (error instanceof TunnelError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  // ── Admin: Revoke a paired device & disconnect live tunnel (Step-Up) ─────
  app.post<{ Params: { id: string; deviceId: string } }>('/admin/connections/:id/devices/:deviceId/revoke', {
    config: { stepUp: true },
  }, async (request, reply) => {
    const userId = await deps.getAdminUserId(request);
    if (!userId) return reply.status(401).send({ code: 'NO_SESSION', error: 'Not authenticated' });
    try {
      return await deps.tunnel.revokeDevice(request.params.id, request.params.deviceId, userId);
    } catch (error) {
      if (error instanceof TunnelError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  // ── Agent bootstrap: Redeem one-time pairing code & bind Ed25519 pubkey ──
  app.post<{
    Body: {
      code: string;
      public_key_pem: string;
      label?: string;
      device?: Record<string, unknown>;
    };
  }>('/api/agent-tunnel/pair', {
    schema: {
      body: {
        type: 'object',
        required: ['code', 'public_key_pem'],
        additionalProperties: false,
        properties: {
          code: { type: 'string', minLength: 16, maxLength: 256 },
          public_key_pem: { type: 'string', minLength: 32, maxLength: 4096 },
          label: { type: 'string', minLength: 1, maxLength: 128 },
          device: { type: 'object', additionalProperties: true },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const cred = await deps.tunnel.redeemPairingCode(request.body);
      return reply.status(201).send(cred);
    } catch (error) {
      if (error instanceof TunnelError) return reply.status(error.status).send({ code: error.code, error: error.message });
      throw error;
    }
  });

  // ── Agent reverse tunnel WebSocket (Ed25519 authenticated) ───────────────
  app.get('/ws/agent-tunnel', { websocket: true }, (socket, request) => {
    void deps.tunnel.handleWebSocket(
      socket as unknown as TunnelWebSocket,
      request.headers as unknown as TunnelHandshakeHeaders,
    ).catch(() => {
      try { (socket as unknown as TunnelWebSocket).close(1011, 'internal error'); } catch { /* ignore */ }
    });
  });
}
