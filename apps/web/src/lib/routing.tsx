import type { ComponentType } from 'react'
import { Link, createRootRoute, createRoute, createRouter, useParams, useSearch, type RouteComponent, type RouterHistory } from '@tanstack/react-router'

export type NavigationPage = 'overview' | 'connections' | 'subscriptions' | 'plugins'
  | 'clients' | 'proposals' | 'audit' | 'tasks' | 'settings'

export type SettingsSection = 'account' | 'appearance' | 'security'
export type ClientsTab = 'clients' | 'mcp-tools'

export type Route =
  | { name: Exclude<NavigationPage, 'tasks' | 'settings' | 'clients' | 'subscriptions'> }
  | { name: 'clients'; tab?: ClientsTab }
  | { name: 'subscriptions'; create?: boolean; connectionId?: string; capabilityId?: string }
  | { name: 'tasks'; id?: string; clientId?: string }
  | { name: 'settings'; section?: SettingsSection }
  | { name: 'connection' | 'screen'; id: string }
  | { name: 'not-found' }

export const pagePaths: Record<NavigationPage, string> = {
  overview: '/', connections: '/connections', subscriptions: '/subscriptions', plugins: '/plugins',
  clients: '/clients', proposals: '/proposals', audit: '/audit',
  tasks: '/tasks', settings: '/settings',
}

export const navigationGroups: ReadonlyArray<{ label: string; items: ReadonlyArray<{ page: NavigationPage; label: string }> }> = [
  {
    label: '工作台',
    items: [
      { page: 'overview', label: '概览' },
      { page: 'connections', label: '连接' },
      { page: 'subscriptions', label: '订阅' },
      { page: 'plugins', label: '插件' },
    ],
  },
  {
    label: '访问与安全',
    items: [
      { page: 'clients', label: '客户端' },
      { page: 'proposals', label: '操作审批' },
      { page: 'audit', label: '审计记录' },
    ],
  },
  {
    label: '运行与系统',
    items: [
      { page: 'tasks', label: '运行任务' },
      { page: 'settings', label: '设置' },
    ],
  },
]

export function routeHref(route: Exclude<Route, { name: 'not-found' }>): string {
  if (route.name === 'connection') return `/connections/${encodeURIComponent(route.id)}`
  if (route.name === 'screen') return `/connections/${encodeURIComponent(route.id)}/login`
  if (route.name === 'tasks') return `/tasks${route.id !== undefined ? `/${encodeURIComponent(route.id)}` : ''}${route.clientId ? `?client_id=${encodeURIComponent(route.clientId)}` : ''}`
  if (route.name === 'settings' && route.section && route.section !== 'account') return `/settings/${route.section}`
  if (route.name === 'clients' && route.tab === 'mcp-tools') return '/mcp-tools'
  if (route.name === 'subscriptions') {
    const search = new URLSearchParams()
    if (route.create) search.set('new', '1')
    if (route.connectionId) search.set('connection_id', route.connectionId)
    if (route.capabilityId) search.set('capability_id', route.capabilityId)
    return `/subscriptions${search.size ? `?${search}` : ''}`
  }
  return pagePaths[route.name]
}

export function isNavigationActive(page: NavigationPage, pathname: string): boolean {
  const path = pagePaths[page]
  if (page === 'clients') {
    return pathname === '/clients' || pathname.startsWith('/clients/')
      || pathname === '/mcp-tools' || pathname.startsWith('/mcp-tools/')
  }
  return pathname === path || (page !== 'overview' && pathname.startsWith(`${path}/`))
}

type PageComponent = ComponentType<{ route: Route }>

function TaskRoute({ Page, id }: { Page: PageComponent; id?: string }) {
  const search = useSearch({ strict: false }) as { client_id?: unknown }
  const clientId = typeof search.client_id === 'string' && search.client_id ? search.client_id : undefined
  return <Page route={{ name: 'tasks', ...(id ? { id } : {}), ...(clientId ? { clientId } : {}) }} />
}

function SubscriptionsRoute({ Page }: { Page: PageComponent }) {
  const search = useSearch({ strict: false }) as { new?: unknown; connection_id?: unknown; capability_id?: unknown }
  const create = search.new === '1' || search.new === 1 || search.new === true || search.new === 'true'
  const connectionId = typeof search.connection_id === 'string' && search.connection_id ? search.connection_id : undefined
  const capabilityId = typeof search.capability_id === 'string' && search.capability_id ? search.capability_id : undefined
  return <Page route={{
    name: 'subscriptions',
    ...(create ? { create: true } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(capabilityId ? { capabilityId } : {}),
  }} />
}

function ClientsRoute({ Page, defaultTab }: { Page: PageComponent; defaultTab: ClientsTab }) {
  const search = useSearch({ strict: false }) as { tab?: unknown }
  const tab: ClientsTab = search.tab === 'mcp-tools' ? 'mcp-tools' : defaultTab
  return <Page route={{ name: 'clients', tab }} />
}

function DetailRoute({ name, Page }: { name: 'tasks' | 'connection' | 'screen'; Page: PageComponent }) {
  const { id } = useParams({ strict: false })
  if (name === 'tasks' && typeof id === 'string' && id.length > 0) return <TaskRoute Page={Page} id={id} />
  return typeof id === 'string' && id.length > 0
    ? <Page route={{ name, id }} />
    : <Page route={{ name: 'not-found' }} />
}

export function createAppRouter({ rootComponent, pageComponent: Page, history }: {
  rootComponent: RouteComponent
  pageComponent: PageComponent
  history?: RouterHistory
}) {
  const root = createRootRoute({
    component: rootComponent,
    notFoundComponent: () => <Page route={{ name: 'not-found' }} />,
  })
  const pages = Object.entries(pagePaths).map(([name, path]) => createRoute({
    getParentRoute: () => root, path,
    component: () => {
      if (name === 'tasks') return <TaskRoute Page={Page} />
      if (name === 'subscriptions') return <SubscriptionsRoute Page={Page} />
      if (name === 'clients') return <ClientsRoute Page={Page} defaultTab="clients" />
      return <Page route={{ name: name as Exclude<NavigationPage, 'tasks' | 'settings' | 'clients' | 'subscriptions'> }} />
    },
  }))
  const mcpToolsAlias = createRoute({
    getParentRoute: () => root,
    path: '/mcp-tools',
    component: () => <ClientsRoute Page={Page} defaultTab="mcp-tools" />,
  })
  const details = ([['/tasks/$id', 'tasks'], ['/connections/$id', 'connection'], ['/connections/$id/login', 'screen']] as const)
    .map(([path, name]) => createRoute({ getParentRoute: () => root, path, component: () => <DetailRoute name={name} Page={Page} /> }))
  const settingsSections = (['appearance', 'security'] as const).map(section => createRoute({
    getParentRoute: () => root,
    path: `/settings/${section}`,
    component: () => <Page route={{ name: 'settings', section }} />,
  }))
  return createRouter({
    routeTree: root.addChildren([...pages, mcpToolsAlias, ...details, ...settingsSections]),
    ...(history ? { history } : {}),
    scrollRestoration: true,
    defaultErrorComponent: ({ reset }) => (
      <section className="card error-card" role="alert">
        <h1>页面暂时无法打开</h1>
        <div className="card-actions"><button onClick={reset}>重试</button><Link to="/">返回概览</Link></div>
      </section>
    ),
  })
}
