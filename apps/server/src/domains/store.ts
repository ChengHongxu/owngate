import { randomUUID, createHash } from 'node:crypto';
import type { DbClient, RawStatement } from '@owngate/db';
import type { Vault, EncryptedBlob } from '@owngate/vault';
import {
  DomainError,
  type ResourceData,
  type ResourceKind,
} from './contract.js';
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
export interface OperationRow {
  id: string;
  owner: string;
  resource_id: string;
  name: string;
  connector_version: string;
  effect: string;
  state: string;
  request_key: string;
  fingerprint: string;
  input: string;
  result: string | null;
  error: string | null;
  attempt: number;
  lease: string | null;
  expires: number;
  due: number;
  created: number;
}
export interface BusinessEvent {
  cursor: number;
  resource_id: string;
  operation_id: string | null;
  type: string;
  data: unknown;
  at: number;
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
      `CREATE TABLE IF NOT EXISTS og_operations(id TEXT PRIMARY KEY,owner TEXT NOT NULL,resource_id TEXT NOT NULL,name TEXT NOT NULL,connector_version TEXT NOT NULL,effect TEXT NOT NULL,coalescible INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,input TEXT NOT NULL,result TEXT,error TEXT,attempt INTEGER NOT NULL DEFAULT 0,lease TEXT,expires INTEGER NOT NULL DEFAULT 0,due INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,UNIQUE(owner,resource_id,request_key))`,
      `CREATE TABLE IF NOT EXISTS og_domain_cooldowns(connection_id TEXT PRIMARY KEY,until INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_resource_locks(resource_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,lease TEXT NOT NULL,expires INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_business_events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,resource_id TEXT NOT NULL,operation_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL,at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_attempts(id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,number INTEGER NOT NULL,started INTEGER NOT NULL,finished INTEGER,state TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_diagnostics(id INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT NOT NULL,code TEXT NOT NULL,at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS og_feed_tokens(hash TEXT PRIMARY KEY,owner TEXT NOT NULL,subscription_id TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS og_query_coalescing ON og_operations(owner,resource_id,connector_version,fingerprint) WHERE coalescible=1 AND state IN ('pending','running')`,
      `CREATE INDEX IF NOT EXISTS og_operations_due ON og_operations(state,due)`,
      `CREATE INDEX IF NOT EXISTS og_events_resource ON og_business_events(resource_id,cursor)`,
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
    return this.open(row.id, row.data);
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
  async events(resource: string, after = 0): Promise<BusinessEvent[]> {
    const rows = (await this.db.rawQuery(
      'SELECT * FROM og_business_events WHERE resource_id=? AND cursor>? ORDER BY cursor LIMIT 200',
      [resource, after],
    )) as Array<BusinessEvent & { data: string }>;
    return rows.map((row) => {
      const end = row.data.lastIndexOf('\n');
      return {
        ...row,
        data: this.open(row.data.slice(end + 1), row.data.slice(0, end)),
      };
    });
  }
  update(row: ResourceRow, data: ResourceData): RawStatement {
    return {
      sql: 'UPDATE og_resources SET data=?,revision=revision+1 WHERE id=? AND revision=?',
      params: [this.seal(row.id, data), row.id, row.revision],
      expectChanges: 1,
    };
  }
}
