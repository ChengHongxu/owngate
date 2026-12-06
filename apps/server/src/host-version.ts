import { readFileSync } from 'node:fs';
import { pluginEnginesCompatible, PLUGIN_SDK_VERSION, type PluginEngines } from '@owngate/connector-runtime';

export const OWNGATE_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export function pluginHostIncompatibility(engines: PluginEngines | undefined, version = OWNGATE_VERSION, sdkVersion: string = PLUGIN_SDK_VERSION): string | undefined {
  return pluginEnginesCompatible(engines, version, sdkVersion) ? undefined
    : `HOST_INCOMPATIBLE: requires OwnGate ${engines!.owngate}${engines!.sdk === undefined ? '' : ` and plugin SDK ${engines!.sdk}`}; current version is ${version}${engines!.sdk === undefined ? '' : `; plugin SDK version is ${sdkVersion}`}`;
}
