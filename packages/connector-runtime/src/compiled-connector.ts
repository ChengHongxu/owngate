import { z } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { capabilitySchema, capabilityJsonSchema, runtimeIdSchema, verificationPlanSchema, type AuthFlow, type Capability, type PresenceMode } from '@owngate/core';
import { assertJson } from './domains/json.js';
import { authDefinitionSchema, resourceDefinitionSchema, connectorSchema, connectorJsonSchema,
  type ConnectorDefinition, type OperationDefinition } from './domains/contract.js';
import { executionBindingSchema, executionBindingJsonSchema } from './execution-binding.js';
import { compiledCapabilityDefinitionSchema, compiledCapabilityDefinitionJsonSchema } from './compiled-capability.js';
import { authConfigSchema, authConfigJsonSchema } from './auth-config.js';
import { httpConfigSchema, httpConfigJsonSchema } from './http-config.js';
import { loginConfigSchema } from './login-config.js';

const embeddedSchema = z.custom<Record<string, unknown>>(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { assertJson(value); return true; } catch { return false; }
}, 'Expected a JSON object').transform(value => structuredClone(value));

// Unlike z.record, retain special own dictionary keys in independent snapshots.
function dictionary<T extends z.ZodTypeAny>(item: T) {
  return embeddedSchema.transform((value, context): Record<string, z.output<T>> =>
    Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      const parsed = item.safeParse(entry);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) context.addIssue({ ...issue, path: [key, ...issue.path] });
        return [key, undefined as z.output<T>];
      }
      return [key, parsed.data];
    })));
}
// Validate with the shared declarations, but retain compiled snapshots verbatim:
// declaration parsers can insert defaults or omit special own dictionary keys.
function snapshot<T extends z.ZodTypeAny, Output = z.output<T>>(schema: T) {
  return z.custom<Output>().transform((value, context) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) context.addIssue(issue);
      return z.NEVER;
    }
    return structuredClone(value);
  });
}
type Execution = NonNullable<Capability['execution']>;
type CapabilitySnapshot = Omit<Capability, 'execution'> & {
  execution?: Omit<Execution, 'cache' | 'features'> & Partial<Pick<Execution, 'cache' | 'features'>>;
};
const capabilities = dictionary(snapshot<typeof capabilitySchema, CapabilitySnapshot>(capabilitySchema));
const bindings = dictionary(executionBindingSchema);
const definitions = dictionary(snapshot(compiledCapabilityDefinitionSchema));
const http = snapshot(httpConfigSchema);
type OperationSnapshot = Omit<OperationDefinition, 'cache' | 'features'> &
  Partial<Pick<OperationDefinition, 'cache' | 'features'>>;
type DomainDefinitionSnapshot = Omit<ConnectorDefinition, 'config' | 'extensions' | 'operations'> &
  Partial<Pick<ConnectorDefinition, 'config' | 'extensions'>> & { operations: OperationSnapshot[] };
const domainDefinition = snapshot<typeof connectorSchema, DomainDefinitionSnapshot>(connectorSchema);
// Reuse the existing declaration namespace and extension structure without defaults.
const extensions = connectorSchema.innerType().shape.extensions.removeDefault();

/** Compiled structure only; compiler semantics, admission and authority remain host checks. */
const compiledConnectorStructure = z.object({
  id: z.string().min(1), version: z.string().min(1), title: z.string().min(1),
  transport: runtimeIdSchema, trustedBrowser: z.string().optional(),
  capabilities, executionBindings: bindings, domainDefinition: domainDefinition.optional(),
  verification: verificationPlanSchema.optional(),
  login: loginConfigSchema.optional(),
  config: embeddedSchema.optional(), auth: authConfigSchema.optional(),
  authFlow: embeddedSchema.optional(),
  presenceMode: z.enum(['pull_probe', 'push_heartbeat', 'hybrid']).optional(),
  authDeclaration: authDefinitionSchema.optional(), resources: z.array(resourceDefinitionSchema).optional(),
  configSchema: embeddedSchema.optional(), configHostFields: z.array(z.string()).optional(),
  extensions: extensions.optional(), http: http.optional(), capabilityDefs: definitions.optional(),
}).strict();

export const compiledConnectorSchema = z.preprocess((value, context) => {
  try { assertJson(value); return structuredClone(value); }
  catch { context.addIssue({ code: 'custom', message: 'Expected static JSON data' }); return z.NEVER; }
}, compiledConnectorStructure);

export type CompiledConnectorSnapshot = z.infer<typeof compiledConnectorStructure>;
// Compiler outputs carry normalized declarations; structural snapshots may omit defaults.
export type CompiledConnector = Omit<CompiledConnectorSnapshot, 'capabilities' | 'domainDefinition' | 'authFlow' | 'presenceMode'> & {
  capabilities: Record<string, Capability>;
  domainDefinition?: ConnectorDefinition;
  authFlow?: AuthFlow;
  presenceMode?: PresenceMode;
};

function inline(schema: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$id' && key !== '$schema'));
}
export const compiledConnectorJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(compiledConnectorSchema, {
    target: 'jsonSchema7', $refStrategy: 'none',
    override: def => {
      if (def === capabilities._def) return { type: 'object', additionalProperties: inline(capabilityJsonSchema) };
      if (def === bindings._def) return { type: 'object', additionalProperties: inline(executionBindingJsonSchema) };
      if (def === definitions._def) return { type: 'object', additionalProperties: inline(compiledCapabilityDefinitionJsonSchema) };
      if (def === http._def) return inline(httpConfigJsonSchema);
      if (def === domainDefinition._def) return inline(connectorJsonSchema);
      if (def === embeddedSchema._def) return { type: 'object', additionalProperties: {} };
      if (def === authConfigSchema._def) return inline(authConfigJsonSchema);
      return ignoreOverride;
    },
  }),
  $id: 'owngate.compiled-connector/v1',
};
