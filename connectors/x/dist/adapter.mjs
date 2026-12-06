class PluginError extends Error {
  pluginError = 'owngate.plugin-error/v1';
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const isPluginError = (err) =>
  Boolean(err && typeof err === 'object' && err.pluginError === 'owngate.plugin-error/v1' && typeof err.code === 'string');

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const object = (v) => (isObj(v) ? v : {});
const at = (v, ...path) => path.reduce((cur, key) => object(cur)[key], v);
const text = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const id = (v) => text(v) ?? (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : null);

function safeUrl(v) {
  if (typeof v !== 'string') return null;
  try {
    const parsed = new URL(v.startsWith('//') ? 'https:' + v : v);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

function count(v) {
  if (typeof v === 'string' && /^\d+$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function timestamp(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) v = v < 100_000_000_000 ? v * 1000 : v;
  else if (typeof v !== 'string' || !/(?:\d{4}-|\w{3} \w{3} )/.test(v)) return null;
  const date = new Date(v);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function plain(v) {
  const s = text(v);
  if (s === null) return null;
  return s
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function buildMetrics(values) {
  const out = {};
  for (const [key, value] of Object.entries(values)) {
    const parsed = count(value);
    if (parsed !== null) out[key] = parsed;
  }
  return out;
}

function baseItem(platform, itemId, link, kind, authorId, authorName, published) {
  return {
    platform,
    id: itemId,
    url: link,
    kind,
    author: { id: id(authorId), name: text(authorName) },
    media: [],
    published_at: timestamp(published),
    metrics: {},
  };
}

function addImage(item, value) {
  const link = safeUrl(value);
  if (link) item.media.push({ type: 'image', url: link });
}

function setContent(item, title, body) {
  const heading = plain(title);
  const description = plain(body);
  if (heading !== null) item.title = heading;
  if (description !== null) item.text = description;
}

function okResult(data, fields = {}, warnings = []) {
  const value = { pluginResult: 'owngate.plugin-result/v1', data };
  if (Object.keys(fields).length) value.fields = fields;
  if (warnings.length) value.warnings = warnings.slice(0, 20).map((w) => String(w).slice(0, 500));
  return { kind: 'plugin-result', value };
}

function checkFailure(body, status) {
  const code = at(body, 'code');
  const errors = at(body, 'errors');
  if (status === 429) throw new PluginError('RATE_LIMITED');
  if (
    [412, 418, 461, 471].includes(status) ||
    [-412, -352, 300012, 300013].includes(code) ||
    (Array.isArray(errors) && errors.some((entry) => [226, 326].includes(Number(at(entry, 'code')))))
  ) {
    throw new PluginError('RISK_CONTROL_DETECTED');
  }
  if (
    [401, 403].includes(status) ||
    code === -101 ||
    (Array.isArray(errors) && errors.some((entry) => [32, 89, 215].includes(Number(at(entry, 'code')))))
  ) {
    throw new PluginError('LOGIN_REQUIRED');
  }
  if (status < 200 || status >= 300) throw new PluginError('UPSTREAM_ERROR');
  if (Array.isArray(errors) && errors.length > 0) throw new PluginError('UPSTREAM_ERROR');
}

function unwrapTweet(value) {
  let tweet = object(value);
  if (tweet['__typename'] === 'TweetWithVisibilityResults') tweet = object(tweet['tweet']);
  return tweet;
}

function normalizeTweet(raw) {
  const entry = unwrapTweet(raw);
  const legacy = object(entry['legacy']);
  const itemId = id(entry['rest_id'] ?? legacy['id_str']);
  if (!itemId || !text(legacy['full_text'])) {
    throw new Error('X条目缺少可见的推文ID或正文');
  }
  const user = object(at(entry, 'core', 'user_results', 'result'));
  const userLegacy = object(user['legacy']);
  const handle = text(at(user, 'core', 'screen_name')) ?? text(userLegacy['screen_name']);
  const item = baseItem(
    'x',
    itemId,
    `https://x.com/${handle ? encodeURIComponent(handle) : 'i/web'}/status/${encodeURIComponent(itemId)}`,
    'post',
    user['rest_id'],
    at(user, 'core', 'name') ?? userLegacy['name'],
    legacy['created_at'],
  );
  setContent(item, undefined, at(entry, 'note_tweet', 'note_tweet_results', 'result', 'text') ?? legacy['full_text']);
  const media = at(legacy, 'extended_entities', 'media') ?? at(legacy, 'entities', 'media');
  if (Array.isArray(media)) {
    for (const attachment of media) addImage(item, at(attachment, 'media_url_https'));
  }
  item.metrics = buildMetrics({
    likes: legacy['favorite_count'],
    comments: legacy['reply_count'],
    shares: legacy['retweet_count'],
    views: at(entry, 'views', 'count'),
  });
  return item;
}

function extractTimeline(body) {
  const instructions =
    at(body, 'data', 'home', 'home_timeline_urt', 'instructions') ??
    at(body, 'data', 'user', 'result', 'timeline_v2', 'timeline', 'instructions');
  if (!Array.isArray(instructions)) throw new Error('X响应缺少已知timeline instructions');
  const entries = [];
  let next = null;
  const inspect = (entry) => {
    const content = object(at(entry, 'content'));
    if (content['cursorType'] === 'Bottom') {
      next = text(content['value']);
      return;
    }
    const result = at(content, 'itemContent', 'tweet_results', 'result');
    if (result) entries.push(result);
    const moduleItems = content['items'];
    if (Array.isArray(moduleItems)) {
      for (const item of moduleItems) {
        const sub = at(item, 'item', 'itemContent', 'tweet_results', 'result');
        if (sub) entries.push(sub);
      }
    }
    if (at(content, 'itemContent', 'tweetDisplayType') && !result) entries.push({});
  };
  for (const instruction of instructions) {
    const list = at(instruction, 'entries');
    if (Array.isArray(list)) {
      for (const entry of list) inspect(entry);
    }
    const entry = at(instruction, 'entry');
    if (entry) inspect(entry);
  }
  return { entries, next, more: next !== null ? true : null };
}

function normalizeFeedBatch(body) {
  const timeline = extractTimeline(body);
  const items = [];
  const errors = [];
  timeline.entries.forEach((entry, index) => {
    try {
      items.push(normalizeTweet(entry));
    } catch (error) {
      errors.push({ index, reason: error instanceof Error ? error.message : 'unrecognized item' });
    }
  });
  return { items, errors, nextCursor: timeline.more === false ? null : timeline.next, hasMore: timeline.more };
}

function normalizeProfile(body) {
  const data = object(
    at(body, 'data', 'viewer', 'user_results', 'result') ??
      at(body, 'data', 'viewer') ??
      at(body, 'data', 'user', 'result'),
  );
  const uid = id(data['rest_id'] ?? at(data, 'legacy', 'id_str'));
  const nickname = text(at(data, 'core', 'name') ?? at(data, 'legacy', 'name'));
  if (!uid || !nickname) throw new Error('x账号响应缺少当前账号ID或昵称');
  const faceUrl = safeUrl(at(data, 'avatar', 'image_url') ?? at(data, 'legacy', 'profile_image_url_https'));
  const fields = {};
  if (!faceUrl) fields['face_url'] = { reason: '站点响应未提供可确认头像' };
  return okResult({ uid, nickname, face_url: faceUrl }, fields);
}

export default {
  async invoke({ capabilityId, input }, context) {
    const params = object(input);

    if (capabilityId === 'account.profile') {
      const captured = await context.browser.request({
        operation: 'intercept_json',
        target: 'https://x.com/home',
        url_patterns: [
          'https://x.com/i/api/graphql/*/Viewer',
          'https://api.x.com/graphql/*/Viewer',
          'https://x.com/i/api/graphql/*/UserByScreenName',
          'https://api.x.com/graphql/*/UserByScreenName',
          'https://twitter.com/i/api/graphql/*/Viewer',
          'https://api.twitter.com/graphql/*/Viewer',
        ],
        max_responses: 6,
        max_scrolls: 0,
        scroll_wait_ms: 1500,
      });
      const responses = Array.isArray(captured?.responses) ? captured.responses : [];
      for (const resp of responses) {
        checkFailure(resp.body, resp.status);
        try {
          return normalizeProfile(resp.body);
        } catch (error) {
          if (isPluginError(error)) throw error;
        }
      }
      throw new PluginError('PARSE_FAILED');
    }

    if (capabilityId !== 'feed.list') throw new PluginError('PARSE_FAILED');

    const limit = params['limit'] ?? 20;
    const source = params['source'] ?? 'recommended';
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (source !== 'following' && source !== 'recommended')
    ) {
      throw new PluginError('PARSE_FAILED');
    }

    const urlPatterns =
      source === 'following'
        ? [
            'https://x.com/i/api/graphql/*/HomeLatestTimeline',
            'https://api.x.com/graphql/*/HomeLatestTimeline',
            'https://twitter.com/i/api/graphql/*/HomeLatestTimeline',
          ]
        : [
            'https://x.com/i/api/graphql/*/HomeTimeline',
            'https://api.x.com/graphql/*/HomeTimeline',
            'https://twitter.com/i/api/graphql/*/HomeTimeline',
          ];

    const captured = await context.browser.request({
      operation: 'intercept_json',
      target: 'https://x.com/home',
      url_patterns: urlPatterns,
      max_responses: 12,
      max_scrolls: limit <= 20 ? 2 : 6,
      scroll_wait_ms: 1500,
    });
    const responses = Array.isArray(captured?.responses) ? captured.responses : [];
    const items = [];
    const seen = new Set();
    const itemErrors = [];
    let parsed = 0;
    let nextCursor = null;
    let hasMore = null;
    let rawOffset = 0;

    for (const resp of responses) {
      checkFailure(resp.body, resp.status);
      try {
        const batch = normalizeFeedBatch(resp.body);
        parsed++;
        for (const item of batch.items) {
          if (items.length >= limit) break;
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
        }
        for (const err of batch.errors) {
          itemErrors.push({ index: rawOffset + err.index, reason: err.reason });
        }
        rawOffset += batch.items.length + batch.errors.length;
        nextCursor = batch.nextCursor;
        hasMore = batch.hasMore;
      } catch (error) {
        if (isPluginError(error)) throw error;
      }
    }

    if (!parsed || (items.length === 0 && itemErrors.length > 0)) {
      throw new PluginError('PARSE_FAILED');
    }

    const fields = {};
    const warnings = [];
    if (hasMore === null) fields['has_more'] = { reason: '站点未提供可靠分页终态' };
    if (itemErrors.length) {
      warnings.push(`${itemErrors.length}个条目解析失败，已跳过无法识别的条目`);
      for (const err of itemErrors.slice(0, 15)) {
        warnings.push(`第 ${err.index + 1} 条：${err.reason}`);
      }
    }
    if (items.length < limit && hasMore !== false) {
      warnings.push('已达到本次滚动或等待上限，信息流可能尚未取全');
    }

    return okResult({ items, next_cursor: nextCursor, has_more: hasMore }, fields, warnings);
  },
};
