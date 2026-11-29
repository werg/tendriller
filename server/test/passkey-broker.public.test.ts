import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { req } from './helpers';

// The account-wide passkey broker on the service origin (server/src/passkey-broker.ts): a static
// document framed only by page origins, with nonce-bound inline code and no data.
describe('passkey broker', () => {
  it('serves a no-store document that only page origins may frame', async () => {
    const response = await req('/passkey/broker', { anonymous: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toMatch(/^text\/html/u);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    const pageBase = String(env.PAGE_BASE_DOMAIN).toLowerCase();
    expect(csp).toContain(`frame-ancestors https://*.${pageBase}:*`);
    expect(csp).toMatch(/default-src 'none'/u);
    const nonce = /script-src 'nonce-([^']+)'/u.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    const html = await response.text();
    expect(html).toContain(`<script nonce="${nonce}"`);
    // The page origin pattern admits one label under the page base domain only.
    const pattern = new RegExp(/data-page-origin="([^"]+)"/u.exec(html)![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&'), 'u');
    expect(pattern.test(`https://abc.${pageBase}`)).toBe(true);
    expect(pattern.test(`https://abc.${pageBase}:8443`)).toBe(true);
    expect(pattern.test(`https://a.b.${pageBase}`)).toBe(false);
    expect(pattern.test(`https://abc.${pageBase}.evil.example`)).toBe(false);
    expect(pattern.test(`http://abc.${pageBase}`)).toBe(false);
    // The per-page secret binds the browser-checked embedding origin and the log id.
    expect(html).toContain("tendriller/keyring/account/v1\\u0000' + page.origin + '\\u0000' + page.logId");
    expect(html).toContain('event.source !== parent || !PAGE_ORIGIN.test(event.origin)');
    // Two loads use two nonces.
    const again = await req('/passkey/broker', { anonymous: true });
    expect(again.headers.get('Content-Security-Policy')).not.toBe(csp);
    expect((await req('/passkey/broker', { method: 'POST', anonymous: true })).status).toBe(405);
  });
});
