import { request } from './api';
import type { DomainResource } from './domains-api';
export interface Subscription extends DomainResource {
  feed_enabled: boolean;
  synchronization?: NonNullable<DomainResource['synchronization']> & {
    delegated: boolean;
    created_by: string;
    sources?: Array<{ id: string; connection_id: string; connector_id: string; operation: string; options?: Record<string, string>; state: string; error: string | null; enabled: boolean; delegated: boolean }>;
  };
}
export interface SubscriptionGrant {
  subscription_id: string;
  client_id: string;
  right: string;
}
export interface SubscriptionDetail {
  data: {
    label?: string;
    sources?: Array<{ connection_id: string; connector_id: string; operation: string; config?: Record<string, unknown> }>;
    subscription: { contains?: string; author?: string };
    items?: Record<string, unknown>;
  };
  feed_credentials?: Array<{
    id: string;
    label: string;
    revoked: number;
    issued_by: string;
    created: number;
    token_hint: string | null;
  }>;
}
export const subscriptionsApi = {
  list: () =>
    request<{ subscriptions: Subscription[] }>('/admin/subscriptions'),
  command: <T = unknown>(
    command: Record<string, unknown> & { action: string },
  ) =>
    request<T>('/admin/subscriptions/command', {
      method: 'POST',
      body: command,
    }),
  read: (id: string) =>
    subscriptionsApi.command<SubscriptionDetail>({
      action: 'read',
      resource_id: id,
    }),
  grants: () =>
    request<{ grants: SubscriptionGrant[] }>('/admin/subscription-grants'),
  grant: (client_id: string, subscription_id: string, rights: string[]) =>
    request('/admin/subscription-grants', {
      method: 'PUT',
      body: { client_id, subscription_id, rights },
    }),
  delegation: (id: string, enabled: boolean) =>
    request(`/admin/subscriptions/${encodeURIComponent(id)}/delegation`, {
      method: 'POST',
      body: { enabled },
    }),
};
