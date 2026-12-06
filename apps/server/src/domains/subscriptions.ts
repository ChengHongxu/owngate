import { isClientExpired, type AuthStore } from '@owngate/core';
import { DomainError } from './contract.js';
import type { DomainStore, ResourceRow } from './store.js';

/** Trusted account principal. Never accepted from a public request body. */
export const ACCOUNT = '@account';
export const subscriptionRights = ['read', 'manage', 'feed'] as const;
export type SubscriptionRight = (typeof subscriptionRights)[number];

export function assertLiveClient(auth: AuthStore, id: string) {
  const client = auth.getClientById?.(id);
  if (!client || client.revoked || isClientExpired(client))
    throw new DomainError('CLIENT_REVOKED', 403);
}

export async function subscriptionAuthorization(
  store: DomainStore,
  auth: AuthStore,
  actor: string,
  row: ResourceRow,
  right: string,
) {
  const data = store.data(row);
  if (data['deleted']) throw new DomainError('SUBSCRIPTION_DELETED', 404);
  if (actor === ACCOUNT) return;
  assertLiveClient(auth, actor);
  const scope = right === 'events' ? 'read' : right;
  if (!subscriptionRights.includes(scope as SubscriptionRight))
    throw new DomainError('RESOURCE_FORBIDDEN', 403);
  const grants = await store.db.rawQuery(
    'SELECT 1 FROM og_subscription_grants WHERE subscription_id=? AND client_id=? AND right=?',
    [row.id, actor, scope],
  );
  if (!grants.length) throw new DomainError('RESOURCE_FORBIDDEN', 403);
}

export async function hasSyncDelegation(store: DomainStore, source: string) {
  return (
    (
      await store.db.rawQuery(
        `SELECT 1 FROM og_subscription_delegations d JOIN og_resources r ON r.id=d.subscription_id
    WHERE d.source_id=? AND d.enabled=1 AND r.enabled=1 LIMIT 1`,
        [source],
      )
    ).length > 0
  );
}

export interface SubscriptionSource {
  connection_id: string;
  connector_id: string;
  operation?: string | undefined;
  capability_id?: string | undefined;
  config?: Record<string, unknown> | undefined;
}
export function resolveSourceOperation(
  source: Pick<SubscriptionSource, 'operation' | 'capability_id'>,
): string | undefined {
  const op = source.operation?.trim() || undefined;
  const cap = source.capability_id?.trim() || undefined;
  if (op && cap && op !== cap) {
    throw new DomainError('SUBSCRIPTION_SOURCE_AMBIGUOUS', 400);
  }
  return op ?? cap;
}
export function sourceNamespace(connectionId: string, operation: string): string {
  return `${connectionId}:${operation}`;
}
export function subscriptionSources(data: import('./contract.js').ResourceData): string[] {
  return data.subscription?.sources ?? (data.subscription?.source ? [data.subscription.source] : []);
}
export function subscriptionSnapshot(data: import('./contract.js').ResourceData) {
  data.items = Object.fromEntries(Object.entries(data.source_items ?? {}).flatMap(([source, items]) =>
    Object.entries(items).map(([id, item]) => [(data.source_namespaces?.[source] ?? source) + ':' + id, { ...item, id: (data.source_namespaces?.[source] ?? source) + ':' + id }]),
  ));
}
