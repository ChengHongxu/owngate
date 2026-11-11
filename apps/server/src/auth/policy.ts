/** Parse explicitly at startup: a typo must not silently weaken authentication. */
export function requireMfaFromEnv(value = process.env['OWNGATE_REQUIRE_MFA']): boolean {
  if (value === undefined || value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('OWNGATE_REQUIRE_MFA must be true or false');
}
