import { randomUUID } from 'node:crypto';
import { pluginDigest, type ConnectionMigrationPlan, type ConnectionMigrationResult } from '@owngate/connector-runtime';
export type { ConnectionMigrationPlan, ConnectionMigrationResult } from '@owngate/connector-runtime';
import type { Connection, ConnectionAdmission, SupportState } from '@owngate/core';
import type { DbClient, RawStatement } from '@owngate/db';
import type { ConnectorRegistry } from '../registry.js';
import { compareMigrationContract, migrationRuntimeFingerprint } from './migration-contract.js';
import { PluginError, type ConnectionMigrationTarget, type PluginService } from './service.js';

interface MigrationDeps {
  db: Pick<DbClient, 'rawQuery' | 'rawTransaction'>;
  registry: ConnectorRegistry;
  plugins: Pick<PluginService, 'withConnectionMigrationTarget'>;
  connections: Map<string, Connection>;
  admission: Pick<ConnectionAdmission, 'exclusive'>;
  invalidate: () => void | Promise<void>;
  audit: (entry: { action: string; target: string; detail: Record<string, unknown> }) => void | Promise<void>;
  now?: () => number;
}
type ConnectionRow = Record<string, string | number | null> & {
  id: string; connector_id: string; config: string; capability_states: string; paused: number; updated_at: string;
};
interface StoredPlan {
  plan: ConnectionMigrationPlan;
  row: ConnectionRow;
  memory: string;
  target: string;
  contract: string;
  resourcesTable: boolean;
  applied?: ConnectionMigrationResult;
  invalidated?: boolean;
  audited?: boolean;
}
const restricted = (state: SupportState | undefined): boolean => state?.status === 'disabled' || state?.status === 'unsupported';
const targetSnapshot = (target: ConnectionMigrationTarget): string => pluginDigest(target);
// Unknown states fail closed, including stale proposals and unknown task outcomes.
const blockers = [
  "NOT EXISTS (SELECT 1 FROM tasks WHERE connection_id=? AND status NOT IN ('success','partial','failed','cancelled'))",
  "NOT EXISTS (SELECT 1 FROM action_proposals WHERE connection_id=? AND status NOT IN ('rejected','executed','expired','cancelled'))",
];

/** Process-local, digest-bound maintenance plans; lock ordering is plugin then connection. */
export class ConnectionMigrationService {
  private readonly plans = new Map<string, StoredPlan>();
  constructor(private readonly deps: MigrationDeps) {}
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private async row(id: string): Promise<ConnectionRow> {
    const rows = await this.deps.db.rawQuery('SELECT * FROM connections WHERE id=?', [id]) as ConnectionRow[];
    if (!rows[0]) throw new PluginError('MIGRATION_SOURCE_NOT_FOUND', 'Connection not found', 404);
    return rows[0];
  }
  private source(row: ConnectionRow): Connection {
    const connection = this.deps.connections.get(row.id);
    const declaration = this.deps.registry.getBuiltinDeclaration(row.connector_id);
    const active = this.deps.registry.getManifest(row.connector_id);
    if (!connection || connection.connector_id !== row.connector_id || row.paused !== 1 || connection.paused !== true
        || !declaration || active?.plugin || active?.compiled.transport !== declaration.transport
        || (!this.deps.registry.getPluginRuntime(row.connector_id) && declaration.transport !== 'http')) {
      throw new PluginError('MIGRATION_SOURCE_UNAVAILABLE', 'Source must be a paused built-in connection with a supported runtime', 409);
    }
    // A maintenance plan must not overwrite a divergent in-memory view.
    if (JSON.stringify(connection.config) !== JSON.stringify(JSON.parse(row.config))
        || JSON.stringify(connection.capability_states) !== JSON.stringify(JSON.parse(row.capability_states))
        || connection.updated_at !== row.updated_at) {
      throw new PluginError('PLAN_STALE', 'Connection state differs from persistence', 409);
    }
    return connection;
  }
  private contract(row: ConnectionRow, target: ConnectionMigrationTarget): string {
    if (migrationRuntimeFingerprint(this.deps.registry.getPluginRuntime(row.connector_id)) !== target.runtime) {
      throw new PluginError('MIGRATION_RUNTIME_MISMATCH', 'Migration requires identical runtime declarations and covered executable package contents', 409);
    }
    return compareMigrationContract(this.deps.registry.getBuiltinDeclaration(row.connector_id)!, target.declaration, target.enabled_capabilities);
  }
  private async hasResourcesTable(): Promise<boolean> {
    return (await this.deps.db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='og_resources'")).length > 0;
  }
  private blockerGuard(resourcesTable: boolean): string {
    return [...blockers, resourcesTable
      ? 'NOT EXISTS (SELECT 1 FROM og_resources WHERE connection_id=?)'
      : "NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name='og_resources')"].join(' AND ');
  }
  private blockerParams(id: string, resourcesTable: boolean): string[] { return Array(resourcesTable ? blockers.length + 1 : blockers.length).fill(id); }
  async preview(input: { connection_id: string; target_connector_id: string }): Promise<ConnectionMigrationPlan> {
    // Preview never enters shared admission: apply may already be waiting to drain it.
    return this.deps.plugins.withConnectionMigrationTarget(input.target_connector_id, async target => {
      const row = await this.row(input.connection_id), connection = this.source(row);
      const contract = this.contract(row, target);
      const resourcesTable = await this.hasResourcesTable();
      const eligible = await this.deps.db.rawQuery(`SELECT id FROM connections WHERE id=? AND ${this.blockerGuard(resourcesTable)}`, [row.id, ...this.blockerParams(row.id, resourcesTable)]);
      if (!eligible.length) throw new PluginError('MIGRATION_BLOCKED', 'Connection has resources, unfinished tasks or unresolved proposals', 409);
      for (const [id, old] of this.plans) {
        if (Date.parse(old.plan.expires_at) <= this.now() && (!old.applied || (old.invalidated && old.audited))) this.plans.delete(id);
      }
      if (this.plans.size >= 1000) throw new PluginError('PLAN_LIMIT', 'Too many migration plans', 429);
      const plan: ConnectionMigrationPlan = {
        planId: randomUUID(), digest: '', expires_at: new Date(this.now() + 600_000).toISOString(),
        connection_id: row.id, source_connector_id: row.connector_id, target_connector_id: input.target_connector_id,
        plugin_id: target.plugin_id, release_digest: target.release_digest,
      };
      const stored: StoredPlan = { plan, row, memory: JSON.stringify(connection), target: targetSnapshot(target), contract, resourcesTable };
      plan.digest = pluginDigest({ plan, source: row, memory: stored.memory, target: stored.target, contract, resourcesTable });
      this.plans.set(plan.planId, stored);
      return structuredClone(plan);
    });
  }
  private async finish(stored: StoredPlan): Promise<ConnectionMigrationResult> {
    if (!stored.invalidated) { await this.deps.invalidate(); stored.invalidated = true; }
    if (!stored.audited) {
      await this.deps.audit({ action: 'connection.migrated', target: stored.plan.connection_id, detail: { ...stored.applied!, plugin_id: stored.plan.plugin_id, release_digest: stored.plan.release_digest } });
      stored.audited = true;
    }
    return structuredClone(stored.applied!);
  }
  async apply(id: string, digest: string): Promise<ConnectionMigrationResult> {
    const stored = this.plans.get(id);
    if (!stored) throw new PluginError('PLAN_NOT_FOUND', 'Migration plan not found; preview again', 404);
    if (stored.plan.digest !== digest) throw new PluginError('PLAN_CHANGED', 'Confirmation digest does not match migration plan', 409);
    // Serialize retries too; committed plans finish effects without reacquiring a possibly disabled target.
    if (stored.applied) return this.deps.admission.exclusive(stored.plan.connection_id, () => this.finish(stored));
    return this.deps.plugins.withConnectionMigrationTarget(stored.plan.target_connector_id, target =>
      this.deps.admission.exclusive(stored.plan.connection_id, async () => {
        if (stored.applied) return this.finish(stored);
        if (Date.parse(stored.plan.expires_at) <= this.now()) throw new PluginError('PLAN_EXPIRED', 'Migration plan expired', 409);
        const row = await this.row(stored.plan.connection_id), connection = this.source(row);
        const contract = this.contract(row, target);
        if (JSON.stringify(row) !== JSON.stringify(stored.row) || JSON.stringify(connection) !== stored.memory
            || targetSnapshot(target) !== stored.target || contract !== stored.contract) {
          throw new PluginError('PLAN_STALE', 'Connection or target changed after preview', 409);
        }
        const activeTarget = this.deps.registry.getManifest(stored.plan.target_connector_id)!;
        const activeSource = this.deps.registry.getManifest(row.connector_id)!;
        const previousStates = JSON.parse(row.capability_states) as Record<string, SupportState>;
        const states: Record<string, SupportState> = Object.create(null);
        for (const [capabilityId, capability] of Object.entries(target.declaration.capabilities)) {
          const restriction = [activeTarget.compiled.capabilities[capabilityId]?.support, capability.support,
            activeSource.compiled.capabilities[capabilityId]?.support, previousStates[capabilityId]]
            .find(restricted);
          states[capabilityId] = restriction ? { status: restriction.status, ...(restriction.reason ? { reason: restriction.reason } : {}) } : { status: 'unverified' };
        }
        // Keep restrictive overrides even for unknown/stale capability IDs; never carry probe evidence forward.
        for (const [capabilityId, state] of Object.entries(previousStates)) if (!Object.hasOwn(states, capabilityId) && restricted(state)) {
          states[capabilityId] = { status: state.status, ...(state.reason ? { reason: state.reason } : {}) };
        }
        const previousTime = Date.parse(row.updated_at);
        if (!Number.isFinite(previousTime)) throw new PluginError('MIGRATION_SOURCE_UNAVAILABLE', 'Source timestamp is invalid', 409);
        const updated_at = new Date(Math.max(this.now(), previousTime + 1)).toISOString();
        const snapshotColumns = Object.keys(stored.row);
        const queries: RawStatement[] = target.rows.map(member => ({
          sql: 'UPDATE connectors SET manifest=manifest WHERE id=? AND manifest=?', params: [member.id, member.manifest], expectChanges: 1,
        }));
        // Guard the complete group as well: an added release row invalidates the preview.
        queries.push({ sql: 'UPDATE connectors SET manifest=manifest WHERE id=? AND (SELECT count(*) FROM connectors WHERE substr(id,1,?)=?)=?',
          params: [stored.plan.target_connector_id, target.plugin_id.length + 1, `${target.plugin_id}:`, target.rows.length], expectChanges: 1 });
        queries.push({
          sql: `UPDATE connections SET connector_id=?,capability_states=?,updated_at=? WHERE ${snapshotColumns.map(column => `"${column}" IS ?`).join(' AND ')} AND ${this.blockerGuard(stored.resourcesTable)}`,
          params: [stored.plan.target_connector_id, JSON.stringify(states), updated_at, ...snapshotColumns.map(column => stored.row[column]), ...this.blockerParams(row.id, stored.resourcesTable)], expectChanges: 1,
        });
        try { await this.deps.db.rawTransaction(queries); }
        catch (error) {
          if (error instanceof Error && error.message.includes('Atomic statement changed an unexpected number of rows')) {
            throw new PluginError('PLAN_STALE', 'Source, blockers or installed target changed during migration', 409);
          }
          throw error;
        }
        const result: ConnectionMigrationResult = { connection_id: row.id, source_connector_id: row.connector_id,
          target_connector_id: stored.plan.target_connector_id, updated_at, paused: true };
        stored.applied = result;
        this.deps.connections.set(row.id, { ...connection, connector_id: stored.plan.target_connector_id, capability_states: states, updated_at, paused: true });
        return this.finish(stored);
      }));
  }
}
