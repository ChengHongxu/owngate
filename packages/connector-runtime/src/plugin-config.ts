import type { CompiledConnector } from './loader.js';

type Scalar = string | number | boolean;
const KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

/** Executable packages may opt into a bounded subset of ordinary, nonsecret settings. */
export function validatePluginConfig(value: unknown, connector: Pick<CompiledConnector, 'config' | 'auth'>): string[] {
  if (!Array.isArray(value) || value.length > 32 || new Set(value).size !== value.length) throw new Error('Invalid runtime.config selection');
  return value.map(key => {
    if (typeof key !== 'string' || !KEY.test(key) || !Object.hasOwn(connector.config ?? {}, key) || Object.hasOwn(connector.auth?.fields ?? {}, key)) throw new Error('Invalid runtime.config field');
    const definition = connector.config![key];
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new Error('Invalid runtime.config definition');
    const field = definition as Record<string, unknown>;
    if (typeof field['type'] !== 'string' || !['string', 'number', 'integer', 'boolean'].includes(field['type']) || field['secret'] !== undefined) throw new Error('runtime.config requires nonsecret scalar fields');
    for (const limit of ['minimum', 'maximum', 'minLength', 'maxLength']) {
      const bound = field[limit];
      if (bound !== undefined && (typeof bound !== 'number' || !Number.isFinite(bound) || (limit.endsWith('Length') && (!Number.isSafeInteger(bound) || bound < 0)))) throw new Error('Invalid runtime.config constraint');
    }
    if (field['enum'] !== undefined && (!Array.isArray(field['enum']) || !field['enum'].length || field['enum'].length > 100 || field['enum'].some(item => !scalar(item)))) throw new Error('Invalid runtime.config enum');
    if (Object.hasOwn(field, 'default') && !validValue(field['default'], field)) throw new Error('Invalid plugin configuration default: ' + key);
    return key;
  });
}
function scalar(value: unknown): value is Scalar {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && Buffer.byteLength(value) <= 4096);
}

function validValue(value: unknown, field: Record<string, unknown>): value is Scalar {
  if (!scalar(value)) return false;
  const type = field['type'];
  const length = typeof value === 'string' ? [...value].length : 0;
  return (type === 'integer' ? typeof value === 'number' && Number.isInteger(value) : typeof value === type)
    && (!Array.isArray(field['enum']) || field['enum'].includes(value))
    && !(typeof value === 'number' && ((typeof field['minimum'] === 'number' && value < field['minimum']) || (typeof field['maximum'] === 'number' && value > field['maximum'])))
    && !(typeof value === 'string' && ((typeof field['minLength'] === 'number' && length < field['minLength']) || (typeof field['maxLength'] === 'number' && length > field['maxLength'])));
}

/** Validate again at invocation: stored connection settings are not trusted package input. */
export function selectPluginConfig(keys: readonly string[], connector: Pick<CompiledConnector, 'config' | 'auth'>, values: Record<string, unknown>): Record<string, Scalar> {
  const result: Record<string, Scalar> = Object.create(null);
  for (const key of validatePluginConfig(keys, connector)) {
    const field = connector.config![key] as Record<string, unknown>;
    const value = Object.hasOwn(values, key) ? values[key] : field['default'];
    const required = field['x-form-required'] ?? (field['required'] === true);
    if (value === undefined && !required) continue;
    if (!validValue(value, field)) throw new Error('Invalid plugin configuration value: ' + key);
    result[key] = value;
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 16384) throw new Error('Plugin configuration exceeds limit');
  return result;
}
