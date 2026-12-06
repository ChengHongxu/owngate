import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import {
  compilePluginBundle,
  createPluginPackage,
  pluginDigest,
  readPluginSource,
  type BrowserPluginDescriptor,
} from '@owngate/connector-runtime';
import { executeBrowserPlugin } from '../src/plugin-runtime.js';

const chatgptDir = resolve(fileURLToPath(new URL('../../../connectors/chatgpt', import.meta.url)));

async function buildChatgptDescriptor(capabilityId: 'account.profile' | 'conversations.list' | 'conversation.detail'): Promise<BrowserPluginDescriptor> {
  const files = await readPluginSource(chatgptDir);
  const bundle = compilePluginBundle(createPluginPackage(files), { allowUnsigned: true });
  const connector = bundle.connectors[0]!;
  const grant = connector.runtime.browser![capabilityId]!;
  const content = {
    version: 1 as const,
    connector_id: connector.id,
    capability_id: capabilityId,
    release_digest: bundle.digest,
    entrypoint: connector.runtime.entrypoint!,
    grant,
    files: Object.fromEntries([...bundle.package.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')])),
  };
  return { ...content, digest: pluginDigest(content) };
}

// Real Chromium, intercepted local HTML + JSON API fixture. Does not prove live ChatGPT support.
describe.runIf(process.env['OWNGATE_REAL_BROWSER_TEST'] === '1')('ChatGPT v2.0 L2 read-only archive plugin (local fixtures)', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true, chromiumSandbox: true }); });
  afterAll(async () => { await browser?.close(); });

  async function fixture(mode: 'ok' | 'unauth' | 'paged' | 'broken' | 'single' | 'malformed' = 'ok') {
    const context = await browser.newContext();
    await context.route('**/*', async route => {
      const url = route.request().url();
      if (url === 'https://chatgpt.com/') {
        await route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><body>
            <nav style="height:200px;overflow:auto"><div style="height:1200px">Sidebar</div></nav>
            <script>
              fetch('/backend-api/me').catch(() => {});
              fetch('/backend-api/conversations?offset=0&limit=28').catch(() => {});
            </script>
          </body>`,
        });
        return;
      }
      if (url === 'https://chatgpt.com/c/conv-abc-123') {
        const endpoint = mode === 'ok' || mode === 'unauth' ? 'conversation' : 'conversations';
        await route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><body><script>fetch('/backend-api/${endpoint}/conv-abc-123').catch(() => {});</script></body>`,
        });
        return;
      }
      if (url === 'https://chatgpt.com/c/conv-abc-123?messageId=answer') {
        await route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><script>fetch('/backend-api/conversation/conv-abc-123?include_model_switcher_metadata=false');</script>`,
        });
        return;
      }
      if (url === 'https://chatgpt.com/backend-api/conversation/conv-abc-123?include_model_switcher_metadata=false') {
        const mapping: Record<string, unknown> = {};
        for (let i = 0; i < 100; i++) {
          mapping[`old-${i}`] = {
            parent: i ? `old-${i - 1}` : null,
            message: { id: `old-${i}`, author: { role: 'user' }, content: { parts: [`older message ${i}`] } },
          };
        }
        mapping['question'] = { parent: mode === 'broken' ? 'missing' : 'old-99', message: { id: 'question', author: { role: 'user' }, content: { parts: ['question'] } } };
        mapping['alternate'] = { parent: 'question', message: { id: 'alternate', author: { role: 'assistant' }, content: { parts: ['alternate branch'] } } };
        mapping['answer'] = { parent: 'question', message: { id: 'answer', author: { role: 'assistant' }, content: { parts: ['answer'] }, metadata: { model_slug: 'test-model' } } };
        await route.fulfill({ json: { conversation_id: 'conv-abc-123', current_node: 'answer', mapping } });
        return;
      }
      if (url.startsWith('https://chatgpt.com/backend-api/me')) {
        await route.fulfill({
          status: mode === 'unauth' ? 401 : 200,
          contentType: 'application/json',
          body: JSON.stringify(mode === 'unauth'
            ? { detail: 'Unauthorized session' }
            : { id: 'user-42', name: 'Alice', email: 'alice@example.invalid' }),
        });
        return;
      }
      if (new URL(url).pathname === '/backend-api/conversations/conv-abc-123') {
        await route.fulfill({ json: {
          conversation_id: 'conv-abc-123',
          current_node: 'answer',
          page_info: { has_previous_page: mode === 'paged' || mode === 'broken', has_next_page: false },
          messages: mode === 'malformed' ? [{}] : [
            { id: 'question', create_time: 12, author: { role: 'user' }, content: { parts: ['question'] } },
            { id: 'hidden', author: { role: 'system' }, content: { parts: ['hidden'] }, metadata: { is_visually_hidden_from_conversation: true } },
            { id: 'answer', create_time: 10, author: { role: 'assistant' }, content: { parts: [{ text: 'answer' }] }, metadata: { model_slug: 'test-model' } },
          ],
        } });
        return;
      }
      if (new URL(url).pathname === '/backend-api/conversations') {
        await route.fulfill({
          status: mode === 'unauth' ? 401 : 200,
          contentType: 'application/json',
          body: JSON.stringify(mode === 'unauth'
            ? { detail: 'Unauthorized' }
            : {
                total: 2,
                offset: 0,
                items: [
                  { id: 'conv-abc-123', title: 'OwnGate 架构复盘', create_time: 1732800000, update_time: 1732900000, is_archived: false },
                  { id: 'conv-archived', title: '旧归档记录', create_time: 1732000000, update_time: 1732100000, is_archived: true },
                ],
              }),
        });
        return;
      }
      if (url === 'https://chatgpt.com/backend-api/conversation/conv-abc-123') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            conversation_id: 'conv-abc-123',
            title: 'OwnGate 架构复盘',
            create_time: 1732800000,
            update_time: 1732900000,
            current_node: 'node-2',
            mapping: {
              root: { id: 'root', parent: null, message: null },
              'node-1': {
                id: 'node-1',
                parent: 'root',
                message: { id: 'm1', author: { role: 'user' }, create_time: 1732800010, content: { parts: ['如何设计个人数字资产门禁？'] }, metadata: {} },
              },
              'node-alt': {
                id: 'node-alt',
                parent: 'node-1',
                message: { id: 'm-old', author: { role: 'assistant' }, create_time: 1732800015, content: { parts: ['旧分支，不应出现在主分支中'] }, metadata: {} },
              },
              'node-2': {
                id: 'node-2',
                parent: 'node-1',
                message: { id: 'm2', author: { role: 'assistant' }, create_time: 1732800020, content: { parts: ['统一控制面 + L2 只读截获。'] }, metadata: { model_slug: 'gpt-4o' } },
              },
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 404, body: 'not found' });
    });
    return context;
  }

  it('extracts profile, conversation list (excluding archived by default), and linear conversation detail via L2 intercept', async () => {
    const context = await fixture('ok');
    try {
      const profileDesc = await buildChatgptDescriptor('account.profile');
      const profile = await executeBrowserPlugin(context, profileDesc, profileDesc.connector_id, 'account.profile', {}, 15_000, AbortSignal.timeout(15_000));
      expect(profile).toMatchObject({
        status: 'ok',
        data: { pluginResult: 'owngate.plugin-result/v1', data: { uid: 'user-42', name: 'Alice', email: 'alice@example.invalid' } },
      });

      const listDesc = await buildChatgptDescriptor('conversations.list');
      const list = await executeBrowserPlugin(context, listDesc, listDesc.connector_id, 'conversations.list', { limit: 28 }, 15_000, AbortSignal.timeout(15_000));
      expect(list.status).toBe('ok');
      const listData = (list.data as { data: { items: Array<{ id: string; title: string; url: string }>; total: number } }).data;
      expect(listData.total).toBe(2);
      expect(listData.items).toHaveLength(1);
      expect(listData.items[0]).toMatchObject({
        id: 'conv-abc-123',
        title: 'OwnGate 架构复盘',
        url: 'https://chatgpt.com/c/conv-abc-123',
      });

      const detailDesc = await buildChatgptDescriptor('conversation.detail');
      const detail = await executeBrowserPlugin(context, detailDesc, detailDesc.connector_id, 'conversation.detail', { conversation_id: 'conv-abc-123' }, 15_000, AbortSignal.timeout(15_000));
      expect(detail.status).toBe('ok');
      const detailData = (detail.data as { data: { id: string; title: string; messages: Array<{ id: string; role: string; text: string; model: string | null }> } }).data;
      expect(detailData.id).toBe('conv-abc-123');
      expect(detailData.title).toBe('OwnGate 架构复盘');
      expect(detailData.messages).toEqual([
        expect.objectContaining({ id: 'm1', role: 'user', text: '如何设计个人数字资产门禁？' }),
        expect.objectContaining({ id: 'm2', role: 'assistant', text: '统一控制面 + L2 只读截获。', model: 'gpt-4o' }),
      ]);
      expect(context.pages()).toHaveLength(0);
    } finally {
      await context.close();
    }
  }, 30_000);

  it.each(['single', 'paged', 'broken', 'malformed'] as const)('reads the plural detail endpoint with a %s message array', async mode => {
    const context = await fixture(mode);
    try {
      const desc = await buildChatgptDescriptor('conversation.detail');
      const result = await executeBrowserPlugin(context, desc, desc.connector_id, 'conversation.detail', { conversation_id: 'conv-abc-123' }, 15_000, AbortSignal.timeout(15_000));
      if (mode === 'malformed' || mode === 'broken') {
        expect(result).toMatchObject({ status: 'error', error: { code: 'PARSE_FAILED' } });
      } else {
        expect(result).toMatchObject({
          status: 'ok',
          data: { data: { messages: [
            ...(mode === 'paged' ? Array.from({ length: 100 }, (_, i) => ({ id: `old-${i}`, text: `older message ${i}` })) : []),
            { id: 'question', role: 'user', text: 'question' },
            { id: 'answer', role: 'assistant', text: 'answer', model: 'test-model' },
          ] } },
        });
      }
    } finally {
      await context.close();
    }
  });

  it('reports LOGIN_REQUIRED on 401 and rejects malformed conversation_id', async () => {
    const context = await fixture('unauth');
    try {
      const profileDesc = await buildChatgptDescriptor('account.profile');
      const profile = await executeBrowserPlugin(context, profileDesc, profileDesc.connector_id, 'account.profile', {}, 15_000, AbortSignal.timeout(15_000));
      expect(profile).toMatchObject({ status: 'error', error: { code: 'LOGIN_REQUIRED' }, meta: { connection_status: 'needs_auth' } });

      const detailDesc = await buildChatgptDescriptor('conversation.detail');
      const bad = await executeBrowserPlugin(context, detailDesc, detailDesc.connector_id, 'conversation.detail', { conversation_id: '../../evil' }, 15_000, AbortSignal.timeout(15_000));
      expect(bad).toMatchObject({ status: 'error', error: { code: 'PARSE_FAILED' } });
    } finally {
      await context.close();
    }
  }, 30_000);
});
