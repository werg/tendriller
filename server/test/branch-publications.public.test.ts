// Published branches as the page log sets them: each branch's release (`publishRelease`), its
// read policy (`setBranchPolicy`) and participant routes (`setRoute`). The page serves every
// branch at `P~<branch>/` and decides each read with Chronolog's one branch read rule
// (`branch-delivery.ts`).
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { createAuthorityEntry } from '@chronolog/peer-session';
import { servedVersion } from '../src/files';
import { sha256Hex } from '../src/ids';
import { create, inDO, req, type Handle } from './helpers';

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** A page whose signed-in owner opened its log, with the owner's session and a release publisher. */
async function pageWithLog() {
  const h = await create();
  const logBase = `${h.page_url}_tendril/log`;
  const host = connectLogService(logBase, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  /** Store `html` as the page's files, then release it on `branch`. */
  const publish = async (branch: string, html: string) => {
    const bytes = encoder.encode(html);
    const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const up = await req(`${logBase}/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assets: [{ hash, bytes: btoa(String.fromCharCode(...bytes)), type: 'text/html' }] }) });
    expect(up.status).toBe(200);
    await app.publishRelease({ branch, treeRoot: `cas:sha256-${hash}`, entry: 'index.html',
      files: { 'index.html': { hash, size: bytes.byteLength, type: 'text/html' } } });
  };
  /** Settle `assertions` on the log as the owner. */
  const settle = async (assertions: Parameters<typeof createAuthorityEntry>[0]['assertions']) => {
    const { entry, keys } = createAuthorityEntry({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions });
    expect((await host.submitEntries(genesis.logId, { domain: 'authority', items: [{ entry, keys }] }))[0]).toMatchObject({ ok: true });
    await app.sync();
  };
  return { h, app, publish, settle };
}

/** A signed-in guest account on the page, through a guest link it redeemed. */
async function guest(h: Handle, email: string) {
  const account = crypto.randomUUID(), secret = crypto.randomUUID();
  await env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(account, Date.now(), email).run();
  const link = await inDO(h.id, async t => {
    const created = await t.createLink('guest', `guest-${account.slice(0, 6)}`, null);
    t.db.run('INSERT INTO guest_accounts(account_id,link_id,approved,created_at) VALUES(?,?,1,?)', account, created.id, t.now());
    t.db.run('INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,?,?)', await sha256Hex(secret), account, 'guest', t.now() + 86_400_000);
    return { id: created.id, url: t.renderLink(created).url };
  });
  const headers = { Cookie: `__Host-tendril=${secret}`, Origin: new URL(link.url).origin };
  return { account, linkId: link.id, url: link.url, headers, get: (sub = '') => req(`${link.url}${sub}`, { headers, anonymous: true }) };
}

describe('published branches from the page log', () => {
  it('serves each released branch at P~<branch>/, routes participants, and enforces read policies', async () => {
    const { h, app, publish } = await pageWithLog();
    try {
      await publish('main', '<!doctype html><title>Main</title><body>Main View</body>');
      await publish('supervisor', '<!doctype html><title>Supervisor</title><body>Executive Summary</body>');
      await publish('alice', '<!doctype html><title>Alice</title><body>Alice Workspace</body>');
      const boss = await guest(h, 'boss@example.test');
      const alice = await guest(h, 'alice@example.test');
      const bob = await guest(h, 'bob@example.test');
      // `supervisor`: the boss's account and link, others told it is forbidden; `alice`: hers, hidden from others
      await app.setBranchPolicy('supervisor', { kind: 'shared', read: { mode: 'restricted', accounts: [boss.account], links: [`link:${boss.linkId}`] } });
      await app.setBranchPolicy('alice', { kind: 'personal', owner: { accountId: alice.account }, read: { mode: 'restricted', accounts: [alice.account], hidden: true } });
      // The boss's link opens on `supervisor`, Alice's account on `alice`
      await app.setRoute(`link:${boss.linkId}`, 'supervisor');
      await app.setRoute(`acct:${alice.account}`, 'alice');

      // The owner reads every branch
      for (const [branch, text] of [['', 'Main View'], ['~supervisor/', 'Executive Summary'], ['~alice/', 'Alice Workspace']] as const) {
        const res = await req(`${h.page_url}${branch}`);
        expect(res.status, branch).toBe(200);
        expect(await res.text(), branch).toContain(text);
      }
      // Routed participants open their branch at the page root
      expect(await (await boss.get()).text()).toContain('Executive Summary');
      expect(await (await alice.get()).text()).toContain('Alice Workspace');
      expect(await (await bob.get()).text()).toContain('Main View');
      // Others are refused a restricted branch, and told nothing about a hidden one
      expect((await bob.get('~supervisor/')).status).toBe(403);
      expect((await bob.get('~alice/')).status).toBe(404);
      expect((await alice.get('~supervisor/')).status).toBe(403);
      expect((await boss.get('~alice/')).status).toBe(404);
      expect((await boss.get('~supervisor/')).status).toBe(200);

      // Lifting the policy opens the branch to every participant
      await app.setBranchPolicy('supervisor', null);
      expect((await bob.get('~supervisor/')).status).toBe(200);
    } finally { await app.close(); }
  });

  it('serves the branch the log routes `default` to at the plain URL, and the host follows the route', async () => {
    const { h, app, publish } = await pageWithLog();
    try {
      await publish('main', '<!doctype html><title>Main</title><body>Main View</body>');
      await publish('beta', '<!doctype html><title>Beta</title><body>Beta View</body>');
      const root = async () => (await req(h.page_url)).text();
      const info = async () => await (await req(`${h.page_url}_tendril/info`)).json() as { branch: string; defaultBranch: string; version: number };
      const ready = async () => Number((await req(`${h.page_url}_tendril/publication-ready`, { method: 'HEAD' })).headers.get('Tendril-Publication-Version'));
      const versions = await inDO(h.id, t => ({ main: servedVersion(t, 'main'), beta: servedVersion(t, 'beta'), current: t.db.get<number>('current', 0) }));
      expect(versions.main).toBeGreaterThan(0);
      expect(versions.beta).toBeGreaterThan(0);
      // The log names no `default` route: `main` is the default branch
      expect(await root()).toContain('Main View');
      expect(await info()).toMatchObject({ branch: 'main', defaultBranch: 'main', version: versions.main });
      expect(versions.current).toBe(versions.main);

      await app.setRoute('default', 'beta');
      expect(await root()).toContain('Beta View');
      expect(await info()).toMatchObject({ branch: 'beta', defaultBranch: 'beta', version: versions.beta });
      // What the host calls the page's selected publication is the new default's release
      expect(await ready()).toBe(versions.beta);
      expect(await inDO(h.id, t => t.db.get<number>('current', 0))).toBe(versions.beta);
      // `main` is an ordinary branch now: still served at its own URL
      expect(await (await req(`${h.page_url}~main/`)).text()).toContain('Main View');

      // A new release of the default branch becomes the selected one; one of another branch does not
      await publish('beta', '<!doctype html><title>Beta</title><body>Beta View 2</body>');
      await publish('main', '<!doctype html><title>Main</title><body>Main View 2</body>');
      const after = await inDO(h.id, t => ({ beta: servedVersion(t, 'beta'), current: t.db.get<number>('current', 0) }));
      expect(after.beta).toBeGreaterThan(versions.beta);
      expect(after.current).toBe(after.beta);
      expect(await root()).toContain('Beta View 2');

      // Routing `default` back selects `main`'s latest release again
      await app.setRoute('default', 'main');
      expect(await root()).toContain('Main View 2');
      expect(await inDO(h.id, t => t.db.get<number>('current', 0))).toBe(await inDO(h.id, t => servedVersion(t, 'main')));
    } finally { await app.close(); }
  });

  it('denies a restricted hidden default branch at root, _tendril/info, _tendril/publication-ready, and remix-source', async () => {
    const { h, app, publish } = await pageWithLog();
    try {
      await publish('main', '<!doctype html><title>Restricted Main</title><body>Owner Only</body>');
      await app.setBranchPolicy('main', { kind: 'shared', read: { mode: 'restricted', accounts: [h.account!], hidden: true } });
      const denied = await guest(h, 'denied-guest@example.com');
      expect((await denied.get('')).status).toBe(404);
      expect((await denied.get('_tendril/info')).status).toBe(404);
      expect((await req(`${denied.url}_tendril/publication-ready`, { method: 'HEAD', headers: denied.headers, anonymous: true })).status).toBe(404);
      // Remix-source denies the same viewer even on a page open to readers
      await inDO(h.id, t => { t.db.set('open_readers', true); });
      const remix = await inDO(h.id, t => t.fetch(new Request('https://tendril.internal/remix-source', { headers: { 'x-account-id': denied.account } })));
      expect(remix.status).toBe(404);
      const ownerRoot = await req(h.page_url);
      expect(ownerRoot.status).toBe(200);
      expect(await ownerRoot.text()).toContain('Owner Only');
    } finally { await app.close(); }
  });

  it('serves a branch restricted to an organization group to the devices whose join attestation named it', async () => {
    const { h, app, publish, settle } = await pageWithLog();
    try {
      await publish('main', '<!doctype html><title>Main</title><body>Main View</body>');
      await publish('core', '<!doctype html><title>Core</title><body>Core Team</body>');
      // Signed-in devices join as readers; the host attests each device's verified organization groups
      await app.setOpenRole('reader');
      const now = Date.now();
      /** A signed-in guest whose device joined the log, holding `groups` verified when it joined. */
      const joined = async (email: string, groups: string[]) => {
        const g = await guest(h, email);
        await env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', ?, ?, ?, ?, ?)").bind(g.account, g.account, email, email, now).run();
        for (const group of groups) await env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
          VALUES ('google', ?, ?, ?, 'Acme', ?, ?)`).bind(g.account, g.account, group, now, now + 86_400_000).run();
        const fetchAs = (input: RequestInfo | URL, init: RequestInit = {}) => req(String(input), { ...init, headers: { ...(init.headers as Record<string, string> ?? {}), ...g.headers }, anonymous: true });
        const host = connectLogService(`${g.url}_tendril/log`, { fetch: fetchAs, signals: false });
        const device = createLogIdentity();
        const session = await LogApplicationSession.open({ genesis: app.genesis, identity: device, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
          sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
        const attested = await fetchAs(`${g.url}_tendril/log/attest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: device.publicKeyHex }) });
        expect(attested.status, await attested.clone().text()).toBe(200);
        await session.join({ accountId: g.account, attestation: await attested.json() as never });
        await session.close();
        return { ...g, device };
      };
      const mia = await joined('mia@acme.test', ['google-domain:acme.com']);
      const nora = await joined('nora@other.test', ['google-domain:other.com']);
      const ada = await joined('ada@other.test', []);
      await app.sync();
      await settle([{ relation: 'grant', subject: `acct:${ada.account}`, role: 'admin', target: 'page' }]);
      await app.confirmDevice(ada.device.id);
      await app.setBranchPolicy('core', { kind: 'shared', read: { mode: 'restricted', groups: ['google-domain:acme.com'] } });

      // A member of the group reads the branch; another group's member is refused; an administrator reads every branch
      const core = await mia.get('~core/');
      expect(core.status).toBe(200);
      expect(await core.text()).toContain('Core Team');
      expect((await nora.get('~core/')).status).toBe(403);
      expect((await ada.get('~core/')).status).toBe(200);
      expect((await req(`${h.page_url}~core/`)).status).toBe(200);

      // Removed from the log, the group member's device no longer carries its attested groups
      await app.removeDevice(mia.device.publicKeyHex);
      expect((await mia.get('~core/')).status).toBe(403);
    } finally { await app.close(); }
  });
});
