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

function normalizeZhihuItem(raw) {
  const wrapper = object(raw);
  const entry = object(wrapper['target'] ?? wrapper);
  const type = text(entry['type']);
  const itemId = id(entry['id']);
  if (!itemId || !['answer', 'article', 'zvideo', 'pin'].includes(type ?? '')) {
    throw new Error('知乎条目缺少可识别的内容类型或ID');
  }
  const questionId = id(at(entry, 'question', 'id'));
  let link =
    type === 'answer' && questionId
      ? `https://www.zhihu.com/question/${questionId}/answer/${itemId}`
      : type === 'article'
        ? `https://zhuanlan.zhihu.com/p/${itemId}`
        : type === 'zvideo'
          ? `https://www.zhihu.com/zvideo/${itemId}`
          : `https://www.zhihu.com/pin/${itemId}`;
  if (type === 'answer' && !questionId) {
    const supplied = safeUrl(entry['url']);
    if (!supplied || new URL(supplied).hostname !== 'www.zhihu.com' || !/^\/question\/\d+\/answer\/\d+/.test(new URL(supplied).pathname)) {
      throw new Error('知乎回答缺少question ID，不能构造真实网页链接');
    }
    link = supplied;
  }
  const item = baseItem(
    'zhihu',
    itemId,
    link,
    type === 'answer' ? 'answer' : type === 'article' ? 'article' : type === 'zvideo' ? 'video' : 'post',
    at(entry, 'author', 'id'),
    at(entry, 'author', 'name'),
    entry['created_time'] ?? entry['created'] ?? entry['published_time'],
  );
  setContent(item, entry['title'] ?? at(entry, 'question', 'title'), entry['excerpt'] ?? entry['content']);
  addImage(item, entry['image_url'] ?? entry['thumbnail']);
  item.metrics = buildMetrics({
    likes: entry['voteup_count'] ?? entry['like_count'],
    comments: entry['comment_count'],
    shares: entry['share_count'],
    views: entry['view_count'],
  });
  return item;
}

function normalizeFeedBatch(body) {
  const entries = at(body, 'data');
  if (!Array.isArray(entries)) throw new Error('zhihu响应缺少已知条目数组');
  const paging = object(at(body, 'paging'));
  const hasMore = typeof paging['is_end'] === 'boolean' ? !paging['is_end'] : null;
  let nextCursor = text(paging['next']);
  if (nextCursor && hasMore === false) nextCursor = null;
  const items = [];
  const errors = [];
  entries.forEach((entry, index) => {
    try {
      items.push(normalizeZhihuItem(entry));
    } catch (error) {
      errors.push({ index, reason: error instanceof Error ? error.message : 'unrecognized item' });
    }
  });
  return { items, errors, nextCursor, hasMore };
}

function normalizeProfile(body) {
  const uid = id(at(body, 'id'));
  const nickname = text(at(body, 'name'));
  if (!uid || !nickname) throw new Error('zhihu账号响应缺少当前账号ID或昵称');
  const faceUrl = safeUrl(at(body, 'avatar_url'));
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
        target: 'https://www.zhihu.com/',
        url_patterns: ['https://www.zhihu.com/api/v4/me'],
        max_responses: 4,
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

    const target = source === 'following' ? 'https://www.zhihu.com/follow' : 'https://www.zhihu.com/';
    const urlPatterns =
      source === 'following'
        ? [
            'https://www.zhihu.com/api/v3/feed/following',
            'https://www.zhihu.com/api/v3/moments',
            'https://www.zhihu.com/api/v4/moments',
          ]
        : ['https://www.zhihu.com/api/v3/feed/topstory/recommend'];

    const captured = await context.browser.request({
      operation: 'intercept_json',
      target,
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
