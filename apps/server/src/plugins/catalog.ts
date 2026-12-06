import { createHash, verify } from 'node:crypto';
import { fetch } from 'undici';
import type { PluginPackageKey } from '@owngate/connector-runtime';
import { httpDispatcher } from '../http-egress.js';

export const PLUGIN_CATALOG_DOMAIN = 'owngate.catalog.v1\n';
export interface RemotePluginCatalog {
  url: string;
  trustedKeys: readonly PluginPackageKey[];
}
interface CatalogRelease { id: string; version: string; url: string; sha256: string }
interface CatalogIndex {
  apiVersion: 'owngate.catalog/v1';
  expires_at: string;
  releases: CatalogRelease[];
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Catalog requires credential-free HTTPS URLs');
  return url;
}
/** Downloads use the same checked, pinned public-address policy as plugin HTTP requests. */
export async function downloadCatalogFile(url: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  const target = httpsUrl(url);
  const dispatcher = await httpDispatcher(target, false, undefined, signal);
  try {
    const response = await fetch(target, { dispatcher, signal, redirect: 'error' });
    if (!response.ok || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new Error('Catalog download failed or exceeded size limit');
    }
    const chunks: Buffer[] = []; let size = 0;
    if (!response.body) throw new Error('Empty catalog response');
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error('Catalog download exceeded size limit');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally { await dispatcher.destroy(); }
}
/** Verify the exact index bytes before interpreting any release URLs. */
export function verifyCatalogIndex(bytes: Buffer, signature: Buffer, keys: readonly PluginPackageKey[], now: number): CatalogIndex {
  if (bytes.length > 1024 * 1024 || signature.length !== 64 || !keys.length
      || !keys.some(key => verify(null, Buffer.concat([Buffer.from(PLUGIN_CATALOG_DOMAIN), bytes]), key, signature))) {
    throw new Error('Catalog signature is not trusted');
  }
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!object(value) || Object.keys(value).some(key => !['apiVersion', 'expires_at', 'releases'].includes(key))
      || value['apiVersion'] !== 'owngate.catalog/v1' || typeof value['expires_at'] !== 'string'
      || !Number.isFinite(Date.parse(value['expires_at'])) || Date.parse(value['expires_at']) <= now
      || !Array.isArray(value['releases']) || value['releases'].length > 100) throw new Error('Invalid or expired catalog index');
  const identities = new Set<string>();
  for (const release of value['releases']) {
    if (!object(release) || Object.keys(release).some(key => !['id', 'version', 'url', 'sha256'].includes(key))
        || typeof release['id'] !== 'string' || !/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/.test(release['id'])
        || typeof release['version'] !== 'string' || !release['version'] || release['version'].length > 200
        || typeof release['url'] !== 'string' || typeof release['sha256'] !== 'string' || !/^[a-f0-9]{64}$/.test(release['sha256'])) throw new Error('Invalid catalog release');
    httpsUrl(release['url']);
    const identity = `${release['id']}@${release['version']}`;
    if (identities.has(identity)) throw new Error('Duplicate catalog release');
    identities.add(identity);
  }
  return value as unknown as CatalogIndex;
}
export async function readRemoteCatalog(
  source: RemotePluginCatalog,
  now: number,
  download = downloadCatalogFile,
): Promise<Array<{ release: CatalogRelease; bytes: Buffer }>> {
  const url = httpsUrl(source.url).href;
  const signal = AbortSignal.timeout(120_000);
  const index = await download(url, 1024 * 1024, signal);
  const signatureUrl = new URL(url);
  signatureUrl.pathname += '.sig';
  const signature = await download(signatureUrl.href, 64, signal);
  const catalog = verifyCatalogIndex(index, signature, source.trustedKeys, now);
  const result: Array<{ release: CatalogRelease; bytes: Buffer }> = [];
  let total = 0;
  for (const release of catalog.releases) {
    const bytes = await download(release.url, 20 * 1024 * 1024, signal);
    total += bytes.length;
    if (total > 100 * 1024 * 1024) throw new Error('Catalog packages exceed aggregate size limit');
    if (createHash('sha256').update(bytes).digest('hex') !== release.sha256) throw new Error('Catalog package digest mismatch');
    result.push({ release, bytes });
  }
  return result;
}
