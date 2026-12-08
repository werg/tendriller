import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  LogApplicationSession,
  MemoryBytesStore,
  QuickJsSandbox,
  connectLogService,
  createLog,
  createLogIdentity,
  generateEpochKey,
  groupEpoch,
  type LogServiceApi,
} from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { create, createPage, inDO, req, type Handle } from './helpers';
import { sha256Hex } from '../src/ids';
import { isHomeDroppedAccount } from '../src/home-delegation';

const logBase = (h: Handle) => `${h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`}_tendril/log`;
const bytesHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

/** The owner's page session on a second page of the same account. */
async function ownerCookie(p: Handle, account: string): Promise<string> {
  const raw = `test-${crypto.randomUUID()}`;
  const now = Date.now();
  await env.ACCOUNTS!.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), account, now, now + 86_400_000).run();
  const key = new URL(p.page_url).pathname.split('/')[2];
  const redirect = await req(`/auth/page?tendril=${p.id}&key=${key}`, { headers: { Cookie: `__Host-tendriller=${raw}` }, redirect: 'manual' });
  const session = await req(redirect.headers.get('Location')!, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${raw}` } });
  const cookie = session.headers.get('Set-Cookie')?.split(';')[0];
  if (!cookie) throw new Error(`no page session cookie: ${redirect.status} ${session.status}`);
  return cookie;
}

function as(h: Handle, cookie?: string) {
  const origin = new URL(h.page_url).origin;
  const fetcher = (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) { headers.set('Cookie', cookie); headers.set('Origin', origin); }
    return req(String(input instanceof Request ? input.url : input), { ...init, headers });
  };
  const client: LogServiceApi = connectLogService(logBase(h), { fetch: fetcher });
  const json = async (path: string, init?: RequestInit) => {
    const res = await fetcher(`${logBase(h)}/${path}`, init);
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  return { client, json, fetcher };
}

/** A private page log as the page Worker makes it. */
async function privateLog(host: LogServiceApi, sequencer: string, owner: ReturnType<typeof createLogIdentity>) {
  const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
  const key = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner,
    domains: [{ domain: 'page', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
    admissionPreset: 'attestedAdmission', trustedIssuers: [sequencer], defaultSelfAdmitRole: 'writer',
    initialGroups: [groupEpoch(group, key)],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  app.session.setGroupKey(group, 1, key);
  await app.sync();
  return app;
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 60 && !ok(value); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

describe("Home's list of people, followed by the account's pages", () => {
  it('serves Home\'s list only to its owner and the owner\'s pages, and moves a following page to each new cut as its central keyring', async () => {
    const h = await create();
    const account = h.account!;
    await env.ACCOUNTS!.prepare("INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at) VALUES ('account', ?, ?, ?, ?)")
      .bind(account, h.id, account, Date.now()).run();
    const p = await createPage({ token: h.token, agent: h.agent });
    const owned = await env.ACCOUNTS!.prepare('SELECT owner_account FROM tendrils WHERE id = ?').bind(p.id).first<string>('owner_account');
    expect(owned).toBe(account);
    const homeSide = as(h), pageSide = as(p, await ownerCookie(p, account));
    const apps: LogApplicationSession[] = [];
    try {
      // Home: a log, and its list (the owner administers pages, a friend writes)
      const homeApp = await privateLog(homeSide.client, (await homeSide.json('page')).body.sequencerPublicKeyHex, createLogIdentity({ accountId: account }));
      apps.push(homeApp);
      await homeApp.publishDelegationView([{ accountId: account, role: 'admin' }, { accountId: 'acct-friend', role: 'writer' }], { viewName: 'delegation' });
      const read = (init?: RequestInit & { anonymous?: boolean }) => req(`${logBase(h)}/readExportedView`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([homeApp.logId, 'delegation']), ...init,
      });
      // Not public: an anonymous reader is refused, the owner reads it
      expect((await read({ anonymous: true })).status).toBe(403);
      expect((await read()).status).toBe(200);
      const cut = await homeSide.client.readExportedView(homeApp.logId, 'delegation');
      expect(cut.entries.length).toBe(2);

      // The page: its owner is told Home's log, and reaches it through its own host
      const pageInfo = (await pageSide.json('page')).body;
      expect(pageInfo.homeLogId).toBe(homeApp.logId);
      const pageApp = await privateLog(pageSide.client, pageInfo.sequencerPublicKeyHex, createLogIdentity({ accountId: account }));
      apps.push(pageApp);
      const offer = (await pageSide.json('page')).body.centralAccess as { keyring: string; wrapKey: string };
      await pageApp.admitMember({ principalHex: offer.keyring, role: 'key-courier', accountId: 'keyring:central', wrapKeyHex: offer.wrapKey });
      const homeSource = connectLogService(`${logBase(p)}/home`, { fetch: pageSide.fetcher });
      const anonymousHome = await req(`${logBase(p)}/home/readExportedView`, { method: 'POST', anonymous: true, body: JSON.stringify([homeApp.logId, 'delegation']) });
      expect(anonymousHome.status).toBe(401);
      await pageApp.importView({ alias: 'home', sourceHost: homeSource, sourceLogId: homeApp.logId, viewName: 'delegation' });
      await pageApp.setDelegation('home', 'admin');
      const regs = () => inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return logServiceHost(t).service.authorityRegisters(pageApp.logId);
      });
      expect((await regs()).imports.get('home')?.height).toBe(cut.height);
      // The friend may sign in on the page through Home's list
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).toContain('acct-friend');

      // Home drops the friend: the host moves the page (no device of it online) and stops serving the friend there
      await pageApp.close();
      const next = await homeApp.publishDelegationView([{ accountId: account, role: 'admin' }], { viewName: 'delegation' });
      const moved = await eventually(regs, r => (r.imports.get('home')?.height ?? 0) >= next.height);
      expect(moved.imports.get('home')?.height).toBe(next.height);
      expect([...(moved.imports.get('home')?.grants?.keys() ?? [])]).toEqual([`account:${account}`]);
      expect(await inDO(p.id, t => isHomeDroppedAccount(t, 'acct-friend'))).toBe(true);
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).not.toContain('acct-friend');
      expect((await pageSide.json('page')).body.homeDropped).toEqual(['acct-friend']);
    } finally {
      for (const a of apps) await a.close().catch(() => {});
    }
  });
});
