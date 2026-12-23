import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { route } from '../src/router';
import { apiJson, BASE, create, req, signInAsOwner } from './helpers';

const guidePath = '/docs/BUILD_AN_APP.md';
const descriptorPath = '/.well-known/tendriller.json';
const capabilityPath = '/.well-known/tendriller-capabilities.json';
const downloadPath = '/downloads/tendriller-first-app.tgz';
function expectDiscoveryLinks(response: Response, origin = BASE) {
  const links = response.headers.get('Link') ?? '';
  expect(links).toContain(`<${origin}/agent.md>; rel="describedby"; type="text/markdown"`);
  expect(links).toContain(`<${origin}${descriptorPath}>; rel="service-desc"; type="application/json"`);
}

function expectDescriptor(value: Record<string, any>, origin = BASE) {
  expect(value.serviceOrigin).toBe(origin);
  for (const target of [value.start_here, value.agent_instructions, value.starter, value.capabilities,
    ...Object.values(value.documentation), value.interfaces.readiness, value.interfaces.create_page.url])
    expect(new URL(String(target)).origin).toBe(origin);
  for (const field of ['token', 'api', 'page_url', 'owner_account_id', 'privateKey', 'epochKeys'])
    expect(value).not.toHaveProperty(field);
}

describe('public application onboarding', () => {
  it('publishes anonymous navigation without credentials or creating accounts and pages', async () => {
    const counts = () => env.ACCOUNTS.prepare('SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM tendrils) AS pages').first();
    const before = await counts();
    const response = await req(descriptorPath, { anonymous: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expectDiscoveryLinks(response);
    expectDescriptor(await response.json());
    const head = await req(descriptorPath, { method: 'HEAD', anonymous: true });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Type')).toContain('application/json');
    expectDiscoveryLinks(head);
    expect(await head.text()).toBe('');
    const write = await req(descriptorPath, { method: 'POST', anonymous: true, body: '{}' });
    expect(write.status).toBeGreaterThanOrEqual(400);
    await write.text();
    expect(await counts()).toEqual(before);

    const secret = `test-onboarding-secret-${crypto.randomUUID()}`;
    for (const path of [descriptorPath, capabilityPath]) {
      const result = await route(new Request(BASE + path, {
        headers: { Authorization: `Bearer ${secret}`, Cookie: `__Host-tendriller=${secret}` },
      }), { ...env, GITHUB_CLIENT_SECRET: secret, BUDGET_WEBHOOK_SECRET: secret });
      expect(result.status, path).toBe(200);
      expect(await result.text(), path).not.toContain(secret);
    }
  });

  it.each([
    { name: 'staging', origin: 'https://staging.tendriller.dev', suffix: '' },
    { name: 'branch preview', origin: 'https://preview-0123456789ab.tendriller.dev', suffix: '--p-0123456789ab' },
  ])('keeps $name onboarding links on the selected service origin', async ({ origin, suffix }) => {
    const target: Env = { ...env, PUBLIC_BASE: origin + '/', PAGE_BASE_DOMAIN: 'tendriller.dev', PAGE_HOST_SUFFIX: suffix };
    const discovery = await route(new Request(origin + descriptorPath), target);
    expect(discovery.status).toBe(200);
    expectDescriptor(await discovery.json(), origin);
    for (const path of [capabilityPath, '/agent.md', '/llms.txt', guidePath]) {
      const response = await route(new Request(origin + path), target);
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).not.toContain(BASE);
      if (suffix) expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    }
  });

  it('downloads the starter as an attachment without serving its HTML or source on the service origin', async () => {
    const response = await req(downloadPath, { anonymous: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/gzip');
    expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="tendriller-first-app.tgz"');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expectDiscoveryLinks(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(2);
    expect(Array.from(bytes.slice(0, 2))).toEqual([0x1f, 0x8b]);
    const head = await req(downloadPath, { method: 'HEAD', anonymous: true });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Disposition')).toBe(response.headers.get('Content-Disposition'));
    expect(await head.arrayBuffer()).toHaveProperty('byteLength', 0);
    for (const path of ['/docs/tutorial/index.html', '/docs/tutorial/page.mjs', '/docs/tutorial/worker.mjs', '/docs/tutorial/setup.mjs',
      '/docs/tutorial/shared/helpers/browser-profile.mjs', '/docs/tutorial/shared/ui/showcase.html', '/docs/tutorial/shared/ui/patterns.mjs', '/docs/tutorial/shared/media/inference-client.mjs',
      '/docs/tutorial/shared/media/provider-openai.mjs', '/docs/tutorial/shared/media/.env',
      '/docs/tutorial/sql/setup.mjs', '/docs/tutorial/sql/worker.mjs', '/docs/tutorial/sql/.tendriller/handle.json']) {
      const source = await req(path, { anonymous: true });
      expect(source.status, path).toBe(404);
      expect(await source.json()).toMatchObject({ error: { code: 'not_found' } });
    }
  });

});

describe('onboarding after page creation', () => {
  it('reveals the enrollment account only in authenticated agent info, with null before claim', async () => {
    const email = `onboarding-${crypto.randomUUID()}@example.com`;
    const h = await create({ owner: email, claim: false });
    expect(h).not.toHaveProperty('owner_account_id');
    expect(h).toHaveProperty('build_guide', BASE + guidePath);
    expect(await apiJson(h, 'GET', '')).toMatchObject({ owner_account_id: null, configured: false, application: h.application });
    const account = crypto.randomUUID();
    await env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(account, Date.now(), email).run();
    const { cookie } = await signInAsOwner(h, account, email);
    const info = await apiJson(h, 'GET', '');
    expect(info).toMatchObject({ owner_account_id: account, configured: false, application: h.application });

    const denied = await req(h.api, { anonymous: true });
    expect(denied.status).toBe(401);
    const deniedText = await denied.text();
    expect(deniedText).not.toContain(account);
    expect(deniedText).not.toContain('owner_account_id');
    const pageInfo = await req(h.page_url + '_tendril/info', { headers: { Cookie: cookie } });
    expect(pageInfo.status).toBe(200);
    const pageValue = await pageInfo.json();
    expect(pageValue).not.toHaveProperty('owner_account_id');
    expect(JSON.stringify(pageValue)).not.toContain(account);
    const publicPageInfo = await req(h.page_url + '_tendril/info', { anonymous: true, redirect: 'manual' });
    expect(publicPageInfo.status).toBe(302);
    expect(await publicPageInfo.text()).not.toContain(account);
    const navigation = await apiJson(h, 'GET', 'guide');
    expectDescriptor(navigation);
    expect(JSON.stringify(navigation)).not.toContain(account);
    expect(JSON.stringify(navigation)).not.toContain(h.token);
  });

});
