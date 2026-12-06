import { verificationPlanSchema, type Capability, type VerificationPlan } from '@owngate/core';

const BAD_PARTS = new Set(['__proto__', 'constructor', 'prototype']);
type ObjectValue = Record<string, unknown>;

function isObject(value: unknown): value is ObjectValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, context: string): ObjectValue {
  if (!isObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${context}: expected a plain object`);
  }
  if (Object.getOwnPropertySymbols(value).length || Object.values(Object.getOwnPropertyDescriptors(value)).some(descriptor => !Object.hasOwn(descriptor, 'value'))) {
    throw new Error(`${context}: only static data properties are supported`);
  }
  return value;
}

function keys(value: ObjectValue, allowed: string[], context: string): void {
  if (Object.getOwnPropertyNames(value).some(key => !allowed.includes(key))) throw new Error(`${context}: unsupported property`);
}

function text(value: unknown, max: number, context: string): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${context}: needs 1–${max} characters without control characters`);
  }
  return value;
}

function identifier(value: unknown, max: number, context: string): string {
  const id = text(value, max, context);
  if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(id) || id.split('.').some(part => BAD_PARTS.has(part))) {
    throw new Error(`${context}: invalid identifier`);
  }
  return id;
}

function readCapability(value: unknown, capabilities: Record<string, Capability>, context: string): Capability {
  const id = identifier(value, 128, context);
  const capability = Object.hasOwn(capabilities, id) ? capabilities[id] : undefined;
  if (!capability || capability.kind !== 'query' || capability.effect !== 'read') {
    throw new Error(`${context}: must reference a declared read-only query capability`);
  }
  return capability;
}

/** Absence retains the caller's compatibility policy; an explicit plan is data only. */
export function compileVerification(value: unknown, capabilities: Record<string, Capability>, context = 'manifest.verification'): VerificationPlan | undefined {
  if (value === undefined) return undefined;
  const plan = object(value, context);
  keys(plan, ['capabilities', 'auth'], context);
  const parsed = verificationPlanSchema.safeParse(plan);
  if (!parsed.success) throw new Error(`${context}: ${parsed.error.message}`);
  const selected = parsed.data.capabilities.map((id, index) => readCapability(id, capabilities, `${context}.capabilities[${index}]`).id);
  if (new Set(selected).size !== selected.length) throw new Error(`${context}.capabilities: duplicate capability id`);
  const auth = plan['auth'] === undefined ? undefined : readCapability(plan['auth'], capabilities, `${context}.auth`).id;
  if (auth !== undefined && !selected.includes(auth)) throw new Error(`${context}.auth: must also be in capabilities`);
  return { capabilities: selected, ...(auth !== undefined ? { auth } : {}) };
}
