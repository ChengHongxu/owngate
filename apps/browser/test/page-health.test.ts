import { describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import { pageHealth } from '../src/page-health.js'
describe('page health', () => {
  it('distinguishes a stalled renderer from an open page without disclosing page contents', async () => {
    const page = { evaluate: vi.fn(() => new Promise(() => {})) } as unknown as Page
    expect(await pageHealth(page, 5)).toEqual({ state: 'unresponsive' })
  })
  it('reports context loss safely', async () => {
    const page = { evaluate: vi.fn().mockRejectedValue(new Error('secret OAuth URL')) } as unknown as Page
    expect(await pageHealth(page)).toEqual({ state: 'unavailable' })
  })
})
