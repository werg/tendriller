// The paranoid notice travels in the signed-in viewer's own navigated document
// (`__TENDRIL__.paranoia`), never in a cacheable copy and never as a separate request
// (docs/design/PARANOID_MODE.md).
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { bytesToHex, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { createVersion, storeContent } from '../src/files';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;
const config = (html: string) => JSON.parse(/window\.__TENDRIL__=(.*?);<\/script>/.exec(html)![1]);
const navigation = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

/** A claimed page with a genesis (paranoid or not), one published HTML document, and the owner's preference. */
async function page(paranoid: boolean, preference: boolean): Promise<Handle> {
  const h = await create();
  const dev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: dev.identity, wrapKey: dev.wrapKey.publicKey,
    authority: { mode: 'multisig', signers: [dev.identity.publicKey], threshold: 1 }, privateLog: true, paranoid,
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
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
      // This multisig page has no optional host capabilities. Snapshot correctness
      // is independently verified in every mode, so it is never a notice trade.
      expect(config(await response.text()).paranoia).toEqual({ notice: [] });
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
