import type { ConnectorRegistry } from '../registry.js';
import { compileDomainConnector } from '@owngate/connector-runtime/domains';
import { DomainError, type ConnectorDefinition, type DomainRegistry } from './contract.js';
import type { DomainApplication } from './application.js';

/** Executor presence satisfies the catalog target; it never chooses domain routing. */
export function requireDomainExecutor(
  catalog: Pick<ConnectorRegistry, 'getExecutionBinding'>, application: DomainApplication | undefined,
  connectorId: string, capabilityId: string,
): DomainApplication {
  const binding = catalog.getExecutionBinding(connectorId, capabilityId);
  if (binding?.kind !== 'domain' || binding.definition_id !== connectorId || binding.operation_id !== capabilityId
    || !application?.service.hasOperation(binding.definition_id, binding.operation_id))
    throw new DomainError('CAPABILITY_UNSUPPORTED', 409);
  return application;
}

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
    if (managed && definition.operations.some(op => managed.compiled.capabilities[op.id]?.transport !== 'browser'))
      throw new Error('Domain operation requires a declared browser capability: ' + definition.id);
    const register = managed ? catalog.registerDomainCapabilities.bind(catalog) : catalog.register.bind(catalog);
    register(definition.id, compileDomainConnector(definition, managed?.compiled));
  }
}

/** Local rights are grant scopes, never executable website operations. */
export function connectionPermissions(definition: ConnectorDefinition) {
  return [
    { id: 'gateway.events', title: '读取任务事件', description: '读取该连接的持久操作与同步事件，可断线续读进度与结果；不包含网站通知，也不授予发起操作的权限。' },
    { id: 'gateway.manage', title: '管理任务与恢复', description: '取消、恢复或核对该连接的后台操作。远端操作仍需对应能力授权，不能借此扩大访问范围。' },
    ...(definition.operations.some((op) => op.domain === 'sync')
      ? [
          { id: 'gateway.subscribe', title: '创建 RSS/Atom 订阅', description: '基于该连接已授权的同步能力创建订阅。访问已有订阅及签发阅读器链接，需要在订阅权限中另行授权。' },
        ]
      : []),
  ];
}
