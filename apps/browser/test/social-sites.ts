// Self-contained test fixture composition. Zero imports from repository root connectors/.
import { fixtureSocialSites, type FixturePlatform } from './fixtures/social-sites-fixture.js'
export { captureSocial } from '../src/social/capture.js'
export const sites = fixtureSocialSites
export type Platform = FixturePlatform
export const normalizeFeed = (platform: Platform, body: unknown, mode?: string) => sites[platform].normalizeFeed(body, mode)
export const normalizeProfile = (platform: Platform, body: unknown) => sites[platform].normalizeProfile(body)
