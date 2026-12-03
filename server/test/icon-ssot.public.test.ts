import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { BASE, apiJson, create, inDO, req, stub } from './helpers';
import { pageIconUrl, buildManifestIcons, resolvedSvgResponse } from '../src/page-icon';
import { iconRasterKey, currentIconRaster } from '../src/icon-raster';
import { createVersion, storeContent, type VersionFile } from '../src/files';

const SVG_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#0ea5e9"/></svg>';

describe('Page Icons SSOT & cookieless capability URLs (#154)', () => {
  it('keeps published artwork coherent through replacement, theme changes and removal', async () => {
    // Exercise publication storage and anonymous image serving independently of device admission.
    const id = 'iconstateaaa';
    await env.ACCOUNTS.prepare('INSERT INTO tendrils (id, created_at) VALUES (?, ?)').bind(id, Date.now()).run();
    const result = await inDO(id, async t => {
      t.db.set('id', id);
      t.db.set('name', 'Captain’s Log');
      t.db.set('icon', '🧭');
      t.db.run("INSERT INTO links (id, key, key_hash, role, label, created_at, expires_at) VALUES ('l_main', 'fixture', 'fixture', 'owner', 'main', ?, NULL)", t.now());
      const fallbackUrl = await pageIconUrl(t);
      const fallbackKey = iconRasterKey(t);
      async function publish(svg: string | null) {
        const html = `<html><head>${svg ? '<link rel="icon" href="icon.svg">' : ''}</head><body>Log</body></html>`;
        const map = new Map<string, VersionFile>();
        for (const [path, text, type] of [['index.html', html, 'text/html'], ...(svg ? [['icon.svg', svg, 'image/svg+xml']] : [])]) {
          const stored = await storeContent(t, new TextEncoder().encode(text!).slice().buffer, type!);
          map.set(path!, { path: path!, hash: stored.hash, size: stored.size, type: type! });
        }
        await createVersion(t, map, 'icon test', 'test', { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
      }
      await publish(SVG_ICON);
      const publishedUrl = await pageIconUrl(t);
      expect(publishedUrl).not.toBe(fallbackUrl);
      expect(iconRasterKey(t)).not.toBe(fallbackKey);
      expect(await (await resolvedSvgResponse(t, false, false)).text()).toBe(SVG_ICON);
      const masked = await (await resolvedSvgResponse(t, true, false)).text();
      expect(masked).toContain(btoa(SVG_ICON));
      expect(masked).not.toContain('🧭');
      expect((await buildManifestIcons(t)).some(icon => icon.src === publishedUrl)).toBe(true);
      t.db.set('theme_color', '#123456');
      expect(await pageIconUrl(t)).not.toBe(publishedUrl);
      const replaced = SVG_ICON.replace('#0ea5e9', '#ff4500');
      await publish(replaced);
      const replacementUrl = await pageIconUrl(t);
      expect(replacementUrl).not.toBe(publishedUrl);
      await publish(null);
      const restoredUrl = await pageIconUrl(t);
      expect(await (await resolvedSvgResponse(t, false, false)).text()).toContain('🧭');
      return { fallbackUrl, publishedUrl, replacementUrl, restoredUrl };
    });
    for (const url of [result.fallbackUrl, result.publishedUrl, result.replacementUrl]) {
      const stale = await req(new URL(url, BASE).href, { anonymous: true });
      expect(stale.status).toBe(404);
      await stale.body?.cancel();
    }
    const restored = await req(new URL(result.restoredUrl, BASE).href, { anonymous: true });
    expect(restored.status).toBe(200);
    expect(await restored.text()).toContain('🧭');
  });

  it('extracts authored <link rel="icon"> into manifest & dashboard summary and serves every manifest icon URL anonymously (CookiePolicy.OMIT)', async () => {
    const h = await create({ name: 'Sky Notes' });
    await apiJson(h, 'PATCH', '', { icon: '🧭' });
    const fallbackKey = await inDO(h.id, t => {
      const key = iconRasterKey(t)!;
      t.db.set('icon_raster', { key, any: '', maskable: '' });
      return key;
    });
    const html = '<!doctype html><html><head><title>Sky</title><meta name="theme-color" content="#0ea5e9"><link rel="icon" type="image/svg+xml" href="icon.svg"></head><body>Hi</body></html>';
    await inDO(h.id, async (t) => {
      const htmlBuf = new TextEncoder().encode(html).slice().buffer;
      const svgBuf = new TextEncoder().encode(SVG_ICON).slice().buffer;
      const h1 = await storeContent(t, htmlBuf, 'text/html; charset=utf-8');
      const h2 = await storeContent(t, svgBuf, 'image/svg+xml');
      const map = new Map<string, VersionFile>([
        ['index.html', { path: 'index.html', hash: h1.hash, type: 'text/html; charset=utf-8', size: h1.size }],
        ['icon.svg', { path: 'icon.svg', hash: h2.hash, type: 'image/svg+xml', size: h2.size }],
      ]);
      await createVersion(t, map, 'initial', 'test', {
        entry: 'index.html',
        beforeCommit: async () => {},
        commit: () => {},
      });
    });

    // Publication replaces the bootstrap icon everywhere and invalidates its raster cache.
    const authoredKey = await inDO(h.id, t => {
      expect(currentIconRaster(t)).toBeNull();
      t.db.del('icon_raster');
      return iconRasterKey(t);
    });
    expect(authoredKey).not.toBe(fallbackKey);
    for (const route of ['icon.svg', 'icon-maskable.svg']) {
      const response = await req(h.page_url + '_tendril/' + route);
      expect(response.status).toBe(200);
      const svg = await response.text();
      expect(svg).not.toContain('🧭');
      if (route === 'icon.svg') expect(svg).toBe(SVG_ICON);
      else expect(svg).toContain(btoa(SVG_ICON));
    }
    const managed = await (await req(h.page_url + '_tendril/manage')).text();
    expect(managed).not.toContain('🧭');
    expect(managed).toContain('/authored');

    // 1. Fetch manifest.webmanifest as authenticated owner
    const manifestRes = await req(h.page_url + '_tendril/manifest.webmanifest');
    expect(manifestRes.status).toBe(200);
    const manifest = await manifestRes.json() as {
      theme_color: string;
      launch_handler?: { client_mode: string[] };
      icons: Array<{ src: string; sizes: string; type?: string; purpose: string }>;
    };
    expect(manifest.theme_color).toBe('#0ea5e9');
    expect(manifest.launch_handler?.client_mode).toContain('focus-existing');
    expect(manifest.icons.length).toBeGreaterThan(0);

    // 2. Every manifest icon URL must succeed with 200 OK with ZERO cookies (Firefox Android CookiePolicy.OMIT)
    const origin = new URL(h.page_url).origin;
    let sawAuthored = false;
    for (const ic of manifest.icons) {
      const targetUrl = new URL(ic.src, origin).href;
      const anonRes = await req(targetUrl, { method: 'GET', anonymous: true, redirect: 'manual' });
      expect(anonRes.status).toBe(200);
      if (ic.src.includes('/_tendril/icon-blob/') && ic.src.endsWith('/authored')) {
        sawAuthored = true;
        expect(anonRes.headers.get('Content-Type')).toContain('image/svg+xml');
        expect(anonRes.headers.get('Cache-Control')).toContain('immutable');
        expect(anonRes.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
        expect(await anonRes.text()).toContain('#0ea5e9');
      } else {
        await anonRes.body?.cancel();
      }
    }
    expect(sawAuthored).toBe(true);

    // 3. Forged signature on /_tendril/icon-blob must fail closed with 404
    const authoredEntry = manifest.icons.find(ic => ic.src.includes('/_tendril/icon-blob/'))!;
    const forgedUrl = new URL(authoredEntry.src.replace(/\/[a-f0-9]{32}\//, `/${'0'.repeat(32)}/`), origin).href;
    const forgedRes = await req(forgedUrl, { method: 'GET', anonymous: true, redirect: 'manual' });
    expect(forgedRes.status).toBe(404);
    await forgedRes.body?.cancel();

    // 4. Dashboard summary exposes cookieless icon_url reachable on the service origin without page cookies
    const summaryRes = await stub(h.id).fetch(new Request('https://tendril.internal/account/summary', {
      headers: { 'x-account-id': h.account! },
    }));
    expect(summaryRes.status).toBe(200);
    const summary = await summaryRes.json() as { icon_url: string; icon?: string; theme_color: string | null };
    expect(summary).not.toHaveProperty('icon');
    expect(summary.icon_url).toMatch(/^\/_tendril\/icon-blob\//);
    expect(summary.theme_color).toBe('#0ea5e9');
    const dashIconRes = await req(new URL(summary.icon_url!, BASE).href, { method: 'GET', anonymous: true, redirect: 'manual' });
    expect(dashIconRes.status).toBe(200);
    expect(await dashIconRes.text()).toContain('#0ea5e9');

    // Removing the authored icon restores the configured fallback.
    const htmlOnly = new Map<string, VersionFile>();
    await inDO(h.id, async t => {
      const text = '<html><head><title>No authored icon</title></head><body>Hi</body></html>';
      const stored = await storeContent(t, new TextEncoder().encode(text).slice().buffer, 'text/html');
      htmlOnly.set('index.html', { path: 'index.html', ...stored, type: 'text/html' });
      await createVersion(t, htmlOnly, 'remove favicon', 'test', { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
    });
    const fallbackResponse = await stub(h.id).fetch(new Request('https://tendril.internal/account/summary', { headers: { 'x-account-id': h.account! } }));
    const fallback = await fallbackResponse.json() as { icon_url: string };
    expect(fallback.icon_url).not.toBe(summary.icon_url);
    const fallbackIcon = await req(new URL(fallback.icon_url, BASE).href, { anonymous: true });
    expect(await fallbackIcon.text()).toContain('🧭');
  });
});
