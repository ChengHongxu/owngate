import { executePlugin } from './plugin-executor.js';

const readiness = new Map<boolean, Promise<boolean>>();

/** Exercise isolation as the runtime user; installed executables alone are insufficient. */
export function pluginRuntimeAvailable(options: { dropPrivileges?: boolean } = {}): Promise<boolean> {
  const dropPrivileges = options.dropPrivileges === true;
  let pending = readiness.get(dropPrivileges);
  if (!pending) {
    pending = executePlugin({
      package: { files: new Map([['dist/ready.mjs', Buffer.from('export default {invoke(){return {kind:"plugin-result",value:{pluginResult:"owngate.plugin-result/v1",data:true}}}}')]]) },
      entrypoint: 'dist/ready.mjs', capabilityId: 'ready', input: {}, timeoutMs: 5000,
      ...(dropPrivileges ? { dropPrivileges: true } : {}),
    }).then(result => result.kind === 'plugin-result' && result.value.data === true, () => false);
    readiness.set(dropPrivileges, pending);
  }
  return pending;
}
