import semver from 'semver';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { pluginVersionSchema } from './version.js';
import { PLUGIN_SDK_VERSION } from '@owngate/plugin-sdk';

const engineRangeSchema = z.string().min(1).max(200).regex(/^\S(?:[\s\S]*\S)?$/);
/** Structural contract; range syntax and host compatibility are checked separately. */
export const pluginEnginesSchema = z.object({
  owngate: engineRangeSchema,
  sdk: engineRangeSchema.optional(),
}).strict();
export const pluginEnginesJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(pluginEnginesSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.plugin-engines/v1',
};
export type PluginEngines = z.infer<typeof pluginEnginesSchema>;

export function validatePluginEngines(value: unknown): PluginEngines {
  const parsed = pluginEnginesSchema.safeParse(value);
  if (!parsed.success || semver.validRange(parsed.data.owngate) === null
    || (parsed.data.sdk !== undefined && semver.validRange(parsed.data.sdk) === null)) {
    throw new Error('Invalid plugin engines: expected owngate and optional sdk with SemVer ranges of 1–200 characters');
  }
  return parsed.data;
}

/** Uses standard SemVer prerelease rules; a compatible version grants no runtime authority. */
export function pluginEnginesCompatible(engines: PluginEngines | undefined, hostVersion: string, sdkVersion: string = PLUGIN_SDK_VERSION): boolean {
  for (const [name, version] of [['OwnGate host', hostVersion], ['plugin SDK', sdkVersion]] as const) {
    if (!pluginVersionSchema.safeParse(version).success || semver.valid(version) === null) throw new Error(`Invalid ${name} version`);
  }
  if (engines === undefined) return true;
  const requirements = validatePluginEngines(engines);
  return semver.satisfies(hostVersion, requirements.owngate)
    && (requirements.sdk === undefined || semver.satisfies(sdkVersion, requirements.sdk));
}
