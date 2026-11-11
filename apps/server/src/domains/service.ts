import { subscriptionSources, subscriptionSnapshot, type SubscriptionSource } from './subscriptions.js';
import { ACCOUNT } from './subscriptions.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { RawStatement } from '@owngate/db';
import {
  DomainError,
  DomainRegistry,
  type ConnectorResult,
  type ExecutionContext,
  type ResourceData,
  type ResourceKind,
  type OperationDefinition,
} from './contract.js';
import {
  DomainStore,
  canonical,
  hash,
  type OperationRow,
  type ResourceRow,
} from './store.js';
export interface DomainDeps {
  store: DomainStore;
  registry: DomainRegistry;
  configuration?(connection: string): Record<string, unknown>;
  observe?(
    connection: string,
    operation: string,
    state: string,
    error: string | null,
  ): Promise<void>;
  connections?(): Array<{ id: string; label: string; connector_ids: string[] }>;
  authorize(
    client: string,
    connection: string,
    resource: string,
    right: string,
  ): Promise<void>;
  project?(
    owner: string,
    resource: ResourceRow,
    value: unknown,
  ): Promise<unknown>;
  binding(connection: string, connector: string): Promise<void>;
  protocol(
    runtime: string,
    owner: string,
    connection: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  request(
    connection: string,
    connector: string,
    url: string,
    init: RequestInit,
  ): Promise<Response>;
  audit(owner: string, action: string, target: string): Promise<void>;
  lease_ms?: number;
  now?: () => number;
}
const terminal = new Set([
  'success',
  'failed',
  'cancelled',
  'unknown',
  'needs_auth',
  'needs_human',
  'revoked',
]);
export class DomainService {
  readonly store: DomainStore;
  readonly registry: DomainRegistry;
  private active = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private now: () => number;
  private leaseMs: number;
  constructor(private deps: DomainDeps) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.now = deps.now ?? Date.now;
    this.leaseMs = deps.lease_ms ?? 30000;
  }
  async authorize(owner: string, resource: ResourceRow, right: string) {
    if (resource.kind !== 'subscription')
      await this.deps.binding(resource.connection_id, resource.connector_id);
    await this.deps.authorize(
      owner,
      resource.connection_id,
      resource.id,
      right,
    );
  }
  private lockKey(r: ResourceRow, name: string) {
    return this.definition(r, name).concurrency === 'connection'
      ? 'connection:' + r.connection_id
      : r.id;
  }
  private definition(row: ResourceRow, name: string): OperationDefinition {
    const op = this.registry
      .get(row.connector_id)
      .definition.operations.find((x) => x.id === name);
    if (!op) throw new DomainError('OPERATION_UNSUPPORTED', 404);
    return op;
  }
  async discover(owner: string) {
    const connections = [];
    for (const connection of this.deps.connections?.() ?? []) {
      try {
        await this.deps.authorize(owner, connection.id, '*', 'read');
        connections.push(connection);
      } catch {}
    }
    return { contract: 2, connectors: this.registry.list(), connections };
  }
  async create(
    owner: string,
    body: {
      connection_id: string;
      label?: string | undefined;
      connector_id: string;
      kind: ResourceKind;
      config?: Record<string, unknown> | undefined;
      interval_ms?: number | undefined;
      source?: string | undefined;
      contains?: string | undefined;
      author?: string | undefined;
      operation?: string | undefined;
    },
    internalId?: string,
  ) {
    await this.deps.authorize(
      owner,
      body.connection_id,
      '*',
      'create:' + body.kind,
    );
    const connector = this.registry.get(body.connector_id);
    await this.deps.binding(body.connection_id, body.connector_id);
    if (body.kind !== 'subscription' && body.kind !== 'attachment')
      this.registry.validate(connector.definition.config, body.config ?? {});
    if (
      ![
        'source',
        'subscription',
        'conversation',
        'asset',
        'attachment',
      ].includes(body.kind)
    )
      throw new DomainError('RESOURCE_KIND_INVALID');
    if (
      body.kind === 'source' &&
      !connector.definition.operations.some((x) => x.domain === 'sync')
    )
      throw new DomainError('SYNC_UNSUPPORTED');
    if (
      body.kind === 'conversation' &&
      !connector.definition.operations.some((x) => x.domain === 'conversation')
    )
      throw new DomainError('CONVERSATION_UNSUPPORTED');
    if (
      body.interval_ms !== undefined &&
      (!Number.isSafeInteger(body.interval_ms) || body.interval_ms < 1000)
    )
      throw new DomainError('INTERVAL_INVALID');
    if (body.kind === 'subscription') {
      if (!body.source) throw new DomainError('SOURCE_REQUIRED');
      const source = await this.store.resource(body.source);
      await this.authorize(owner, source, 'subscribe');
      if (
        source.kind !== 'source' ||
        source.connection_id !== body.connection_id ||
        source.connector_id !== body.connector_id
      )
        throw new DomainError('SOURCE_INVALID');
    }
    const id = internalId ?? 'res_' + randomUUID();
    const data: ResourceData = {
      ...(body.label ? { label: body.label } : {}),
      config: body.config ?? {},
      ...(body.operation ? { operation: body.operation } : {}),
      ...(internalId && body.kind !== 'conversation' ? { internal: true } : {}),
      ...(['source', 'subscription'].includes(body.kind) ? { items: {} } : {}),
      ...(body.kind === 'conversation' ? { messages: [], remote: {} } : {}),
      ...(body.source
        ? {
            subscription: {
              source: body.source,
              ...(body.contains ? { contains: body.contains } : {}),
              ...(body.author ? { author: body.author } : {}),
            },
          }
        : {}),
    };
    if (body.kind === 'subscription' && body.source)
      data.items =
        this.store.data(await this.store.resource(body.source)).items ?? {};
    if (body.kind === 'attachment') {
      const c = body.config ?? {};
      if (
        typeof c['base64'] !== 'string' ||
        typeof c['name'] !== 'string' ||
        typeof c['mime'] !== 'string' ||
        Buffer.byteLength(c['base64']) > 1400000 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(c['base64'])
      )
        throw new DomainError('ATTACHMENT_INVALID');
      data.attachment = {
        name: c['name'],
        mime: c['mime'],
        base64: c['base64'],
      };
      data.config = {};
    }
    try {
      await this.store.db.rawTransaction([
        {
          sql: 'INSERT INTO og_resources(id,connection_id,connector_id,kind,owner,data,interval_ms,due) VALUES(?,?,?,?,?,?,?,?)',
          params: [
            id,
            body.connection_id,
            body.connector_id,
            body.kind,
            owner,
            this.store.seal(id, data),
            body.interval_ms ?? 0,
            this.now(),
          ],
        },
        this.store.event(id, null, 'resource.created', { kind: body.kind }),
      ]);
    } catch (error) {
      if (
        !internalId ||
        !(
          await this.store.db.rawQuery(
            'SELECT id FROM og_resources WHERE id=?',
            [id],
          )
        ).length
      )
        throw error;
    }
    await this.deps.audit(owner, 'resource.created', id);
    return { id };
  }
  isConnector(id: string) {
    return this.registry.list().some((d) => d.id === id && !d.operations.every(op => op.runtime === 'managed-feed'));
  }
  private connectionConfig(
    connection: string,
    overrides: Record<string, unknown> = {},
  ) {
    const config = {
      ...(this.deps.configuration?.(connection) ?? {}),
      ...overrides,
    };
    const definition = this.registry.list().find(d => d.id === this.deps.connections?.().find(c => c.id === connection)?.connector_ids[0]);
    if (definition?.operations.every(op => op.runtime === 'managed-feed')) {
      const properties = definition.config['properties'] as Record<string, { default?: unknown }>;
      return Object.fromEntries(Object.entries(properties ?? {}).flatMap(([key, schema]) => {
        const value = config[key] ?? schema.default;
        return value === undefined ? [] : [[key, value]];
      }));
    }
    for (const key of ['allowed_endpoints', 'allow_private'])
      delete config[key];
    return config;
  }
  async invoke(
    owner: string,
    connection: string,
    connector: string,
    operation: string,
    input: Record<string, unknown>,
    key?: string,
    noCache = false,
    resourceId?: string,
  ) {
    const op = this.registry.get(connector).definition.operations.find(o => o.id === operation);
    if (!op) throw new DomainError('OPERATION_UNSUPPORTED');
    if (op.effect !== 'read' && !key) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED');
    if (key !== undefined && (!key.trim() || key.length > 200)) throw new DomainError('IDEMPOTENCY_KEY_INVALID');
    if (noCache && op.effect !== 'read') throw new DomainError('CACHE_POLICY_INVALID');
    await this.deps.binding(connection, connector);
    await this.deps.authorize(owner, connection, '*', 'execute:' + operation);
    this.registry.validate(op.input, input);
    if (resourceId) {
      const resource = await this.store.resource(resourceId);
      if (resource.connection_id !== connection || resource.connector_id !== connector)
        throw new DomainError('RESOURCE_CONNECTION_MISMATCH');
      return { ...(await this.submit(owner, resourceId, operation, input, key ?? (noCache ? randomUUID() : undefined))), resource_id: resourceId };
    }
    const config = this.connectionConfig(connection);
    const id =
      'scope_' +
      hash(canonical({ owner, connection, connector, operation, ...(op.domain === 'query' && op.effect === 'read' ? { config } : { key: key ?? randomUUID() }) }));
    if (
      !(
        await this.store.db.rawQuery('SELECT id FROM og_resources WHERE id=?', [
          id,
        ])
      ).length
    )
      await this.create(
        owner,
        {
          connection_id: connection,
          connector_id: connector,
          kind: op.domain === 'conversation' ? 'conversation' : op.domain === 'sync' ? 'source' : 'asset',
          config,
          operation,
        },
        id,
      );
    return {
      ...(await this.submit(
        owner,
        id,
        operation,
        input,
        key ?? (noCache ? randomUUID() : undefined),
      )),
      resource_id: id,
    };
  }
  private async prepareSubscriptionSource(owner: string, body: SubscriptionSource, interval: number, create = true) {
    const operation = this.registry
      .get(body.connector_id)
      .definition.operations.find(
        (op) =>
          op.domain === 'sync' &&
          op.execution !== 'receive' &&
          (!body.operation || body.operation === op.id),
      );
    if (!operation) throw new DomainError('SYNC_UNSUPPORTED');
    await this.deps.binding(body.connection_id, body.connector_id);
    if (owner !== ACCOUNT) {
      await this.deps.authorize(owner, body.connection_id, '*', 'subscribe');
      await this.deps.authorize(
        owner,
        body.connection_id,
        '*',
        'execute:' + operation.id,
      );
      // A delegated creator cannot replace the administrator-configured source or endpoint.
      const configured = this.connectionConfig(body.connection_id);
      const managedFeed = this.registry.get(body.connector_id).definition.operations.every(op => op.runtime === 'managed-feed');
      for (const [key, value] of Object.entries(body.config ?? {}))
        if (!managedFeed && canonical(value) !== canonical(configured[key] ?? null))
          throw new DomainError('SOURCE_SCOPE_FORBIDDEN', 403);
    }
    const sourceDefinition = this.registry.get(body.connector_id).definition;
    if (sourceDefinition.operations.every(op => op.runtime === 'managed-feed'))
      this.registry.validate(sourceDefinition.config, body.config ?? {});
    const config = this.connectionConfig(body.connection_id, body.config);
    this.registry.validate(sourceDefinition.config, config);
    const source =
      'source_' +
      hash(
        canonical({
          connection: body.connection_id,
          connector: body.connector_id,
          operation: operation.id,
          config,
        }),
      );
    if (create) await this.create(
      ACCOUNT,
      {
        ...body,
        kind: 'source',
        config,
        operation: operation.id,
        interval_ms: interval,
      },
      source,
    );
    return { id: source, body, config, operation: operation.id };
  }
  private async prepareSubscriptionSources(owner: string, sources: SubscriptionSource[], interval: number) {
    if (!sources.length || sources.length > 50) throw new DomainError('SUBSCRIPTION_SOURCES_INVALID');
    // Validate every binding and permission before writing any source.
    const prepared = await Promise.all(sources.map(source => this.prepareSubscriptionSource(owner, source, interval, false)));
    if (new Set(prepared.map(source => source.id)).size !== prepared.length)
      throw new DomainError('DUPLICATE_SUBSCRIPTION_SOURCE');
    for (const source of sources) await this.prepareSubscriptionSource(owner, source, interval);
    return prepared;
  }
  async subscribe(owner: string, body: {
    connection_id?: string | undefined;
    connector_id?: string | undefined;
    operation?: string | undefined;
    config?: Record<string, unknown> | undefined;
    sources?: SubscriptionSource[] | undefined;
    label?: string | undefined;
    interval_ms?: number | undefined;
    contains?: string | undefined;
    author?: string | undefined;
  }) {
    const interval = body.interval_ms ?? 300000;
    if (!Number.isSafeInteger(interval) || interval < 1000) throw new DomainError('INTERVAL_INVALID');
    if (body.sources && (body.connection_id || body.connector_id || body.operation || body.config))
      throw new DomainError('SUBSCRIPTION_SOURCES_AMBIGUOUS');
    const inputs = body.sources ?? (body.connection_id && body.connector_id ? [{ connection_id: body.connection_id, connector_id: body.connector_id, operation: body.operation, config: body.config }] : []);
    const prepared = await this.prepareSubscriptionSources(owner, inputs, interval);
    const first = prepared[0]!;
    const subscription = await this.create(ACCOUNT, {
      ...body, ...first.body, kind: 'subscription', source: first.id, config: {}, interval_ms: interval,
    });
    const row = await this.store.resource(subscription.id);
    const data = this.store.data(row);
    if (body.sources) {
      data.subscription!.sources = prepared.map(source => source.id);
      data.source_items = {};
      data.source_namespaces = Object.fromEntries(prepared.map(source => [source.id, source.body.connection_id]));
      for (const source of prepared) data.source_items[source.id] = this.store.data(await this.store.resource(source.id)).items ?? {};
      subscriptionSnapshot(data);
    }
    await this.store.db.rawTransaction([
      this.store.update(row, data),
      ...prepared.map(source => ({
        sql: 'INSERT INTO og_subscription_delegations(subscription_id,source_id,created_by) VALUES(?,?,?)',
        params: [subscription.id, source.id, owner],
      })),
      ...(['read', 'manage'] as const).filter(() => owner !== ACCOUNT).map(right => ({
        sql: 'INSERT INTO og_subscription_grants(subscription_id,client_id,right) VALUES(?,?,?)',
        params: [subscription.id, owner, right],
      })),
      ...prepared.map(source => ({
        sql: 'UPDATE og_resources SET interval_ms=MIN(interval_ms,?),enabled=1,due=MIN(due,?) WHERE id=?',
        params: [interval, this.now(), source.id],
      })),
      this.store.event(subscription.id, null, 'subscription.delegated', { created_by: owner, sources: prepared.map(s => s.id) }),
    ]);
    await this.deps.audit(owner, 'subscription.created', subscription.id);
    return subscription;
  }

  async openConversation(
    owner: string,
    connection: string,
    connector: string,
    label?: string,
  ) {
    return this.create(owner, {
      connection_id: connection,
      connector_id: connector,
      kind: 'conversation',
      config: this.connectionConfig(connection),
      ...(label ? { label } : {}),
    });
  }
  async read(owner: string, id: string) {
    const row = await this.store.resource(id);
    await this.authorize(owner, row, 'read');
    if (row.kind === 'attachment')
      await this.authorize(owner, row, 'attachments');
    if (row.kind === 'conversation')
      await this.authorize(owner, row, 'history');
    let feedCredentials: Array<{ id: string; revoked: number }> | undefined;
    if (row.kind === 'subscription') {
      try {
        await this.authorize(owner, row, 'feed');
        feedCredentials = (await this.store.db.rawQuery(
          'SELECT t.hash AS id,t.revoked,t.owner AS issued_by,i.label,i.created,i.token_hint FROM og_feed_tokens t LEFT JOIN og_feed_issuers i ON i.hash=t.hash WHERE t.subscription_id=?',
          [id],
        )) as Array<{ id: string; revoked: number }>;
      } catch (error) {
        if (
          !(error instanceof DomainError) ||
          error.code !== 'RESOURCE_FORBIDDEN'
        )
          throw error;
      }
    }
    const data = this.store.data(row);
    if (row.kind === 'subscription') {
      await this.authorize(owner, row, 'read');
      data['sources'] = await Promise.all(subscriptionSources(data).map(async id => {
        const source = await this.store.resource(id);
        return { connection_id: source.connection_id, connector_id: source.connector_id, operation: this.store.data(source)['operation'], ...(owner === ACCOUNT ? { config: this.store.data(source).config } : {}) };
      }));
    }

    if (row.kind === 'subscription') { delete data.source_items; delete data.source_namespaces; }
    if (row.kind === 'subscription')
      data.items = Object.fromEntries(
        (await this.subscriptionItems(owner, row)).map((item) => [
          item.id,
          item,
        ]),
      );
    return {
      ...(feedCredentials ? { feed_credentials: feedCredentials } : {}),
      id: row.id,
      kind: row.kind,
      revision: row.revision,
      enabled: !!row.enabled,
      data,
    };
  }
  async events(owner: string, id: string, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0)
      throw new DomainError('CURSOR_INVALID');
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'events');
    await this.authorize(owner, r, 'read');
    if (r.kind === 'conversation') await this.authorize(owner, r, 'history');
    const events = await this.store.events(id, after);
    await this.authorize(owner, r, 'events');
    await this.authorize(owner, r, 'read');
    if (r.kind === 'conversation') await this.authorize(owner, r, 'history');
    return Promise.all(
      events.map(async (event) => ({
        ...event,
        data:
          event.type === 'operation.result'
            ? ((await this.deps.project?.(owner, r, event.data)) ?? event.data)
            : event.data,
      })),
    );
  }
  async submit(
    owner: string,
    id: string,
    name: string,
    input: Record<string, unknown>,
    key?: string,
  ) {
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'execute:' + name);
    if (!r.enabled) throw new DomainError('RESOURCE_DISABLED', 409);
    const op = this.definition(r, name);
    if (op.domain === 'conversation') await this.authorize(owner, r, 'history');
    this.registry.validate(op.input, input);
    if (
      (op.domain === 'sync' && r.kind !== 'source') ||
      (op.domain === 'conversation' && r.kind !== 'conversation') ||
      (op.domain === 'query' && r.kind !== 'asset')
    )
      throw new DomainError('RESOURCE_KIND_MISMATCH');
    if (op.effect !== 'read' && !key)
      throw new DomainError('IDEMPOTENCY_KEY_REQUIRED');
    if (key && (key.length > 200 || !key.trim()))
      throw new DomainError('IDEMPOTENCY_KEY_INVALID');
    const requestKey = key ?? randomUUID(),
      fingerprint = hash(canonical({ name, input }));
    const previous = (await this.store.db.rawQuery(
      'SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND request_key=?',
      [owner, id, requestKey],
    )) as OperationRow[];
    if (previous[0]) {
      if (previous[0].fingerprint !== fingerprint)
        throw new DomainError('IDEMPOTENCY_CONFLICT', 409);
      return { id: previous[0].id, state: previous[0].state };
    }
    if (op.effect === 'read' && op.cache && !key) {
      const candidates = (await this.store.db.rawQuery(
        "SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND fingerprint=? AND connector_version=? AND (state='success' OR state IN ('pending','running')) ORDER BY created DESC LIMIT 10",
        [
          owner,
          id,
          fingerprint,
          this.registry.get(r.connector_id).definition.version,
        ],
      )) as OperationRow[];
      const cached = candidates.find((candidate) =>
        candidate.state === 'success'
          ? candidate.created + op.cache!.ttl_ms > this.now()
          : op.cache!.coalesce,
      );
      if (cached) {
        await this.authorize(owner, r, 'read');
        return { id: cached.id, state: cached.state };
      }
    }
    const state = this.store.data(r);
    if (op.domain === 'conversation') {
      if (state.generation) throw new DomainError('GENERATION_ACTIVE', 409);
      const attachments = input['attachments'];
      if (attachments !== undefined) {
        if (
          !op.features.includes('attachments') ||
          !Array.isArray(attachments) ||
          attachments.length > 10
        )
          throw new DomainError('ATTACHMENTS_UNSUPPORTED');
        for (const aid of attachments) {
          if (typeof aid !== 'string')
            throw new DomainError('ATTACHMENT_INVALID');
          const ar = await this.store.resource(aid);
          await this.authorize(owner, ar, 'attachments');
          if (ar.kind !== 'attachment' || ar.connection_id !== r.connection_id)
            throw new DomainError('ATTACHMENT_INVALID');
        }
      }
      if (input['model'] && !op.features.includes('models'))
        throw new DomainError('MODEL_SELECTION_UNSUPPORTED');
    }
    const oid = 'op_' + randomUUID();
    const writes: RawStatement[] = [
      {
        sql: `INSERT INTO og_operations(id,owner,resource_id,name,connector_version,effect,coalescible,state,request_key,fingerprint,input,due,created) VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?,?)`,
        params: [
          oid,
          owner,
          id,
          name,
          this.registry.get(r.connector_id).definition.version,
          op.effect,
          op.effect === 'read' && op.cache?.coalesce && !key ? 1 : 0,
          requestKey,
          fingerprint,
          this.store.seal(oid, input),
          this.now(),
          this.now(),
        ],
      },
      this.store.event(id, oid, 'operation.accepted', { name }),
    ];
    if (op.domain === 'conversation') {
      state.generation = oid;
      state.messages ??= [];
      state.messages.push({
        id: randomUUID(),
        role: 'user',
        text: String(input['text'] ?? ''),
        at: new Date(this.now()).toISOString(),
        ...(Array.isArray(input['attachments'])
          ? { attachments: input['attachments'] as string[] }
          : {}),
      });
      state.messages.push({
        id: oid,
        role: 'assistant',
        text: '',
        at: new Date(this.now()).toISOString(),
      });
      writes.push(this.store.update(r, state));
    }
    try {
      await this.store.db.rawTransaction(writes);
    } catch (error) {
      const [same] = (await this.store.db.rawQuery(
        'SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND request_key=?',
        [owner, id, requestKey],
      )) as OperationRow[];
      if (same) {
        if (same.fingerprint !== fingerprint)
          throw new DomainError('IDEMPOTENCY_CONFLICT', 409);
        return { id: same.id, state: same.state };
      }
      if (op.effect === 'read' && op.cache?.coalesce && !key) {
        const [shared] = (await this.store.db.rawQuery(
          "SELECT * FROM og_operations WHERE owner=? AND resource_id=? AND connector_version=? AND fingerprint=? AND coalescible=1 AND state IN ('pending','running')",
          [
            owner,
            id,
            this.registry.get(r.connector_id).definition.version,
            fingerprint,
          ],
        )) as OperationRow[];
        if (shared) return { id: shared.id, state: shared.state };
      }
      throw error;
    }
    await this.deps.audit(owner, 'operation.accepted', oid);
    return { id: oid, state: 'pending' };
  }
  async operation(owner: string, id: string) {
    const op = await this.store.operation(id);
    if (op.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    const r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'read');
    await this.authorize(owner, r, 'execute:' + op.name);
    if (r.kind === 'conversation') await this.authorize(owner, r, 'history');
    const attempts = await this.store.db.rawQuery(
      'SELECT number,started,finished,state FROM og_attempts WHERE operation_id=? ORDER BY number',
      [op.id],
    );
    const diagnostics = await this.store.db.rawQuery(
      'SELECT code,at FROM og_diagnostics WHERE operation_id=? ORDER BY id DESC LIMIT 100',
      [op.id],
    );
    await this.authorize(owner, r, 'read');
    await this.authorize(owner, r, 'execute:' + op.name);
    if (r.kind === 'conversation') await this.authorize(owner, r, 'history');
    return {
      id: op.id,
      name: op.name,
      effect: op.effect,
      state: op.state,
      attempt: op.attempt,
      attempts,
      diagnostics,
      error: op.error,
      result: op.result
        ? ((await this.deps.project?.(
            owner,
            r,
            this.store.open(op.id, op.result),
          )) ?? this.store.open(op.id, op.result))
        : null,
    };
  }
  async cancel(owner: string, id: string) {
    const op = await this.store.operation(id);
    if (op.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    const r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'execute:' + op.name);
    const connector = this.registry.get(r.connector_id),
      definition = this.definition(r, op.name);
    if (
      terminal.has(op.state) &&
      !(
        definition.cancel === 'remote' &&
        ['unknown', 'needs_auth', 'needs_human'].includes(op.state)
      )
    )
      return this.operation(owner, id);
    let confirmed = false;
    if (
      ['running', 'unknown', 'needs_auth', 'needs_human'].includes(op.state) &&
      definition.cancel === 'remote' &&
      connector.cancel
    ) {
      confirmed = await connector.cancel(
        definition,
        this.context(op, r, new AbortController()),
      );
    }
    this.active.get(id)?.abort();
    const state =
      op.state === 'pending' || op.effect === 'read' || confirmed
        ? 'cancelled'
        : 'unknown';
    try {
      await this.finish(
        op,
        await this.store.resource(r.id),
        state,
        null,
        confirmed ? 'REMOTE_CANCELLED' : 'LOCAL_CANCEL_REMOTE_UNCONFIRMED',
        true,
      );
    } catch {
      const current = await this.store.operation(id);
      if (!terminal.has(current.state))
        throw new DomainError('CANCEL_RACE_RETRY', 409);
    }
    return this.operation(owner, id);
  }

  private fence(op: OperationRow): RawStatement {
    return {
      sql: 'UPDATE og_operations SET expires=expires WHERE id=? AND state=? AND lease IS ? AND expires>=? AND EXISTS(SELECT 1 FROM og_resource_locks l WHERE l.operation_id=og_operations.id AND l.lease=og_operations.lease AND l.expires>=?)',
      params: [op.id, op.state, op.lease, this.now(), this.now()],
      expectChanges: 1,
    };
  }
  private async finish(
    op: OperationRow,
    r: ResourceRow,
    state: string,
    result: unknown,
    error: string | null,
    unclaimed = false,
  ) {
    const data = this.store.data(r);
    if (
      (state === 'success' || state === 'cancelled' || op.effect === 'read') &&
      data.generation === op.id
    )
      delete data.generation;
    await this.store.db.rawTransaction([
      ...(unclaimed
        ? [
            {
              sql: 'UPDATE og_operations SET state=state WHERE id=? AND state=? AND lease IS ?',
              params: [op.id, op.state, op.lease],
              expectChanges: 1,
            },
          ]
        : [this.fence(op)]),
      this.store.update(r, data),
      {
        sql: 'UPDATE og_operations SET state=?,result=?,error=?,lease=NULL,expires=0 WHERE id=?',
        params: [
          state,
          result === null ? null : this.store.seal(op.id, result),
          error,
          op.id,
        ],
      },
      {
        sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease IS ?',
        params: [op.id, op.lease],
      },
      {
        sql: 'UPDATE og_attempts SET state=?,finished=? WHERE operation_id=? AND finished IS NULL',
        params: [state, this.now(), op.id],
      },
      this.store.event(r.id, op.id, 'operation.' + state, { error }),
      ...(r.kind === 'source' &&
      ['needs_auth', 'needs_human', 'failed', 'revoked'].includes(state)
        ? [
            {
              sql: 'UPDATE og_resources SET enabled=0 WHERE id=?',
              params: [r.id],
            },
            this.store.event(r.id, op.id, 'resource.enabled', {
              enabled: false,
              reason: state,
            }),
          ]
        : []),
    ]);
    await this.deps.audit(op.owner, 'operation.' + state, op.id);
  }
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const [id, controller] of this.active) {
        const op = await this.store.operation(id);
        try {
          const resource = await this.store.resource(op.resource_id);
          if (!resource.enabled) throw new DomainError('RESOURCE_DISABLED');
          await this.authorize(op.owner, resource, 'execute:' + op.name);
          if (resource.kind === 'conversation')
            await this.authorize(op.owner, resource, 'history');
        } catch {
          controller.abort();
        }
      }
      const stale = (await this.store.db.rawQuery(
        "SELECT * FROM og_operations WHERE state IN ('running','reconciling') AND expires<?",
        [this.now()],
      )) as OperationRow[];
      for (const op of stale) {
        const r = await this.store.resource(op.resource_id);
        const state = op.effect === 'read' ? 'pending' : 'unknown';
        const data = this.store.data(r); // Unknown generations retain their slot until reconciled or explicitly resolved.
        try {
          await this.store.db.rawTransaction([
            {
              sql: "UPDATE og_operations SET state=?,lease=NULL,error='LEASE_EXPIRED',due=? WHERE id=? AND state=? AND lease=? AND expires<?",
              params: [
                state,
                this.now(),
                op.id,
                op.state,
                op.lease,
                this.now(),
              ],
              expectChanges: 1,
            },
            this.store.update(r, data),
            {
              sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
              params: [op.id, op.lease],
            },
            {
              sql: "UPDATE og_attempts SET state='lease_expired',finished=? WHERE operation_id=? AND finished IS NULL",
              params: [this.now(), op.id],
            },
            this.store.event(r.id, op.id, 'operation.' + state, {
              reason: 'lease_expired',
            }),
          ]);
        } catch {
          /* Another worker recovered it. */
        }
      }
      const due = (await this.store.db.rawQuery(
        "SELECT * FROM og_resources WHERE kind='source' AND enabled=1 AND interval_ms>0 AND due<=? LIMIT 20",
        [this.now()],
      )) as ResourceRow[];
      for (const r of due) {
        if (this.store.data(r)['internal']) {
          const subscriptions = (await this.store.db.rawQuery(
            "SELECT s.* FROM og_resources s JOIN og_subscription_delegations d ON d.subscription_id=s.id WHERE d.source_id=? AND d.enabled=1 AND s.enabled=1",
            [r.id],
          )) as ResourceRow[];
          if (
            !subscriptions.some(
              (sub) => subscriptionSources(this.store.data(sub)).includes(r.id),
            )
          )
            continue;
        }
        const inflight = await this.store.db.rawQuery(
          "SELECT id FROM og_operations WHERE resource_id=? AND state IN ('pending','running','reconciling') LIMIT 1",
          [r.id],
        );
        if (inflight.length) continue;
        const op = this.registry
          .get(r.connector_id)
          .definition.operations.find(
            (x) =>
              x.domain === 'sync' &&
              x.execution !== 'receive' &&
              (!this.store.data(r)['operation'] ||
                x.id === this.store.data(r)['operation']),
          );
        if (!op) continue;
        try {
          await this.submit(r.owner, r.id, op.id, {}, 'scheduled:' + r.due);
          await this.store.db.rawRun(
            'UPDATE og_resources SET due=? WHERE id=? AND due=?',
            [this.now() + r.interval_ms, r.id, r.due],
          );
        } catch {
          await this.store.db.rawRun(
            'UPDATE og_resources SET enabled=0 WHERE id=?',
            [r.id],
          );
        }
      }
      const pending = (await this.store.db.rawQuery(
        "SELECT * FROM og_operations WHERE state='pending' AND due<=? ORDER BY created LIMIT 20",
        [this.now()],
      )) as OperationRow[];
      for (const op of pending) {
        if (this.active.size >= 8) break;
        const r = await this.store.resource(op.resource_id);
        const definition = this.definition(r, op.name);
        try {
          await this.authorize(op.owner, r, 'execute:' + op.name);
        } catch {
          await this.finish(op, r, 'revoked', null, 'GRANT_REVOKED', true);
          continue;
        }
        if (
          this.registry.get(r.connector_id).definition.version !==
          op.connector_version
        ) {
          await this.finish(
            op,
            r,
            'needs_human',
            null,
            'CONNECTOR_VERSION_CHANGED',
            true,
          );
          continue;
        }
        if (op.attempt >= definition.retry.max_attempts) {
          await this.finish(op, r, 'failed', null, 'ATTEMPTS_EXHAUSTED', true);
          continue;
        }
        const [cooldown] = (await this.store.db.rawQuery(
          'SELECT until FROM og_domain_cooldowns WHERE connection_id=? AND until>?',
          [r.connection_id, this.now()],
        )) as Array<{ until: number }>;
        if (cooldown) continue;
        const lock = this.lockKey(r, op.name);
        const lease = randomUUID();
        const until = this.now() + this.leaseMs;
        try {
          await this.store.db.rawTransaction([
            {
              sql: 'DELETE FROM og_resource_locks WHERE resource_id=? AND expires<?',
              params: [lock, this.now()],
            },
            {
              sql: 'INSERT INTO og_resource_locks(resource_id,operation_id,lease,expires) VALUES(?,?,?,?)',
              params: [lock, op.id, lease, until],
            },
            {
              sql: "UPDATE og_operations SET state='running',lease=?,expires=?,attempt=attempt+1 WHERE id=? AND state='pending'",
              params: [lease, until, op.id],
              expectChanges: 1,
            },
            {
              sql: "INSERT INTO og_attempts(id,operation_id,number,started,state) VALUES(?,?,?,?,'running')",
              params: [lease, op.id, op.attempt + 1, this.now()],
            },
          ]);
        } catch {
          continue;
        }
        const claimed = {
          ...op,
          state: 'running',
          lease,
          expires: until,
          attempt: op.attempt + 1,
        };
        const controller = new AbortController();
        this.active.set(op.id, controller);
        void this.execute(claimed, controller)
          .catch(() => undefined)
          .finally(() => this.active.delete(op.id));
      }
    } finally {
      this.ticking = false;
    }
  }
  private context(
    op: OperationRow,
    r: ResourceRow,
    controller: AbortController,
  ): ExecutionContext {
    const definition = this.definition(r, op.name);
    return {
      protocol: async (input) => {
        await this.authorize(op.owner, r, 'execute:' + op.name);
        return this.deps.protocol(
          definition.runtime,
          op.owner,
          r.connection_id,
          input,
          controller.signal,
        );
      },
      attachment: async (id) => {
        const a = await this.store.resource(id);
        await this.authorize(op.owner, a, 'attachments');
        if (a.connection_id !== r.connection_id || a.kind !== 'attachment')
          throw new DomainError('ATTACHMENT_INVALID');
        return this.store.data(a).attachment!;
      },
      operation_id: op.id,
      idempotency_key: op.request_key,
      resource_id: r.id,
      input: this.store.open(op.id, op.input),
      state: this.store.data(r),
      signal: controller.signal,
      request: async (url, init = {}) => {
        if (definition.runtime !== 'http')
          throw new DomainError('RUNTIME_MISMATCH');
        if (
          definition.effect === 'read' &&
          !['GET', 'HEAD'].includes(init.method ?? 'GET')
        )
          throw new DomainError('READ_METHOD_DENIED');
        await this.authorize(
          op.owner,
          await this.store.resource(r.id),
          'execute:' + op.name,
        );
        if (definition.domain === 'conversation')
          await this.authorize(op.owner, r, 'history');
        controller.signal.throwIfAborted();
        try {
          return await this.deps.request(r.connection_id, r.connector_id, url, {
            ...init,
            signal: controller.signal,
          });
        } catch (error) {
          if (error instanceof DomainError && error.code === 'RATE_LIMITED')
            await this.store.db.rawRun(
              'INSERT INTO og_domain_cooldowns(connection_id,until) VALUES(?,?) ON CONFLICT(connection_id) DO UPDATE SET until=MAX(until,excluded.until)',
              [r.connection_id, this.now() + (error.retry_after_ms ?? 1000)],
            );
          throw error;
        }
      },
      emit: async (type, value) => {
        await this.authorize(
          op.owner,
          await this.store.resource(r.id),
          'execute:' + op.name,
        );
        if (definition.domain === 'conversation')
          await this.authorize(op.owner, r, 'history');
        controller.signal.throwIfAborted();
        const current = await this.store.resource(r.id);
        const data = this.store.data(current);
        const writes: RawStatement[] = [this.fence(op)];
        if (type === 'delta') {
          if (typeof value !== 'string' || value.length > 65536)
            throw new DomainError('STREAM_CHUNK_INVALID');
          const m = data.messages?.find((x) => x.id === op.id);
          if (m) {
            if (m.text.length + value.length > 2000000)
              throw new DomainError('STREAM_LIMIT');
            m.text += value;
            writes.push(this.store.update(current, data));
          }
          writes.push(
            this.store.event(r.id, op.id, 'message.delta', { text: value }),
          );
        } else if (type === 'mapping') {
          if (
            !value ||
            typeof value !== 'object' ||
            Object.values(value).some((v) => typeof v !== 'string')
          )
            throw new DomainError('MAPPING_INVALID');
          data.remote = { ...data.remote, ...value };
          writes.push(
            this.store.update(current, data),
            this.store.event(r.id, op.id, 'remote.mapped', value),
          );
        } else
          writes.push({
            sql: 'INSERT INTO og_diagnostics(operation_id,code,at) VALUES(?,?,?)',
            params: [op.id, 'CONNECTOR_PROGRESS', this.now()],
          });
        await this.store.db.rawTransaction(writes);
      },
    };
  }
  private async execute(op: OperationRow, controller: AbortController) {
    const heartbeat = setInterval(
      () =>
        void (async () =>
          this.store.db.rawTransaction([
            {
              sql: "UPDATE og_operations SET expires=? WHERE id=? AND lease=? AND state='running'",
              params: [this.now() + this.leaseMs, op.id, op.lease],
              expectChanges: 1,
            },
            {
              sql: 'UPDATE og_resource_locks SET expires=? WHERE resource_id=? AND lease=?',
              params: [
                this.now() + this.leaseMs,
                this.lockKey(
                  await this.store.resource(op.resource_id),
                  op.name,
                ),
                op.lease,
              ],
              expectChanges: 1,
            },
          ]))().catch(() => controller.abort()),
      Math.max(25, this.leaseMs / 3),
    );
    const timeout = setTimeout(() => controller.abort(), 120000);
    try {
      let r = await this.store.resource(op.resource_id);
      const def = this.definition(r, op.name);
      if (!r.enabled) throw new DomainError('RESOURCE_DISABLED');
      if (def.domain === 'conversation')
        await this.authorize(op.owner, r, 'history');
      const result = await this.registry
        .get(r.connector_id)
        .execute(def, this.context(op, r, controller));
      controller.signal.throwIfAborted();
      await this.authorize(op.owner, r, 'execute:' + op.name);
      this.registry.validate(def.output, result.output);
      await this.complete(op, r, result);
    } catch (error) {
      const current = await this.store.operation(op.id);
      if (current.state !== 'running' || current.lease !== op.lease) return;
      const code =
        error instanceof DomainError ? error.code : 'RUNTIME_INTERRUPTED';
      const r = await this.store.resource(op.resource_id);
      const def = this.definition(r, op.name);
      await this.store.db.rawRun(
        'INSERT INTO og_diagnostics(operation_id,code,at) VALUES(?,?,?)',
        [op.id, code, this.now()],
      );
      let state = op.effect === 'read' ? 'failed' : 'unknown';
      if (['AUTH_REQUIRED', 'LOGIN_REQUIRED', 'SESSION_EXPIRED', 'UNAUTHENTICATED'].includes(code)) state = 'needs_auth';
      if (['HUMAN_REQUIRED', 'CAPTCHA_REQUIRED', 'CAPTCHA_PRESENT', 'MFA_REQUIRED', 'RISK_CONTROL', 'RISK_CONTROL_DETECTED'].includes(code)) state = 'needs_human';
      try {
        await this.authorize(op.owner, r, 'execute:' + op.name);
      } catch {
        state = 'revoked';
      }
      if (
        op.effect === 'read' &&
        state === 'failed' &&
        op.attempt < def.retry.max_attempts
      ) {
        await this.store.db.rawTransaction([
          this.fence(op),
          {
            sql: "UPDATE og_operations SET state='pending',lease=NULL,due=?,error=? WHERE id=?",
            params: [
              this.now() +
                Math.max(
                  def.retry.delay_ms,
                  error instanceof DomainError
                    ? (error.retry_after_ms ?? 0)
                    : 0,
                ),
              code,
              op.id,
            ],
          },
          {
            sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
            params: [op.id, op.lease],
          },
          {
            sql: "UPDATE og_attempts SET state='retry',finished=? WHERE id=?",
            params: [this.now(), op.lease],
          },
          this.store.event(r.id, op.id, 'operation.retry', { code }),
        ]);
      } else await this.finish(op, r, state, null, code);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
    }
  }
  private async complete(
    op: OperationRow,
    r: ResourceRow,
    result: ConnectorResult,
  ) {
    await this.authorize(op.owner, r, 'execute:' + op.name);
    if (r.kind === 'conversation') await this.authorize(op.owner, r, 'history');
    r = await this.store.resource(r.id);
    const data = this.store.data(r);
    if (result.items) {
      data.items ??= {};
      if (result.items.length > 1000) throw new DomainError('SYNC_BATCH_LIMIT');
      for (const item of result.items) {
        if (
          !item.id ||
          typeof item.text !== 'string' ||
          typeof item.title !== 'string'
        )
          throw new DomainError('CONTENT_INVALID');
        Object.defineProperty(data.items, item.id, {
          value: item,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      if (Object.keys(data.items).length > 10000)
        throw new DomainError('CONTENT_STORAGE_LIMIT');
    }
    if (Object.hasOwn(result, 'cursor')) data.cursor = result.cursor;
    if (result.reply !== undefined) {
      const message = data.messages?.find((m) => m.id === op.id);
      if (
        !message ||
        typeof result.reply !== 'string' ||
        result.reply.length > 2000000
      )
        throw new DomainError('REPLY_INVALID');
      message.text = result.reply;
    }
    if (result.remote) data.remote = { ...data.remote, ...result.remote };
    // A remote platform's history is imported only by an explicit connector operation.
    if (result.messages) {
      if (!this.definition(r, op.name).features.includes('history_import'))
        throw new DomainError('HISTORY_IMPORT_UNSUPPORTED');
      data.messages = result.messages;
    }
    if (data.generation === op.id) delete data.generation;
    const outputs: RawStatement[] = [];
    if (result.items && r.kind === 'source') {
      const subscriptions = (await this.store.db.rawQuery(
        `SELECT r.* FROM og_resources r JOIN og_subscription_delegations d ON d.subscription_id=r.id WHERE d.source_id=? AND d.enabled=1 AND r.enabled=1`,
        [r.id],
      )) as ResourceRow[];
      for (const sub of subscriptions) {
        const output = this.store.data(sub);
        if (output.subscription?.sources) {
          output.source_items ??= {};
          output.source_items[r.id] = data.items ?? {};
          subscriptionSnapshot(output);
        } else output.items = data.items ?? {};
        const update = this.store.update(sub, output);
        outputs.push(
          {
            ...update,
            sql:
              update.sql +
              ' AND enabled=1 AND EXISTS(SELECT 1 FROM og_subscription_delegations d WHERE d.subscription_id=og_resources.id AND d.source_id=? AND d.enabled=1)',
            params: [...(update.params ?? []), r.id],
          },
          this.store.event(sub.id, op.id, 'subscription.updated_content', {
            ids: result.items.map((item) => item.id),
          }),
        );
      }
    }
    await this.store.db.rawTransaction([
      this.fence(op),
      ...(r.kind === 'source' && r.owner === ACCOUNT
        ? [
            {
              sql: `UPDATE og_resources SET due=due WHERE id=? AND enabled=1 AND EXISTS(SELECT 1 FROM og_subscription_delegations d JOIN og_resources s ON s.id=d.subscription_id WHERE d.source_id=og_resources.id AND d.enabled=1 AND s.enabled=1)`,
              params: [r.id],
              expectChanges: 1,
            },
          ]
        : []),
      ...outputs,
      this.store.update(r, data),
      {
        sql: "UPDATE og_operations SET state='success',result=?,lease=NULL,expires=0 WHERE id=?",
        params: [this.store.seal(op.id, result.output), op.id],
      },
      {
        sql: 'DELETE FROM og_resource_locks WHERE operation_id=? AND lease=?',
        params: [op.id, op.lease],
      },
      {
        sql: "UPDATE og_attempts SET state='success',finished=? WHERE id=?",
        params: [this.now(), op.lease],
      },
      this.store.event(
        r.id,
        op.id,
        result.items ? 'content.batch' : 'operation.result',
        result.items ? { ids: result.items.map((x) => x.id) } : result.output,
      ),
      this.store.event(r.id, op.id, 'operation.success', {}),
    ]);
    await this.deps.observe?.(r.connection_id, op.name, 'success', null);
    await this.deps.audit(op.owner, 'operation.success', op.id);
  }
  async reconcile(owner: string, id: string) {
    const op = await this.store.operation(id),
      r = await this.store.resource(op.resource_id);
    if (op.owner !== owner) throw new DomainError('FORBIDDEN', 403);
    await this.authorize(owner, r, 'execute:' + op.name);
    if (!['unknown', 'needs_auth', 'needs_human', 'revoked'].includes(op.state))
      throw new DomainError('RECONCILIATION_NOT_REQUIRED', 409);
    const adapter = this.registry.get(r.connector_id);
    if (!adapter.reconcile)
      throw new DomainError('MANUAL_RECONCILIATION_REQUIRED', 409);
    if (adapter.definition.version !== op.connector_version)
      throw new DomainError('CONNECTOR_VERSION_CHANGED', 409);
    const lock = this.lockKey(r, op.name),
      lease = randomUUID(),
      expires = this.now() + this.leaseMs;
    try {
      await this.store.db.rawTransaction([
        {
          sql: 'DELETE FROM og_resource_locks WHERE resource_id=? AND expires<?',
          params: [lock, this.now()],
        },
        {
          sql: 'INSERT INTO og_resource_locks(resource_id,operation_id,lease,expires) VALUES(?,?,?,?)',
          params: [lock, id, lease, expires],
        },
        {
          sql: "UPDATE og_operations SET state='reconciling',lease=?,expires=? WHERE id=? AND state=?",
          params: [lease, expires, id, op.state],
          expectChanges: 1,
        },
        this.store.event(r.id, id, 'operation.reconciling', {}),
      ]);
    } catch {
      throw new DomainError('RESOURCE_BUSY', 409);
    }
    const claimed = { ...op, state: 'reconciling', lease, expires };
    const controller = new AbortController();
    this.active.set(id, controller);
    // Reconciliation is an observation, never a resend of the original mutation.
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(20000, this.leaseMs - 1),
    );
    try {
      const context = this.context(claimed, r, controller);
      const request = context.request;
      context.request = (url, init = {}) => {
        if (!['GET', 'HEAD'].includes(init.method ?? 'GET'))
          throw new DomainError('RECONCILE_METHOD_DENIED');
        return request(url, init);
      };
      context.protocol = async () => {
        throw new DomainError('RECONCILE_PROTOCOL_UNSUPPORTED');
      };
      const result = await adapter.reconcile(
        this.definition(r, op.name),
        context,
      );
      controller.signal.throwIfAborted();
      await this.authorize(owner, r, 'execute:' + op.name);
      if (result) {
        this.registry.validate(
          this.definition(r, op.name).output,
          result.output,
        );
        await this.complete(claimed, await this.store.resource(r.id), result);
      } else
        await this.finish(
          claimed,
          await this.store.resource(r.id),
          'unknown',
          null,
          'REMOTE_RESULT_UNCONFIRMED',
        );
    } catch (error) {
      const current = await this.store.operation(id);
      if (current.lease === lease && current.state === 'reconciling')
        await this.finish(
          claimed,
          await this.store.resource(r.id),
          'unknown',
          null,
          error instanceof DomainError ? error.code : 'RECONCILE_FAILED',
        );
    } finally {
      clearTimeout(timeout);
      this.active.delete(id);
    }
    return this.operation(owner, id);
  }
  async list(owner: string, connection?: string) {
    const rows = (await this.store.db.rawQuery(
      'SELECT * FROM og_resources' +
        (connection ? ' WHERE connection_id=? OR id IN (SELECT d.subscription_id FROM og_subscription_delegations d JOIN og_resources s ON s.id=d.source_id WHERE s.connection_id=?)' : '') +
        ' ORDER BY id LIMIT 500',
      connection ? [connection, connection] : [],
    )) as ResourceRow[];
    const visible = [];
    for (const row of rows) {
      if (this.store.data(row)['internal']) continue;
      try {
        await this.authorize(owner, row, 'read');
        let synchronization;
        if (row.kind === 'subscription') {
          const sources = [];
          for (const sourceId of subscriptionSources(this.store.data(row))) {
            const source = await this.store.resource(sourceId);
            const [latest] = await this.store.db.rawQuery(
              'SELECT id,state,error FROM og_operations WHERE resource_id=? ORDER BY created DESC,rowid DESC LIMIT 1', [source.id],
            ) as Array<{ id: string; state: string; error: string | null }>;
            const [delegation] = await this.store.db.rawQuery(
              'SELECT created_by,enabled FROM og_subscription_delegations WHERE subscription_id=? AND source_id=?', [row.id, source.id],
            ) as Array<{ created_by: string; enabled: number }>;
            sources.push({ id: source.id, connection_id: source.connection_id, connector_id: source.connector_id,
              operation: String(this.store.data(source)['operation'] ?? ''),
              options: Object.fromEntries(Object.entries((this.registry.get(source.connector_id).definition.config['properties'] ?? {}) as Record<string, { enum?: unknown[]; secret?: boolean }>).filter(([key, schema]) => !schema.secret && schema.enum?.includes(this.store.data(source).config[key])).map(([key]) => [key, this.store.data(source).config[key]])),
              delegated: !!delegation?.enabled, created_by: delegation?.created_by,
              enabled: !!source.enabled && !!delegation?.enabled && !!row.enabled,
              source_interval_ms: source.interval_ms,
              state: latest?.state ?? 'pending', error: latest?.error ?? null });
          }
          const failures = sources.filter(s => ['failed','needs_auth','needs_human','unknown','revoked'].includes(s.state));
          const state = failures.length && failures.length < sources.length ? 'partial' : failures[0]?.state ?? (sources.every(s => s.state === 'success') ? 'success' : sources.some(s => s.state === 'running') ? 'running' : 'pending');
          synchronization = { sources, delegated: sources.every(s => s.delegated), created_by: sources[0]?.created_by,
            enabled: sources.some(s => s.enabled), interval_ms: row.interval_ms, source_interval_ms: sources[0]?.source_interval_ms,
            state, error: sources.length === 1 ? sources[0]?.error : null };

        }
        visible.push({
          ...(synchronization ? { synchronization } : {}),
          id: row.id,
          label: this.store.data(row)['label'] ?? row.id,
          connection_id: row.connection_id,
          connector_id: row.connector_id,
          kind: row.kind,
          enabled: !!row.enabled,
          feed_enabled: this.store.data(row)['feed_enabled'] !== false,
        });
      } catch {}
    }
    return visible;
  }
  async subscriptionUpdate(
    owner: string,
    id: string,
    patch: {
      label?: string | undefined;
      contains?: string | undefined;
      author?: string | undefined;
      interval_ms?: number | undefined;
      feed_enabled?: boolean | undefined;
      sources?: SubscriptionSource[] | undefined;
    },
  ) {
    const r = await this.store.resource(id);
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    await this.authorize(owner, r, 'manage');
    const data = this.store.data(r);
    if (patch.label !== undefined) data['label'] = patch.label;
    if (
      owner !== ACCOUNT &&
      (patch.contains !== undefined ||
        patch.author !== undefined ||
        patch.interval_ms !== undefined)
    ) {
      for (const sourceId of subscriptionSources(data)) {
      const source = await this.store.resource(sourceId);
      const config = this.store.data(source);
      await this.deps.authorize(owner, source.connection_id, '*', 'subscribe');
      await this.deps.authorize(
        owner,
        source.connection_id,
        '*',
        'execute:' + String(config['operation']),
      );
      if (
        !this.registry.get(source.connector_id).definition.operations.every(op => op.runtime === 'managed-feed') &&
        canonical(config.config) !==
        canonical(this.connectionConfig(source.connection_id))
      )
        throw new DomainError('SOURCE_SCOPE_FORBIDDEN', 403);
      }
    }
    if (patch.contains !== undefined)
      data.subscription!.contains = patch.contains;
    if (patch.author !== undefined) data.subscription!.author = patch.author;
    if (patch.feed_enabled !== undefined) {
      await this.authorize(owner, r, 'feed');
      data['feed_enabled'] = patch.feed_enabled;
    }
    if (
      patch.interval_ms !== undefined &&
      (!Number.isSafeInteger(patch.interval_ms) || patch.interval_ms < 1000)
    )
      throw new DomainError('INTERVAL_INVALID');
    const previousSources = subscriptionSources(data);
    const changes: RawStatement[] = [];
    if (patch.sources) {
      const sources = await this.prepareSubscriptionSources(owner, patch.sources, patch.interval_ms ?? r.interval_ms);
      const [delegation] = await this.store.db.rawQuery('SELECT enabled FROM og_subscription_delegations WHERE subscription_id=? LIMIT 1', [id]) as Array<{ enabled: number }>;
      data.subscription!.source = sources[0]!.id;
      data.subscription!.sources = sources.map(s => s.id);
      const snapshots = data.source_items ?? { [previousSources[0]!]: data.items ?? {} };
      data.source_items = {};
      data.source_namespaces = Object.fromEntries(sources.map(source => [source.id, source.body.connection_id]));
      for (const source of sources) data.source_items[source.id] = snapshots[source.id] ?? this.store.data(await this.store.resource(source.id)).items ?? {};
      subscriptionSnapshot(data);
      changes.push({ sql: 'DELETE FROM og_subscription_delegations WHERE subscription_id=?', params: [id] },
        ...sources.map(source => ({ sql: 'INSERT INTO og_subscription_delegations(subscription_id,source_id,created_by,enabled) VALUES(?,?,?,?)', params: [id, source.id, owner, delegation?.enabled ?? 1] })),
        ...sources.map(source => ({ sql: 'UPDATE og_resources SET enabled=1,due=MIN(due,?) WHERE id=?', params: [this.now(), source.id] })),
      );
    }
    await this.store.db.rawTransaction([
      this.store.update(r, data),
      ...changes,
      ...(patch.interval_ms === undefined
        ? []
        : [
            {
              sql: 'UPDATE og_resources SET interval_ms=? WHERE id=?',
              params: [patch.interval_ms, id],
            },
          ]),
      this.store.event(id, null, 'subscription.updated', patch),
    ]);
    for (const source of new Set([...previousSources, ...subscriptionSources(data)])) await this.recalculateSource(source);
    await this.deps.audit(owner, 'subscription.updated', id);
    return { ok: true };
  }
  async recalculateSource(source: string) {
    const [row] = (await this.store.db.rawQuery(
      `SELECT MIN(r.interval_ms) AS interval FROM og_subscription_delegations d JOIN og_resources r ON r.id=d.subscription_id WHERE d.source_id=? AND d.enabled=1 AND r.enabled=1`,
      [source],
    )) as Array<{ interval: number | null }>;
    await this.store.db.rawRun(
      'UPDATE og_resources SET interval_ms=?,due=MIN(due,?) WHERE id=?',
      [row?.interval ?? 300000, this.now(), source],
    );
  }
  async subscriptionDelegation(owner: string, id: string, enabled: boolean) {
    if (owner !== ACCOUNT) throw new DomainError('ACCOUNT_REQUIRED', 403);
    const r = await this.store.resource(id);
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    await this.authorize(owner, r, 'manage');
    await this.store.db.rawTransaction([
      {
        sql: 'UPDATE og_subscription_delegations SET enabled=? WHERE subscription_id=?',
        params: [enabled ? 1 : 0, id],
      },
      this.store.event(id, null, 'subscription.delegation', { enabled }),
    ]);
    for (const source of subscriptionSources(this.store.data(r))) await this.recalculateSource(source);
    if (enabled) await this.setEnabled(owner, id, true);
    await this.deps.audit(owner, 'subscription.delegation', id);
    return { ok: true };
  }
  async subscriptionDelete(owner: string, id: string) {
    const r = await this.store.resource(id);
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    await this.authorize(owner, r, 'manage');
    const data = this.store.data(r);
    data['deleted'] = true;
    await this.store.db.rawTransaction([
      this.store.update(r, data),
      { sql: 'UPDATE og_resources SET enabled=0 WHERE id=?', params: [id] },
      {
        sql: 'UPDATE og_subscription_delegations SET enabled=0 WHERE subscription_id=?',
        params: [id],
      },
      {
        sql: 'UPDATE og_feed_tokens SET revoked=1 WHERE subscription_id=?',
        params: [id],
      },
      {
        sql: 'DELETE FROM og_subscription_grants WHERE subscription_id=?',
        params: [id],
      },
      this.store.event(id, null, 'subscription.deleted', {}),
    ]);
    for (const source of subscriptionSources(data)) await this.recalculateSource(source);
    await this.deps.audit(owner, 'subscription.deleted', id);
    return { ok: true };
  }
  async retry(owner: string, id: string) {
    const op = await this.store.operation(id),
      r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'execute:' + op.name);
    if (op.owner !== owner || op.effect !== 'read' || !terminal.has(op.state))
      throw new DomainError('RETRY_UNSAFE', 409);
    return this.submit(owner, r.id, op.name, this.store.open(op.id, op.input));
  }
  async resolve(
    owner: string,
    id: string,
    decision: 'completed' | 'abandoned',
    reason: string,
  ) {
    const op = await this.store.operation(id),
      r = await this.store.resource(op.resource_id);
    await this.authorize(owner, r, 'manage');
    await this.authorize(owner, r, 'execute:' + op.name);
    if (
      op.owner !== owner ||
      !['unknown', 'needs_auth', 'needs_human', 'revoked'].includes(op.state) ||
      !reason?.trim() ||
      reason.length > 1000
    )
      throw new DomainError('RESOLUTION_INVALID', 409);
    const data = this.store.data(r);
    if (data.generation === id) delete data.generation;
    await this.store.db.rawTransaction([
      {
        sql: "UPDATE og_operations SET state=?,error='HUMAN_RESOLVED' WHERE id=? AND state=?",
        params: [
          decision === 'completed' ? 'success' : 'cancelled',
          id,
          op.state,
        ],
        expectChanges: 1,
      },
      this.store.update(r, data),
      this.store.event(r.id, id, 'operation.resolved', { decision, reason }),
    ]);
    await this.deps.audit(owner, 'operation.resolved', id);
    return this.operation(owner, id);
  }
  async setEnabled(owner: string, id: string, enabled: boolean) {
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'manage');
    const sourceIds =
      r.kind === 'subscription' && enabled
        ? subscriptionSources(this.store.data(r))
        : [];
    for (const sourceId of sourceIds)
      await this.authorize(
        ACCOUNT,
        await this.store.resource(sourceId),
        'manage',
      );
    await this.store.db.rawTransaction([
      ...sourceIds.map(sourceId => ({
              sql: 'UPDATE og_resources SET enabled=1,due=? WHERE id=?',
              params: [this.now(), sourceId],
      })),
      {
        sql: 'UPDATE og_resources SET enabled=?,due=?,revision=revision+1 WHERE id=?',
        params: [enabled ? 1 : 0, this.now(), id],
      },
      this.store.event(id, null, 'resource.enabled', { enabled }),
    ]);
    if (r.kind === 'subscription')
      for (const source of subscriptionSources(this.store.data(r))) await this.recalculateSource(source);
    await this.deps.audit(owner, 'resource.enabled', id);
  }
  async transfer(owner: string, from: string, to: string, key: string) {
    const source = await this.read(owner, from);
    const target = await this.store.resource(to);
    await this.authorize(owner, target, 'manage');
    if (
      source.kind !== 'conversation' ||
      target.kind !== 'conversation' ||
      from === to
    )
      throw new DomainError('CONTEXT_TRANSFER_INVALID');
    const data = this.store.data(target);
    if (!key || key.length > 200)
      throw new DomainError('IDEMPOTENCY_KEY_REQUIRED');
    if (data['transfer_key'] === key && data['transfer_from'] === from)
      return { id: to };
    if (data.generation || data.messages?.length)
      throw new DomainError('TARGET_NOT_EMPTY', 409);
    const sourceRow = await this.store.resource(from);
    const sd = this.store.data(sourceRow);
    data['transfer_key'] = key;
    data['transfer_from'] = from;
    data.messages = (sd.messages ?? []).map((m) => ({
      id: randomUUID(),
      role: m.role,
      text: m.text,
      at: new Date(this.now()).toISOString(),
    }));
    await this.store.db.rawTransaction([
      this.store.update(target, data),
      this.store.event(to, null, 'context.transferred', {
        from,
        request_key: key,
      }),
    ]);
    return { id: to };
  }
  async feedToken(owner: string, id: string, label = 'RSS 阅读器') {
    const r = await this.store.resource(id);
    await this.authorize(owner, r, 'feed');
    if (r.kind !== 'subscription')
      throw new DomainError('SUBSCRIPTION_REQUIRED');
    const token = randomBytes(32).toString('base64url');
    await this.store.db.rawTransaction([
      {
        sql: 'INSERT INTO og_feed_tokens(hash,owner,subscription_id) VALUES(?,?,?)',
        params: [hash(token), owner, id],
      },
      {
        sql: 'INSERT INTO og_feed_issuers(hash,label,created,token_hint) VALUES(?,?,?,?)',
        params: [hash(token), label, this.now(), token.slice(0, 4) + '…' + token.slice(-4)],
      },
      this.store.event(id, null, 'feed.issued', {
        id: hash(token),
        label,
        issued_by: owner,
      }),
    ]);
    await this.deps.audit(owner, 'feed.issued', id);
    return { token, id: hash(token) };
  }
  async revokeFeed(owner: string, tokenId: string) {
    const [token] = (await this.store.db.rawQuery(
      'SELECT subscription_id FROM og_feed_tokens WHERE hash=?',
      [tokenId],
    )) as Array<{ subscription_id: string }>;
    if (!token) throw new DomainError('FEED_NOT_FOUND', 404);
    await this.authorize(
      owner,
      await this.store.resource(token.subscription_id),
      'feed',
    );
    await this.store.db.rawTransaction([
      {
        sql: 'UPDATE og_feed_tokens SET revoked=1 WHERE hash=?',
        params: [tokenId],
      },
      this.store.event(token.subscription_id, null, 'feed.revoked', {
        id: tokenId,
      }),
    ]);
    await this.deps.audit(owner, 'feed.revoked', tokenId);
  }
  private async subscriptionItems(owner: string, sub: ResourceRow) {
    const rule = this.store.data(sub).subscription!;
    await this.authorize(owner, sub, 'read');
    const items = Object.values(this.store.data(sub).items ?? {})
      .filter(
        (i) =>
          !i.deleted &&
          (!rule.contains ||
            (i.title + ' ' + i.text).includes(rule.contains)) &&
          (!rule.author || i.author === rule.author),
      )
      .sort((a, b) =>
        (b.published_at ?? '').localeCompare(a.published_at ?? ''),
      )
      .slice(0, 200);
    await this.authorize(owner, sub, 'read');
    return items;
  }
  async feed(token: string) {
    const [row] = (await this.store.db.rawQuery(
      'SELECT * FROM og_feed_tokens WHERE hash=? AND revoked=0',
      [hash(token)],
    )) as Array<{ owner: string; subscription_id: string }>;
    if (!row) throw new DomainError('FEED_REVOKED', 401);
    const sub = await this.store.resource(row.subscription_id);
    await this.authorize(row.owner, sub, 'feed');
    if (this.store.data(sub)['feed_enabled'] === false)
      throw new DomainError('FEED_DISABLED', 403);
    const items = await this.subscriptionItems(ACCOUNT, sub);
    await this.authorize(row.owner, sub, 'feed');
    const live = await this.store.db.rawQuery(
      'SELECT hash FROM og_feed_tokens WHERE hash=? AND revoked=0',
      [hash(token)],
    );
    if (!live.length) throw new DomainError('FEED_REVOKED', 401);
    // Existing credentials are hashed; learn only the display fragment on their next valid read.
    await this.store.db.rawRun(
      'UPDATE og_feed_issuers SET token_hint=? WHERE hash=? AND token_hint IS NULL',
      [token.slice(0, 4) + '…' + token.slice(-4), hash(token)],
    );
    return items;
  }
  start() {
    if (!this.timer)
      this.timer = setInterval(
        () => void this.tick().catch(() => undefined),
        500,
      );
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    for (const c of this.active.values()) c.abort();
    while (this.active.size) await new Promise((r) => setTimeout(r, 10));
  }
}
