import type { DomainConnector, ExecutionContext, OperationDefinition } from './contract.js';
import type { PluginModule } from '../plugin-module.js';

const modules = new WeakMap<DomainConnector, PluginModule<OperationDefinition, ExecutionContext>>();

/** Adapt registered handlers without copying their context or persistent state authority. */
export function domainModule(connector: DomainConnector): PluginModule<OperationDefinition, ExecutionContext> {
  let module = modules.get(connector);
  if (!module) {
    module = {
      async invoke(operation, context) {
        return { kind: 'connector-result', value: await connector.execute(operation, context) };
      },
      ...(connector.cancel ? { cancel: (operation: OperationDefinition, context: ExecutionContext) => connector.cancel!(operation, context) } : {}),
      ...(connector.reconcile ? {
        async reconcile(operation: OperationDefinition, context: ExecutionContext) {
          const result = await connector.reconcile!(operation, context);
          return result === null ? null : { kind: 'connector-result' as const, value: result };
        },
      } : {}),
    };
    modules.set(connector, module);
  }
  return module;
}
