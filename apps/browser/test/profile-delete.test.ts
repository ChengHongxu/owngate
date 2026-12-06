import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InvalidConnectionIdError } from '@owngate/browser-runtime'
import { buildBrowserServer } from '../src/main.js'
import { FakeSessionManager, SECRET, post } from './helpers.js'

class FailingDeleteSessionManager extends FakeSessionManager {
  protected override async removeProfileDir(): Promise<boolean> {
    throw new Error('EACCES: permission denied deleting profile')
  }
}

describe('POST /v1/profile/delete and SessionManager.deleteProfile', () => {
  const dirs: string[] = []

  function tempProfilesDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'owngate-profiles-test-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('closes any live browser session first and deletes only the target profile directory', async () => {
    process.env['BROWSER_RPC_SECRET'] = SECRET
    const profilesDir = tempProfilesDir()
    const targetDir = join(profilesDir, 'conn_alpha')
    const siblingDir = join(profilesDir, 'conn_beta')
    mkdirSync(join(targetDir, 'Default'), { recursive: true })
    writeFileSync(join(targetDir, 'Default', 'Cookies'), 'secret-cookie-data')
    mkdirSync(siblingDir, { recursive: true })
    writeFileSync(join(siblingDir, 'Cookies'), 'sibling-cookie-data')

    const sessions = new FakeSessionManager({ profilesDir })
    const { app } = await buildBrowserServer({ sessionManager: sessions })
    try {
      // Launch an active session for conn_alpha before deletion
      const opened = await post(app, '/v1/session/open', { connection_id: 'conn_alpha' })
      expect(opened.statusCode).toBe(200)
      const ctx = sessions.world.launched[0]!.ctx
      expect(ctx.closed).toBe(false)

      const res = await post(app, '/v1/profile/delete', { connection_id: 'conn_alpha' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ ok: true, removed: true })
      expect(ctx.closed).toBe(true)
      expect(sessions.getEntry('conn_alpha')).toBeUndefined()
      expect(existsSync(targetDir)).toBe(false)
      expect(existsSync(join(siblingDir, 'Cookies'))).toBe(true)

      // Deleting again when already absent is idempotent and reports removed: false
      const again = await post(app, '/v1/profile/delete', { connection_id: 'conn_alpha' })
      expect(again.statusCode).toBe(200)
      expect(again.json()).toEqual({ ok: true, removed: false })
    } finally {
      await sessions.closeAll()
      await app.close()
    }
  })

  it('rejects path traversal and invalid connection_id values without touching sibling files', async () => {
    process.env['BROWSER_RPC_SECRET'] = SECRET
    const profilesDir = tempProfilesDir()
    const siblingDir = join(profilesDir, 'conn_safe')
    mkdirSync(siblingDir, { recursive: true })
    writeFileSync(join(siblingDir, 'Cookies'), 'keep-me')

    const sessions = new FakeSessionManager({ profilesDir })
    const { app } = await buildBrowserServer({ sessionManager: sessions })
    try {
      for (const badId of ['../conn_safe', '..', '.', 'a/b', 'conn_safe/..', '', 'x'.repeat(65), 123, null]) {
        const res = await post(app, '/v1/profile/delete', { connection_id: badId })
        expect(res.statusCode, String(badId)).toBe(400)
        expect(res.json(), String(badId)).toMatchObject({ code: 'INVALID_PARAMS' })
      }
      await expect(sessions.deleteProfile('../conn_safe')).rejects.toBeInstanceOf(InvalidConnectionIdError)
      expect(existsSync(join(siblingDir, 'Cookies'))).toBe(true)
    } finally {
      await sessions.closeAll()
      await app.close()
    }
  })

  it('requires valid HMAC authentication on POST /v1/profile/delete', async () => {
    process.env['BROWSER_RPC_SECRET'] = SECRET
    const profilesDir = tempProfilesDir()
    const sessions = new FakeSessionManager({ profilesDir })
    const { app } = await buildBrowserServer({ sessionManager: sessions })
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/profile/delete',
        headers: { 'content-type': 'application/json' },
        payload: { connection_id: 'conn_unauth' },
      })
      expect(res.statusCode).toBe(401)
      expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' })
    } finally {
      await sessions.closeAll()
      await app.close()
    }
  })

  it('surfaces filesystem deletion failures as explicit 500 INTERNAL_ERROR', async () => {
    process.env['BROWSER_RPC_SECRET'] = SECRET
    const profilesDir = tempProfilesDir()
    const sessions = new FailingDeleteSessionManager({ profilesDir })
    const { app } = await buildBrowserServer({ sessionManager: sessions })
    try {
      const res = await post(app, '/v1/profile/delete', { connection_id: 'conn_fail' })
      expect(res.statusCode).toBe(500)
      expect(res.json()).toMatchObject({
        code: 'INTERNAL_ERROR',
        what_happened: expect.stringContaining('EACCES'),
      })
    } finally {
      await sessions.closeAll()
      await app.close()
    }
  })
})
