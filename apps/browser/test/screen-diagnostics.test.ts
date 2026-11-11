import { describe, it, expect } from 'vitest';
import { screenOrigin, screenInputFailure } from '../src/screen-diagnostics.js';
describe('remote login diagnostics', () => {
  it('strips OAuth secrets and does not disclose arbitrary error text', () => {
    expect(screenOrigin('https://accounts.google.com/o/oauth?code=secret#token')).toBe('https://accounts.google.com');
    expect(screenOrigin('about:blank')).toBe('about:blank');
    expect(screenOrigin('data:text/plain,secret')).toBe('其他页面');
    expect(JSON.stringify(screenInputFailure(new Error('failed password=secret https://site/?token=secret')))).not.toContain('secret');
  });
  it('distinguishes page loss, navigation timeouts and network failures', () => {
    expect(screenInputFailure(new Error('Target page, context or browser has been closed')).code).toBe('PAGE_UNAVAILABLE');
    expect(screenInputFailure(new Error('page.reload: Timeout 10000ms exceeded')).code).toBe('PAGE_LOAD_TIMEOUT');
    expect(screenInputFailure(new Error('net::ERR_TUNNEL_CONNECTION_FAILED https://site/?code=secret')).code).toBe('ERR_TUNNEL_CONNECTION_FAILED');
  });
});
