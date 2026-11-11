import { DomainRegistry, type DomainConnector, type ExecutionContext } from './contract.js';
/** Reusable contract runner. Supply a real test endpoint/context; no mock result is generated here. */
export async function verifyConnectorOperation(
  connector: DomainConnector,
  name: string,
  context: ExecutionContext,
) {
  const registry = new DomainRegistry();
  registry.register(connector);
  const operation = registry.get(connector.definition.id).definition.operations.find((o) => o.id === name);
  if (!operation) throw new Error('Operation missing');
  registry.validate(operation.input, context.input);
  const result = await connector.execute(operation, context);
  registry.validate(operation.output, result.output);
  if (result.items) {
    if (new Set(result.items.map((i) => i.id)).size !== result.items.length)
      throw new Error('Duplicate item in a batch');
    for (const item of result.items)
      if (!item.id || typeof item.text !== 'string' || typeof item.title !== 'string')
        throw new Error('Invalid content item');
  }
  return result;
}
