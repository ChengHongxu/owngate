export interface NetworkAddress { address: string; family: number }
export interface CheckedAddressOptions {
  allowPrivate?: boolean;
  allowFakeIp?: boolean;
}
export function publicAddress(address: string): boolean;
export function fakeIpAddress(address: string): boolean;
export function fakeIpHostnameEligible(hostname: string): boolean;
export function fakeIpEnabled(env?: Record<string, string | undefined>): boolean;
export function checkedAddress(answers: unknown, options?: boolean | CheckedAddressOptions): NetworkAddress;
export function dnsFamilyAnswers(result: PromiseSettledResult<string[]>, family: number): NetworkAddress[];
