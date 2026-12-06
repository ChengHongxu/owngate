import {
  filterResultEnvelope,
  isClientExpired,
  isResultEnvelope,
  sanitizeResultEnvelope,
  type InvokeOptions,
  type InvokeServices,
  type ResultEnvelope,
  type TaskView,
} from '@owngate/core';
import { canReadMaterializedOutput, canReadUnstructuredOutput, redact, type RedactionContext } from '@owngate/vault';
import { DomainError, type DomainRegistry, type OperationDefinition, type ResourceData } from './contract.js';
import { managedQueryPolicy } from './managed-query.js';
import { domainTaskView } from './task-view.js';
import { canonical, hash, operationPolicyDigest, type DomainStore, type MaterializedOrigin, type OperationRow, type OperationAttempt, type OperationResultMetadata, type ResourceRow } from './store.js';
import { ACCOUNT } from './subscriptions.js';

type ExecutionPhase = 'execute' | 'cancel' | 'reconcile';
export interface ProjectedState {
  state: ResourceData;
  /** Host-only fence: a connector never receives this callback. */
  assertCurrent(): void;
}
type ResolvedOrigin = { operation: OperationRow; source: ResourceRow; origin: MaterializedOrigin };
const CHANNELS = ['items', 'cursor', 'remote', 'mapping'] as const;

/** Project durable data at delivery time; encrypted canonical state stays unchanged. */
export function domainOutputPolicy(
  store: DomainStore,
  registry: DomainRegistry,
  services: InvokeServices,
  options: InvokeOptions,
  producerIdentity?: (connector: string) => { version: string; plugin?: ResultEnvelope['source']['plugin'] } | undefined,
) {
  const managed = managedQueryPolicy(store, registry, services, options);
  const policyDigest = (row: ResourceRow, definition: OperationDefinition): string => {
    const operation = operationPolicyDigest(definition);
    if (definition.runtime !== 'managed-query' && definition.runtime !== 'managed-feed') {
      if (!producerIdentity) return operation;
      return hash(canonical({
        operation,
        producer: {
          connector_id: row.connector_id,
          identity: producerIdentity(row.connector_id) ?? null,
        },
      }));
    }
    const connection = services.connections.get(row.connection_id);
    const capabilityId = definition.runtime === 'managed-feed' ? definition.id : store.data(row).config['capability_id'];
    const capability = connection && typeof capabilityId === 'string'
      ? services.capabilities.get(connection.connector_id, capabilityId) : undefined;
    return hash(canonical({ operation, producer: connection && capability ? {
      connector_id: connection.connector_id, capability_id: capability.id,
      identity: producerIdentity?.(connection.connector_id) ?? null,
      input: capability.input, output: capability.output,
    } : null }));
  };
  const sanitize = <T>(value: T): T => (options.sanitize ? options.sanitize(value) : value) as T;
  const audience = (owner: string, row: ResourceRow) => {
    if (row.owner !== owner) throw new DomainError('RESOURCE_FORBIDDEN', 403);
    const connection = services.connections.get(row.connection_id);
    if (!connection || connection.paused)
      throw new DomainError('CONNECTION_UNAVAILABLE', 403);
    if (owner === ACCOUNT) return { kind: 'admin' as const, client: undefined, grant: undefined };
    const client = services.auth.getClientById?.(owner);
    const grant = services.auth.getGrants(owner).find(g => g.connection_id === row.connection_id);
    if (!client || client.revoked || isClientExpired(client) || !grant)
      throw new DomainError('CAPABILITY_FORBIDDEN', 403);
    return { kind: 'client' as const, client, grant };
  };
  const redactionContext = (policy: ReturnType<typeof audience>): RedactionContext => ({
    includePii: policy.kind === 'admin' || policy.grant?.visibility?.pii === true,
    ...(policy.grant?.visibility?.content === undefined ? {} : { includeContent: policy.grant.visibility.content }),
    ...(policy.grant?.visibility?.financial === undefined ? {} : { includeFinancial: policy.grant.visibility.financial }),
  });
  const access = (owner: string, row: ResourceRow, operation: string) => {
    const connector = registry.get(row.connector_id).definition;
    const definition = connector.operations.find(op => op.id === operation);
    if (!definition) throw new DomainError('OPERATION_UNSUPPORTED', 404);
    const connection = services.connections.get(row.connection_id);
    const capability = connection && services.capabilities.get(connection.connector_id, operation);
    const policy = audience(owner, row);
    if (!connection || connection.paused || connection.connector_id !== row.connector_id || !capability ||
        services.capabilities.permits?.(connection.connector_id, operation) === false ||
        ['disabled', 'unsupported'].includes(capability.support.status) ||
        ['disabled', 'unsupported'].includes(connection.capability_states[operation]?.status ?? '') ||
        (policy.grant && !policy.grant.capabilities.includes(operation) &&
          !(capability.effect === 'read' && policy.grant.capabilities.includes('*'))))
      throw new DomainError('CAPABILITY_FORBIDDEN', 403);
    return { ...policy, connector, definition, capability, context: redactionContext(policy) };
  };
  const matchesPolicy = (operation: OperationRow, row: ResourceRow, policy: ReturnType<typeof access>) =>
    operation.connector_version === policy.connector.version &&
    operation.policy_digest === policyDigest(row, policy.definition);
  const resolveOrigin = async (owner: string, origin: MaterializedOrigin | undefined): Promise<ResolvedOrigin | undefined> => {
    // Legacy output-only provenance cannot prove the policy of a separate channel.
    if (!origin || (origin.schema !== 'input' && !CHANNELS.includes(origin.schema))) return undefined;
    try {
      const operation = await store.operation(origin.operation_id);
      if (operation.owner !== owner || operation.resource_id !== origin.resource_id) return undefined;
      const source = await store.resource(origin.resource_id);
      return source.owner === owner ? { operation, source, origin } : undefined;
    } catch (error) {
      if (error instanceof DomainError && [403, 404].includes(error.status)) return undefined;
      throw error;
    }
  };
  const readableOrigin = (owner: string, resolved: ResolvedOrigin | undefined, target: RedactionContext): boolean => {
    if (!resolved) return false;
    try {
      const { source, operation, origin } = resolved;
      const policy = access(owner, source, operation.name);
      if (!matchesPolicy(operation, source, policy)) return false;
      const schema = origin.schema === 'input' ? policy.definition.input : policy.definition.materialized?.[origin.schema];
      if (!schema) return false;
      const readable = origin.schema === 'input' ? canReadUnstructuredOutput : canReadMaterializedOutput;
      // Transfers intersect original source authority and destination visibility.
      return readable(schema, policy.context) && readable(schema, target);
    } catch (error) {
      if (error instanceof DomainError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  };
  const projectMaterialized = async (
    owner: string,
    row: ResourceRow,
    value: ResourceData,
    execution?: { operation: OperationRow; phase: ExecutionPhase },
  ): Promise<ProjectedState> => {
    // Subscription snapshots have their own grants, independent of source connections.
    if (row.kind === 'subscription') return { state: sanitize(structuredClone(value)), assertCurrent() {} };
    const origins = store.origins(row);
    const resolutions = new Map<string, Promise<ResolvedOrigin | undefined>>();
    for (const entries of Object.values(origins)) {
      for (const origin of Object.values(entries)) {
        const key = JSON.stringify(origin);
        if (!resolutions.has(key)) resolutions.set(key, resolveOrigin(owner, origin));
      }
    }
    const resolved = new Map(await Promise.all([...resolutions].map(async ([key, promise]) => [key, await promise] as const)));
    const originFor = (field: keyof typeof origins, member: string) => {
      const entries = origins[field];
      return entries && Object.hasOwn(entries, member) ? entries[member] : undefined;
    };
    const ownOperation = (origin: MaterializedOrigin | undefined) => !!execution &&
      execution.operation.owner === owner && execution.operation.resource_id === row.id &&
      origin?.operation_id === execution.operation.id && origin.resource_id === row.id;
    const recoveryState = (origin: MaterializedOrigin | undefined) =>
      !!execution && execution.phase !== 'execute' && ownOperation(origin) &&
      !!origin && ['remote', 'mapping', 'cursor'].includes(origin.schema);
    // Resolve storage first. All policy decisions below are synchronous and use live grants.
    const project = (): ResourceData => {
      const data = structuredClone(value);
      const policy = audience(owner, row);
      const target = redactionContext(policy);
      if (!execution) {
        const connectorDef = registry.get(row.connector_id).definition;
        const sourceOpName = typeof data['operation'] === 'string' ? data['operation'] : undefined;
        const sourceOp = row.kind === 'source' && sourceOpName
          ? connectorDef.operations.find((op) => op.id === sourceOpName)
          : undefined;
        const config = sourceOp?.runtime === 'managed-feed' ? sourceOp.input : connectorDef.config;
        data.config = redact(data.config, config, target).data as ResourceData['config'];
      }
      const readable = (origin: MaterializedOrigin | undefined) =>
        target.includeContent !== false && readableOrigin(owner, resolved.get(JSON.stringify(origin)), target);
      for (const field of ['items', 'remote'] as const) {
        if (data[field]) data[field] = Object.fromEntries(Object.entries(data[field]).filter(([member]) => {
          const origin = originFor(field, member);
          return (field === 'remote' && recoveryState(origin)) || readable(origin);
        }));
      }
      if (Object.hasOwn(data, 'cursor')) {
        const origin = originFor('cursor', '');
        if (!recoveryState(origin) && !readable(origin)) delete data.cursor;
      }
      if (target.includeContent === false) {
        if (!execution) {
          delete data.remote;
          delete data.items;
        }
      }
      return sanitize(data);
    };
    const state = project();
    const snapshot = JSON.stringify(state);
    return { state, assertCurrent() {
      if (JSON.stringify(project()) !== snapshot) throw new DomainError('EXECUTION_POLICY_CHANGED', 403);
    } };
  };
  const project = (owner: string, row: ResourceRow, value: unknown, operation: OperationRow) => {
    const connector = registry.get(row.connector_id).definition;
    const definition = connector.operations.find(op => op.id === operation.name);
    if (!definition) throw new DomainError('OPERATION_UNSUPPORTED', 404);
    if (operation.connector_version !== connector.version || operation.policy_digest !== policyDigest(row, definition)) return null;
    if (definition.runtime === 'managed-query') {
      const result = managed.project(owner, row, value);
      return isResultEnvelope(result) ? sanitizeResultEnvelope(result, options.sanitize) : sanitize(result);
    }
    const policy = access(owner, row, operation.name);
    const outputCapability = { ...policy.capability, output: definition.output };
    return sanitize(options.redactOutput(structuredClone(value), outputCapability, policy.kind, policy.client, policy.grant));
  };
  const projectEvent = (owner: string, row: ResourceRow, type: string, value: unknown, operation: OperationRow | null) => {
    // Subscription readers own the published snapshot, not upstream configuration.
    // Apply this on delivery as well so existing encrypted events stay safe.
    if (row.kind === 'subscription' && type === 'subscription.updated' && value !== null && typeof value === 'object') {
      const { sources, ...patch } = value as Record<string, unknown>;
      return sanitize({ ...structuredClone(patch), ...(Array.isArray(sources) ? {
        sources: sources.filter((source): source is Record<string, unknown> => source !== null && typeof source === 'object' && !Array.isArray(source)).map(entry => {
          const op = typeof entry['operation'] === 'string' ? entry['operation'] : typeof entry['capability_id'] === 'string' ? entry['capability_id'] : undefined;
          return { connection_id: entry['connection_id'], connector_id: entry['connector_id'],
            ...(op ? { operation: op } : {}) };
        }),
      } : {}) });
    }
    if (row.kind !== 'subscription' && ['remote.mapped', 'content.batch'].includes(type)) {
      if (!operation) return null;
      const policy = access(owner, row, operation.name);
      if (!matchesPolicy(operation, row, policy)) return null;
      const channel = type === 'remote.mapped' ? 'mapping' : 'items';
      const schema = policy.definition.materialized?.[channel];
      if (policy.context.includeContent === false || !schema || !canReadMaterializedOutput(schema, policy.context)) return null;
    }
    return sanitize(structuredClone(value));
  };
  return {
    policyDigest,
    async project(owner: string, row: ResourceRow, value: unknown, operation: OperationRow) {
      return project(owner, row, value, operation);
    },
    projectDelivery: project,
    projectEventDelivery: projectEvent,
    projectTask(owner: string, row: ResourceRow, operation: OperationRow, attempts: OperationAttempt[], stateAt: number | null) {
      const connector = registry.get(row.connector_id).definition;
      const definition = connector.operations.find(op => op.id === operation.name);
      if (!definition) throw new DomainError('OPERATION_UNSUPPORTED', 404);
      const policy = audience(owner, row);
      const capability = definition.runtime === 'managed-query'
        ? managed.access(owner, row)?.capability : access(owner, row, operation.name).capability;
      const connection = services.connections.get(row.connection_id);
      if (!capability || !connection) throw new DomainError('CAPABILITY_FORBIDDEN', 403);
      const readable = operation.connector_version === connector.version && operation.policy_digest === policyDigest(row, definition);
      const metadata = readable && operation.result_meta !== null
        ? store.open<OperationResultMetadata>(operation.id, operation.result_meta) : null;
      const output = readable && metadata && operation.result !== null ? store.open(operation.id, operation.result) : null;
      const last = attempts.find(attempt => attempt.number === operation.attempt);
      const source: ResultEnvelope['source'] = {
        connection_id: row.connection_id, connection_label: connection.label,
        capability_id: capability.id, support: structuredClone(connection.capability_states[capability.id] ?? capability.support),
        ...(last?.source?.plugin ? { plugin: { ...last.source.plugin } } : {}),
      };
      const task = domainTaskView({ operation, resource: row, attempts, state_at: stateAt,
        max_attempts: definition.retry.max_attempts, source,
        input: readable ? options.redactOutput(store.open(operation.id, operation.input), {
          ...capability, output: definition.runtime === 'managed-query' ? capability.input : definition.input,
        }, policy.kind, policy.client, policy.grant) : null,
        output: metadata?.kind === 'host-envelope' ? project(owner, row, output, operation) : output,
        result_metadata: metadata,
      });
      const { result, ...view } = task;
      return { ...sanitize(view), result: result === null ? null : metadata?.kind === 'business'
        ? filterResultEnvelope(result, { ...capability, output: definition.output }, policy.kind, options, policy.client, policy.grant)
        : sanitizeResultEnvelope(result, options.sanitize) };
    },
    projectAdminTask(row: ResourceRow, operation: OperationRow, attempts: OperationAttempt[], stateAt: number | null): TaskView {
      const connector = registry.list().find((d) => d.id === row.connector_id);
      const definition = connector?.operations.find((op) => op.id === operation.name);
      const connection = services.connections.get(row.connection_id);
      const capabilityId =
        definition?.runtime === 'managed-query' && typeof store.data(row).config['capability_id'] === 'string'
          ? String(store.data(row).config['capability_id'])
          : operation.name;
      const capability = connection ? services.capabilities.get(connection.connector_id, capabilityId) : undefined;
      const readable =
        !!connector &&
        !!definition &&
        operation.connector_version === connector.version &&
        operation.policy_digest === policyDigest(row, definition);
      const metadata =
        readable && operation.result_meta !== null
          ? store.open<OperationResultMetadata>(operation.id, operation.result_meta)
          : null;
      const rawOutput =
        readable && metadata && operation.result !== null
          ? store.open(operation.id, operation.result)
          : null;
      const last = attempts.find((attempt) => attempt.number === operation.attempt);
      const source: ResultEnvelope['source'] = {
        connection_id: row.connection_id,
        connection_label: connection?.label ?? row.connection_id,
        capability_id: capability?.id ?? capabilityId,
        support: structuredClone(
          connection?.capability_states[capabilityId] ??
            capability?.support ?? { status: 'unverified' },
        ),
        ...(last?.source?.plugin ? { plugin: { ...last.source.plugin } } : {}),
      };
      const rawInput = readable ? store.open(operation.id, operation.input) : null;
      const redactedInput =
        readable && capability && definition
          ? options.redactOutput(
              rawInput,
              {
                ...capability,
                output: definition.runtime === 'managed-query' ? capability.input : definition.input,
              },
              'admin',
            )
          : rawInput;
      const task = domainTaskView({
        operation,
        resource: row,
        attempts,
        state_at: stateAt,
        max_attempts: Math.max(1, definition?.retry.max_attempts ?? 1),
        source,
        input: redactedInput,
        output: rawOutput,
        result_metadata: metadata,
      });
      const { result, ...view } = task;
      const projectedResult =
        result === null
          ? null
          : metadata?.kind === 'business' && capability && definition
            ? filterResultEnvelope(result, { ...capability, output: definition.output }, 'admin', options)
            : metadata?.kind === 'host-envelope' && capability
              ? filterResultEnvelope(result, capability, 'admin', options)
              : sanitizeResultEnvelope(result, options.sanitize);
      return { ...sanitize(view), result: projectedResult };
    },
    sanitizeValue: sanitize,
    projectResource: async (owner: string, row: ResourceRow, value: ResourceData) =>
      (await projectMaterialized(owner, row, value)).state,
    projectState: (owner: string, row: ResourceRow, value: ResourceData, operation: OperationRow, phase: ExecutionPhase) =>
      projectMaterialized(owner, row, value, { operation, phase }),
    async projectEvent(owner: string, row: ResourceRow, type: string, value: unknown, operation: OperationRow | null) {
      return projectEvent(owner, row, type, value, operation);
    },
  };
}
