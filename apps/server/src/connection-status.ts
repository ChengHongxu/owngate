import type { Capability, Connection, ConnectionHealth, ConnectionPresence, SupportState } from '@owngate/core';
import type { ConnectorRegistry } from './registry.js';

type Registry = Pick<ConnectorRegistry, 'getManifest' | 'listCapabilities'> & {
  getPresence?: (connection: Connection) => ConnectionPresence | undefined;
};

/** Static implementation support and account-specific observations have
 * different meanings. A failure needs an actual observation timestamp. */
export function effectiveCapabilityState(capability: Capability, observed?: SupportState): SupportState {
  if (capability.execution?.mode === 'durable') return observed ?? capability.support;
  if (capability.support.status === 'disabled') return { status: 'disabled' };
  if (capability.support.status === 'unsupported') return capability.support;
  if (capability.support.status === 'unavailable') return observed && ['disabled', 'unsupported'].includes(observed.status) ? observed : capability.support;
  const implemented = ['supported', 'partial', 'unverified'].includes(capability.support.status);
  if (!observed) return implemented ? { status: 'unverified' } : capability.support;
  if (implemented && ['needs_adapter', 'needs_auth'].includes(observed.status) && !Number.isFinite(Date.parse(observed.probed_at ?? ''))) {
    return { status: 'unverified' };
  }
  return observed;
}

function capabilityStates(connection: Connection, capabilities: Capability[]): Record<string, SupportState> {
  return Object.fromEntries(capabilities.map(capability =>
    [capability.id, effectiveCapabilityState(capability, connection.capability_states[capability.id])]));
}

/** Persist declaration support and observations, never transient host availability.
 * An absent connector cannot establish which observations are stale. */
export function normalizeCapabilityStates(connection: Connection, registry: Registry): Record<string, SupportState> {
  const manifest = registry.getManifest(connection.connector_id);
  if (!manifest) return { ...connection.capability_states };
  return capabilityStates(connection, registry.listCapabilities(connection.connector_id, connection).map(capability =>
    Object.hasOwn(manifest.compiled.capabilities, capability.id) ? manifest.compiled.capabilities[capability.id]! : capability));
}

/** A connection summary describes observed queries, rather than every stored
 * override (which may belong to a removed capability). */
export function summarizeConnectionHealth(
  connection: Pick<Connection, 'paused' | 'capability_states'>,
  capabilities: Capability[],
  authenticationCapability?: string,
): ConnectionHealth {
  if (connection.paused) return { status: 'paused' };
  const queries = capabilities.filter(capability => capability.execution?.mode === 'durable' || (capability.kind === 'query' && capability.effect === 'read'));
  if (queries.length === 0) return { status: 'unverified' };
  const states = queries.map(capability => ({ id: capability.id,
    state: effectiveCapabilityState(capability, connection.capability_states[capability.id]) }));
  const active = states.filter(({ state }) => state.status !== 'disabled');
  if (active.length === 0) return { status: 'disabled' };

  const auth = active.find(({ id }) => id === authenticationCapability);
  if (auth?.state.status === 'needs_auth') return { status: 'needs_auth', reason: '认证检查未通过，请检查登录或凭据' };

  const counts = new Map<string, number>();
  for (const { state } of active) counts.set(state.status, (counts.get(state.status) ?? 0) + 1);
  const count = (status: string) => counts.get(status) ?? 0;
  const labels: Array<[string, string]> = [
    ['supported', '可用'], ['partial', '部分可用'], ['unverified', '待验证'],
    ['needs_auth', '需要认证'], ['needs_plan', '受套餐限制'], ['needs_adapter', '适配异常'],
    ['unavailable', '暂不可用'], ['unsupported', '不支持'],
  ];
  const reason = labels.filter(([status]) => count(status) > 0).map(([status, label]) => `${count(status)} 项${label}`).join(' · ');
  const usable = count('supported') + count('partial');
  const problems = count('partial') + count('needs_auth') + count('needs_plan') + count('needs_adapter') + count('unavailable');
  if (usable > 0) return { status: problems > 0 ? 'partial' : 'healthy', reason };
  if (count('unverified') === active.length) return { status: 'unverified', reason };
  if (count('unsupported') === active.length) return { status: 'unsupported', reason };
  // Without a dedicated check, only an entirely auth-blocked connection can
  // be summarized as needing authentication. One endpoint is not the account.
  if (!authenticationCapability && count('needs_auth') === active.length) return { status: 'needs_auth', reason };
  if (count('needs_adapter') > 0 && count('needs_adapter') === problems) return { status: 'needs_adapter', reason };
  if (count('needs_plan') > 0 && count('needs_plan') === problems) return { status: 'needs_plan', reason };
  if (problems > 0) return { status: 'unavailable', reason };
  return { status: 'unverified', reason };
}

export function connectionHealth(connection: Connection, registry: Registry): ConnectionHealth {
  const manifest = registry.getManifest(connection.connector_id)?.compiled;
  const base = summarizeConnectionHealth(connection, registry.listCapabilities(connection.connector_id, connection),
    manifest?.verification?.auth ?? manifest?.login?.whoami);
  const presence = registry.getPresence?.(connection);
  if (!presence) return base;
  if (connection.paused) return { ...base, presence };
  if (presence.mode === 'push_heartbeat') {
    if (presence.state === 'online' && (base.status === 'unverified' || base.status === 'unavailable')) {
      return { status: 'healthy', reason: '代理实时在线', presence };
    }
    if (presence.state === 'offline' && (base.status === 'healthy' || base.status === 'unverified')) {
      return { status: 'unavailable', reason: presence.reason ?? '代理当前离线', presence };
    }
  }
  return { ...base, presence };
}

function latestProbedAt(states: Record<string, SupportState>): string | null {
  let latestMs = -Infinity;
  let latestIso: string | null = null;
  for (const state of Object.values(states)) {
    if (typeof state.probed_at !== 'string') continue;
    const parsed = Date.parse(state.probed_at);
    if (!Number.isFinite(parsed)) continue;
    if (parsed > latestMs) {
      latestMs = parsed;
      latestIso = state.probed_at;
    }
  }
  return latestIso;
}

export function connectionView(
  connection: Connection,
  registry: Registry,
): Connection & { health: ConnectionHealth; connector_title: string; last_probed_at: string | null } {
  const manifest = registry.getManifest(connection.connector_id);
  const states = manifest
    ? capabilityStates(connection, registry.listCapabilities(connection.connector_id, connection))
    : { ...connection.capability_states };
  return {
    ...connection,
    capability_states: states,
    health: connectionHealth(connection, registry),
    connector_title: manifest?.compiled.title ?? connection.connector_id,
    last_probed_at: latestProbedAt(states),
  };
}
