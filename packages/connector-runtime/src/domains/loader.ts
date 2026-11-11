import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DomainRegistry } from './contract.js';
/** Operator-installed trusted modules, never website content or uploaded extensions. */
export async function loadTrustedDomainConnectors(registry: DomainRegistry, directory: string) {
  for (const file of (await readdir(directory, { withFileTypes: true }))
    .filter((f) => f.isFile() && f.name.endsWith('.mjs'))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const module = (await import(pathToFileURL(resolve(directory, file.name)).href)) as {
      default: unknown;
      extensions?: Record<string, { version: number; schema: Record<string, unknown> }>;
    };
    for (const [name, extension] of Object.entries(module.extensions ?? {}))
      registry.registerExtension(name, extension.version, extension.schema);
    registry.register(module.default as Parameters<DomainRegistry['register']>[0]);
  }
}
