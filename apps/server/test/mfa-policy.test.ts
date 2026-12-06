import { buildServer } from '../src/main.js';
import { tempDbPath, loginAdmin } from './helpers/admin.js';
import { describe, expect, it, vi } from 'vitest';
import { requireMfaFromEnv } from '../src/auth/policy.js';

describe('deployment MFA policy', () => {
  it('requires MFA by default and accepts only explicit booleans', () => {
    vi.stubEnv('OWNGATE_REQUIRE_MFA', undefined);
    try {
      expect(requireMfaFromEnv()).toBe(true);
      expect(requireMfaFromEnv('true')).toBe(true);
      expect(requireMfaFromEnv('false')).toBe(false);
      for (const value of ['', '0', '1', 'FALSE', 'typo']) expect(() => requireMfaFromEnv(value)).toThrow('OWNGATE_REQUIRE_MFA');
    } finally { vi.unstubAllEnvs(); }
  });
  it('passes the deployment environment policy into login and admin guards', async () => {
    const temp = tempDbPath();
    vi.stubEnv('OWNGATE_REQUIRE_MFA', 'false');
    const server = await buildServer({ dbPath: temp.path });
    try {
      const admin = await loginAdmin(server.app);
      expect((await server.app.inject({ url: '/auth/status', headers: admin.headers })).json()).toMatchObject({ authenticated: true, mfaRequired: false, stepUp: true });
      const created = await server.app.inject({ method: 'POST', url: '/admin/clients', headers: admin.headers, payload: { label: 'Local debug fixture' } });
      expect(created.statusCode).toBe(201);
      expect((await server.app.inject({ method: 'POST', url: '/admin/clients', payload: { label: 'No session' } })).statusCode).toBe(401);

      // Resuming write actions & saving policy rules also honor OWNGATE_REQUIRE_MFA=false
      // while still requiring a valid admin session and recording method='session' honestly.
      const resumed = await server.app.inject({ method: 'POST', url: '/admin/actions/resume', headers: admin.headers });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json()).toEqual({ paused: false, production_execution_enabled: true });
      const auditRes = await server.app.inject({ url: '/admin/audit?action=actions.resumed', headers: admin.headers });
      expect(auditRes.statusCode).toBe(200);
      expect(JSON.parse(auditRes.json().entries[0]?.detail)).toMatchObject({ detail: { method: 'session' } });
      expect((await server.app.inject({ method: 'POST', url: '/admin/actions/resume' })).statusCode).toBe(401);
    } finally { await server.app.close(); temp.cleanup(); vi.unstubAllEnvs(); }
  });

});
