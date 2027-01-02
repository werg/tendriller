import { describe, expect, it } from 'vitest';
import { create, req } from './helpers';

// Where a passkey signs what a page asks (server/src/approval-window.ts).
describe('the approval window', () => {
  it('is a document of the platform\'s that nothing may frame, with its code from this origin', async () => {
    const response = await req('/passkey/approve', { anonymous: true }), csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src https?:\/\/[^ ;]+\/_tendril\/sdk\/ 'wasm-unsafe-eval';/u);
    // The page that asks and this window have to reach each other
    expect(response.headers.get('Cross-Origin-Opener-Policy')).toBeNull();
    // Browsers only report until the host is set to more
    const waict = response.headers.get('Integrity-Policy-WAICT-v1') ?? '', path = /^manifest="([^"]+)", max-age=0, .*mode=report,/u.exec(waict)?.[1];
    const manifest = await req(path!, { anonymous: true });
    expect([manifest.status, manifest.headers.get('Content-Type')]).toEqual([200, 'application/waict-integrity-manifest']);
    expect(JSON.parse(await manifest.text()).hashes).toHaveProperty(['/_tendril/sdk/kit-approval-window.mjs']);
    const html = await response.text(), [, script] = /<script type="module" src="([^"]+)">/u.exec(html)!;
    expect(html.match(/<script/gu)).toHaveLength(1);
    const code = await req(script!, { anonymous: true });
    expect([code.status, code.headers.get('Content-Type')]).toEqual([200, expect.stringMatching(/javascript/u)]);
    await code.body?.cancel();
    expect((await req('/passkey/approve', { method: 'POST', anonymous: true })).status).toBe(405);
  });
  it('is at no page\'s address, where a passkey would be another one', async () => {
    const page = await create(), res = await req(new URL('/passkey/approve', page.page_url).href, { anonymous: true });
    expect(await res.text()).not.toContain('kit-approval-window');
  });
});
