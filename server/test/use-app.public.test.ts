import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { createAuthorityEntry } from '@chronolog/peer-session';
import { create, inDO, req } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { storedFileObject } from '../src/shared-files';
import { allocateFork, type AllocatedOwnerPage } from '../src/owner-pages';
import { route } from '../src/router';
import { publicBase } from '../src/urls';

const context = { waitUntil() {}, passThroughOnException() {} } as never;

async function app(open = true) {
  const h = await create();
  const html = new TextEncoder().encode('<!doctype html><h1>App</h1>');
  const configuration = new TextEncoder().encode(JSON.stringify({
    applicationId: h.application.id, page_url: h.page_url, feature: 'kept', privateLog: false, config: 'its own', params: { colour: 'red', upstream: { url: 'https://template.example/' } },
  }));
  await inDO(h.id, async t => {
    await storeContent(t, html.slice().buffer, 'text/html');
    await storeContent(t, configuration.slice().buffer, 'application/json');
    await createVersion(t, new Map([
      ['index.html', { path: 'index.html', hash: await sha256Hex(html), type: 'text/html', size: html.byteLength }],
      ['configuration.json', { path: 'configuration.json', hash: await sha256Hex(configuration), type: 'application/json', size: configuration.byteLength }],
    ]), null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
  });
  const host = connectLogService(`${h.page_url.replace(/\/*$/u, '')}/_tendril/log`, { fetch: (input, init) => req(input, init) }), owner = createLogIdentity();
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account!, domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['source'] }] });
  if (open) {
    const { entry, keys } = createAuthorityEntry({ logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] });
    await host.submitEntries(logId, { domain: 'authority', items: [{ entry, keys }] });
  }
  return { ...h, logId };
}
const person = async (id: string) => {
  await env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES (?, ?, ?)').bind(id, `${id}@example.com`, Date.now()).run();
  return id;
};
const configurationOf = async (page: AllocatedOwnerPage) => {
  const file = await inDO(page.id, t => t.db.one<{ hash: string }>("SELECT hash FROM version_files WHERE version = 1 AND path = 'configuration.json'"));
  return JSON.parse(await (await storedFileObject(env, page.id, file!.hash))!.text()) as { params: { upstream?: unknown; colour?: string }; upstreamStart?: { from: string; log: string; title: string } };
};

describe('"Use this app" (/fork?mode=use)', () => {
  it('makes a private page that says which app its source builds on, with the link\'s config', async () => {
    const h = await app(), from = await inDO(h.id, t => t.barePageUrl());
    const accountId = await person('acct_use_app_1');
    const page = await allocateFork(env, h.id, { accountId, name: 'Mine', use: { config: 'space=42&x="1"' } });
    const made = await configurationOf(page);
    expect(made).toMatchObject({ applicationId: page.application.id, page_url: page.page_url, feature: 'kept', privateLog: true, config: 'space=42&x="1"',
      params: { colour: 'red' }, upstreamStart: { from, log: h.logId, title: 'Mine' } });
    // The app's own release template is not followed as well
    expect(made.params.upstream).toBeUndefined();
    expect(await inDO(page.id, t => t.db.get<boolean>('open_readers', false))).toBe(false);

    // Without a config, the app's own is not taken; an ordinary copy of either page is what it was
    const plain = await configurationOf(await allocateFork(env, h.id, { accountId, use: {} }));
    expect('config' in plain).toBe(false);
    const copy = await configurationOf(await allocateFork(env, h.id, { accountId }));
    expect(copy.upstreamStart).toBeUndefined();
    expect(copy.params.upstream).toMatchObject({ logId: h.logId });
    await inDO(page.id, t => { t.db.set('open_readers', true); });
    expect((await configurationOf(await allocateFork(env, page.id, { accountId }))).upstreamStart).toBeUndefined();
  });

  it('refuses a private page, even to its owner', async () => {
    const h = await app(false), owner = await inDO(h.id, t => t.db.get<string>('owner_account', ''));
    await expect(allocateFork(env, h.id, { accountId: owner, use: {} })).rejects.toMatchObject({ status: 409, code: 'app_not_public' });
    await expect(allocateFork(env, h.id, { accountId: await person('acct_use_app_2'), use: {} })).rejects.toMatchObject({ status: 403 });
  });

  it('has an address on the app\'s own page, and keeps the config through sign-in', async () => {
    const h = await app();
    const link = await req(`${await inDO(h.id, t => t.barePageUrl())}_tendril/use?config=space%3D42`, { anonymous: true, redirect: 'manual' });
    expect(link.status).toBe(302);
    const target = new URL(link.headers.get('Location')!);
    expect(target.origin).toBe(new URL(publicBase(env)).origin);
    expect(target.pathname + target.search).toBe(`/fork?from=${h.id}&mode=use&config=space%3D42`);
    const signIn = await route(new Request(target), env, context);
    expect(signIn.status).toBe(302);
    expect(signIn.headers.get('Location')).toContain(`/auth?next=${encodeURIComponent(target.pathname + target.search)}`);
  });
});
