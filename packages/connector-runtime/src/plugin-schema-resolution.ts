import { packagedPluginManifestSchema } from './plugin-manifest.js';
import { verifyPluginPackage, PLUGIN_PACKAGE_LIMITS, type VerifiedPluginPackage, type VerifyPluginPackageOptions } from './plugin-package.js';
import { parseExtensionSource } from './openapi.js';
import { assertJson } from './domains/json.js';
import { readSchemaComponents, resolveSchemaRefs } from './schema-ref.js';
import type { PluginSchemaImport } from './plugin-schema-dependency.js';

export function readPackagedDefinition(pkg: VerifiedPluginPackage, path: string): Record<string, unknown> {
  const bytes = pkg.files.get(path);
  if (!bytes || bytes.length > 128 * 1024) throw new Error('Connector manifest missing or too large');
  return parseExtensionSource(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

/** Resolve vendored data dependencies only; never import a provider entrypoint. */
export function resolvePluginSchemaDependencies(pkg: VerifiedPluginPackage, options: VerifyPluginPackageOptions) {
  let expanded = [...pkg.files.values()].reduce((total, bytes) => total + bytes.length, 0);
  let files = pkg.files.size;
  let packages = 1;
  let schemaBytes = 0;
  const expandedLimit = Math.min(options.limits?.expandedBytes ?? PLUGIN_PACKAGE_LIMITS.expandedBytes, PLUGIN_PACKAGE_LIMITS.expandedBytes);
  const filesLimit = Math.min(options.limits?.files ?? PLUGIN_PACKAGE_LIMITS.files, PLUGIN_PACKAGE_LIMITS.files);
  const consumeBytes = (bytes: number) => {
    schemaBytes += bytes;
    if (schemaBytes > 1024 * 1024) throw new Error('Schema dependency expansion exceeds 1 MiB');
  };
  const active = new Set<string>();
  const resolvePackage = (current: VerifiedPluginPackage, depth: number): {
    exports: Map<string, Record<string, unknown>>;
    importSchemas: (definition: Record<string, unknown>, imports: readonly PluginSchemaImport[]) => Record<string, unknown>;
  } => {
    if (active.has(current.digest)) throw new Error('Cyclic schema package dependency');
    active.add(current.digest);
    // Keep the root's existing full-manifest error ordering in the bundle compiler.
    const manifest = packagedPluginManifestSchema.pick({ schema_dependencies: true, schema_exports: true }).parse({
      schema_dependencies: current.manifest['schema_dependencies'], schema_exports: current.manifest['schema_exports'],
    });
    const dependencies = new Map<string, Map<string, Record<string, unknown>>>();
    for (const pin of manifest.schema_dependencies ?? []) {
      if (dependencies.has(pin.alias)) throw new Error('Duplicate schema dependency alias: ' + pin.alias);
      if (depth >= 8) throw new Error('Schema dependency depth limit exceeded');
      if (++packages > 64) throw new Error('Schema dependency package count limit exceeded');
      const archive = current.files.get(pin.archive);
      if (!archive) throw new Error('Schema dependency archive missing: ' + pin.archive);
      if (expanded >= expandedLimit || files >= filesLimit) throw new Error('Schema dependency aggregate package limit exceeded');
      const provider = verifyPluginPackage(archive, { ...options, limits: { ...options.limits,
        expandedBytes: expandedLimit - expanded, files: filesLimit - files } });
      expanded += [...provider.files.values()].reduce((total, bytes) => total + bytes.length, 0);
      files += provider.files.size;
      if (provider.release.id !== pin.plugin_id || provider.release.version !== pin.version || provider.digest !== pin.release_digest)
        throw new Error('Schema dependency identity/version/digest mismatch');
      dependencies.set(pin.alias, resolvePackage(provider, depth + 1).exports);
    }
    const importSchemas = (definition: Record<string, unknown>, imports: readonly PluginSchemaImport[]) => {
      assertJson(definition);
      const schemas = readSchemaComponents(definition['components']);
      for (const entry of imports) {
        if (Object.hasOwn(schemas, entry.local)) throw new Error('Schema import local name collision: ' + entry.local);
        const schema = dependencies.get(entry.dependency)?.get(entry.export);
        if (!schema) throw new Error('Schema import dependency or export missing');
        consumeBytes(Buffer.byteLength(JSON.stringify(schema)));
        // Own-key assignment also works for names such as __proto__.
        Object.defineProperty(schemas, entry.local, { value: structuredClone(schema), enumerable: true, configurable: true });
      }
      return { ...definition, components: { schemas } };
    };
    const exports = new Map<string, Record<string, unknown>>();
    if (depth > 0 || manifest.schema_exports?.length) {
      const declaration = packagedPluginManifestSchema.parse(current.manifest);
      const definitions = new Map<string, Record<string, unknown>>();
      const definitionOf = (connector: typeof declaration.connectors[number]) => {
        let definition = definitions.get(connector.id);
        if (definition) return definition;
        definition = readPackagedDefinition(current, connector.manifest);
        if (definition['connector'] !== connector.id || definition['version'] !== current.release.version)
          throw new Error('Schema export connector identity/version mismatch');
        definition = importSchemas(definition, connector.schema_imports ?? []);
        definitions.set(connector.id, definition);
        return definition;
      };
      // Validate even unused imports without compiling or executing provider runtimes.
      if (depth > 0) for (const connector of declaration.connectors) {
        if (connector.schema_imports?.length) definitionOf(connector);
      }
      for (const entry of declaration.schema_exports ?? []) {
        if (exports.has(entry.name)) throw new Error('Duplicate schema export: ' + entry.name);
        const connectors = declaration.connectors.filter(connector => connector.id === entry.connector);
        if (connectors.length !== 1) throw new Error('Schema export connector missing or duplicated');
        const schemas = readSchemaComponents(definitionOf(connectors[0]!)['components']);
        if (!Object.hasOwn(schemas, entry.schema)) throw new Error('Schema export target missing: ' + entry.schema);
        exports.set(entry.name, resolveSchemaRefs({ $ref: '#/components/schemas/' + entry.schema }, schemas, consumeBytes));
      }
    }
    active.delete(current.digest);
    return { exports, importSchemas };
  };
  return { importSchemas: resolvePackage(pkg, 0).importSchemas, consumeBytes };
}
