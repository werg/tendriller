// Published branches as the page log sets them: each branch's release (`publishRelease`), its
// read policy (`setBranchPolicy`) and participant routes (`setRoute`). The page serves every
// branch at `P~<branch>/` and decides each read with Chronolog's one branch read rule
// (`branch-delivery.ts`).
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, QuickJsSandbox, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { sha256Hex } from '../src/ids';
import { create, inDO, req, type Handle } from './helpers';

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** A page whose signed-in owner opened its log, with the owner's session and a release publisher. */
async function pageWithLog() {
  const h = await create();
  const logBase = `${h.page_url}_tendril/log`;
  const host = connectLogService(logBase, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity({ accountId: h.account! });
  const genesis = await createLog(host, { creator: owner });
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
  return { h, app, publish };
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
      await app.setRoute(`account:${alice.account}`, 'alice');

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
});
