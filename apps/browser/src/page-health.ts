import type { Page } from 'playwright'

/** A bounded read: no page text, tokens or URL parameters leave the worker. */
export async function pageHealth(page: Page, timeoutMs = 3_000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      page.evaluate(() => ({ state: 'responsive' as const, ready: (globalThis as unknown as { document: { readyState: string } }).document.readyState })),
      new Promise<{ state: 'unresponsive' }>(resolve => {
        timer = setTimeout(() => resolve({ state: 'unresponsive' }), timeoutMs)
      }),
    ])
  } catch {
    return { state: 'unavailable' as const }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
