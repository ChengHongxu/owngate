/** SDK contract implemented by this package; checked against package metadata when packed. */
export const PLUGIN_SDK_VERSION = '0.1.5';

/** Errors an adapter may report; the host supplies messages and retry policy. */
export const PLUGIN_ERROR_CODES = Object.freeze([
  'AUTH_REJECTED',
  'LOGIN_REQUIRED',
  'CAPTCHA_PRESENT',
  'RISK_CONTROL_DETECTED',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'UPSTREAM_TIMEOUT',
  'PARSE_FAILED',
  'OUTCOME_UNKNOWN',
] as const);
export type PluginErrorCode = typeof PLUGIN_ERROR_CODES[number];
export class PluginError extends Error {
  readonly pluginError = 'owngate.plugin-error/v1';
  constructor(readonly code: PluginErrorCode) { super(code); this.name = 'PluginError'; }
}

/** Optional adapter annotations; the host validates units against output schema x-units.
 * Status, sensitivity, source and retry policy remain host-owned. */
export interface PluginResult<T> {
  pluginResult: 'owngate.plugin-result/v1';
  data: T;
  fields?: Record<string, { unit?: string; reason?: string }>;
  warnings?: string[];
}
export function pluginResult<T>(data: T, annotations: Pick<PluginResult<T>, 'fields' | 'warnings'> = {}): PluginResult<T> {
  return { ...annotations, pluginResult: 'owngate.plugin-result/v1', data };
}

/** Structural lifecycle shared by host drivers and adapters; hooks do not grant authority. */
export interface InvocationResult<Kind extends string, Value> {
  kind: Kind;
  value: Value;
}
export interface PluginModule<Operation, Context, Result> {
  invoke(operation: Operation, context: Context): Promise<Result>;
  cancel?(operation: Operation, context: Context): Promise<boolean>;
  reconcile?(operation: Operation, context: Context): Promise<Result | null>;
}

/** Authoring types for the isolated runner. This module grants no host permissions. */
export type PluginHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface PluginHttpRequest {
  method: PluginHttpMethod;
  url: string;
  body?: unknown;
}
export interface PluginBrowserTextRequest {
  operation: 'text';
  selector: string;
}
export interface PluginBrowserInterceptJsonRequest {
  operation: 'intercept_json';
  target?: string;
  url_patterns?: string[];
  max_responses?: number;
  max_scrolls?: number;
  scroll_wait_ms?: number;
  scroll_selector?: string;
}
export type PluginBrowserRequest =
  | PluginBrowserTextRequest
  | PluginBrowserInterceptJsonRequest;
export interface PluginBrowserInterceptJsonResponse {
  responses: Array<{ url: string; status: number; body: unknown }>;
  page_url: string;
}
export type PluginBrowserResponse<R extends PluginBrowserRequest = PluginBrowserRequest> =
  R extends PluginBrowserTextRequest ? { text: string } :
  R extends PluginBrowserInterceptJsonRequest ? PluginBrowserInterceptJsonResponse :
  never;
export interface PluginBrowserRequestFn {
  (request: PluginBrowserTextRequest): Promise<{ text: string }>;
  (request: PluginBrowserInterceptJsonRequest): Promise<PluginBrowserInterceptJsonResponse>;
  <R extends PluginBrowserRequest>(request: R): Promise<PluginBrowserResponse<R>>;
}
export interface PluginBrowserContext {
  readonly browser: {
    readonly request: PluginBrowserRequestFn;
  };
}
export interface PluginHttpContext {
  /** Only explicitly selected, validated nonsecret scalar settings. */
  readonly config?: Readonly<Record<string, string | number | boolean>>;
  readonly http: {
    /** Exact targets resolved for this invocation. Requests remain subject to host authorization. */
    readonly targets: readonly Readonly<PluginHttpRequest>[];
    /** The host authorizes destinations and supplies credentials. Treat the JSON response as untrusted. */
    readonly request: (request: PluginHttpRequest) => Promise<unknown>;
  };
}
/** Runtime contexts expose exactly one broker. Narrow with `'browser' in context`. */
export type PluginContext = PluginHttpContext | PluginBrowserContext;
export type PluginHandler<Input, Output, Context extends PluginContext = PluginHttpContext> = (input: Input, context: Context) => Output | Promise<Output>;
/** Host-owned durable identity; conveys no authority or confirmation of remote execution. */
export interface PluginExecutionIdentity {
  readonly operation_id: string;
  readonly idempotency_key: string;
}
/** One capability invocation; the host supplies the scoped context separately. */
export interface PluginOperation<CapabilityId extends string = string, Input = unknown> {
  capabilityId: CapabilityId;
  input: Input;
  readonly execution?: PluginExecutionIdentity;
}
export type PluginInvocationResult<T> = InvocationResult<'plugin-result', PluginResult<T>>;
/** Structural interface implemented by adapters loaded by the isolated runner. */
export type PluginAdapter = PluginModule<PluginOperation, PluginContext, PluginInvocationResult<unknown>>;
type Handlers<C extends PluginContext> = Record<string, (input: never, context: C) => unknown>;
type ResultData<T> = T extends PluginResult<infer Data> ? Data : T extends undefined | void ? null : T;
export interface DefinedPlugin<H extends Handlers<C>, C extends PluginContext = PluginHttpContext> {
  invoke<K extends Extract<keyof H, string>>(
    operation: PluginOperation<K, Parameters<H[K]>[0]>,
    context: C,
  ): Promise<PluginInvocationResult<ResultData<Awaited<ReturnType<H[K]>>>>>;
}

/** Export the result as the adapter's default export. Input annotations are inferred per handler.
 * Unknown capability IDs reject at runtime; schemas and host authorization remain separate checks. */
export function definePlugin<const H extends Handlers<PluginHttpContext>>(handlers: H): DefinedPlugin<H> {
  return defineHandlers<H, PluginHttpContext>(handlers);
}

/** Browser handlers receive only the capability-scoped browser broker. */
export function defineBrowserPlugin<const H extends Handlers<PluginBrowserContext>>(handlers: H): DefinedPlugin<H, PluginBrowserContext> {
  return defineHandlers<H, PluginBrowserContext>(handlers);
}

function defineHandlers<H extends Handlers<C>, C extends PluginContext>(handlers: H): DefinedPlugin<H, C> {
  // Snapshot own handlers so inherited names and later mutations cannot change dispatch.
  const entries = new Map<string, (input: unknown, context: C) => unknown>();
  for (const [id, handler] of Object.entries(handlers)) {
    if (!id || typeof handler !== 'function') throw new Error('Plugin handlers require nonempty IDs and functions');
    entries.set(id, handler as (input: unknown, context: C) => unknown);
  }
  const invoke = async ({ capabilityId, input }: PluginOperation, context: C): Promise<PluginInvocationResult<unknown>> => {
    const handler = entries.get(capabilityId);
    if (!handler) throw new Error(`Unknown plugin capability: ${capabilityId}`);
    const data = await handler(input, context);
    const marker = data && typeof data === 'object' ? Object.getOwnPropertyDescriptor(data, 'pluginResult') : undefined;
    const value = marker && 'value' in marker && marker.value === 'owngate.plugin-result/v1'
      ? data as PluginResult<unknown> : pluginResult(data === undefined ? null : data);
    return { kind: 'plugin-result', value };
  };
  return Object.freeze({ invoke }) as DefinedPlugin<H, C>;
}
