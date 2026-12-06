import type { Page, Response } from 'playwright'
import type { FieldMeta } from '@owngate/core'
import type { ExecResult } from '../exec.js'
import type { SocialBatch } from './types.js'

export interface SocialSite {
  capabilities: readonly string[]
  origin: string
  cookies: readonly string[]
  defaultSource: string
  destination(capability: string, source: string): string
  endpoint(capability: string, source: string, response: Response, ownHandle?: string): boolean
  failure(body: unknown, status: number): ExecResult | null
  expectation(capability: string, source: string): string
  prepare?(page: Page, capability: string, source: string, remaining: () => number, hasProfile: () => boolean, setOwnHandle: (handle: string) => void): Promise<void>
  normalizeFeed(body: unknown, mode?: string): SocialBatch
  normalizeProfile(body: unknown): { data: Record<string, unknown>; fields: Record<string, FieldMeta> }
}
