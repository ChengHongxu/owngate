import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { execCapability } from '../src/exec.js';

// Real Chromium, intercepted HTML fixture. Does not prove live ChatGPT support.
describe.runIf(process.env['OWNGATE_REAL_BROWSER_TEST'] === '1')('ChatGPT browser conversation (local page fixtures)', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ headless: true, chromiumSandbox: true }); });
  afterAll(async () => { await browser?.close(); });
  async function fixture(mode = 'complete', cookieName = '__Secure-next-auth.session-token') {
    const context = await browser.newContext();
    await context.addCookies([{ name: cookieName, value: 'fixture', domain: '.chatgpt.com', path: '/', secure: true }]);
    const navigations: string[] = [];
    await context.route('**/*', async route => {
      navigations.push(route.request().url());
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>
        ${mode === 'expired' ? '<button data-testid="login-button">Login</button>' : '<textarea id="prompt-textarea"></textarea><button data-testid="send-button">Send</button>'}
        ${mode === 'expired' ? '' : `<script>
        document.querySelector('button').onclick = () => {
          history.replaceState({}, '', '/c/fixture-conversation');
          const a = document.createElement('article');
          a.innerHTML = '<div data-message-author-role="assistant"><div class="markdown"></div></div><button data-testid="stop-button">Stop</button>';
          document.body.append(a);
          a.querySelector('.markdown').textContent = 'Answer: ' + document.querySelector('textarea').value;
          ${mode === 'complete' ? `setTimeout(() => { a.querySelector('button').dataset.testid = 'copy-turn-action-button'; }, 100);` : ''}
        };
        </script>`}
      </body>` });
    });
    return { context, navigations };
  }
  it('sends via the composer and resumes the mapped remote conversation', async () => {
    const { context, navigations } = await fixture();
    try {
      const first = await execCapability(context, 'conversation.send', { text: 'hello' }, 7000, undefined, 'chatgpt');
      expect(first).toMatchObject({ status: 'ok', data: { text: 'Answer: hello', conversation_id: 'fixture-conversation' } });
      const next = await execCapability(context, 'conversation.send', { text: 'continue', conversation_id: 'fixture-conversation' }, 7000, undefined, 'chatgpt');
      expect(next).toMatchObject({ status: 'ok', data: { text: 'Answer: continue' } });
      expect(navigations).toEqual(['https://chatgpt.com/', 'https://chatgpt.com/c/fixture-conversation']);
      expect(context.pages()).toHaveLength(0);
    } finally { await context.close(); }
  }, 20000);
  it('accepts chunked session cookies before interacting with the composer', async () => {
    const { context } = await fixture('complete', '__Secure-next-auth.session-token.0');
    try {
      expect(await execCapability(context, 'conversation.send', { text: 'hello' }, 7000, undefined, 'chatgpt'))
        .toMatchObject({ status: 'ok', data: { text: 'Answer: hello' } });
    } finally { await context.close(); }
  }, 15000);
  it('refuses missing login and injected remote URLs before opening a tab', async () => {
    const context = await browser.newContext();
    try {
      expect((await execCapability(context, 'conversation.send', { text: 'hello' }, 1000, undefined, 'chatgpt')).error?.code).toBe('LOGIN_REQUIRED');
      expect((await execCapability(context, 'conversation.send', { text: 'hello', conversation_id: '../../evil' }, 1000, undefined, 'chatgpt')).error?.code).toBe('INVALID_PARAMS');
      expect(context.pages()).toHaveLength(0);
    } finally { await context.close(); }
  });
  it('does not return partial text as a successful answer', async () => {
    const { context } = await fixture('interrupted');
    try {
      const result = await execCapability(context, 'conversation.send', { text: 'hello' }, 1000, undefined, 'chatgpt');
      expect(result).toMatchObject({ status: 'error', error: { code: 'OUTCOME_UNKNOWN' } });
      expect(result.data).toBeUndefined();
      expect(context.pages()).toHaveLength(0);
    } finally { await context.close(); }
  });
});
