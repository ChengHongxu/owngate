import { invokeModule } from '../plugin-module.js';
import { domainModule } from './module.js';
import { DomainRegistry, type DomainConnector, type ExecutionContext } from './contract.js';
/** Reusable contract runner. Supply a real test endpoint/context; no mock result is generated here. */
export async function verifyConnectorOperation(
  connector: DomainConnector,
  name: string,
  context: ExecutionContext,
) {
  const registry = new DomainRegistry();
  registry.register(connector);
  const registered = registry.get(connector.definition.id);
  const operation = registered.definition.operations.find((o) => o.id === name);
  if (!operation) throw new Error('Operation missing');
  registry.validate(operation.input, context.input);
  const { value: result } = await invokeModule(domainModule(registered), operation, context, 'connector-result');
  registry.validateResult(operation, result);
  return result;
}
