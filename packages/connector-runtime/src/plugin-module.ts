import { isResultEnvelope, resultEnvelopeSchema, type ResultEnvelope } from '@owngate/core';
import type { InvocationResult as ModuleResult, PluginModule as Module } from '@owngate/plugin-sdk';
import { snapshotConnectorResult } from './domains/result.js';
import { connectorResultJsonSchema, type ConnectorResult } from './domains/contract.js';
import { pluginResultJsonSchema, pluginResultSchema } from './plugin-result.js';
import { assertJson } from './domains/json.js';
import type { PluginResult } from './plugin-sdk.js';

/** Wire structure only; the driver separately snapshots results and checks expected ownership. */
export const invocationResultJsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'owngate.invocation-result/v1',
  oneOf: [
    {
      type: 'object', additionalProperties: false, required: ['kind', 'value'],
      properties: { kind: { const: 'host-envelope' }, value: { $ref: 'owngate.result-envelope/v1' } },
    },
    {
      type: 'object', additionalProperties: false, required: ['kind', 'value'],
      properties: { kind: { const: 'connector-result' }, value: { $ref: 'owngate.connector-result/v1' } },
    },
    {
      type: 'object', additionalProperties: false, required: ['kind', 'value'],
      properties: { kind: { const: 'plugin-result' }, value: { $ref: 'owngate.plugin-result/v1' } },
    },
  ],
  definitions: { hostEnvelope: resultEnvelopeSchema, connectorResult: connectorResultJsonSchema, pluginResult: pluginResultJsonSchema },
} as const;

/** Host protocol; contexts and result ownership remain specific to each runtime. */
export type InvocationResult =
  | ModuleResult<'host-envelope', ResultEnvelope>
  | ModuleResult<'connector-result', ConnectorResult>
  | ModuleResult<'plugin-result', PluginResult<unknown>>;
export type InvocationKind = InvocationResult['kind'];
type ResultOf<K extends InvocationKind> = Extract<InvocationResult, { kind: K }>;

export type PluginModule<Operation, Context> = Module<Operation, Context, InvocationResult>;

export class PluginModuleError extends Error {
  constructor(readonly code: 'MODULE_RESULT_INVALID' | 'MODULE_RECONCILE_UNSUPPORTED') {
    super(code);
  }
}

function snapshot<K extends InvocationKind>(result: InvocationResult, expected: K): ResultOf<K> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new PluginModuleError('MODULE_RESULT_INVALID');
  const fields = Object.getOwnPropertyDescriptors(result);
  if (Reflect.ownKeys(fields).length !== 2 || !fields['kind'] || !fields['value']
    || !Object.hasOwn(fields['kind'], 'value') || !Object.hasOwn(fields['value'], 'value')
    || fields['kind'].value !== expected) throw new PluginModuleError('MODULE_RESULT_INVALID');
  if (result.kind === 'connector-result')
    return { kind: result.kind, value: snapshotConnectorResult(result.value) } as ResultOf<K>;
  try {
    if (result.kind === 'plugin-result') {
      assertJson(result.value);
      const value: unknown = structuredClone(result.value);
      pluginResultSchema.parse(value);
      return { kind: result.kind, value } as ResultOf<K>;
    }
    assertJson(result.value);
    if (!isResultEnvelope(result.value)) throw new Error('Invalid envelope');
    const value: unknown = structuredClone(result.value);
    if (!isResultEnvelope(value)) throw new Error('Invalid envelope snapshot');
    return { kind: result.kind, value } as ResultOf<K>;
  } catch {
    throw new PluginModuleError('MODULE_RESULT_INVALID');
  }
}

export async function invokeModule<O, C, K extends InvocationKind>(
  module: PluginModule<O, C>, operation: O, context: C, expected: K,
): Promise<ResultOf<K>> {
  return snapshot(await module.invoke(operation, context), expected);
}

export async function cancelModule<O, C>(module: PluginModule<O, C>, operation: O, context: C): Promise<boolean> {
  return module.cancel ? (await module.cancel(operation, context)) === true : false;
}

export async function reconcileModule<O, C, K extends InvocationKind>(
  module: PluginModule<O, C>, operation: O, context: C, expected: K,
): Promise<ResultOf<K> | null> {
  if (!module.reconcile) throw new PluginModuleError('MODULE_RECONCILE_UNSUPPORTED');
  const result = await module.reconcile(operation, context);
  return result === null ? null : snapshot(result, expected);
}
