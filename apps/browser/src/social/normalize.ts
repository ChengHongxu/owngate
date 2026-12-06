import { id, text, timestamp, plain, url, type NormalizedItem, type SocialBatch, type SocialFeedItem } from './types.js'
export function base(platform: string, itemId: string, link: string, kind: SocialFeedItem['kind'], authorId: unknown, authorName: unknown, published: unknown): SocialFeedItem {
  return { platform, id: itemId, url: link, kind, author: { id: id(authorId), name: text(authorName) }, media: [], published_at: timestamp(published), metrics: {} }
}
export function image(item: SocialFeedItem, value: unknown): void { const link = url(value); if (link) item.media.push({ type: 'image', url: link }) }
export function content(item: SocialFeedItem, title: unknown, body?: unknown): void {
  const heading = plain(title), description = plain(body)
  if (heading !== null) item.title = heading
  if (description !== null) item.text = description
}

export function normalizeBatch(platform: string, entries: unknown, next: string | null, more: boolean | null, normalize: (entry: unknown) => NormalizedItem): SocialBatch {
  if (!Array.isArray(entries)) throw new Error(`${platform}响应缺少已知条目数组`)
  const items: NormalizedItem[] = [], errors: SocialBatch['errors'] = []
  entries.forEach((entry, index) => {
    try { items.push(normalize(entry)) }
    catch (error) { errors.push({ index, code: 'ITEM_PARSE_FAILED', reason: error instanceof Error ? error.message : 'unrecognized item' }) }
  })
  return { items, errors, nextCursor: more === false ? null : next, hasMore: more }
}

export function profileResult(platform: string, uid: unknown, nickname: unknown, face: unknown): { data: Record<string, unknown>; fields: Record<string, import('@owngate/core').FieldMeta> } {
  const parsedId = id(uid), parsedName = text(nickname)
  if (!parsedId || !parsedName) throw new Error(`${platform}账号响应缺少当前账号ID或昵称`)
  const faceUrl = url(face)
  const fields: Record<string, import('@owngate/core').FieldMeta> = { nickname: { status: 'ok', untrusted: true, sensitivity: 'pii' } }
  if (!faceUrl) fields['face_url'] = { status: 'unknown', reason: '站点响应未提供可确认头像', sensitivity: 'pii' }
  return { data: { uid: parsedId, nickname: parsedName, face_url: faceUrl }, fields }
}
