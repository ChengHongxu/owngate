#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compilePluginBundle } from '../packages/connector-runtime/dist/plugin-bundle.js';
import { createPluginPackage } from '../packages/connector-runtime/dist/plugin-package.js';
import { readPluginSource } from '../packages/connector-runtime/dist/plugin-source.js';

export const OFFICIAL_PLUGIN_DIRS = Object.freeze([
  'newapi',
  'bilibili',
  'zhihu',
  'xiaohongshu',
  'x',
  'chatgpt',
]);

const CATALOG_DOMAIN = 'owngate.catalog.v1\n';
const USAGE =
  'Usage: node scripts/build-official-catalog.mjs --out-dir <dir> [--publisher-key <pem>] [--catalog-key <pem>] [--base-url <https://...>] [--expires-days <N>] [--ephemeral-keys]';

function isInside(parent, target) {
  const rel = relative(parent, target);
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'));
}

function parseArgs(argv) {
  const options = {
    outDir: undefined,
    publisherKeyPath: undefined,
    catalogKeyPath: undefined,
    baseUrl: undefined,
    expiresDays: 90,
    ephemeralKeys: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--ephemeral-keys' && !options.ephemeralKeys) {
      options.ephemeralKeys = true;
    } else if (flag === '--out-dir' && !options.outDir && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      options.outDir = argv[++i];
    } else if (flag === '--publisher-key' && !options.publisherKeyPath && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      options.publisherKeyPath = argv[++i];
    } else if (flag === '--catalog-key' && !options.catalogKeyPath && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      options.catalogKeyPath = argv[++i];
    } else if (flag === '--base-url' && !options.baseUrl && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      options.baseUrl = argv[++i];
    } else if (flag === '--expires-days' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      const parsed = Number(argv[++i]);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 3650) {
        throw new Error('--expires-days must be an integer between 1 and 3650');
      }
      options.expiresDays = parsed;
    } else {
      throw new Error(USAGE);
    }
  }
  if (!options.outDir) throw new Error(USAGE);
  if (options.catalogKeyPath && !options.baseUrl) {
    throw new Error('--catalog-key requires --base-url');
  }
  return options;
}

function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid --base-url: expected credential-free HTTPS URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
    throw new Error('--base-url requires a credential-free HTTPS URL without query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

async function loadEd25519Key(path, label) {
  const key = createPrivateKey(await readFile(resolve(path)));
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`${label} requires an Ed25519 private key`);
  }
  return key;
}

export async function buildOfficialCatalog({
  connectorsRoot = resolve(import.meta.dirname, '..', 'connectors'),
  outDir,
  publisherKey,
  catalogKey,
  baseUrl,
  expiresDays = 90,
  ephemeralKeys = false,
}) {
  if (!outDir) throw new Error('outDir is required');
  const resolvedOut = resolve(outDir);
  await mkdir(resolvedOut, { recursive: true });
  const actualOut = await realpath(resolvedOut);
  const actualConnectorsRoot = await realpath(resolve(connectorsRoot));

  const normalizedBaseUrl = baseUrl ? normalizeBaseUrl(baseUrl) : undefined;
  let effectivePublisherKey = publisherKey;
  let effectiveCatalogKey = catalogKey;
  const ephemeralPublicKeys = {};

  if (!effectivePublisherKey && ephemeralKeys) {
    const generated = generateKeyPairSync('ed25519');
    effectivePublisherKey = generated.privateKey;
    ephemeralPublicKeys.publisher = generated.publicKey.export({ type: 'spki', format: 'pem' });
  }
  if (normalizedBaseUrl && !effectiveCatalogKey && ephemeralKeys) {
    const generated = generateKeyPairSync('ed25519');
    effectiveCatalogKey = generated.privateKey;
    ephemeralPublicKeys.catalog = generated.publicKey.export({ type: 'spki', format: 'pem' });
  }

  const publisherPublicKey = effectivePublisherKey ? createPublicKey(effectivePublisherKey) : undefined;
  const catalogPublicKey = effectiveCatalogKey ? createPublicKey(effectiveCatalogKey) : undefined;

  const plugins = [];
  for (const dirName of OFFICIAL_PLUGIN_DIRS) {
    const sourceRoot = await realpath(join(actualConnectorsRoot, dirName));
    if (isInside(sourceRoot, actualOut)) {
      throw new Error(`Output directory must be outside plugin source directory: ${dirName}`);
    }
    const files = await readPluginSource(sourceRoot);
    const draft = compilePluginBundle(createPluginPackage(files), { allowUnsigned: true });
    const archive = effectivePublisherKey
      ? createPluginPackage(files, { signingKey: effectivePublisherKey })
      : createPluginPackage(files);
    const verified = compilePluginBundle(
      archive,
      publisherPublicKey
        ? { trustedKeys: { [draft.publisher]: [publisherPublicKey] } }
        : { allowUnsigned: true },
    );

    const primaryConnector = verified.connectors[0];
    const fileName = `${primaryConnector.local_id}-${verified.version}.ogp`;
    const filePath = join(actualOut, fileName);
    await writeFile(filePath, archive, { mode: 0o644 });

    const sha256 = createHash('sha256').update(archive).digest('hex');
    plugins.push({
      id: verified.id,
      name: verified.name,
      version: verified.version,
      publisher: verified.publisher,
      local_id: primaryConnector.local_id,
      connector_id: primaryConnector.id,
      runtime: primaryConnector.runtime.name,
      capabilities: Object.keys(primaryConnector.compiled.capabilities),
      file: fileName,
      path: filePath,
      bytes: archive.length,
      release_digest: verified.digest,
      sha256,
      signed: verified.signed,
    });
  }

  const summary = {
    out_dir: actualOut,
    mode: normalizedBaseUrl ? 'remote' : 'local',
    signed_packages: Boolean(effectivePublisherKey),
    signed_catalog: false,
    ...(Object.keys(ephemeralPublicKeys).length ? { ephemeral_public_keys: ephemeralPublicKeys } : {}),
    plugins,
  };

  if (normalizedBaseUrl) {
    const expiresAt = new Date(Date.now() + expiresDays * 86_400_000).toISOString();
    const indexDoc = {
      apiVersion: 'owngate.catalog/v1',
      expires_at: expiresAt,
      releases: plugins.map((plugin) => ({
        id: plugin.id,
        version: plugin.version,
        url: `${normalizedBaseUrl}/${plugin.file}`,
        sha256: plugin.sha256,
      })),
    };
    const indexBytes = Buffer.from(JSON.stringify(indexDoc, null, 2) + '\n', 'utf8');
    const indexPath = join(actualOut, 'index.json');
    await writeFile(indexPath, indexBytes, { mode: 0o644 });
    summary.index_path = indexPath;
    summary.expires_at = expiresAt;

    if (effectiveCatalogKey && catalogPublicKey) {
      const signature = sign(null, Buffer.concat([Buffer.from(CATALOG_DOMAIN), indexBytes]), effectiveCatalogKey);
      if (
        signature.length !== 64 ||
        !verify(null, Buffer.concat([Buffer.from(CATALOG_DOMAIN), indexBytes]), catalogPublicKey, signature)
      ) {
        throw new Error('Catalog signature self-verification failed');
      }
      const signaturePath = `${indexPath}.sig`;
      await writeFile(signaturePath, signature, { mode: 0o644 });
      summary.signature_path = signaturePath;
      summary.signed_catalog = true;
    }
  } else {
    // Plain-text summary (.txt) is ignored by OWNGATE_PLUGIN_CATALOG_DIR scanner, keeping the directory directly loadable.
    const lines = [
      '# OwnGate Official Plugin Catalog (Local Directory Mode)',
      `# Generated: ${new Date().toISOString()}`,
      `# Signed packages: ${Boolean(effectivePublisherKey)}`,
      '',
      ...plugins.map(
        (p) =>
          `${p.sha256}  ${p.file}  id=${p.id}  version=${p.version}  runtime=${p.runtime}  capabilities=${p.capabilities.join(',')}  bytes=${p.bytes}`,
      ),
      '',
    ];
    const manifestPath = join(actualOut, 'CATALOG.txt');
    await writeFile(manifestPath, lines.join('\n'), { mode: 0o644 });
    summary.manifest_path = manifestPath;
  }

  return summary;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const publisherKey = opts.publisherKeyPath
    ? await loadEd25519Key(opts.publisherKeyPath, '--publisher-key')
    : undefined;
  const catalogKey = opts.catalogKeyPath
    ? await loadEd25519Key(opts.catalogKeyPath, '--catalog-key')
    : undefined;

  const summary = await buildOfficialCatalog({
    outDir: opts.outDir,
    publisherKey,
    catalogKey,
    baseUrl: opts.baseUrl,
    expiresDays: opts.expiresDays,
    ephemeralKeys: opts.ephemeralKeys,
  });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
  main().catch((error) => {
    process.stderr.write(`Catalog build failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
