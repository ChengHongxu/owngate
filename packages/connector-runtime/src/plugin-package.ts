import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { parseDocument } from 'yaml';
import { pluginVersionSchema } from './plugin.js';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

export const PLUGIN_PACKAGE_LIMITS = Object.freeze({ archiveBytes: 20 * 1024 * 1024, expandedBytes: 100 * 1024 * 1024, files: 2000 });
export const PLUGIN_RELEASE_DOMAIN = 'owngate.release.v1\n';
export interface PluginPackageLimits { archiveBytes: number; expandedBytes: number; files: number }
/** Structural metadata contract; package paths, coverage and trust are verified separately. */
export const pluginReleaseFileSchema = z.object({
  path: z.string(), size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const pluginReleaseSchema = z.object({
  apiVersion: z.literal('owngate.release/v1'), id: z.string(), version: z.string(), publisher: z.string(), files: z.array(pluginReleaseFileSchema),
}).strict();
export const pluginReleaseJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginReleaseSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.release/v1',
};
export type PluginReleaseFile = z.infer<typeof pluginReleaseFileSchema>;
export type PluginRelease = z.infer<typeof pluginReleaseSchema>;
export type PluginPackageKey = KeyObject | string | Buffer;
export interface VerifyPluginPackageOptions {
  /** Only these externally configured keys establish publisher trust. */
  trustedKeys?: Readonly<Record<string, readonly PluginPackageKey[]>>;
  allowUnsigned?: boolean;
  /** May lower, but never raise, the hard limits. Counts include release metadata. */
  limits?: Partial<PluginPackageLimits>;
}
export interface VerifiedPluginPackage {
  files: Map<string, Buffer>; manifest: Record<string, unknown>; release: PluginRelease;
  /** Hash of exact release.json bytes; distinct from pluginDigest's canonical source hash. */
  digest: string; signed: boolean; publisher: string;
}
export interface CreatePluginPackageOptions {
  /** Absent means an unsigned development package. release.sig is raw 64-byte Ed25519. */
  signingKey?: PluginPackageKey;
  limits?: Partial<PluginPackageLimits>;
}
const BLOCK = 512;
const RESERVED = new Set(['release.json', 'release.sig']);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const order = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function limitsFor(input: Partial<PluginPackageLimits> = {}): PluginPackageLimits {
  const limits = { ...PLUGIN_PACKAGE_LIMITS, ...input };
  for (const name of ['archiveBytes', 'expandedBytes', 'files'] as const) {
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > PLUGIN_PACKAGE_LIMITS[name]) throw new Error(`Invalid package limit: ${name}`);
  }
  return limits;
}
function canonicalPath(path: string): void {
  if (!path || /[\\\x00-\x1f\x7f:]/.test(path) || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..') || path.normalize('NFC') !== path) throw new Error(`Noncanonical package path: ${path}`);
}
function utf8(bytes: Uint8Array): string { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
function field(header: Buffer, offset: number, length: number): string {
  const bytes = header.subarray(offset, offset + length);
  const nul = bytes.indexOf(0);
  if (nul >= 0 && bytes.subarray(nul).some(byte => byte !== 0)) throw new Error('Invalid tar string field');
  return utf8(nul < 0 ? bytes : bytes.subarray(0, nul));
}
function octal(header: Buffer, offset: number, length: number): number {
  const value = header.subarray(offset, offset + length).toString('latin1');
  if (!/^[0-7]+[\0 ]*$/.test(value)) throw new Error('Invalid tar octal field');
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) throw new Error('Tar number exceeds safe range');
  return number;
}
function readTar(archive: Uint8Array, limits: PluginPackageLimits): Map<string, Buffer> {
  if (archive.byteLength > limits.archiveBytes) throw new Error('Package archive size limit exceeded');
  const bytes = Buffer.from(archive); // Own the bytes: caller mutation cannot change verified content.
  if (bytes.length % BLOCK !== 0) throw new Error('Truncated tar archive');
  const files = new Map<string, Buffer>();
  let offset = 0; let expanded = 0;
  while (offset + BLOCK <= bytes.length) {
    const header = bytes.subarray(offset, offset + BLOCK);
    if (header.every(byte => byte === 0)) {
      if (bytes.length - offset < BLOCK * 2 || bytes.subarray(offset).some(byte => byte !== 0)) throw new Error('Invalid tar terminator or trailing data');
      return files;
    }
    const checksum = octal(header, 148, 8);
    const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (actual !== checksum) throw new Error('Tar checksum mismatch');
    if (header.toString('latin1', 257, 263) !== 'ustar\0' || header.toString('latin1', 263, 265) !== '00') throw new Error('Only POSIX ustar packages are supported');
    if (header[156] !== 0 && header[156] !== 48) throw new Error('Tar entries must be regular files');
    if (header.subarray(157, 257).some(byte => byte !== 0)) throw new Error('Tar link targets are forbidden');
    const name = field(header, 0, 100); const prefix = field(header, 345, 155);
    if (!name) throw new Error('Empty tar file name');
    const path = prefix ? `${prefix}/${name}` : name;
    canonicalPath(path);
    if (files.has(path)) throw new Error(`Duplicate package path: ${path}`);
    const size = octal(header, 124, 12);
    expanded += size;
    if (expanded > limits.expandedBytes) throw new Error('Package expanded size limit exceeded');
    if (files.size >= limits.files) throw new Error('Package file count limit exceeded');
    const start = offset + BLOCK; const end = start + size;
    const next = start + Math.ceil(size / BLOCK) * BLOCK;
    if (next > bytes.length) throw new Error('Truncated tar file');
    if (bytes.subarray(end, next).some(byte => byte !== 0)) throw new Error('Nonzero tar file padding');
    files.set(path, bytes.subarray(start, end));
    offset = next;
  }
  throw new Error('Missing tar terminator');
}
function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function document(bytes: Buffer, json: boolean): Record<string, unknown> {
  const source = utf8(bytes);
  if (json) JSON.parse(source); // JSON files must use JSON syntax, not just YAML-compatible syntax.
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid document or duplicate keys');
  return object(doc.toJS({ maxAliasCount: 0 }), 'Document');
}
function manifestFrom(files: ReadonlyMap<string, Buffer>): Record<string, unknown> {
  const names = ['plugin.json', 'plugin.yaml'].filter(name => files.has(name));
  if (names.length !== 1) throw new Error('Package requires exactly one plugin.json or plugin.yaml');
  const name = names[0]!; const bytes = files.get(name)!;
  if (bytes.length > 128 * 1024) throw new Error('Plugin manifest size limit exceeded');
  const manifest = document(bytes, name.endsWith('.json'));
  if (manifest['apiVersion'] !== 'owngate.plugin/v1' || typeof manifest['id'] !== 'string' || !/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/.test(manifest['id']) || !pluginVersionSchema.safeParse(manifest['version']).success) throw new Error('Invalid plugin manifest identity or version');
  if (manifest['publisher'] !== undefined && manifest['publisher'] !== manifest['id'].split('/')[0]) throw new Error('Manifest publisher must match id namespace');
  return manifest;
}
function releaseFrom(bytes: Buffer): PluginRelease {
  const raw = document(bytes, true);
  const parsedRelease = pluginReleaseSchema.extend({ files: z.array(z.unknown()) }).safeParse(raw);
  if (!parsedRelease.success) throw new Error('Invalid release metadata');
  let previous: string | undefined;
  for (const value of parsedRelease.data.files) {
    const entry = object(value, 'Release file');
    const parsed = pluginReleaseFileSchema.safeParse(entry);
    if (!parsed.success) throw new Error('Invalid release file metadata');
    const file = parsed.data;
    canonicalPath(file.path);
    if (RESERVED.has(file.path) || (previous !== undefined && order(previous, file.path) >= 0)) throw new Error('Release files must be sorted, unique and exclude release metadata');
    previous = file.path;
  }
  return raw as unknown as PluginRelease;
}
function keyFor(key: PluginPackageKey, privateKey: boolean): KeyObject {
  const parsed = key instanceof KeyObject ? key : privateKey ? createPrivateKey(key) : createPublicKey(key);
  if (parsed.asymmetricKeyType !== 'ed25519' || parsed.type !== (privateKey ? 'private' : 'public')) throw new Error('An Ed25519 ' + (privateKey ? 'private' : 'public') + ' key is required');
  return parsed;
}
/** Verify an uncompressed .ogp without extraction or loading any packaged code. */
export function verifyPluginPackage(archive: Uint8Array, options: VerifyPluginPackageOptions = {}): VerifiedPluginPackage {
  const files = readTar(archive, limitsFor(options.limits));
  const manifest = manifestFrom(files);
  const releaseBytes = files.get('release.json');
  if (!releaseBytes) throw new Error('Missing release.json');
  const release = releaseFrom(releaseBytes);
  if (release.id !== manifest['id'] || release.version !== manifest['version'] || release.publisher !== release.id.split('/')[0]) throw new Error('Manifest and release identity/version mismatch');
  if (release.files.length !== files.size - 1 - Number(files.has('release.sig'))) throw new Error('Release coverage mismatch');
  for (const entry of release.files) {
    const bytes = files.get(entry.path);
    if (!bytes || bytes.length !== entry.size || sha256(bytes) !== entry.sha256) throw new Error(`Release file integrity mismatch: ${entry.path}`);
  }
  const signature = files.get('release.sig');
  if (signature) {
    if (signature.length !== 64) throw new Error('Invalid Ed25519 signature length');
    const keys = options.trustedKeys && Object.hasOwn(options.trustedKeys, release.publisher) ? options.trustedKeys[release.publisher] ?? [] : [];
    const message = Buffer.concat([Buffer.from(PLUGIN_RELEASE_DOMAIN), releaseBytes]);
    if (!keys.some(key => verify(null, message, keyFor(key, false), signature))) throw new Error('Release signature is not trusted for publisher');
  } else if (options.allowUnsigned !== true) throw new Error('Unsigned package requires explicit allowUnsigned');
  return { files, manifest, release, digest: sha256(releaseBytes), signed: signature !== undefined, publisher: release.publisher };
}
function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length >= length) throw new Error('Tar numeric field overflow');
  header.write(text, offset, length - 1, 'ascii');
}
function tarHeader(path: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  let name = path; let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const split = [...path.matchAll(/\//g)].map(match => match.index).reverse().find(index => Buffer.byteLength(path.slice(0, index)) <= 155 && Buffer.byteLength(path.slice(index + 1)) <= 100);
    if (split === undefined) throw new Error(`Path does not fit ustar: ${path}`);
    prefix = path.slice(0, split); name = path.slice(split + 1);
  }
  header.write(name, 0, 100, 'utf8'); header.write(prefix, 345, 155, 'utf8');
  writeOctal(header, 100, 8, 0o644); writeOctal(header, 108, 8, 0); writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size); writeOctal(header, 136, 12, 0);
  header[156] = 48; header.write('ustar\0', 257, 'ascii'); header.write('00', 263, 'ascii');
  header.fill(32, 148, 156); writeOctal(header, 148, 7, header.reduce((sum, byte) => sum + byte, 0)); header[155] = 32;
  return header;
}
/** Input contains payload files only. The writer generates release metadata and a deterministic ustar archive. */
export function createPluginPackage(input: ReadonlyMap<string, Uint8Array>, options: CreatePluginPackageOptions = {}): Buffer {
  const limits = limitsFor(options.limits); const files = new Map<string, Buffer>();
  let expanded = 0; let archiveSize = BLOCK * 2;
  const add = (path: string, bytes: Uint8Array): void => {
    canonicalPath(path);
    if (files.has(path)) throw new Error(`Duplicate package path: ${path}`);
    expanded += bytes.byteLength; archiveSize += BLOCK + Math.ceil(bytes.byteLength / BLOCK) * BLOCK;
    if (files.size >= limits.files) throw new Error('Package file count limit exceeded');
    if (expanded > limits.expandedBytes) throw new Error('Package expanded size limit exceeded');
    if (archiveSize > limits.archiveBytes) throw new Error('Package archive size limit exceeded');
    files.set(path, Buffer.from(bytes));
  };
  for (const [path, bytes] of input) {
    if (RESERVED.has(path)) throw new Error('Input must exclude release.json and release.sig');
    add(path, bytes);
  }
  const manifest = manifestFrom(files);
  const id = manifest['id'] as string;
  const release: PluginRelease = { apiVersion: 'owngate.release/v1', id, version: manifest['version'] as string, publisher: id.split('/')[0]!, files: [...files].sort(([a], [b]) => order(a, b)).map(([path, bytes]) => ({ path, size: bytes.length, sha256: sha256(bytes) })) };
  const releaseBytes = Buffer.from(JSON.stringify(release));
  add('release.json', releaseBytes);
  if (options.signingKey !== undefined) add('release.sig', sign(null, Buffer.concat([Buffer.from(PLUGIN_RELEASE_DOMAIN), releaseBytes]), keyFor(options.signingKey, true)));
  const chunks: Buffer[] = [];
  for (const [path, bytes] of [...files].sort(([a], [b]) => order(a, b))) chunks.push(tarHeader(path, bytes.length), bytes, Buffer.alloc((BLOCK - bytes.length % BLOCK) % BLOCK));
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks, archiveSize);
}
