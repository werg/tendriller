// The paranoid notice travels in the signed-in viewer's own navigated document
// (`__TENDRIL__.paranoia`), never in a cacheable copy and never as a separate request
// (docs/design/PARANOID_MODE.md).
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, QuickJsSandbox, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { createVersion, storeContent } from '../src/files';
import { create, inDO, req, type Handle } from './helpers';
import { creatorOptions } from '../../contract/log-creator.mjs';

const config = (html: string) => JSON.parse(/window\.__TENDRIL__=(.*?);<\/script>/.exec(html)![1]);
const navigation = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

/** A claimed page with a page log (paranoid or not), one published HTML document, and the owner's preference. */
async function page(paranoid: boolean, preference: boolean): Promise<Handle> {
  const h = await create();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { ...creatorOptions(owner, h.account!) });
  if (paranoid) {
    const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
    try { await app.setAdmissionMode('approval'); } finally { await app.close(); }
  }
  await inDO(h.id, async t => {
    const html = '<!doctype html><html><head><meta charset="utf-8"></head><body>hi</body></html>';
    const stored = await storeContent(t, new TextEncoder().encode(html).buffer as ArrayBuffer, 'text/html; charset=utf-8');
    await createVersion(t, new Map([['index.html', { path: 'index.html', type: 'text/html; charset=utf-8', ...stored }]]), null, null,
      { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
  });
  if (preference) await env.ACCOUNTS.prepare('UPDATE accounts SET default_paranoid = 1 WHERE id = ?').bind(h.account).run();
  return h;
}

describe('the paranoid notice in the page document', () => {
  it('is in the preferring viewer\'s own navigated document only, served no-store and never memoized', async () => {
    const h = await page(false, true);
    for (let i = 0; i < 2; i++) {
      const response = await req(h.page_url, { headers: navigation });
      expect(response.status).toBe(200);
      // A page log that is not paranoid admits its owner's signed-in devices automatically.
      expect(config(await response.text()).paranoia).toEqual({ notice: ['auto-admits-devices'] });
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(response.headers.get('ETag')).toBeNull();
      expect(response.headers.get('Vary')).toMatch(/Cookie/u);
    }
    // A non-navigation fetch (the service worker saving the offline copy) gets the shareable document.
    const saved = await req(h.page_url);
    expect(config(await saved.text())).not.toHaveProperty('paranoia');
    expect(saved.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(saved.headers.get('ETag')).toBeTruthy();
    // No separate request answers it any more.
    expect((await req(`${h.page_url}_tendril/viewer`)).status).not.toBe(200);
  });

  it('is absent for a viewer without the preference and on a paranoid page', async () => {
    for (const h of [await page(false, false), await page(true, true)]) {
      const response = await req(h.page_url, { headers: navigation });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(config(html)).not.toHaveProperty('paranoia');
      expect(html).not.toContain('"paranoia"');
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    }
  });
});
