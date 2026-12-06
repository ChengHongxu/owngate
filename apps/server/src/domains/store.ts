import { randomUUID, createHash } from 'node:crypto';
import type { DbClient, RawStatement } from '@owngate/db';
import type { Vault, EncryptedBlob } from '@owngate/vault';
import type { ResultEnvelope } from '@owngate/core';
import {
  DomainError,
  type ResourceData,
  type ResourceKind,
  type DurableEvent,
  type OperationDefinition,
} from './contract.js';
import { subscriptionSnapshot, subscriptionSources } from './subscriptions.js';

export interface ConnectionCleanupSummary {
  deleted_resources: number;
  removed_delegations: number;
  updated_subscriptions: number;
  deleted_subscriptions: number;
  deleted_operations: number;
}
export type DomainDb = Pick<DbClient, 'rawQuery' | 'rawRun' | 'rawTransaction'>;
export interface ResourceRow {
  id: string;
  connection_id: string;
  connector_id: string;
  kind: ResourceKind;
  owner: string;
  revision: number;
  data: string;
  enabled: number;
  due: number;
  interval_ms: number;
}
export type MaterializedField = 'items' | 'cursor' | 'remote';
export interface MaterializedOrigin {
  operation_id: string;
  resource_id: string;
  schema: 'input' | 'items' | 'cursor' | 'remote' | 'mapping';
}
export type MaterializedOrigins = Partial<Record<MaterializedField, Record<string, MaterializedOrigin>>>;
const ORIGINS = '__owngate_materialized_origins';

/** Host-owned provenance is encrypted with the content and never sent to a connector. */
export function recordMaterializedOrigin(
  origins: MaterializedOrigins,
  field: MaterializedField,
  member: string,
  origin: MaterializedOrigin,
): void {
  Object.defineProperty(origins[field] ??= {}, member, {
    value: origin, enumerable: true, configurable: true, writable: true,
  });
}
/** Host-owned result provenance, saved atomically with a produced output. */
export interface OperationResultMetadata {
  kind: 'business' | 'host-envelope';
  queried_at: number;
  data_time: number;
}
export interface OperationRow {
  id: string;
  owner: string;
  resource_id: string;
  name: string;
  connector_version: string;
  policy_digest: string | null;
  effect: string;
  state: string;
  request_key: string;
  fingerprint: string;
  input: string;
  result: string | null;
  result_meta: string | null;
  error: string | null;
  attempt: number;
  lease: string | null;
  expires: number;
  due: number;
  created: number;
}
export interface OperationAttempt {
  number: number;
  started: number;
  finished: number | null;
  state: string;
  source?: Pick<ResultEnvelope['source'], 'plugin'>;
}
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
const policyDigests = new WeakMap<OperationDefinition, string>();
/** Bind stored values to the schemas and sensitivity annotations that admitted them. */
export function operationPolicyDigest(operation: OperationDefinition): string {
  let digest = Object.isFrozen(operation) ? policyDigests.get(operation) : undefined;
  if (!digest) {
    digest = hash(canonical({ runtime: operation.runtime, input: operation.input, output: operation.output, materialized: operation.materialized ?? {} }));
    if (Object.isFrozen(operation)) policyDigests.set(operation, digest);
  }
  return digest;
}
export class DomainStore {
  constructor(
    readonly db: DomainDb,
    private vault: Vault,
  ) {}
  seal(id: string, value: unknown): string {
    return JSON.stringify(
      this.vault.encryptJSON(value, ['domain', id, 'data']),
    );
  }
  open<T>(id: string, data: string): T {
    return this.vault.decryptJSON<T>(JSON.parse(data) as EncryptedBlob, [
      'domain',
      id,
      'data',
    ]);
  }
  async init() {
    const statements = [
      `CREATE TABLE IF NOT EXISTS og_subscription_grants(subscription_id TEXT NOT NULL,client_id TEXT NOT NULL,right TEXT NOT NULL,PRIMARY KEY(subscription_id,client_id,right))`,
      `CREATE TABLE IF NOT EXISTS og_subscription_delegations(subscription_id TEXT NOT NULL,source_id TEXT NOT NULL,created_by TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(subscription_id,source_id))`,
      `CREATE INDEX IF NOT EXISTS og_subscription_sources ON og_subscription_delegations(source_id,enabled)`,
      `CREATE TABLE IF NOT EXISTS og_feed_issuers(hash TEXT PRIMARY KEY,label TEXT NOT NULL,created INTEGER NOT NULL,token_hint TEXT)`,
      `CREATE TABLE IF NOT EXISTS og_resources(id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, connector_id TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, due INTEGER NOT NULL DEFAULT 0, interval_ms INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS og_operations(id TEXT PRIMARY KEY,owner TEXT NOT NULL,resource_id TEXT NOT NULL,name TEXT NOT NULL,connector_version TEXT NOT NULL,policy_digest TEXT,effect TEXT NOT NULL,coalescible INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,input TEXT NOT NULL,result TEXT,result_meta TEXT,error TEXT,attempt INTEGER NOT NULL DEFAULT 0,lease TEXT,expires INTEGER NOT NULL DEFAULT 0,due INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,UNIQUE(owner,resource_id,request_key))`,
      `CREATE TABLE IF NOT EXISTS og_domain_cooldowns(connection_id TEXT PRIMARY KEY,until INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_resource_locks(resource_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,lease TEXT NOT NULL,expires INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_business_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,resource_id TEXT NOT NULL,operation_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL,at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_attempts(id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,number INTEGER NOT NULL,started INTEGER NOT NULL,finished INTEGER,state TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_diagnostics(id INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT NOT NULL,code TEXT NOT NULL,at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_feed_tokens(hash TEXT PRIMARY KEY,owner TEXT NOT NULL,subscription_id TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0)`,
      `CREATE INDEX IF NOT EXISTS og_operations_due ON og_operations(state,due)`,
      `CREATE INDEX IF NOT EXISTS og_operations_owner_created ON og_operations(owner,created DESC,id DESC)`,
      `CREATE INDEX IF NOT EXISTS og_events_resource ON og_business_events(resource_id,cursor)`,
      `CREATE INDEX IF NOT EXISTS og_events_operation ON og_business_events(operation_id,cursor)`,
    ];
    for (const sql of statements) await this.db.rawRun(sql);
    const delegationColumns = await this.db.rawQuery('PRAGMA table_info(og_subscription_delegations)') as Array<{ name: string; pk: number }>;
    if (!delegationColumns.some(column => column.name === 'source_id' && column.pk)) {
      await this.db.rawTransaction([
        { sql: 'ALTER TABLE og_subscription_delegations RENAME TO og_subscription_delegations_single', params: [] },
        { sql: 'CREATE TABLE og_subscription_delegations(subscription_id TEXT NOT NULL,source_id TEXT NOT NULL,created_by TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(subscription_id,source_id))', params: [] },
        { sql: 'INSERT INTO og_subscription_delegations SELECT * FROM og_subscription_delegations_single', params: [] },
        { sql: 'DROP TABLE og_subscription_delegations_single', params: [] },
        { sql: 'CREATE INDEX og_subscription_sources ON og_subscription_delegations(source_id,enabled)', params: [] },
      ]);
    }
    const operationColumns = await this.db.rawQuery('PRAGMA table_info(og_operations)') as Array<{ name: string }>;
    if (!operationColumns.some(column => column.name === 'policy_digest'))
      await this.db.rawRun('ALTER TABLE og_operations ADD COLUMN policy_digest TEXT');
    if (!operationColumns.some(column => column.name === 'result_meta'))
      await this.db.rawRun('ALTER TABLE og_operations ADD COLUMN result_meta TEXT');
    const coalescingColumns = await this.db.rawQuery('PRAGMA index_info(og_query_coalescing)') as Array<{ name: string }>;
    if (!coalescingColumns.some(column => column.name === 'policy_digest'))
      await this.db.rawTransaction([
        { sql: 'DROP INDEX IF EXISTS og_query_coalescing', params: [] },
        { sql: "CREATE UNIQUE INDEX og_query_coalescing ON og_operations(owner,resource_id,connector_version,policy_digest,fingerprint) WHERE coalescible=1 AND state IN ('pending','running')", params: [] },
      ]);
    const attemptColumns = await this.db.rawQuery('PRAGMA table_info(og_attempts)') as Array<{ name: string }>;
    if (!attemptColumns.some(column => column.name === 'source'))
      await this.db.rawRun('ALTER TABLE og_attempts ADD COLUMN source TEXT');
    const issuerColumns = await this.db.rawQuery('PRAGMA table_info(og_feed_issuers)') as Array<{ name: string }>;
    if (!issuerColumns.some(column => column.name === 'token_hint'))
      await this.db.rawRun('ALTER TABLE og_feed_issuers ADD COLUMN token_hint TEXT');
  }
  async resource(id: string): Promise<ResourceRow> {
    const [row] = (await this.db.rawQuery(
      'SELECT * FROM og_resources WHERE id=?',
      [id],
    )) as ResourceRow[];
    if (!row) throw new DomainError('RESOURCE_NOT_FOUND', 404);
    return row;
  }
  async operation(id: string): Promise<OperationRow> {
    const [row] = (await this.db.rawQuery(
      'SELECT * FROM og_operations WHERE id=?',
      [id],
    )) as OperationRow[];
    if (!row) throw new DomainError('OPERATION_NOT_FOUND', 404);
    return row;
  }
  data(row: ResourceRow): ResourceData {
    const data = this.open<ResourceData>(row.id, row.data);
    delete data[ORIGINS];
    return data;
  }
  origins(row: ResourceRow): MaterializedOrigins {
    return this.open<Record<string, unknown>>(row.id, row.data)[ORIGINS] as MaterializedOrigins ?? {};
  }
  event(
    resource: string,
    operation: string | null,
    type: string,
    data: unknown,
  ): RawStatement {
    const key = randomUUID();
    return {
      sql: 'INSERT INTO og_business_events(resource_id,operation_id,type,data,at) VALUES(?,?,?,?,?)',
      params: [
        resource,
        operation,
        type,
        this.seal(key, data) + '\n' + key,
        Date.now(),
      ],
    };
  }
  async events(resource: string, after = 0, operation?: string): Promise<DurableEvent[]> {
    const rows = (await this.db.rawQuery(
      operation === undefined
        ? 'SELECT * FROM og_business_events WHERE resource_id=? AND cursor>? ORDER BY cursor LIMIT 200'
        : 'SELECT * FROM og_business_events WHERE resource_id=? AND operation_id=? AND cursor>? ORDER BY cursor LIMIT 200',
      operation === undefined ? [resource, after] : [resource, operation, after],
    )) as Array<DurableEvent & { data: string }>;
    return rows.map((row) => {
      const end = row.data.lastIndexOf('\n');
      return {
        ...row,
        data: this.open(row.data.slice(end + 1), row.data.slice(0, end)),
      };
    });
  }
  update(row: ResourceRow, data: ResourceData, origins = this.origins(row)): RawStatement {
    return {
      sql: 'UPDATE og_resources SET data=?,revision=revision+1 WHERE id=? AND revision=?',
      params: [this.seal(row.id, { ...data, [ORIGINS]: origins }), row.id, row.revision],
      expectChanges: 1,
    };
  }
  /**
   * Clean up orphaned resources and subscription source delegations for a
   * deleted connection without disrupting aggregate subscriptions that still
   * have other valid source connections.
   */
  async cleanupConnection(connectionId: string): Promise<ConnectionCleanupSummary> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ownedResources = (await this.db.rawQuery(
        'SELECT * FROM og_resources WHERE connection_id=?',
        [connectionId],
      )) as ResourceRow[];
      const deletedSourceIds = new Set(
        ownedResources.filter((r) => r.kind === 'source').map((r) => r.id),
      );
      const ownedNonSubscriptions = ownedResources.filter((r) => r.kind !== 'subscription');

      const candidateSubscriptions = (await this.db.rawQuery(
        deletedSourceIds.size > 0
          ? "SELECT * FROM og_resources WHERE kind='subscription'"
          : "SELECT * FROM og_resources WHERE kind='subscription' AND connection_id=?",
        deletedSourceIds.size > 0 ? [] : [connectionId],
      )) as ResourceRow[];

      const tracked: Array<{
        statement: RawStatement;
        metric?: 'deleted_resources' | 'removed_delegations' | 'deleted_operations';
      }> = [];
      const push = (
        statement: RawStatement,
        metric?: 'deleted_resources' | 'removed_delegations' | 'deleted_operations',
      ) => {
        tracked.push(metric ? { statement, metric } : { statement });
      };

      const deletedSubscriptionIds: string[] = [];
      let updatedSubscriptions = 0;

      for (const sub of candidateSubscriptions) {
        const data = this.data(sub);
        const origins = this.origins(sub);
        const sources = subscriptionSources(data);
        const removedForSub = sources.filter((id) => deletedSourceIds.has(id));
        if (sub.connection_id !== connectionId && removedForSub.length === 0) continue;

        if (data['deleted'] && sub.connection_id === connectionId) {
          deletedSubscriptionIds.push(sub.id);
          continue;
        }

        const candidateRemaining = sources.filter((id) => !deletedSourceIds.has(id));
        const validRemaining: Array<{ id: string; connection_id: string; connector_id: string }> = [];
        if (candidateRemaining.length > 0) {
          const placeholders = candidateRemaining.map(() => '?').join(',');
          const found = (await this.db.rawQuery(
            `SELECT id, connection_id, connector_id FROM og_resources WHERE kind='source' AND connection_id<>? AND id IN (${placeholders})`,
            [connectionId, ...candidateRemaining],
          )) as Array<{ id: string; connection_id: string; connector_id: string }>;
          const byId = new Map(found.map((row) => [row.id, row]));
          for (const sourceId of candidateRemaining) {
            const foundRow = byId.get(sourceId);
            if (foundRow) validRemaining.push(foundRow);
          }
        }

        if (validRemaining.length > 0) {
          const firstRemaining = validRemaining[0]!;
          const nextSourceIds = validRemaining.map((row) => row.id);
          const validSet = new Set(nextSourceIds);
          if (data.subscription) {
            data.subscription.source = firstRemaining.id;
            if (data.subscription.sources !== undefined) {
              data.subscription.sources = nextSourceIds;
            }
          }
          if (data.source_items) {
            for (const key of Object.keys(data.source_items)) {
              if (!validSet.has(key)) delete data.source_items[key];
            }
            if (data.source_namespaces) {
              for (const key of Object.keys(data.source_namespaces)) {
                if (!validSet.has(key)) delete data.source_namespaces[key];
              }
            }
            subscriptionSnapshot(data);
          }
          const nextConnectionId =
            sub.connection_id === connectionId ? firstRemaining.connection_id : sub.connection_id;
          const nextConnectorId =
            sub.connection_id === connectionId ? firstRemaining.connector_id : sub.connector_id;
          push({
            sql: 'UPDATE og_resources SET connection_id=?, connector_id=?, data=?, revision=revision+1 WHERE id=? AND revision=?',
            params: [
              nextConnectionId,
              nextConnectorId,
              this.seal(sub.id, { ...data, [ORIGINS]: origins }),
              sub.id,
              sub.revision,
            ],
            expectChanges: 1,
          });
          for (const removedId of removedForSub) {
            push(
              {
                sql: 'DELETE FROM og_subscription_delegations WHERE subscription_id=? AND source_id=?',
                params: [sub.id, removedId],
              },
              'removed_delegations',
            );
          }
          push(
            this.event(sub.id, null, 'subscription.source_removed', {
              connection_id: connectionId,
              removed_sources: removedForSub,
              remaining_sources: nextSourceIds,
            }),
          );
          updatedSubscriptions++;
        } else {
          deletedSubscriptionIds.push(sub.id);
        }
      }

      for (const subId of deletedSubscriptionIds) {
        push(
          { sql: 'DELETE FROM og_subscription_delegations WHERE subscription_id=?', params: [subId] },
          'removed_delegations',
        );
        push({ sql: 'DELETE FROM og_subscription_grants WHERE subscription_id=?', params: [subId] });
        push({
          sql: 'DELETE FROM og_feed_issuers WHERE hash IN (SELECT hash FROM og_feed_tokens WHERE subscription_id=?)',
          params: [subId],
        });
        push({ sql: 'DELETE FROM og_feed_tokens WHERE subscription_id=?', params: [subId] });
      }

      for (const sourceId of deletedSourceIds) {
        push(
          { sql: 'DELETE FROM og_subscription_delegations WHERE source_id=?', params: [sourceId] },
          'removed_delegations',
        );
      }

      const removedResourceIds = [
        ...ownedNonSubscriptions.map((row) => row.id),
        ...deletedSubscriptionIds,
      ];
      for (const resourceId of removedResourceIds) {
        push({
          sql: 'DELETE FROM og_resource_locks WHERE resource_id=? OR operation_id IN (SELECT id FROM og_operations WHERE resource_id=?)',
          params: [resourceId, resourceId],
        });
        push({
          sql: 'DELETE FROM og_attempts WHERE operation_id IN (SELECT id FROM og_operations WHERE resource_id=?)',
          params: [resourceId],
        });
        push({
          sql: 'DELETE FROM og_diagnostics WHERE operation_id IN (SELECT id FROM og_operations WHERE resource_id=?)',
          params: [resourceId],
        });
        push(
          { sql: 'DELETE FROM og_operations WHERE resource_id=?', params: [resourceId] },
          'deleted_operations',
        );
        push({ sql: 'DELETE FROM og_business_events WHERE resource_id=?', params: [resourceId] });
        push(
          { sql: 'DELETE FROM og_resources WHERE id=?', params: [resourceId] },
          'deleted_resources',
        );
      }

      push({ sql: 'DELETE FROM og_resource_locks WHERE resource_id=?', params: ['connection:' + connectionId] });
      push({ sql: 'DELETE FROM og_domain_cooldowns WHERE connection_id=?', params: [connectionId] });

      try {
        const results = (await this.db.rawTransaction(
          tracked.map((item) => item.statement),
        )) as Array<{ changes?: number }>;
        let deletedResources = 0;
        let removedDelegations = 0;
        let deletedOperations = 0;
        for (let i = 0; i < tracked.length; i++) {
          const changes = results[i]?.changes ?? 0;
          const metric = tracked[i]?.metric;
          if (metric === 'deleted_resources') deletedResources += changes;
          else if (metric === 'removed_delegations') removedDelegations += changes;
          else if (metric === 'deleted_operations') deletedOperations += changes;
        }
        return {
          deleted_resources: deletedResources,
          removed_delegations: removedDelegations,
          updated_subscriptions: updatedSubscriptions,
          deleted_subscriptions: deletedSubscriptionIds.length,
          deleted_operations: deletedOperations,
        };
      } catch (error) {
        if (
          attempt < 2 &&
          error instanceof Error &&
          error.message.includes('unexpected number of rows')
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new Error('Failed to clean up connection resources after concurrent updates');
  }
}
