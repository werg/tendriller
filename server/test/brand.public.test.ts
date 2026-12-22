import { afterEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Env } from '../src/env';
import { route } from '../src/router';
import { branded, configureBrand, pageBrand } from '../src/brand';
import { runtimeTags, type InjectConfig } from '../src/inject';
import { pageIcons } from '../src/pwa';
import { BASE } from './helpers';

const acme = {
  ...env, BRAND_NAME: 'Acme Pages', BRAND_PAGE_WORD: 'dub', BRAND_ASSET_BASE: 'https://cdn.acme.example/brand',
  BRAND_SUPPORT_URL: 'mailto:help@acme.example', BRAND_TERMS_URL: 'https://acme.example/terms',
  GITHUB_CLIENT_ID: 'h', GITHUB_CLIENT_SECRET: 'h',
} as Env;
const get = (path: string, using: Env) => route(new Request(`${BASE}${path}`, { headers: { Accept: 'text/html' } }), using);

afterEach(() => { configureBrand(env as Env); });

describe('branding', () => {
  it('is Tendriller when nothing is configured', async () => {
    const html = await (await get('/auth', { ...env, GITHUB_CLIENT_ID: 'h', GITHUB_CLIENT_SECRET: 'h' } as Env)).text();
    expect(html).toContain('<title>Sign in · Tendriller</title>');
    expect(html).toContain('Sign in to Tendriller');
    expect(html).toContain('/_tendril/brand/icon-64.png');
    expect(html).not.toContain('>Support</a>');
    expect(pageIcons('/', null)[0]!.src).toBe('/_tendril/brand/icon-192.png');
  });

  it('names, pictures and links follow the configuration on service pages and in the manifest', async () => {
    const res = await get('/auth', acme);
    const html = await res.text();
    expect(html).toContain('<title>Sign in · Acme Pages</title>');
    expect(html).toContain('https://cdn.acme.example/brand/icon-64.png');
    expect(html).toContain('href="mailto:help@acme.example">Support</a>');
    expect(html).not.toContain('Tendriller ');
    expect(res.headers.get('Content-Security-Policy')).toContain("img-src 'self' https://cdn.acme.example;");
    expect(pageIcons('/', null)[0]!.src).toBe('https://cdn.acme.example/brand/icon-192.png');
    for (const path of ['/', '/auth/logout', '/agents', '/self-host']) {
      const visible = (await (await get(path, acme)).text()).replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
      expect(visible, path).not.toMatch(/\bTendriller\b(?!-)/);
    }
    const terms = await get('/terms', acme);
    expect([terms.status, terms.headers.get('Location')]).toEqual([302, 'https://acme.example/terms']);
  });

  it('has its own word for a page, and tells each page both names', async () => {
    expect(pageBrand()).toBeNull();
    configureBrand(acme);
    expect(branded('Open my Tendrils on Tendriller. Fork this Tendril with `tendril page fork`.')).toBe('Open my Dubs on Acme Pages. Fork this Dub with `tendril page fork`.');
    const config = { id: 'a', base: '/', version: 0, features: {}, application: {}, publication: null, documentPath: null } as unknown as InjectConfig;
    expect(runtimeTags(config)).toContain('"brand":{"name":"Acme Pages","page":"Dub"}');
    configureBrand({ ...acme, BRAND_PAGE_WORD: '<b>' } as Env);
    expect(pageBrand()).toEqual({ name: 'Acme Pages', page: 'Tendril' });
    configureBrand(env as Env);
    expect(runtimeTags(config)).not.toContain('"brand"');
  });

  it('ignores a name or address that is not safe to show', async () => {
    const html = await (await get('/auth', { ...acme, BRAND_NAME: '<script>', BRAND_ASSET_BASE: 'javascript:alert(1)', BRAND_SUPPORT_URL: 'http://x' } as Env)).text();
    expect(html).toContain('<title>Sign in · Tendriller</title>');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('>Support</a>');
  });
});
