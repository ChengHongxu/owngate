// Self-contained social site test fixtures. Zero imports from repository root connectors/.
import type { SocialSite } from '../../src/social/site.js'
import { socialUtilities } from '../../src/social/utilities.js'
import type { NormalizedItem } from '../../src/social/types.js'

const {
  at, finish, id, metrics, object, text, url, base, image, content,
  normalizeBatch, profileResult, authFailureResult, workerError,
} = socialUtilities

function createBilibiliSite(): SocialSite {
  function bili(raw: unknown): NormalizedItem {
    const entry = object(raw), dynamic = object(at(entry, 'modules', 'module_dynamic'))
    const archive = object(at(dynamic, 'major', 'archive'))
    const author = object(at(entry, 'modules', 'module_author'))
    const isDynamic = Object.keys(dynamic).length > 0
    const itemId = id(isDynamic ? entry['id_str'] : entry['bvid'] ?? entry['aid'] ?? at(entry, 'history', 'bvid'))
    if (!itemId) throw new Error('B站条目缺少动态ID或视频ID')
    if (isDynamic) {
      const video = text(archive['bvid'])
      const item = base(
        'bilibili',
        itemId,
        video ? `https://www.bilibili.com/video/${encodeURIComponent(video)}` : `https://t.bilibili.com/${encodeURIComponent(itemId)}`,
        video ? 'video' : 'post',
        author['mid'],
        author['name'],
        author['pub_ts'],
      )
      content(item, archive['title'], at(dynamic, 'desc', 'text'))
      image(item, archive['cover'])
      const draws = at(dynamic, 'major', 'draw', 'items')
      if (Array.isArray(draws)) for (const draw of draws) image(item, at(draw, 'src'))
      item.metrics = metrics({
        likes: at(entry, 'modules', 'module_stat', 'like', 'count'),
        comments: at(entry, 'modules', 'module_stat', 'comment', 'count'),
        shares: at(entry, 'modules', 'module_stat', 'forward', 'count'),
      })
      return finish(item)
    }
    const bvid = text(entry['bvid']) ?? text(at(entry, 'history', 'bvid'))
    const aid = id(entry['aid'])
    if (!bvid && !aid) throw new Error('B站视频条目缺少BV或AV标识')
    const item = base(
      'bilibili',
      itemId,
      `https://www.bilibili.com/video/${encodeURIComponent(bvid ?? 'av' + aid)}`,
      'video',
      at(entry, 'owner', 'mid') ?? entry['author_mid'],
      at(entry, 'owner', 'name') ?? entry['author_name'],
      entry['pubdate'] ?? entry['ctime'],
    )
    content(item, entry['title'], entry['desc'])
    image(item, entry['pic'] ?? entry['cover'])
    item.metrics = metrics({
      likes: at(entry, 'stat', 'like'),
      comments: at(entry, 'stat', 'reply'),
      shares: at(entry, 'stat', 'share'),
      views: at(entry, 'stat', 'view'),
    })
    return finish(item)
  }

  return {
    origin: 'https://www.bilibili.com/',
    cookies: ['SESSDATA'],
    capabilities: ['account.profile', 'feed.list', 'history.list', 'watchlater.list'],
    defaultSource: 'following',
    destination(capability, source) {
      let destination = 'https://www.bilibili.com/'
      if (capability === 'feed.list' && source === 'following') destination = 'https://t.bilibili.com/'
      if (capability === 'history.list') destination = 'https://www.bilibili.com/account/history'
      if (capability === 'watchlater.list') destination = 'https://www.bilibili.com/watchlater/'
      return destination
    },
    endpoint(capability, source, response) {
      let parsed: URL
      try { parsed = new URL(response.url()) } catch { return false }
      if (parsed.hostname !== 'api.bilibili.com') return false
      const expected = capability === 'account.profile'
        ? '/x/web-interface/nav'
        : capability === 'history.list'
          ? '/x/web-interface/history/cursor'
          : capability === 'watchlater.list'
            ? '/x/v2/history/toview'
            : source === 'following'
              ? '/x/polymer/web-dynamic/v1/feed/all'
              : '/x/web-interface/wbi/index/top/feed/rcmd'
      return parsed.pathname === expected
        || (capability === 'watchlater.list' && parsed.pathname === expected + '/web')
        || (capability === 'feed.list' && source === 'recommended' && parsed.pathname === '/x/web-interface/index/top/feed/rcmd')
    },
    failure(body, status) {
      const code = at(body, 'code'), errors = at(body, 'errors')
      if (status === 429) return { status: 'error', error: { ...workerError('RATE_LIMITED', '站点已限制请求频率', '停止请求，等待后人工检查'), retryable: false }, meta: { connection_status: 'paused' } }
      if ([412, 418, 461, 471].includes(status) || [-412, -352, 300012, 300013].includes(Number(code)) || (Array.isArray(errors) && errors.some(entry => [226, 326].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'RISK_CONTROL_DETECTED', what_happened: '站点响应要求安全验证或账号受限' })
      }
      if ([401, 403].includes(status) || code === -101 || at(body, 'data', 'isLogin') === false || (Array.isArray(errors) && errors.some(entry => [32, 89, 215].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'LOGIN_REQUIRED', what_happened: '站点未接受当前登录态' })
      }
      if (status < 200 || status >= 300) return { status: 'error', error: workerError('UPSTREAM_ERROR', `站点响应 HTTP ${status}`, '稍后人工检查站点状态') }
      if (code !== 0 || (Array.isArray(errors) && errors.length > 0)) return { status: 'error', error: workerError('UPSTREAM_ERROR', '站点响应未确认请求成功', '检查站点页面；若持续发生请更新适配器') }
      return null
    },
    expectation(capability, source) {
      const path = capability === 'account.profile'
        ? '/x/web-interface/nav'
        : capability === 'history.list'
          ? '/x/web-interface/history/cursor'
          : capability === 'watchlater.list'
            ? '/x/v2/history/toview/web'
            : source === 'following'
              ? '/x/polymer/web-dynamic/v1/feed/all'
              : '/x/web-interface/wbi/index/top/feed/rcmd'
      return `未匹配预期接口 ${path} 的响应`
    },
    normalizeFeed(body, mode = 'feed.list') {
      const entries = mode === 'history.list' || mode === 'watchlater.list'
        ? at(body, 'data', 'list')
        : at(body, 'data', 'items') ?? at(body, 'data', 'item')
      const next = id(at(body, 'data', 'offset')) ?? id(at(body, 'data', 'cursor', 'max'))
      const hasMore = at(body, 'data', 'has_more')
      const more = typeof hasMore === 'boolean' ? hasMore : null
      return normalizeBatch('bilibili', entries, next, more, bili)
    },
    normalizeProfile(body) {
      const data = object(at(body, 'data'))
      if (data['isLogin'] !== true) throw new Error('account response is not logged in')
      const uid = data['mid'], nickname = data['uname'], face = data['face']
      if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0) throw new Error('B站账号UID不是有效正整数')
      const result = profileResult('bilibili', uid, nickname, face)
      result.data['uid'] = uid
      return result
    },
  }
}

function createXiaohongshuSite(): SocialSite {
  function xhs(raw: unknown): NormalizedItem {
    const entry = object(raw), card = object(entry['note_card'] ?? entry['noteCard'] ?? entry)
    const noteId = id(entry['id'] ?? entry['note_id'] ?? card['note_id'])
    if (!noteId) throw new Error('小红书条目缺少笔记ID')
    const user = object(card['user']), info = object(card['interact_info'] ?? card['interactInfo'])
    const item = base(
      'xiaohongshu',
      noteId,
      `https://www.xiaohongshu.com/explore/${encodeURIComponent(noteId)}`,
      card['type'] === 'video' ? 'video' : 'note',
      user['user_id'] ?? user['userId'],
      user['nickname'] ?? user['nick_name'],
      card['time'] ?? card['publish_time'],
    )
    content(item, card['display_title'] ?? card['title'], card['desc'])
    image(item, at(card, 'cover', 'url_default') ?? at(card, 'cover', 'urlDefault') ?? at(card, 'cover', 'url'))
    const images = card['image_list']
    if (Array.isArray(images)) for (const img of images) image(item, at(img, 'url_default') ?? at(img, 'url'))
    item.metrics = metrics({
      likes: info['liked_count'] ?? info['likedCount'],
      comments: info['comment_count'],
      shares: info['share_count'],
      views: info['view_count'],
    })
    return finish(item)
  }

  return {
    origin: 'https://www.xiaohongshu.com/explore',
    cookies: ['web_session'],
    capabilities: ['account.profile', 'feed.list'],
    defaultSource: 'recommended',
    destination() { return 'https://www.xiaohongshu.com/explore' },
    endpoint(capability, source, response) {
      let parsed: URL
      try { parsed = new URL(response.url()) } catch { return false }
      if (parsed.hostname !== 'edith.xiaohongshu.com' && parsed.hostname !== 'www.xiaohongshu.com') return false
      if (capability === 'account.profile') return ['/api/sns/web/v1/user/selfinfo', '/api/sns/web/v2/user/me'].includes(parsed.pathname)
      if (parsed.pathname !== '/api/sns/web/v1/homefeed') return false
      if (source === 'following') {
        try { return /follow/.test(String(object(response.request().postDataJSON())['category'] ?? '')) } catch { return false }
      }
      return true
    },
    failure(body, status) {
      const code = at(body, 'code'), errors = at(body, 'errors')
      if (status === 429) return { status: 'error', error: { ...workerError('RATE_LIMITED', '站点已限制请求频率', '停止请求，等待后人工检查'), retryable: false }, meta: { connection_status: 'paused' } }
      if ([412, 418, 461, 471].includes(status) || [-412, -352, 300012, 300013].includes(Number(code)) || (Array.isArray(errors) && errors.some(entry => [226, 326].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'RISK_CONTROL_DETECTED', what_happened: '站点响应要求安全验证或账号受限' })
      }
      if ([401, 403].includes(status) || [-100, -101].includes(Number(code)) || (Array.isArray(errors) && errors.some(entry => [32, 89, 215].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'LOGIN_REQUIRED', what_happened: '站点未接受当前登录态' })
      }
      if (status < 200 || status >= 300) return { status: 'error', error: workerError('UPSTREAM_ERROR', `站点响应 HTTP ${status}`, '稍后人工检查站点状态') }
      if (at(body, 'success') === false || (Array.isArray(errors) && errors.length > 0)) return { status: 'error', error: workerError('UPSTREAM_ERROR', '站点响应未确认请求成功', '检查站点页面；若持续发生请更新适配器') }
      return null
    },
    expectation() { return '页面已访问，但没有捕获到此能力可识别的站点响应' },
    async prepare(page, capability, source, remaining) {
      if (capability === 'feed.list' && source === 'following') {
        await page.getByText('关注', { exact: true }).first().click({ timeout: Math.min(3000, remaining()) })
      }
    },
    normalizeFeed(body) {
      const entries = at(body, 'data', 'items')
      const next = text(at(body, 'data', 'cursor_score')) ?? text(at(body, 'data', 'cursor'))
      const hasMore = at(body, 'data', 'has_more')
      const more = typeof hasMore === 'boolean' ? hasMore : null
      return normalizeBatch('xiaohongshu', entries, next, more, xhs)
    },
    normalizeProfile(body) {
      const data = object(at(body, 'data')), basic = object(data['basic_info'] ?? data)
      const uid = data['user_id'] ?? data['userid'] ?? basic['user_id']
      const nickname = basic['nickname']
      const face = basic['images'] ?? basic['image'] ?? basic['imageb']
      return profileResult('xiaohongshu', uid, nickname, face)
    },
  }
}

function createZhihuSite(): SocialSite {
  function zhihu(raw: unknown): NormalizedItem {
    const wrapper = object(raw), entry = object(wrapper['target'] ?? wrapper)
    const type = text(entry['type']), itemId = id(entry['id'])
    if (!itemId || !['answer', 'article', 'zvideo', 'pin'].includes(type ?? '')) throw new Error('知乎条目缺少可识别的内容类型或ID')
    const questionId = id(at(entry, 'question', 'id'))
    let link = type === 'answer' && questionId
      ? `https://www.zhihu.com/question/${questionId}/answer/${itemId}`
      : type === 'article'
        ? `https://zhuanlan.zhihu.com/p/${itemId}`
        : type === 'zvideo'
          ? `https://www.zhihu.com/zvideo/${itemId}`
          : `https://www.zhihu.com/pin/${itemId}`
    if (type === 'answer' && !questionId) {
      const supplied = url(entry['url'])
      if (!supplied || new URL(supplied).hostname !== 'www.zhihu.com' || !/^\/question\/\d+\/answer\/\d+/.test(new URL(supplied).pathname)) {
        throw new Error('知乎回答缺少question ID，不能构造真实网页链接')
      }
      link = supplied
    }
    const item = base(
      'zhihu',
      itemId,
      link,
      type === 'answer' ? 'answer' : type === 'article' ? 'article' : type === 'zvideo' ? 'video' : 'post',
      at(entry, 'author', 'id'),
      at(entry, 'author', 'name'),
      entry['created_time'] ?? entry['created'] ?? entry['published_time'],
    )
    content(item, entry['title'] ?? at(entry, 'question', 'title'), entry['excerpt'] ?? entry['content'])
    image(item, entry['image_url'] ?? entry['thumbnail'])
    item.metrics = metrics({
      likes: entry['voteup_count'] ?? entry['like_count'],
      comments: entry['comment_count'],
      shares: entry['share_count'],
      views: entry['view_count'],
    })
    return finish(item)
  }

  return {
    origin: 'https://www.zhihu.com/',
    cookies: ['z_c0'],
    capabilities: ['account.profile', 'feed.list'],
    defaultSource: 'recommended',
    destination(capability, source) {
      return source === 'following' && capability === 'feed.list' ? 'https://www.zhihu.com/follow' : 'https://www.zhihu.com/'
    },
    endpoint(capability, source, response) {
      let parsed: URL
      try { parsed = new URL(response.url()) } catch { return false }
      if (parsed.hostname !== 'www.zhihu.com') return false
      if (capability === 'account.profile') return parsed.pathname === '/api/v4/me'
      return source === 'following'
        ? ['/api/v3/feed/following', '/api/v3/moments', '/api/v4/moments'].includes(parsed.pathname)
        : parsed.pathname === '/api/v3/feed/topstory/recommend'
    },
    failure(body, status) {
      const code = at(body, 'code'), errors = at(body, 'errors')
      if (status === 429) return { status: 'error', error: { ...workerError('RATE_LIMITED', '站点已限制请求频率', '停止请求，等待后人工检查'), retryable: false }, meta: { connection_status: 'paused' } }
      if ([412, 418, 461, 471].includes(status) || [-412, -352, 300012, 300013].includes(Number(code)) || (Array.isArray(errors) && errors.some(entry => [226, 326].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'RISK_CONTROL_DETECTED', what_happened: '站点响应要求安全验证或账号受限' })
      }
      if ([401, 403].includes(status) || code === -101 || (Array.isArray(errors) && errors.some(entry => [32, 89, 215].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'LOGIN_REQUIRED', what_happened: '站点未接受当前登录态' })
      }
      if (status < 200 || status >= 300) return { status: 'error', error: workerError('UPSTREAM_ERROR', `站点响应 HTTP ${status}`, '稍后人工检查站点状态') }
      if (Array.isArray(errors) && errors.length > 0) return { status: 'error', error: workerError('UPSTREAM_ERROR', '站点响应未确认请求成功', '检查站点页面；若持续发生请更新适配器') }
      return null
    },
    expectation() { return '页面已访问，但没有捕获到此能力可识别的站点响应' },
    normalizeFeed(body) {
      const entries = at(body, 'data')
      const paging = object(at(body, 'paging'))
      const more = typeof paging['is_end'] === 'boolean' ? !paging['is_end'] : null
      let next = text(paging['next'])
      if (next && more === false) next = null
      return normalizeBatch('zhihu', entries, next, more, zhihu)
    },
    normalizeProfile(body) {
      return profileResult('zhihu', at(body, 'id'), at(body, 'name'), at(body, 'avatar_url'))
    },
  }
}

function createXSite(): SocialSite {
  function unwrapTweet(value: unknown) {
    let tweetObj = object(value)
    if (tweetObj['__typename'] === 'TweetWithVisibilityResults') tweetObj = object(tweetObj['tweet'])
    return tweetObj
  }
  function tweet(raw: unknown): NormalizedItem {
    const entry = unwrapTweet(raw), legacy = object(entry['legacy'])
    const itemId = id(entry['rest_id'] ?? legacy['id_str'])
    if (!itemId || !text(legacy['full_text'])) throw new Error('X条目缺少可见的推文ID或正文')
    const user = object(at(entry, 'core', 'user_results', 'result')), userLegacy = object(user['legacy'])
    const handle = text(at(user, 'core', 'screen_name')) ?? text(userLegacy['screen_name'])
    const item = base(
      'x',
      itemId,
      `https://x.com/${handle ? encodeURIComponent(handle) : 'i/web'}/status/${encodeURIComponent(itemId)}`,
      'post',
      user['rest_id'],
      at(user, 'core', 'name') ?? userLegacy['name'],
      legacy['created_at'],
    )
    content(item, undefined, at(entry, 'note_tweet', 'note_tweet_results', 'result', 'text') ?? legacy['full_text'])
    const media = at(legacy, 'extended_entities', 'media') ?? at(legacy, 'entities', 'media')
    if (Array.isArray(media)) for (const attachment of media) image(item, at(attachment, 'media_url_https'))
    item.metrics = metrics({
      likes: legacy['favorite_count'],
      comments: legacy['reply_count'],
      shares: legacy['retweet_count'],
      views: at(entry, 'views', 'count'),
    })
    return finish(item)
  }
  function xTimeline(body: unknown) {
    const instructions = at(body, 'data', 'home', 'home_timeline_urt', 'instructions')
      ?? at(body, 'data', 'user', 'result', 'timeline_v2', 'timeline', 'instructions')
    if (!Array.isArray(instructions)) throw new Error('X响应缺少已知timeline instructions')
    const entries: unknown[] = []
    let next: string | null = null
    const inspect = (entry: unknown) => {
      const contentObj = object(at(entry, 'content'))
      if (contentObj['cursorType'] === 'Bottom') { next = text(contentObj['value']); return }
      const result = at(contentObj, 'itemContent', 'tweet_results', 'result')
      if (result) entries.push(result)
      const moduleItems = contentObj['items']
      if (Array.isArray(moduleItems)) {
        for (const item of moduleItems) {
          const nested = at(item, 'item', 'itemContent', 'tweet_results', 'result')
          if (nested) entries.push(nested)
        }
      }
      if (at(contentObj, 'itemContent', 'tweetDisplayType') && !result) entries.push({})
    }
    for (const instruction of instructions) {
      const list = at(instruction, 'entries')
      if (Array.isArray(list)) for (const entry of list) inspect(entry)
      const entry = at(instruction, 'entry')
      if (entry) inspect(entry)
    }
    return { entries, next, more: next !== null ? true : null }
  }

  return {
    origin: 'https://x.com/home',
    cookies: ['auth_token'],
    capabilities: ['account.profile', 'feed.list'],
    defaultSource: 'recommended',
    destination() { return 'https://x.com/home' },
    endpoint(capability, source, response, ownHandle) {
      let parsed: URL
      try { parsed = new URL(response.url()) } catch { return false }
      if (!['x.com', 'api.x.com', 'twitter.com', 'api.twitter.com'].includes(parsed.hostname)) return false
      if (capability !== 'account.profile') return parsed.pathname.endsWith('/' + (source === 'following' ? 'HomeLatestTimeline' : 'HomeTimeline'))
      if (parsed.pathname.endsWith('/Viewer')) return true
      if (!ownHandle || !parsed.pathname.endsWith('/UserByScreenName')) return false
      try { return String(object(JSON.parse(parsed.searchParams.get('variables') ?? '{}'))['screen_name']).toLowerCase() === ownHandle.toLowerCase() } catch { return false }
    },
    failure(body, status) {
      const code = at(body, 'code'), errors = at(body, 'errors')
      if (status === 429) return { status: 'error', error: { ...workerError('RATE_LIMITED', '站点已限制请求频率', '停止请求，等待后人工检查'), retryable: false }, meta: { connection_status: 'paused' } }
      if ([412, 418, 461, 471].includes(status) || [-412, -352, 300012, 300013].includes(Number(code)) || (Array.isArray(errors) && errors.some(entry => [226, 326].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'RISK_CONTROL_DETECTED', what_happened: '站点响应要求安全验证或账号受限' })
      }
      if ([401, 403].includes(status) || code === -101 || (Array.isArray(errors) && errors.some(entry => [32, 89, 215].includes(Number(at(entry, 'code')))))) {
        return authFailureResult({ code: 'LOGIN_REQUIRED', what_happened: '站点未接受当前登录态' })
      }
      if (status < 200 || status >= 300) return { status: 'error', error: workerError('UPSTREAM_ERROR', `站点响应 HTTP ${status}`, '稍后人工检查站点状态') }
      if (Array.isArray(errors) && errors.length > 0) return { status: 'error', error: workerError('UPSTREAM_ERROR', '站点响应未确认请求成功', '检查站点页面；若持续发生请更新适配器') }
      return null
    },
    expectation() { return '页面已访问，但没有捕获到此能力可识别的站点响应' },
    async prepare(page, capability, source, remaining, hasProfile, setOwnHandle) {
      if (capability === 'account.profile' && !hasProfile()) {
        const link = page.locator('[data-testid="AppTabBar_Profile_Link"]')
        const href = await link.getAttribute('href', { timeout: Math.min(3000, remaining()) })
        const match = /^\/([A-Za-z0-9_]{1,15})$/.exec(href ?? '')
        if (!match) throw new Error('无法确认当前账号的个人主页入口')
        const ownHandle = match[1]!
        setOwnHandle(ownHandle)
        await page.goto('https://x.com/' + ownHandle, { waitUntil: 'domcontentloaded', timeout: remaining() })
      }
      if (capability === 'feed.list') {
        const name = source === 'following' ? /^(Following|正在关注|关注)$/ : /^(For you|For You|为你推荐|推荐)$/
        await page.getByRole('tab', { name }).first().click({ timeout: Math.min(3000, remaining()) })
      }
    },
    normalizeFeed(body) {
      const timeline = xTimeline(body)
      return normalizeBatch('x', timeline.entries, timeline.next, timeline.more, tweet)
    },
    normalizeProfile(body) {
      const data = object(at(body, 'data', 'viewer', 'user_results', 'result') ?? at(body, 'data', 'viewer') ?? at(body, 'data', 'user', 'result'))
      const uid = data['rest_id'] ?? at(data, 'legacy', 'id_str')
      const nickname = at(data, 'core', 'name') ?? at(data, 'legacy', 'name')
      const face = at(data, 'avatar', 'image_url') ?? at(data, 'legacy', 'profile_image_url_https')
      return profileResult('x', uid, nickname, face)
    },
  }
}

export const fixtureSocialSites = {
  bilibili: createBilibiliSite(),
  xiaohongshu: createXiaohongshuSite(),
  zhihu: createZhihuSite(),
  x: createXSite(),
} as const

export type FixturePlatform = keyof typeof fixtureSocialSites
