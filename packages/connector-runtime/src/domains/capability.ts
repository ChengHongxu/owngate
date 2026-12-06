import { capabilitySchema, durableExecutionSchema, type Capability } from '@owngate/core';
import { operationSchema, type OperationDefinition } from './contract.js';
import { compilePresentation } from '../presentation.js';

/** Project operation semantics into the ordinary capability catalog without granting execution authority. */
export function operationCapability(operation: OperationDefinition, declared?: Capability): Capability {
  const op = operationSchema.parse(operation);
  const presentation = compilePresentation(op.presentation ?? declared?.presentation, op.output, `${op.id}.presentation`);
  const subscribable = op.subscribable ?? (op.effect === 'read' ? declared?.subscribable : undefined);
  return capabilitySchema.parse({
    ...(presentation ? { presentation } : {}),
    ...(subscribable ? { subscribable: { ...subscribable } } : {}),
    execution: durableExecutionSchema.parse({
      mode: 'durable', domain: op.domain, interaction: op.execution,
      effect: op.effect, idempotency: op.idempotency, cancel: op.cancel,
      concurrency: op.concurrency, runtime: op.runtime,
      cache: op.cache, retry: op.retry, features: op.features,
      ...(op.materialized ? { materialized: structuredClone(op.materialized) } : {}),
    }),
    id: op.id,
    title: declared?.title ?? op.title ?? op.id,
    description: declared?.description ?? `${op.domain} · ${op.execution}`,
    kind: op.effect === 'read' ? 'query' : 'action',
    effect: op.effect === 'read' ? 'read' : declared?.effect && declared.effect !== 'read' ? declared.effect : 'external_send',
    approval: declared?.approval && declared.approval !== 'never' ? declared.approval : op.approval ?? 'never',
    input: structuredClone(op.input),
    output: structuredClone(op.output),
    cache: null,
    long_running: true,
    cancel: op.cancel === 'remote' ? 'remote' : 'local_only',
    idempotency: op.idempotency === 'reconcile' ? 'verify' : op.idempotency,
    verify: null,
    transport: declared?.transport ?? 'http',
    support: { status: 'unverified' },
  });
}
