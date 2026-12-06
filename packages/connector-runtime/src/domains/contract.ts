import { z } from 'zod';
import { Ajv, type ValidateFunction } from 'ajv';
import { assertJson } from './json.js';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { presentationSchema, capabilitySubscribableSchema, schemaForValidation, verificationPlanSchema, approvalPolicySchema, durableExecutionJsonSchema, durableExecutionPolicySchema, materializedOutputPolicySchema, materializedOutputPolicyJsonSchema, validateDurableExecutionPolicy, type MaterializedChannel } from '@owngate/core';
export type { MaterializedChannel } from '@owngate/core';
import { pluginVersionSchema } from '../version.js';
import { resolveSchemaRefs, schemaComponentsSchema, schemaComponentsJsonSchema } from '../schema-ref.js';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
// Embedded schema keywords must survive parsing, including own __proto__ entries.
const embeddedSchema = z.custom<Record<string, unknown>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value),
).transform(value => Object.fromEntries(Object.entries(value)));
const schemaOverride = (def: unknown) => {
  if (def === embeddedSchema._def) return { type: 'object' as const, additionalProperties: {} };
  if (def === materializedOutputPolicySchema._def) {
    const { $id: _id, $schema: _dialect, ...policy } = materializedOutputPolicyJsonSchema;
    return structuredClone(policy);
  }
  return ignoreOverride;
};
export const operationSchema = z
  .object({
    id,
    title: z.string().min(1).max(200).optional(),
    ...durableExecutionPolicySchema.omit({ interaction: true }).shape,
    execution: durableExecutionPolicySchema.shape.interaction,
    approval: approvalPolicySchema.optional(),
    input: embeddedSchema,
    output: embeddedSchema,
    presentation: presentationSchema.optional(),
    subscribable: capabilitySubscribableSchema.optional(),
    min_interval_seconds: z.number().int().min(10).max(86_400).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    validateDurableExecutionPolicy(value, ctx);
    if (value.subscribable && value.effect !== 'read') {
      ctx.addIssue({ code: 'custom', path: ['subscribable'], message: 'Only read operations may be subscribable' });
    }
  });
export const authDefinitionSchema = z.object({
  kind: z.enum(['none', 'bearer', 'managed_session', 'protocol']),
  recovery: z.enum(['none', 'manual']),
  refresh: z.enum(['none', 'runtime']),
}).strict();
export const authDefinitionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(authDefinitionSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.auth-definition/v1',
};
export type AuthDefinition = z.infer<typeof authDefinitionSchema>;
export const resourceDefinitionSchema = z.object({
  type: id,
  identity: z.string().min(1),
  pagination: z.enum(['none', 'cursor', 'offset']),
}).strict();
export const resourceDefinitionJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(resourceDefinitionSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.resource-definition/v1',
};
export type ResourceDefinition = z.infer<typeof resourceDefinitionSchema>;
export const connectorSchema = z
  .object({
    contract: z.literal(2),
    id: z.union([id, z.string().regex(/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9_-]{0,63}$/)]),
    version: pluginVersionSchema,
    auth: authDefinitionSchema,
    resources: z.array(resourceDefinitionSchema).min(1),
    config: embeddedSchema.default({ type: 'object' }),
    components: schemaComponentsSchema.optional(),
    verification: verificationPlanSchema.optional(),
    operations: z.array(operationSchema).min(1),
    extensions: z
      .record(z.string().regex(/^x-[a-z0-9]+[.-][a-z0-9.-]+$/, 'Extensions require an x-vendor.name namespace'),
        z.object({ version: z.number().int().positive(), data: z.unknown() }).strict())
      .default({}),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.operations.some(op => op.id.startsWith('gateway.'))) ctx.addIssue({ code: 'custom', message: 'gateway.* operation IDs are reserved for permissions' });
    const properties = v.config['properties'];
    if (properties && typeof properties === 'object' && ['allowed_endpoints', 'allow_private'].some(key => key in properties)) ctx.addIssue({ code: 'custom', message: 'Connection security fields are reserved' });
    if (new Set(v.operations.map((x) => x.id)).size !== v.operations.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate operation' });
  });
/** Public declaration schema; handler requirements remain registry checks. */
export const operationJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(operationSchema, { target: 'jsonSchema7', $refStrategy: 'none', override: schemaOverride }),
  $id: 'owngate.operation/v1',
  allOf: [
    ...(Array.isArray(durableExecutionJsonSchema['allOf']) ? structuredClone(durableExecutionJsonSchema['allOf']) : []),
    {
      if: { properties: { effect: { const: 'remote_mutation' } }, required: ['effect'] },
      then: { properties: { subscribable: false } },
    },
  ],
};
/** Structural declaration schema; cross-entry and handler checks remain registry checks. */
export const connectorJsonSchema: Record<string, unknown> = (() => {
  const { $id: _id, $schema: _dialect, ...operation } = operationJsonSchema;
  const { $id: _componentsId, $schema: _componentsDialect, ...components } = schemaComponentsJsonSchema;
  return {
    ...zodToJsonSchema(connectorSchema, {
      target: 'jsonSchema7', $refStrategy: 'none',
      override: def => def === operationSchema._def ? structuredClone(operation)
        : def === schemaComponentsSchema._def ? structuredClone(components) : schemaOverride(def),
    }),
    $id: 'owngate.connector/v2',
  };
})();
export type OperationDefinition = z.infer<typeof operationSchema>;
export type ConnectorDefinition = z.infer<typeof connectorSchema>;
export type ResourceKind = 'source' | 'subscription' | 'asset';
export const contentMediaItemSchema = z.object({
  url: z.string().min(1),
  type: z.enum(['image', 'video', 'audio']).optional(),
  mime: z.string().optional(),
  alt: z.string().optional(),
}).strict();
export type ContentMediaItem = z.infer<typeof contentMediaItemSchema>;
export const contentItemSchema = z.object({
  id: z.string().min(1), title: z.string(), text: z.string(),
  url: z.string().optional(), author: z.string().optional(), published_at: z.string().optional(),
  deleted: z.boolean().optional(), revision: z.string().optional(),
  media: z.array(contentMediaItemSchema).max(16).optional(),
  tags: z.array(z.string().min(1).max(64)).max(32).optional(),
  kind: z.string().min(1).max(40).optional(),
}).strict();
export type ContentItem = z.infer<typeof contentItemSchema>;
export interface ResourceData {
  config: Record<string, unknown>;
  items?: Record<string, ContentItem>;
  cursor?: unknown;
  remote?: Record<string, string>;
  generation?: string;
  subscription?: { source: string; sources?: string[]; contains?: string; author?: string };
  source_items?: Record<string, Record<string, ContentItem>>;
  source_namespaces?: Record<string, string>;
  [key: string]: unknown;
}
export interface ExecutionContext {
  operation_id: string;
  idempotency_key: string;
  resource_id: string;
  input: unknown;
  state: ResourceData;
  signal: AbortSignal;
  protocol(input: Record<string, unknown>): Promise<unknown>;
  request(url: string, init?: RequestInit): Promise<Response>;
  emit(type: 'mapping' | 'diagnostic', value: unknown): Promise<void>;
}
export const connectorResultSchema = z.object({
  output: z.unknown(), cursor: z.unknown().optional(),
  items: z.array(contentItemSchema).optional(),
  remote: z.record(z.string()).optional(),
}).strict().superRefine((value, ctx) => {
  if (!Object.hasOwn(value, 'output'))
    ctx.addIssue({ code: 'custom', path: ['output'], message: 'Missing output' });
});
export const connectorResultJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(connectorResultSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.connector-result/v1',
  required: ['output'],
};
export type ConnectorResult = z.infer<typeof connectorResultSchema> & { output: unknown };
export interface DomainConnector {
  definition: ConnectorDefinition;
  execute(operation: OperationDefinition, context: ExecutionContext): Promise<ConnectorResult>;
  cancel?(operation: OperationDefinition, context: ExecutionContext): Promise<boolean>;
  reconcile?(operation: OperationDefinition, context: ExecutionContext): Promise<ConnectorResult | null>;
}
export class DomainError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    readonly retry_after_ms?: number,
  ) {
    super(code);
  }
}
/** Preserve the admitted JSON value independently of subsequent caller mutations. */
export function snapshotOperationInput(value: unknown): unknown {
  try {
    assertJson(value);
    return structuredClone(value);
  } catch {
    throw new DomainError('SCHEMA_INVALID');
  }
}

function assertJsonDeclaration(value: unknown): void {
  try {
    assertJson(value);
  } catch {
    throw new Error('Connector declarations must contain only JSON values');
  }
}

function freezeDeclaration(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeDeclaration(child);
  Object.freeze(value);
}

export class DomainRegistry {
  private extensions = new Map<string, { version: number; schema: Record<string, unknown> }>();
  registerExtension(name: string, version: number, schema: Record<string, unknown>) {
    if (
      !/^x-[a-z0-9]+[.-][a-z0-9.-]+$/.test(name) ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      this.extensions.has(name)
    )
      throw new Error('Invalid extension registration');
    assertJsonDeclaration(schema);
    const snapshot = structuredClone(schema);
    this.compile(snapshot);
    this.extensions.set(name, { version, schema: snapshot });
  }
  private entries = new Map<string, DomainConnector>();
  private validators = new WeakMap<Record<string, unknown>, ValidateFunction>();
  private compile(schema: Record<string, unknown>): ValidateFunction {
    let validate = this.validators.get(schema);
    if (!validate) {
      validate = new Ajv({ strict: false, allErrors: true }).compile(schemaForValidation(schema));
      this.validators.set(schema, validate);
    }
    return validate;
  }
  register(connector: DomainConnector): void {
    assertJsonDeclaration(connector.definition);
    const declared = connectorSchema.parse(structuredClone(connector.definition));
    const schemas = declared.components?.schemas ?? {};
    // Revalidate after expansion so shared config cannot hide reserved host fields.
    const definition = connectorSchema.parse({
      ...declared,
      config: resolveSchemaRefs(declared.config, schemas),
      operations: declared.operations.map(operation => ({ ...operation,
        input: resolveSchemaRefs(operation.input, schemas),
        output: resolveSchemaRefs(operation.output, schemas),
        ...(operation.materialized ? { materialized: Object.fromEntries(
          Object.entries(operation.materialized).map(([channel, schema]) => [channel, resolveSchemaRefs(schema!, schemas)]),
        ) } : {}),
      })),
    });
    if (this.entries.has(definition.id)) throw new Error('Duplicate connector');
    for (const [name, value] of Object.entries(definition.extensions)) {
      const extension = this.extensions.get(name);
      if (!extension || extension.version !== value.version)
        throw new Error('Unsupported extension version: ' + name);
      this.validate(extension.schema, value.data);
    }
    this.compile(definition.config);
    if (typeof connector.execute !== 'function')
      throw new Error('Execution requires a handler');
    if (connector.cancel !== undefined && typeof connector.cancel !== 'function')
      throw new Error('Invalid cancellation handler');
    if (connector.reconcile !== undefined && typeof connector.reconcile !== 'function')
      throw new Error('Invalid reconciliation handler');
    for (const op of definition.operations) {
      if (op.cancel === 'remote' && typeof connector.cancel !== 'function')
        throw new Error('Remote cancellation requires a handler');
      if (op.idempotency === 'reconcile' && typeof connector.reconcile !== 'function')
        throw new Error('Reconciliation requires a handler');
    }
    for (const op of definition.operations) {
      this.compile(op.input);
      this.compile(op.output);
      for (const schema of Object.values(op.materialized ?? {})) this.compile(schema!);
    }
    freezeDeclaration(definition);
    const registered = {
      definition,
      execute: connector.execute.bind(connector),
      ...(connector.cancel === undefined ? {} : { cancel: connector.cancel.bind(connector) }),
      ...(connector.reconcile === undefined ? {} : { reconcile: connector.reconcile.bind(connector) }),
    };
    Object.defineProperty(registered, 'definition', { writable: false, configurable: false });
    this.entries.set(definition.id, registered);
  }
  unregister(id: string): void {
    this.entries.delete(id);
  }
  get(id: string): DomainConnector {
    const c = this.entries.get(id);
    if (!c) throw new DomainError('CONNECTOR_UNAVAILABLE', 404);
    return c;
  }
  list(): ConnectorDefinition[] {
    return [...this.entries.values()].map((x) => x.definition);
  }
  validateMaterialized(operation: OperationDefinition, channel: MaterializedChannel, value: unknown): void {
    if (!operation.materialized || !Object.hasOwn(operation.materialized, channel))
      throw new DomainError('MATERIALIZED_OUTPUT_UNDECLARED');
    this.validate(operation.materialized[channel]!, value);
  }
  validateResult(operation: OperationDefinition, result: ConnectorResult): void {
    this.validate(operation.output, result.output);
    for (const channel of ['items', 'cursor', 'remote'] as const)
      if (Object.hasOwn(result, channel)) this.validateMaterialized(operation, channel, result[channel]);
  }
  validate(schema: Record<string, unknown>, value: unknown): void {
    if (!this.compile(schema)(value)) throw new DomainError('SCHEMA_INVALID');
  }
}
