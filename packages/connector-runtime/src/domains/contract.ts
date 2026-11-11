import { z } from 'zod';
import { Ajv } from 'ajv';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
export const operationSchema = z
  .object({
    id,
    domain: z.enum(['query', 'sync', 'conversation']),
    execution: z.enum(['request', 'stream', 'receive']),
    effect: z.enum(['read', 'remote_mutation']),
    idempotency: z.enum(['none', 'native', 'reconcile']),
    cancel: z.enum(['local', 'remote']),
    concurrency: z.enum(['resource', 'connection']),
    runtime: id,
    input: z.record(z.unknown()),
    output: z.record(z.unknown()),
    cache: z
      .object({ ttl_ms: z.number().int().min(0).max(86400000), coalesce: z.boolean() })
      .strict()
      .nullable()
      .default(null),
    retry: z
      .object({
        max_attempts: z.number().int().min(1).max(5),
        delay_ms: z.number().int().min(100).max(86400000),
      })
      .strict(),
    features: z
      .array(
        z.enum(['attachments', 'models', 'history_import', 'revision', 'backfill', 'push', 'remote_history']),
      )
      .default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.effect !== 'read' && v.cache)
      ctx.addIssue({ code: 'custom', message: 'Mutations cannot be cached or coalesced' });
    if (v.effect !== 'read' && v.retry.max_attempts !== 1)
      ctx.addIssue({ code: 'custom', message: 'Mutations cannot be automatically resent' });
  });
export const connectorSchema = z
  .object({
    contract: z.literal(2),
    id,
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    auth: z
      .object({
        kind: z.enum(['none', 'bearer', 'managed_session', 'protocol']),
        recovery: z.enum(['none', 'manual']),
        refresh: z.enum(['none', 'runtime']),
      })
      .strict(),
    resources: z
      .array(
        z
          .object({ type: id, identity: z.string().min(1), pagination: z.enum(['none', 'cursor', 'offset']) })
          .strict(),
      )
      .min(1),
    config: z.record(z.unknown()).default({ type: 'object' }),
    operations: z.array(operationSchema).min(1),
    extensions: z
      .record(z.object({ version: z.number().int().positive(), data: z.unknown() }).strict())
      .default({}),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.operations.some(op => op.id.startsWith('gateway.'))) ctx.addIssue({ code: 'custom', message: 'gateway.* operation IDs are reserved for permissions' });
    const properties = v.config['properties'] as Record<string, unknown> | undefined;
    if (properties && ['allowed_endpoints', 'allow_private'].some(key => key in properties)) ctx.addIssue({ code: 'custom', message: 'Connection security fields are reserved' });
    if (new Set(v.operations.map((x) => x.id)).size !== v.operations.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate operation' });
    if (Object.keys(v.extensions).some((key) => !/^x-[a-z0-9]+[.-][a-z0-9.-]+$/.test(key)))
      ctx.addIssue({ code: 'custom', message: 'Extensions require an x-vendor.name namespace' });
  });
export type OperationDefinition = z.infer<typeof operationSchema>;
export type ConnectorDefinition = z.infer<typeof connectorSchema>;
export type ResourceKind = 'source' | 'subscription' | 'conversation' | 'attachment' | 'asset';
export interface ContentItem {
  id: string;
  title: string;
  text: string;
  url?: string;
  author?: string;
  published_at?: string;
  deleted?: boolean;
  revision?: string;
}
export interface Message {
  id: string;
  role: 'system' | 'user' | 'assistant';
  text: string;
  at: string;
  attachments?: string[];
  remote_id?: string;
}
export interface ResourceData {
  config: Record<string, unknown>;
  items?: Record<string, ContentItem>;
  cursor?: unknown;
  messages?: Message[];
  remote?: Record<string, string>;
  generation?: string;
  subscription?: { source: string; sources?: string[]; contains?: string; author?: string };
  source_items?: Record<string, Record<string, ContentItem>>;
  source_namespaces?: Record<string, string>;
  attachment?: { name: string; mime: string; base64: string };
  [key: string]: unknown;
}
export interface ExecutionContext {
  operation_id: string;
  idempotency_key: string;
  resource_id: string;
  input: Record<string, unknown>;
  state: ResourceData;
  signal: AbortSignal;
  protocol(input: Record<string, unknown>): Promise<unknown>;
  attachment(id: string): Promise<{ name: string; mime: string; base64: string }>;
  request(url: string, init?: RequestInit): Promise<Response>;
  emit(type: 'delta' | 'mapping' | 'diagnostic', value: unknown): Promise<void>;
}
export interface ConnectorResult {
  output: unknown;
  reply?: string;
  cursor?: unknown;
  items?: ContentItem[];
  messages?: Message[];
  remote?: Record<string, string>;
}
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
    this.validator.compile(schema);
    this.extensions.set(name, { version, schema });
  }
  private entries = new Map<string, DomainConnector>();
  private validator = new Ajv({ strict: false, allErrors: true });
  register(connector: DomainConnector): void {
    const definition = connectorSchema.parse(connector.definition);
    if (this.entries.has(definition.id)) throw new Error('Duplicate connector');
    for (const [name, value] of Object.entries(definition.extensions)) {
      const extension = this.extensions.get(name);
      if (!extension || extension.version !== value.version)
        throw new Error('Unsupported extension version: ' + name);
      this.validate(extension.schema, value.data);
    }
    this.validator.compile(definition.config);
    for (const op of definition.operations) {
      if (op.cancel === 'remote' && !connector.cancel)
        throw new Error('Remote cancellation requires a handler');
      if (op.idempotency === 'reconcile' && !connector.reconcile)
        throw new Error('Reconciliation requires a handler');
    }
    for (const op of definition.operations) {
      this.validator.compile(op.input);
      this.validator.compile(op.output);
    }
    this.entries.set(definition.id, { ...connector, definition });
  }
  get(id: string): DomainConnector {
    const c = this.entries.get(id);
    if (!c) throw new DomainError('CONNECTOR_UNAVAILABLE', 404);
    return c;
  }
  list(): ConnectorDefinition[] {
    return [...this.entries.values()].map((x) => x.definition);
  }
  validate(schema: Record<string, unknown>, value: unknown): void {
    if (!this.validator.validate(schema, value)) throw new DomainError('SCHEMA_INVALID');
  }
}
