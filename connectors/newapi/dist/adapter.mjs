import definitions from './outputs.json' with { type: 'json' };

class PluginError extends Error {
  pluginError = 'owngate.plugin-error/v1';
  constructor(code) { super(code); this.code = code; }
}

function get(value, path) {
  for (const key of path.replace(/^\$\.?/, '').split('.').filter(Boolean)) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

// Project every declared shape before returning data to the host. No upstream extras.
function project(value, schema) {
  if (value == null) return null;
  if (Array.isArray(value)) return schema.items ? value.map(item => project(item, schema.items)) : null;
  if (typeof value === 'object') return Object.fromEntries(Object.entries(schema.properties ?? {})
    .filter(([key]) => Object.hasOwn(value, key) && !['__proto__', 'constructor', 'prototype'].includes(key))
    .map(([key, definition]) => [key, project(value[key], definition)]));
  return value;
}

const validRatio = value => typeof value === 'number' && Number.isFinite(value) && value > 0;

export default {
  async invoke({ capabilityId, input: _input }, context) {
    if (!Object.hasOwn(definitions, capabilityId)) throw new PluginError('PARSE_FAILED');
    const definition = definitions[capabilityId];
    // The host resolves paths, encodes inputs and applies schema defaults in declaration order.
    const target = context.http.targets[0];
    if (!target) throw new PluginError('PARSE_FAILED');
    const { status, body } = await context.http.request(target);
    if (status === 401 || (definition.auth403 && status === 403)) throw new PluginError('AUTH_REJECTED');
    if (body?.success !== true) throw new PluginError('UPSTREAM_ERROR');

    let ratio = context.config?.quota_per_unit;
    const converts = Object.values(definition.output).some(field => field.transform === 'quota_to_usd');
    if (converts && !validRatio(ratio)) {
      const discovery = context.http.targets.find(item => new URL(item.url).pathname === '/api/status');
      if (discovery) {
        try {
          const response = await context.http.request(discovery);
          const discovered = response.body?.data?.quota_per_unit;
          if (response.status >= 200 && response.status < 300 && validRatio(discovered)) ratio = discovered;
        } catch { /* Optional discovery failure keeps raw quota; host revocations still prevail. */ }
      }
    }
    const data = {}, fields = {}, warnings = [];
    for (const [name, field] of Object.entries(definition.output)) {
      let value = get(body, field.from);
      if (field.transform === 'quota_to_usd') {
        if (validRatio(ratio)) value = typeof value === 'number' ? value / ratio : null;
        else {
          fields[name] = { unit: 'quota', reason: '换算比例未知，保留站点原始 quota' };
          warnings.push(`${name}: ${fields[name].reason}`);
        }
      }
      if (field.schema) value = project(value, field.schema);
      data[name] = value ?? null;
      if (value == null && !fields[name]) fields[name] = { reason: '站点未提供该字段或无法可靠转换' };
    }
    return { kind: 'plugin-result', value: { pluginResult: 'owngate.plugin-result/v1', data, fields, warnings } };
  },
};
