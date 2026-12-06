class PluginError extends Error {
  pluginError = 'owngate.plugin-error/v1';
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const isPluginError = (err) =>
  Boolean(err && typeof err === 'object' && err.pluginError === 'owngate.plugin-error/v1' && typeof err.code === 'string');

const ORIGIN = 'https://chatgpt.com';
const CONVERSATION_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v) => (isObj(v) ? v : {});
const text = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

function toIso(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const ms = v < 100_000_000_000 ? v * 1000 : v;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function okResult(data, fields = {}, warnings = []) {
  const value = { pluginResult: 'owngate.plugin-result/v1', data };
  if (Object.keys(fields).length) value.fields = fields;
  if (warnings.length) value.warnings = warnings.slice(0, 20).map((w) => String(w).slice(0, 500));
  return { kind: 'plugin-result', value };
}

function checkStatus(status, body) {
  if (status === 429) throw new PluginError('RATE_LIMITED');
  if (status === 401 || status === 403) throw new PluginError('LOGIN_REQUIRED');
  if (status < 200 || status >= 300) throw new PluginError('UPSTREAM_ERROR');
  const detail = obj(body)['detail'];
  if (typeof detail === 'string' && /unauthorized|token|session/i.test(detail)) {
    throw new PluginError('LOGIN_REQUIRED');
  }
}

function normalizeProfile(body) {
  const rec = obj(body);
  const user = obj(rec['user']);
  const uid = text(rec['id']) ?? text(user['id']);
  const name = text(rec['name']) ?? text(user['name']);
  const email = text(rec['email']) ?? text(user['email']);
  if (!uid && !email) throw new Error('ChatGPT 账号响应缺少用户标识');
  const fields = {};
  if (!name) fields['name'] = { reason: '站点响应未提供用户名' };
  if (!email) fields['email'] = { reason: '站点响应未提供邮箱' };
  return okResult({ uid: uid ?? email, name, email }, fields);
}

function normalizeConversationSummary(raw) {
  const rec = obj(raw);
  const id = text(rec['id']);
  if (!id || !CONVERSATION_ID.test(id)) throw new Error('对话缺少有效 ID');
  const title = text(rec['title']) ?? '未命名对话';
  const createdAt = toIso(rec['create_time']);
  const updatedAt = toIso(rec['update_time']);
  const archived = rec['is_archived'] === true;
  const snippet = text(rec['snippet']) ?? (archived ? '已归档对话' : 'ChatGPT 历史对话');
  return {
    archived,
    item: {
      platform: 'chatgpt',
      id,
      url: `${ORIGIN}/c/${id}`,
      kind: 'post',
      author: { id: null, name: 'ChatGPT' },
      title,
      text: snippet,
      media: [],
      published_at: updatedAt ?? createdAt,
      metrics: {},
    },
  };
}

function extractMessageText(message) {
  const content = obj(message['content']);
  const parts = content['parts'];
  if (Array.isArray(parts)) {
    const pieces = [];
    for (const part of parts) {
      if (typeof part === 'string' && part.length > 0) pieces.push(part);
      else if (isObj(part) && typeof part['text'] === 'string' && part['text'].length > 0) pieces.push(part['text']);
    }
    const joined = pieces.join('\n').trim();
    if (joined) return joined;
  }
  if (typeof content['text'] === 'string' && content['text'].trim()) return content['text'].trim();
  return '';
}

function appendVisibleMessage(messages, msg, id) {
  const role = text(obj(msg['author'])['role']);
  const meta = obj(msg['metadata']);
  if (!['user', 'assistant', 'system', 'tool'].includes(role) || meta['is_visually_hidden_from_conversation'] === true) return;
  const msgText = extractMessageText(msg);
  if (!msgText) return;
  messages.push({
    id,
    role,
    text: msgText,
    created_at: toIso(msg['create_time']),
    model: text(meta['model_slug']) ?? text(meta['default_model_slug']),
  });
}

function extractLinearMessages(body, requireCompleteBranch = false) {
  const messages = [];
  const mapping = body['mapping'];
  if (!isObj(mapping)) {
    if (requireCompleteBranch || !Array.isArray(body['messages'])) return null;
    // The paged endpoint supplies the active branch in display order.
    for (const msg of body['messages']) {
      const id = text(obj(msg)['id']);
      if (!id || !isObj(msg.author) || !isObj(msg.content)) return null;
      appendVisibleMessage(messages, msg, id);
    }
    return messages;
  }

  const currentNode = text(body['current_node']);
  const chain = [];
  const visited = new Set();

  if (currentNode && Object.hasOwn(mapping, currentNode)) {
    let cursor = currentNode;
    while (cursor && !visited.has(cursor) && Object.hasOwn(mapping, cursor)) {
      visited.add(cursor);
      const node = obj(mapping[cursor]);
      chain.push({ nodeId: cursor, node });
      if (requireCompleteBranch && node['parent'] !== null && !text(node['parent'])) return null;
      cursor = text(node['parent']);
    }
    if (requireCompleteBranch && cursor !== null) return null;
    chain.reverse();
  } else {
    if (requireCompleteBranch) return null;
    for (const [nodeId, rawNode] of Object.entries(mapping)) {
      chain.push({ nodeId, node: obj(rawNode) });
    }
  }

  for (const { nodeId, node } of chain) {
    const msg = obj(node['message']);
    appendVisibleMessage(messages, msg, text(msg['id']) ?? nodeId);
  }
  return messages;
}

async function readDetailBody(browser, convId, anchor) {
  const target = new URL(`/c/${convId}`, ORIGIN);
  const fullEndpoint = `${ORIGIN}/backend-api/conversation/${convId}`;
  const endpoints = [fullEndpoint];
  if (anchor) target.searchParams.set('messageId', anchor);
  else endpoints.push(`${ORIGIN}/backend-api/conversations/${convId}`);
  const captured = await browser.request({
    operation: 'intercept_json',
    target: target.href,
    url_patterns: endpoints,
    max_responses: 4,
    max_scrolls: 0,
    scroll_wait_ms: 1500,
  });
  for (const resp of captured.responses) {
    // Exact paths exclude related requests such as /messages or /files.
    const url = new URL(resp.url);
    if (!endpoints.includes(url.origin + url.pathname)) continue;
    checkStatus(resp.status, resp.body);
    const raw = obj(resp.body);
    const body = isObj(raw.mapping) || Array.isArray(raw.messages) ? raw : obj(raw.conversation);
    if (body.conversation_id != null && body.conversation_id !== convId) continue;
    if (isObj(body.mapping) || (!anchor && Array.isArray(body.messages))) return body;
  }
  throw new PluginError('PARSE_FAILED');
}

export default {
  async invoke({ capabilityId, input }, context) {
    const params = obj(input);

    if (capabilityId === 'account.profile') {
      const captured = await context.browser.request({
        operation: 'intercept_json',
        target: `${ORIGIN}/`,
        url_patterns: [`${ORIGIN}/backend-api/me`, `${ORIGIN}/api/auth/session`],
        max_responses: 4,
        max_scrolls: 0,
        scroll_wait_ms: 1500,
      });
      const responses = Array.isArray(captured?.responses) ? captured.responses : [];
      for (const resp of responses) {
        checkStatus(resp.status, resp.body);
        try {
          return normalizeProfile(resp.body);
        } catch (error) {
          if (isPluginError(error)) throw error;
        }
      }
      throw new PluginError('PARSE_FAILED');
    }

    if (capabilityId === 'conversations.list') {
      const limit = params['limit'] ?? 28;
      const includeArchived = params['include_archived'] ?? false;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100 || typeof includeArchived !== 'boolean') {
        throw new PluginError('PARSE_FAILED');
      }
      const captured = await context.browser.request({
        operation: 'intercept_json',
        target: `${ORIGIN}/`,
        url_patterns: [`${ORIGIN}/backend-api/conversations`],
        max_responses: 10,
        max_scrolls: limit <= 28 ? 0 : Math.min(6, Math.ceil((limit - 28) / 28) + 1),
        scroll_wait_ms: 1200,
        scroll_selector: 'nav',
      });
      const responses = Array.isArray(captured?.responses) ? captured.responses : [];
      const items = [];
      const seen = new Set();
      const itemErrors = [];
      let parsedBatches = 0;
      let total = null;
      let hasMore = null;
      let nextCursor = null;

      for (const resp of responses) {
        checkStatus(resp.status, resp.body);
        const body = obj(resp.body);
        if (!Array.isArray(body['items'])) continue;
        parsedBatches++;
        if (typeof body['total'] === 'number' && Number.isInteger(body['total']) && body['total'] >= 0) {
          total = body['total'];
        }
        const offset = typeof body['offset'] === 'number' && Number.isInteger(body['offset']) ? body['offset'] : 0;
        const batchLen = body['items'].length;
        if (typeof total === 'number') {
          hasMore = offset + batchLen < total;
          nextCursor = hasMore ? String(offset + batchLen) : null;
        } else if (typeof body['has_missing_conversations'] === 'boolean') {
          hasMore = body['has_missing_conversations'];
        }
        body['items'].forEach((raw, index) => {
          if (items.length >= limit) return;
          try {
            const normalized = normalizeConversationSummary(raw);
            if (!includeArchived && normalized.archived) return;
            if (seen.has(normalized.item.id)) return;
            seen.add(normalized.item.id);
            items.push(normalized.item);
          } catch (error) {
            itemErrors.push({ index, reason: error instanceof Error ? error.message : 'unrecognized conversation' });
          }
        });
      }

      if (!parsedBatches) throw new PluginError('PARSE_FAILED');

      const fields = {};
      const warnings = [];
      if (total === null) fields['total'] = { reason: '站点响应未提供总数' };
      if (hasMore === null) fields['has_more'] = { reason: '站点未提供可靠分页终态' };
      if (nextCursor === null) fields['next_cursor'] = { reason: '无后续游标或站点未提供' };
      if (itemErrors.length) {
        warnings.push(`${itemErrors.length}条对话记录解析失败，已跳过`);
      }
      if (items.length < limit && hasMore === true) {
        warnings.push('已达到本次侧边栏滚动上限，历史对话可能尚未取全');
      }
      return okResult({ items, total, next_cursor: nextCursor, has_more: hasMore }, fields, warnings);
    }

    if (capabilityId === 'conversation.detail') {
      const convId = params['conversation_id'];
      if (typeof convId !== 'string' || !CONVERSATION_ID.test(convId)) {
        throw new PluginError('PARSE_FAILED');
      }
      let body = await readDetailBody(context.browser, convId);
      const page = obj(body['page_info']);
      const paged = page['has_previous_page'] === true || page['has_next_page'] === true;
      if (paged) {
        // Message permalinks make the site load the full conversation tree.
        const anchor = text(body['current_node']) ?? text(obj(body['messages']?.[0])['id']);
        if (!anchor) throw new PluginError('PARSE_FAILED');
        body = await readDetailBody(context.browser, convId, anchor);
      }
      const messages = extractLinearMessages(body, paged);
      if (messages === null) throw new PluginError('PARSE_FAILED');
      const title = text(body['title']);
      const createTime = toIso(body['create_time']);
      const updateTime = toIso(body['update_time']);
      const fields = {};
      if (!title) fields['title'] = { reason: '对话未设置标题' };
      if (!createTime) fields['create_time'] = { reason: '站点未提供创建时间' };
      if (!updateTime) fields['update_time'] = { reason: '站点未提供更新时间' };
      return okResult({
        id: convId,
        title,
        url: `${ORIGIN}/c/${convId}`,
        create_time: createTime,
        update_time: updateTime,
        messages,
      }, fields);
    }

    throw new PluginError('PARSE_FAILED');
  },
};
