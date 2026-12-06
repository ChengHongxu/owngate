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
    at(body, 'data', 'isLogin') === false ||
    (Array.isArray(errors) && errors.some((entry) => [32, 89, 215].includes(Number(at(entry, 'code')))))
  ) {
    throw new PluginError('LOGIN_REQUIRED');
  }
  if (status < 200 || status >= 300) throw new PluginError('UPSTREAM_ERROR');
  if (code !== 0 || (Array.isArray(errors) && errors.length > 0)) throw new PluginError('UPSTREAM_ERROR');
}

function normalizeBiliItem(raw) {
  const entry = object(raw);
  const dynamic = object(at(entry, 'modules', 'module_dynamic'));
  const archive = object(at(dynamic, 'major', 'archive'));
  const author = object(at(entry, 'modules', 'module_author'));
  const isDynamic = Object.keys(dynamic).length > 0;
  const itemId = id(isDynamic ? entry['id_str'] : entry['bvid'] ?? entry['aid'] ?? at(entry, 'history', 'bvid'));
  if (!itemId) throw new Error('B站条目缺少动态ID或视频ID');

  if (isDynamic) {
    const video = text(archive['bvid']);
    const item = baseItem(
      'bilibili',
      itemId,
      video ? `https://www.bilibili.com/video/${encodeURIComponent(video)}` : `https://t.bilibili.com/${encodeURIComponent(itemId)}`,
      video ? 'video' : 'post',
      author['mid'],
      author['name'],
      author['pub_ts'],
    );
    setContent(item, archive['title'], at(dynamic, 'desc', 'text'));
    addImage(item, archive['cover']);
    const draws = at(dynamic, 'major', 'draw', 'items');
    if (Array.isArray(draws)) {
      for (const draw of draws) addImage(item, at(draw, 'src'));
    }
    item.metrics = buildMetrics({
      likes: at(entry, 'modules', 'module_stat', 'like', 'count'),
      comments: at(entry, 'modules', 'module_stat', 'comment', 'count'),
      shares: at(entry, 'modules', 'module_stat', 'forward', 'count'),
    });
    return item;
  }

  const bvid = text(entry['bvid']) ?? text(at(entry, 'history', 'bvid'));
  const aid = id(entry['aid']);
  if (!bvid && !aid) throw new Error('B站视频条目缺少BV或AV标识');
  const item = baseItem(
    'bilibili',
    itemId,
    `https://www.bilibili.com/video/${encodeURIComponent(bvid ?? 'av' + aid)}`,
    'video',
    at(entry, 'owner', 'mid') ?? entry['author_mid'],
    at(entry, 'owner', 'name') ?? entry['author_name'],
    entry['pubdate'] ?? entry['ctime'],
  );
  setContent(item, entry['title'], entry['desc']);
  addImage(item, entry['pic'] ?? entry['cover']);
  item.metrics = buildMetrics({
    likes: at(entry, 'stat', 'like'),
    comments: at(entry, 'stat', 'reply'),
    shares: at(entry, 'stat', 'share'),
    views: at(entry, 'stat', 'view'),
  });
  return item;
}

function normalizeFeedBatch(body, capabilityId) {
  const entries =
    capabilityId === 'history.list' || capabilityId === 'watchlater.list'
      ? at(body, 'data', 'list')
      : at(body, 'data', 'items') ?? at(body, 'data', 'item');
  if (!Array.isArray(entries)) throw new Error('bilibili响应缺少已知条目数组');
  const next = id(at(body, 'data', 'offset')) ?? id(at(body, 'data', 'cursor', 'max'));
  const rawHasMore = at(body, 'data', 'has_more');
  const hasMore = typeof rawHasMore === 'boolean' ? rawHasMore : null;
  const items = [];
  const errors = [];
  entries.forEach((entry, index) => {
    try {
      items.push(normalizeBiliItem(entry));
    } catch (error) {
      errors.push({ index, reason: error instanceof Error ? error.message : 'unrecognized item' });
    }
  });
  return { items, errors, nextCursor: hasMore === false ? null : next, hasMore };
}

function normalizeProfile(body) {
  const data = object(at(body, 'data'));
  if (data['isLogin'] !== true) throw new PluginError('LOGIN_REQUIRED');
  const uid = data['mid'];
  const nickname = text(data['uname']);
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0 || !nickname) {
    throw new Error('B站账号响应缺少有效UID或昵称');
  }
  const faceUrl = safeUrl(data['face']);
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
        target: 'https://www.bilibili.com/',
        url_patterns: ['https://api.bilibili.com/x/web-interface/nav'],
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

    if (!['feed.list', 'history.list', 'watchlater.list'].includes(capabilityId)) {
      throw new PluginError('PARSE_FAILED');
    }

    const limit = params['limit'] ?? 20;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new PluginError('PARSE_FAILED');
    }

    let target;
    let urlPatterns;
    let maxScrolls;
    if (capabilityId === 'feed.list') {
      const source = params['source'] ?? 'following';
      if (source !== 'following' && source !== 'recommended') throw new PluginError('PARSE_FAILED');
      if (source === 'following') {
        target = 'https://t.bilibili.com/';
        urlPatterns = ['https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all'];
      } else {
        target = 'https://www.bilibili.com/';
        urlPatterns = [
          'https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd',
          'https://api.bilibili.com/x/web-interface/index/top/feed/rcmd',
        ];
      }
      maxScrolls = limit <= 20 ? 2 : 6;
    } else if (capabilityId === 'history.list') {
      target = 'https://www.bilibili.com/account/history';
      urlPatterns = ['https://api.bilibili.com/x/web-interface/history/cursor'];
      maxScrolls = limit <= 20 ? 2 : 6;
    } else {
      target = 'https://www.bilibili.com/watchlater/';
      urlPatterns = [
        'https://api.bilibili.com/x/v2/history/toview',
        'https://api.bilibili.com/x/v2/history/toview/web',
      ];
      maxScrolls = limit <= 20 ? 1 : 4;
    }

    const captured = await context.browser.request({
      operation: 'intercept_json',
      target,
      url_patterns: urlPatterns,
      max_responses: 12,
      max_scrolls: maxScrolls,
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
        const batch = normalizeFeedBatch(resp.body, capabilityId);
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
