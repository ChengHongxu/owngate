const sandbox = {
  execution: 'os-isolated-process',
  direct_network: false,
  filesystem: 'readonly-package-and-ephemeral-tmp',
  environment: 'empty',
  limits: ['bounded-ipc', 'deadline-and-process-group-termination', 'per-process-rlimits'],
  limitations: ['no-seccomp-policy', 'no-aggregate-cgroup-quotas', 'readiness-is-not-container-execution-acceptance'],
} as const;
const http = {
  broker: 'host-http-read',
  credentials: 'host-injected',
  requests: ['declared-targets-only', 'get-head-only', 'redirects-denied', 'instance-network-policy'],
} as const;
const profiles = {
  http: {
    ...http, execution: 'trusted-declarative-worker', package_code: false,
    limitations: ['worker-os-isolation-depends-on-deployment', 'not-an-uploaded-code-sandbox'],
  },
  code: { ...sandbox, ...http, package_code: true, configuration: 'selected-nonsecret-scalars' },
  browser: {
    ...sandbox, package_code: true, broker: 'host-browser-text-read', credentials: 'host-managed-browser-session',
    requests: ['declared-origins-and-selectors-only', 'host-selected-navigation', 'text-only', 'no-page-context-cdp-or-cookies'],
    limitations: [...sandbox.limitations, 'browser-egress-enforcement-depends-on-host-proxy'],
  },
  mcp: {
    execution: 'isolated-mcp-runtime', package_code: false, broker: 'host-mcp-pin-and-dlp', credentials: 'host-injected',
    requests: ['pinned-tools-only', 'live-digest-drift-check', 'instance-network-policy-or-stdio-sandbox', 'output-dlp-guard'],
    limitations: ['upstream-mcp-tools-require-step-up-pinning'],
  },
  'agent-tunnel': {
    execution: 'reverse-tunnel-agent', package_code: false, broker: 'host-agent-tunnel', credentials: 'device-key-pairing',
    requests: ['structured-atomic-capabilities-only', 'no-raw-shell', 'local-and-server-allowlists', 'output-dlp-guard'],
    limitations: ['requires-paired-online-agent'],
  },
  remote: { execution: 'unavailable', package_code: false, broker: 'none', credentials: 'none', limitations: ['runtime-not-supported'] },
} as const;

export const PLUGIN_RUNTIME_BOUNDARY_CONTRACT = 'owngate.runtime-boundary/v1' as const;
export type PluginRuntimeBoundary = {
  [K in keyof typeof profiles]: { contract: typeof PLUGIN_RUNTIME_BOUNDARY_CONTRACT; runtime: K } & typeof profiles[K]
}[keyof typeof profiles];

/** Host implementation description, not a package permission, readiness result or installation grant. */
export function pluginRuntimeBoundary(runtime: string): PluginRuntimeBoundary {
  if (typeof runtime !== 'string' || !Object.hasOwn(profiles, runtime)) throw new Error('Unsupported plugin runtime boundary');
  const name = runtime as keyof typeof profiles;
  return structuredClone({ contract: PLUGIN_RUNTIME_BOUNDARY_CONTRACT, runtime: name, ...profiles[name] }) as PluginRuntimeBoundary;
}

// Exact profiles keep JSON Schema and TypeScript enum combinations in sync.
export const pluginRuntimeBoundarySchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: PLUGIN_RUNTIME_BOUNDARY_CONTRACT,
  oneOf: Object.keys(profiles).map(runtime => ({ const: pluginRuntimeBoundary(runtime) })),
};
