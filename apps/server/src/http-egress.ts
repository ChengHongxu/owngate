import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkedAddress, fakeIpEnabled, fakeIpHostnameEligible } from '@owngate/network-policy';
import { Agent } from 'undici';

export { publicAddress as publicHttpAddress } from '@owngate/network-policy';

export type HttpAddressResolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

/** Resolve once and pin the socket to a checked address, retaining hostname/SNI. */
export async function httpDispatcher(
  url: URL,
  allowPrivate = false,
  resolve: HttpAddressResolver = hostname => lookup(hostname, { all: true }),
  signal?: AbortSignal,
  allowFakeIp = fakeIpEnabled(),
): Promise<Agent> {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('HTTP egress denied');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  signal?.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const addresses = await (async () => {
    try {
      const resolution = family ? Promise.resolve([{ address: hostname, family }]) : resolve(hostname);
      if (!signal) return await resolution;
      return await Promise.race([resolution, new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]);
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  })();
  signal?.throwIfAborted();
  let address: { address: string; family: number };
  const fakeIpOk = !family && allowFakeIp && fakeIpHostnameEligible(hostname);
  try { address = checkedAddress(addresses, { allowPrivate, allowFakeIp: fakeIpOk }); }
  catch { throw new Error('HTTP egress denied'); }
  return new Agent({ connect: { lookup: (_hostname, options, callback) => {
    if (options.all) callback(null, [address]);
    else callback(null, address.address, address.family);
  } } });
}

export function privateHttpOrigins(value = ''): Set<string> {
  return new Set(value.split(',').map(origin => origin.trim()).filter(Boolean).map(origin => {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('HTTP_PRIVATE_ORIGINS requires explicit HTTP origins');
    return url.origin;
  }));
}
