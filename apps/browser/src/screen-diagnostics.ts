/** Diagnostics must never expose OAuth query strings, input text or raw errors. */
export function screenOrigin(url: string): string {
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : parsed.protocol === 'about:' ? 'about:blank' : '其他页面'; }
  catch { return '未知页面'; }
}
export function screenInputFailure(error: unknown) {
  const text = error instanceof Error ? error.message : '';
  if (/closed|detached|crash/i.test(text)) return { code: 'PAGE_UNAVAILABLE', message: '浏览器页面已关闭或连接已断开，请结束后重新打开远程登录。' };
  if (/timeout/i.test(text)) return { code: 'PAGE_LOAD_TIMEOUT', message: '页面加载超时。请查看当前域名，并检查浏览器运行环境的网络、代理与允许域名配置。' };
  const network = text.match(/net::(ERR_[A-Z_]+)/)?.[1];
  if (network) return { code: network, message: '浏览器请求失败。请检查网络、代理及连接的允许域名配置。' };
  return { code: 'SCREEN_INPUT_FAILED', message: '远程页面输入失败。可重试；持续失败请结束后重新打开远程登录。' };
}
