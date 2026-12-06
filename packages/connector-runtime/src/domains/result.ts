import { connectorResultSchema, DomainError, type ConnectorResult } from './contract.js';
import { assertJson } from './json.js';

/** Validate and detach connector-owned values before authorization awaits or persistence. */
export function snapshotConnectorResult(value: unknown): ConnectorResult {
  try {
    assertJson(value);
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, 'output'))
      throw new Error('Missing output');
    const snapshot: unknown = JSON.parse(JSON.stringify(value));
    connectorResultSchema.parse(snapshot);
    const result = snapshot as ConnectorResult;
    if (result.items && new Set(result.items.map(entry => entry.id)).size !== result.items.length)
      throw new Error('Duplicate result identity');
    return result as ConnectorResult;
  } catch {
    throw new DomainError('CONNECTOR_RESULT_INVALID');
  }
}
