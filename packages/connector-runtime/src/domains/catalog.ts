import type { CompiledConnector } from '../loader.js';
import type { ConnectorDefinition } from './contract.js';
import { operationCapability } from './capability.js';
import { snapshotExecutionBindings } from '../execution-binding.js';
import { compileVerification } from '../verification.js';

function declaresConfigField(schema: Record<string, unknown>, key: string, root = schema, seen = new Set<object>()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const properties = schema['properties'] as Record<string, unknown> | undefined;
  if (properties && Object.hasOwn(properties, key)) return true;
  const literals = [schema['const'], ...(Array.isArray(schema['enum']) ? schema['enum'] : [])];
  if (literals.some(value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key))) return true;
  if (Array.isArray(schema['required']) && schema['required'].includes(key)) return true;
  const patterns = schema['patternProperties'] as Record<string, unknown> | undefined;
  if (patterns && Object.keys(patterns).some(pattern => new RegExp(pattern).test(key))) return true;
  if (typeof schema['$ref'] === 'string' && schema['$ref'].startsWith('#/')) {
    let target: unknown = root;
    for (const part of schema['$ref'].slice(2).split('/')) {
      const token = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
      target = typeof target === 'object' && target !== null ? (target as Record<string, unknown>)[token] : undefined;
    }
    if (typeof target === 'object' && target !== null && declaresConfigField(target as Record<string, unknown>, key, root, seen)) return true;
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf', 'if', 'then', 'else', 'not', 'dependencies', 'dependentSchemas']) {
    const value = schema[keyword];
    const dependencies = keyword === 'dependencies' || keyword === 'dependentSchemas';
    if (dependencies && value && typeof value === 'object' && Object.hasOwn(value, key)) return true;
    const children = Array.isArray(value) ? value : dependencies && value && typeof value === 'object'
      ? Object.values(value) : [value];
    if (keyword === 'dependencies' && children.some(child => Array.isArray(child) && child.includes(key))) return true;
    for (const child of children)
      if (child && typeof child === 'object' && declaresConfigField(child as Record<string, unknown>, key, root, seen)) return true;
  }
  return false;
}

/**
 * Compile an independent catalog snapshot from a definition already validated by
 * DomainRegistry (including schemas, extensions and handler requirements). This
 * projection preserves ordinary targets and binds only declared operation IDs to
 * this definition. It does not replace registry validation or decide admission or permissions.
 */
export function compileDomainConnector(definition: ConnectorDefinition, declared?: CompiledConnector): CompiledConnector {
  const required = definition.config['required'] as string[] | undefined;
  const properties = definition.config['properties'] as
    Record<string, Record<string, unknown>> | undefined;
  if (declared) {
    const bindings = snapshotExecutionBindings(declared.capabilities, declared.executionBindings);
    for (const operation of definition.operations) {
      const binding = Object.hasOwn(bindings, operation.id) ? bindings[operation.id] : undefined;
      if (binding?.kind === 'code' || binding?.kind === 'browser' && binding.implementation === 'package')
        throw new Error(`Package execution cannot be replaced by domain routing: ${operation.id}`);
    }
  }
  const compiled = structuredClone({
    ...declared,
    id: definition.id,
    version: definition.version,
    title: declared?.title ?? definition.id,
    transport: declared?.transport ?? 'http',
    domainDefinition: definition,
    authDeclaration: { ...definition.auth },
    resources: definition.resources.map(resource => ({ ...resource })),
    configSchema: structuredClone(definition.config),
    configHostFields: [...new Set([
      ...Object.keys(declared?.config ?? {}).filter(key => !declaresConfigField(definition.config, key)),
      ...(!declared ? ['allowed_endpoints', 'allow_private'] : []),
    ])],
    extensions: structuredClone(definition.extensions),
    config: {
      ...(declared?.config ?? {}),
      ...Object.fromEntries(
        Object.entries(properties ?? {}).map(([key, value]) => [
          key,
          { ...structuredClone(value), 'x-form-required': required?.includes(key) ?? false },
        ]),
      ),
      ...(!declared ? { allowed_endpoints: {
        type: 'array',
        label: '额外允许的请求地址',
        default: [],
        description: '仅在连接器需要访问其他路径时设置；支持单段 *。',
      },
      allow_private: {
        type: 'boolean',
        label: '允许访问内网',
        default: false,
      } } : {}),
    },
    ...(definition.auth.kind === 'bearer'
      ? {
          auth: {
            type: 'bearer',
            fields: {
              access_token: {
                type: 'string',
                label: '访问令牌',
                secret: true,
                required: true,
              },
            },
          },
        }
      : {}),
    executionBindings: {
      ...declared?.executionBindings,
      ...Object.fromEntries(definition.operations.map(op => [op.id,
        { kind: 'domain' as const, definition_id: definition.id, operation_id: op.id },
      ])),
    },
    capabilities: {
      ...declared?.capabilities,
      ...Object.fromEntries(definition.operations.map(op => [
        op.id, operationCapability(op, declared?.capabilities[op.id]),
      ])),
    },
  });
  const verification = compileVerification(definition.verification ?? declared?.verification,
    compiled.capabilities, 'connector.verification');
  if (verification !== undefined) compiled.verification = verification;
  compiled.executionBindings = snapshotExecutionBindings(compiled.capabilities, compiled.executionBindings);
  return compiled;
}
