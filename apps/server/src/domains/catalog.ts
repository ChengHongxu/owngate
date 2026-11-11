import type { ConnectorRegistry } from '../registry.js';
import type { Capability } from '@owngate/core';
import type { ConnectorDefinition, DomainRegistry } from './contract.js';

/** One public catalog. Runtime operations participate in the existing connection/grant UI. */
export function registerDomainCatalog(
  registry: DomainRegistry,
  catalog: ConnectorRegistry,
) {
  for (const definition of registry.list()) {
    if (definition.operations.every((op) => ['managed-query', 'managed-feed'].includes(op.runtime)))
      continue;
    const managed = catalog.getManifest(definition.id);
    if (managed && !(definition.auth.kind === 'managed_session' && managed.compiled.transport === 'browser'))
      throw new Error('Duplicate connector: ' + definition.id);
    const required = definition.config['required'] as string[] | undefined;
    const properties = definition.config['properties'] as
      Record<string, Record<string, unknown>> | undefined;
    catalog.register(definition.id, {
      id: definition.id,
      version: definition.version,
      title: managed?.compiled.title ?? definition.id,
      transport: managed?.compiled.transport ?? 'http',
      ...(managed?.compiled.login ? { login: managed.compiled.login } : {}),
      config: {
        ...(managed?.compiled.config ?? {}),
        ...Object.fromEntries(
          Object.entries(properties ?? {}).map(([key, value]) => [
            key,
            { ...value, required: required?.includes(key) ?? false },
          ]),
        ),
        ...(!managed ? { allowed_endpoints: {
          type: 'array',
          label: '额外允许的请求地址',
          default: [],
          description: '仅在连接器需要访问其他路径时设置；支持单段 *。',
        },
        allow_private: {
          type: 'boolean',
          label: '允许访问内网',
          default: false,
        } } : {}),
      },
      ...(definition.auth.kind === 'bearer'
        ? {
            auth: {
              type: 'bearer',
              fields: {
                access_token: {
                  type: 'string',
                  label: '访问令牌',
                  secret: true,
                  required: true,
                },
              },
            },
          }
        : {}),
      capabilities: Object.fromEntries(
        definition.operations.map((op) => {
          const capability: Capability = {
            execution: { mode: 'durable', domain: op.domain },
            id: op.id,
            title: managed?.compiled.capabilities[op.id]?.title ?? op.id,
            description: managed?.compiled.capabilities[op.id]?.description ?? `${op.domain} · ${op.execution}`,
            kind: op.effect === 'read' ? 'query' : 'action',
            effect: op.effect === 'read' ? 'read' : 'external_send',
            approval: 'never',
            input: op.input,
            output: op.output,
            cache: null,
            long_running: true,
            cancel: op.cancel === 'remote' ? 'remote' : 'local_only',
            idempotency:
              op.idempotency === 'reconcile'
                ? 'verify'
                : (op.idempotency as Capability['idempotency']),
            verify: null,
            transport: managed?.compiled.transport ?? 'http',
            support: { status: 'unverified' },
          };
          return [op.id, capability];
        }),
      ),
    });
  }
}

/** Local rights are grant scopes, never executable website operations. */
export function connectionPermissions(definition: ConnectorDefinition) {
  return [
    { id: 'gateway.events', title: '读取任务事件', description: '读取该连接的持久操作、同步和会话生成事件，可断线续读进度与结果；不包含网站通知，也不授予发起操作的权限。' },
    { id: 'gateway.manage', title: '管理任务与恢复', description: '取消、恢复或核对该连接的后台操作。远端操作仍需对应能力授权，不能借此扩大访问范围。' },
    ...(definition.operations.some((op) => op.domain === 'sync')
      ? [
          { id: 'gateway.subscribe', title: '创建 RSS/Atom 订阅', description: '基于该连接已授权的同步能力创建订阅。访问已有订阅及签发阅读器链接，需要在订阅权限中另行授权。' },
        ]
      : []),
    ...(definition.operations.some((op) => op.domain === 'conversation')
      ? [{ id: 'gateway.history', title: '读取会话历史', description: '读取 OwnGate 为该连接保存的会话与消息，不会自动导入站点上的其他聊天记录。' }]
      : []),
    ...(definition.operations.some((op) => op.features.includes('attachments'))
      ? [{ id: 'gateway.attachments', title: '管理附件', description: '访问该连接会话中的附件；发送消息仍需对应能力授权。' }]
      : []),
  ];
}
