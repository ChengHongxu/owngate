import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { pluginDigest } from './plugin.js';

/** Structural declaration; canonical targets and scoped authority require host validation. */
export const pluginBrowserInterceptGrantSchema = z.object({
  url_patterns: z.array(z.string()).min(1).max(16),
  max_responses: z.number().int().min(1).max(20).optional(),
  max_scrolls: z.number().int().min(0).max(10).optional(),
  scroll_wait_ms: z.number().int().min(100).max(5000).optional(),
  scroll_selectors: z.array(z.string()).min(1).max(8).optional(),
}).strict();

export const pluginBrowserGrantSchema = z.object({
  origins: z.array(z.string()),
  selectors: z.array(z.string()),
  target: z.string(),
  navigations: z.array(z.string()).max(16).optional(),
  intercept: pluginBrowserInterceptGrantSchema.optional(),
}).strict();

export const pluginBrowserGrantJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginBrowserGrantSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.browser-grant/v1',
};
/** Capability-scoped host authority, never merged with adapter input. */
export type PluginBrowserInterceptGrant = z.infer<typeof pluginBrowserInterceptGrantSchema>;
export type PluginBrowserGrant = z.infer<typeof pluginBrowserGrantSchema>;
// Zod's record parser drops __proto__; preserve every package path in an independent copy.
const browserFilesSchema = z.custom<Record<string, string>>(value =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(bytes => typeof bytes === 'string'),
).transform(value => Object.fromEntries(Object.entries(value)));
/** IPC structure; identities, file budgets and digest binding require host validation. */
export const browserPluginDescriptorSchema = z.object({
  version: z.literal(1), connector_id: z.string(), capability_id: z.string(),
  release_digest: z.string().regex(/^[a-f0-9]{64}$/), entrypoint: z.string(),
  grant: pluginBrowserGrantSchema, files: browserFilesSchema, digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const browserPluginDescriptorJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(browserPluginDescriptorSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => def === browserFilesSchema._def ? { type: 'object', additionalProperties: { type: 'string' } } : ignoreOverride,
  }),
  $id: 'owngate.browser-plugin-descriptor/v1',
};
export type BrowserPluginDescriptor = z.infer<typeof browserPluginDescriptorSchema>;
export const BROWSER_PLUGIN_MAX_BYTES = 8 * 1024 * 1024;
function isValidCssSelector(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value) && !value.includes('>>');
}

export function validateBrowserUrlPattern(value: unknown, origins: readonly string[], label = 'URL pattern'): string {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\x00-\x1f\x7f\\]/.test(value) || value.includes('**')) {
    throw new Error(`Browser grant ${label} must be a canonical HTTP(S) URL pattern`);
  }
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Invalid browser grant ${label}`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.href !== value || !origins.includes(url.origin)) {
    throw new Error(`Browser grant ${label} must be canonical and within granted origins`);
  }
  if (url.search.includes('*')) {
    throw new Error(`Browser grant ${label} wildcards are only allowed in path segments`);
  }
  for (const segment of url.pathname.split('/')) {
    if (segment.includes('*') && segment.indexOf('*') !== segment.lastIndexOf('*')) {
      throw new Error(`Browser grant ${label} allows at most one wildcard per path segment`);
    }
  }
  return value;
}

export function matchesBrowserUrlPattern(candidateUrl: string, pattern: string): boolean {
  let candidate: URL;
  let pat: URL;
  try {
    candidate = new URL(candidateUrl);
    pat = new URL(pattern);
  } catch { return false; }
  if (!['http:', 'https:'].includes(candidate.protocol) || candidate.username || candidate.password) return false;
  if (candidate.origin !== pat.origin) return false;
  if (pat.search) {
    for (const [key, val] of pat.searchParams) {
      if (!candidate.searchParams.getAll(key).includes(val)) return false;
    }
  }
  if (!pat.pathname.includes('*')) {
    if (pat.search || pat.pathname === '/') return candidate.pathname === pat.pathname;
    if (pat.pathname.endsWith('/')) return candidate.pathname.startsWith(pat.pathname);
    return candidate.pathname === pat.pathname || candidate.pathname.startsWith(`${pat.pathname}/`);
  }
  const patSegs = pat.pathname.split('/');
  const candSegs = candidate.pathname.split('/');
  if (candSegs.length !== patSegs.length) return false;
  for (let i = 0; i < patSegs.length; i++) {
    const ps = patSegs[i]!;
    const cs = candSegs[i]!;
    if (ps === '*') {
      if (!cs.length) return false;
    } else if (ps.includes('*')) {
      const star = ps.indexOf('*');
      const prefix = ps.slice(0, star);
      const suffix = ps.slice(star + 1);
      if (cs.length < prefix.length + suffix.length || !cs.startsWith(prefix) || !cs.endsWith(suffix)) return false;
    } else if (cs !== ps) {
      return false;
    }
  }
  return true;
}

export function validatePluginBrowserGrant(value: unknown): PluginBrowserGrant {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser grant');
  const grant = value as Record<string, unknown>;
  if (Object.keys(grant).some(key => !['origins', 'selectors', 'target', 'navigations', 'intercept'].includes(key))) {
    throw new Error('Unknown browser grant field');
  }
  const origins = grant['origins']; const selectors = grant['selectors']; const target = grant['target'];
  if (!Array.isArray(origins) || !origins.length || origins.length > 32 || new Set(origins).size !== origins.length || origins.some(entry => {
    if (typeof entry !== 'string') return true;
    try { const url = new URL(entry); return !['http:', 'https:'].includes(url.protocol) || !!url.username || !!url.password || url.origin !== entry; } catch { return true; }
  })) throw new Error('Browser grant requires canonical HTTP(S) origins');
  if (!Array.isArray(selectors) || selectors.length > 64 || new Set(selectors).size !== selectors.length || selectors.some(entry => !isValidCssSelector(entry))) {
    throw new Error('Browser grant requires exact CSS selectors');
  }
  if (typeof target !== 'string' || target.length > 2048 || /[\x00-\x1f\x7f]/.test(target)) throw new Error('Browser grant requires a host page target');
  let url: URL;
  try { url = new URL(target); } catch { throw new Error('Invalid browser page target'); }
  if (url.username || url.password || !origins.includes(url.origin) || url.href !== target) throw new Error('Browser target must be canonical and within granted origins');

  let navigations: string[] | undefined;
  if (grant['navigations'] !== undefined) {
    const rawNavs = grant['navigations'];
    if (!Array.isArray(rawNavs) || rawNavs.length > 16 || new Set(rawNavs).size !== rawNavs.length) {
      throw new Error('Browser grant navigations must contain at most 16 unique URL patterns');
    }
    navigations = rawNavs.map(entry => validateBrowserUrlPattern(entry, origins as string[], 'navigation'));
  }

  let intercept: PluginBrowserInterceptGrant | undefined;
  if (grant['intercept'] !== undefined) {
    const parsedIntercept = pluginBrowserInterceptGrantSchema.safeParse(grant['intercept']);
    if (!parsedIntercept.success) throw new Error('Invalid browser intercept grant');
    const patterns = parsedIntercept.data.url_patterns;
    if (new Set(patterns).size !== patterns.length) throw new Error('Browser intercept url_patterns must be unique');
    for (const pattern of patterns) validateBrowserUrlPattern(pattern, origins as string[], 'intercept url_pattern');
    let scrollSelectors: string[] | undefined;
    if (parsedIntercept.data.scroll_selectors !== undefined) {
      const rawScroll = parsedIntercept.data.scroll_selectors;
      if (new Set(rawScroll).size !== rawScroll.length || rawScroll.some(entry => !isValidCssSelector(entry))) {
        throw new Error('Browser intercept scroll_selectors requires unique exact CSS selectors');
      }
      scrollSelectors = [...rawScroll];
    }
    intercept = {
      url_patterns: [...patterns],
      ...(parsedIntercept.data.max_responses !== undefined ? { max_responses: parsedIntercept.data.max_responses } : {}),
      ...(parsedIntercept.data.max_scrolls !== undefined ? { max_scrolls: parsedIntercept.data.max_scrolls } : {}),
      ...(parsedIntercept.data.scroll_wait_ms !== undefined ? { scroll_wait_ms: parsedIntercept.data.scroll_wait_ms } : {}),
      ...(scrollSelectors !== undefined ? { scroll_selectors: scrollSelectors } : {}),
    };
  }

  if (!selectors.length && intercept === undefined) {
    throw new Error('Browser grant requires exact CSS selectors or intercept');
  }

  return pluginBrowserGrantSchema.parse({
    origins: [...(origins as string[])],
    selectors: [...(selectors as string[])],
    target,
    ...(navigations !== undefined ? { navigations } : {}),
    ...(intercept !== undefined ? { intercept } : {}),
  });
}
export function validateBrowserPluginDescriptor(value: unknown, connectorId: unknown, capabilityId: unknown): BrowserPluginDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser runtime descriptor');
  if (!browserPluginDescriptorSchema.safeParse(value).success) throw new Error('Invalid browser runtime descriptor');
  const descriptor = value as BrowserPluginDescriptor;
  if (descriptor.connector_id !== connectorId || descriptor.capability_id !== capabilityId) throw new Error('Browser runtime identity mismatch');
  validatePluginBrowserGrant(descriptor.grant);
  if (!descriptor.files || typeof descriptor.files !== 'object' || Array.isArray(descriptor.files)) throw new Error('Invalid browser runtime files');
  let total = 0;
  const entries = Object.entries(descriptor.files);
  if (!entries.length || entries.length > 2000) throw new Error('Invalid browser runtime file count');
  for (const [path, bytes] of entries) {
    if (!path || path.startsWith('/') || /[\\\x00-\x1f\x7f:]/.test(path) || path.normalize('NFC') !== path || path.split('/').some(part => !part || part === '.' || part === '..') || typeof bytes !== 'string' || bytes.length > 4 * Math.ceil(BROWSER_PLUGIN_MAX_BYTES / 3) || Buffer.from(bytes, 'base64').toString('base64') !== bytes) throw new Error('Invalid browser runtime file');
    total += Buffer.from(bytes, 'base64').length;
    if (total > BROWSER_PLUGIN_MAX_BYTES) throw new Error('Browser runtime package exceeds 8 MiB');
  }
  if (typeof descriptor.entrypoint !== 'string' || !descriptor.entrypoint.startsWith('dist/') || !descriptor.entrypoint.endsWith('.mjs') || !Object.hasOwn(descriptor.files, descriptor.entrypoint)) throw new Error('Invalid browser runtime entrypoint');
  const { digest, ...content } = descriptor;
  if (!/^[a-f0-9]{64}$/.test(digest) || pluginDigest(content) !== digest) throw new Error('Browser runtime descriptor digest mismatch');
  return structuredClone(descriptor);
}
