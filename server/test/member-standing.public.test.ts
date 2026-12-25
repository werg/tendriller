// Whom the page's service serves by whom the page lets in: members by an organization, by name, new
// devices on their own, and people a page knows through its owner's Home.
import { afterEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity, generateEpochKey, groupEpoch, signHostRequest, type LogServiceApi,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { pageRoleOf } from '@chronolog/peer-session';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { createPage, inDO, req } from './helpers';
import { BOTH, NEITHER, can, closePages, member, page, webhook } from './helpers/member-page';
import { sha256Hex } from '../src/ids';
import { logServiceHost } from '../src/log-service';
import { homeRoster } from '../../session/log-home.mjs';
import { homeKeyringIdentity } from '../../session/log-home-keyring.mjs';
import { homeDelegationGrants, publishHomeDelegation } from '../../session/log-home-delegation.mjs';
import { syncCentralAccess } from '../../session/log-central-access.mjs';

afterEach(async () => { vi.restoreAllMocks(); await closePages(); });

type Page = Awaited<ReturnType<typeof page>>;
type Person = Awaited<ReturnType<typeof member>>;
const ACME = ['github-org:acme'];
const change = (action: string) => (who: { ghUserId: number }) => webhook('organization', { action, organization: { id: 1, login: 'Acme' }, membership: { user: { id: who.ghUserId } } });
const left = change('member_removed'), cameBack = change('member_added');
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
/** Central access on, as the page sets it up; then every device of the page closes. */
async function leaveAlone(p: Page) {
  const base = `${p.h.page_url.replace(/\/?$/u, '/')}_tendril/log`;
  await syncCentralAccess(p.app, (await (await req(`${base}/page`)).json() as { centralAccess: Parameters<typeof syncCentralAccess>[1] }).centralAccess);
  await p.app.sync();
  await p.app.close();
}

it('a member\'s device starts again from what the page\'s service keeps for it', { timeout: 120_000 }, async () => {
  const p = await page(undefined, 'writer', { intervalMs: 200, quietMs: 3000 });
  const a = await p.join(await member(72001, ACME));
  await p.app.write('notes', 'add', 'one'); await p.app.sync();
  await vi.waitFor(async () => { await p.app.sync(); expect((await p.app.publishCheckpoint('page')).length).toBeGreaterThan(0); }, { timeout: 60_000, interval: 500 });
  await expect(p.service.getLatestCheckpoint(p.genesis.logId, 'page')).rejects.toThrow(/LOG_READ_UNAUTHORIZED/u);
  const body = { group: p.group, epoch: null, recipientHex: a.identity.id };
  await expect(p.service.fetchLockbox(p.genesis.logId, signHostRequest({ logId: p.genesis.logId, to: p.service.address, signer: createLogIdentity(), issuedAtMs: Date.now(), action: 'fetch_lockbox', body }))).rejects.toThrow(/LOCKBOX_FETCH_UNAUTHORIZED/u);
  // The device itself gets both as before: its keys by a signed request, the checkpoint with its boot
  const reader = signHostRequest({ logId: p.genesis.logId, to: p.service.address, signer: a.identity, issuedAtMs: Date.now(), action: 'fetch_lockbox', body });
  expect((await p.service.fetchLockbox(p.genesis.logId, reader))?.recipientHex).toBe(a.identity.id);
  const again = await p.device(a.identity);
  await again.sync();
  await vi.waitFor(async () => { await again.sync(); expect(await again.query('notes', null)).toContain('one'); });
});

it('devices of a member join, and join again once a membership is confirmed again', { timeout: 120_000 }, async () => {
  const p = await page();
  const ann = await member(72011, ACME);
  await p.join(ann);
  // Two ways to hand in a join: the one devices use, and as any other entry on the page's authority
  const asFact = (answers: unknown[]): LogServiceApi => new Proxy(p.service, { get: (target, name) => {
    if (name !== 'selfAdmit') return Reflect.get(target, name);
    return async (logId: string, params: Parameters<LogServiceApi['selfAdmit']>[1]) => {
      const [out] = await target.submitEntries(logId, { domain: 'authority', items: [{ entry: params.entry, keys: params.keys }] });
      answers.push(out);
      return out?.ok ? { ok: true as const, entry: out.entry, lockboxes: [] } : { ok: false as const, reason: out?.code ?? 'refused' };
    };
  } });
  const plain = await p.attest(ann), fact = await p.attest(ann), early = await p.attest(ann);
  const joins = async (at: typeof plain, through?: LogServiceApi) => {
    const app = await p.device(at.identity, through);
    await app.sync().catch(() => {});
    await app.join(at.attestation).catch(() => {});
    return p.role(at.identity.publicKeyHex);
  };
  expect(await joins(early, asFact([]))).toBe('writer');

  await left(ann);
  const answers: unknown[] = [];
  expect([await joins(plain), await joins(fact, asFact(answers))]).toEqual([null, null]);
  expect(answers).toMatchObject([{ ok: false, code: 'PRINCIPAL_SUSPENDED' }]);
  await expect(p.attest(ann)).rejects.toThrow();

  await cameBack(ann);
  expect([await joins(plain), await joins(fact, asFact([]))]).toEqual(['writer', 'writer']);
});

it('what Home changes on a page counts there like what the page\'s own devices change', { timeout: 120_000 }, async () => {
  const p = await page();
  const ann = await member(72031, ACME), ben = await member(72032, ACME);
  const a = await p.join(ann), b = await p.join(ben);
  await p.app.grant({ subject: `acct:${ben.accountId}`, role: 'writer', target: 'page' });
  // Home reaches the page through the page's own object
  const throughHome = connectLogService('https://tendril.internal/account/log', { signals: false, fetch: (input, init) => inDO(p.h.id, async t => {
    const headers = new Headers(init?.headers);
    headers.set('x-account-id', p.h.account!);
    const res = await t.fetch(new Request(String(input), { ...init, headers }));
    return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
  }) });
  const home = await p.session(p.owner, throughHome);
  await home.sync();
  await home.grant({ subject: `acct:${ann.accountId}`, role: 'writer', target: 'page' });
  await home.revokeGrant({ subject: `acct:${ben.accountId}`, role: 'writer', target: 'page' });
  await left(ann); await left(ben);
  expect([await can(a.app, p.app), await can(b.app, p.app)]).toEqual([BOTH, NEITHER]);
});

it('Home\'s list names whom Home itself lets in, and a page that follows it takes a change over with no device of its own', { timeout: 120_000 }, async () => {
  const home = await page();
  const account = home.h.account!;
  await env.ACCOUNTS.prepare("INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at) VALUES ('account', ?, ?, ?, ?)").bind(account, home.h.id, account, Date.now()).run();
  const ann = await member(72041, ACME), ben = await member(72042, ACME);
  const annHome = await home.join(ann), benHome = await home.join(ben);
  await home.app.grant({ subject: `acct:${ben.accountId}`, role: 'writer', target: 'page' });
  // Mark Home as followed and let its signers sign the authority state so members can show seats
  await publishHomeDelegation(home.app, [{ accountId: account, role: 'admin' }, { accountId: ann.accountId, role: 'writer' }, { accountId: ben.accountId, role: 'writer' }]);
  await vi.waitFor(async () => {
    await home.app.sync();
    await annHome.app.sync();
    await benHome.app.sync();
    expect(await annHome.app.session.seatFor('home', ['writer'])).not.toBeNull();
    expect(await benHome.app.session.seatFor('home', ['writer'])).not.toBeNull();
  }, { timeout: 30_000, interval: 200 });

  // A page of the same account that follows Home, and gives no role of its own
  const h = await createPage({ token: home.h.token, agent: home.h.agent }), base = `${h.page_url.replace(/\/?$/u, '/')}_tendril/log`, now = Date.now(), raw = crypto.randomUUID();
  await env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), account, now, now + 86_400_000).run();
  const signIn = await req(`/auth/page?tendril=${h.id}&key=${new URL(h.page_url).pathname.split('/')[2]}`, { headers: { Cookie: `__Host-tendriller=${raw}` }, redirect: 'manual' });
  const Cookie = (await req(signIn.headers.get('Location')!, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${raw}` } })).headers.get('Set-Cookie')!.split(';')[0]!;
  const asOwner = (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', Cookie); headers.set('Origin', new URL(h.page_url).origin);
    return req(String(input), { ...init, headers });
  };
  const host = connectLogService(base, { fetch: asOwner });
  const info = await (await asOwner(`${base}/page`)).json() as { issuerPublicKeyHex: string };
  const owner = createLogIdentity(), group = hex(crypto.getRandomValues(new Uint8Array(32))), key = generateEpochKey();
  const genesis = await createLog(host, { creator: owner, creatorAccountId: account, trustedIssuers: [info.issuerPublicKeyHex], grants: [], domains: [{ domain: 'page', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes'] }], initialGroups: [groupEpoch(group, key)] });
  const open = (identity: ReturnType<typeof createLogIdentity>) => LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  const app = await open(owner);
  app.session.setGroupKey(group, key);
  await app.sync();
  await syncCentralAccess(app, (await (await asOwner(`${base}/page`)).json() as { centralAccess: Parameters<typeof syncCentralAccess>[1] }).centralAccess);
  await app.setSource('home', { logId: home.app.logId });
  await app.grant({ subject: 'from:home/admin', role: 'admin', target: 'page' });
  await app.grant({ subject: 'from:home/writer', role: 'writer', target: 'page' });
  await app.grant({ subject: 'from:home/reader', role: 'reader', target: 'page' });
  const joined = async (memberHome: typeof annHome) => {
    const own = await open(memberHome.identity);
    await own.join({ seatOf: memberHome.app.session, source: 'home', audiences: ['writer'] });
    await own.close();
    return memberHome.identity.publicKeyHex;
  };
  const devices = [await joined(annHome), await joined(benHome)];
  const roles = () => inDO(h.id, async t => {
    const service = logServiceHost(t).service, regs = await service.authorityRegisters(genesis.logId);
    return devices.map(key => pageRoleOf(genesis, regs, key));
  });
  expect(await roles()).toEqual(['writer', 'writer']);

  await left(ann);
  // Ann's org membership ended: Home removes Ann, and the page hears the newer authority root
  await home.app.sync();
  const grants = homeDelegationGrants(homeRoster(home.app));
  expect(grants.map(g => [g.accountId, g.role]).sort()).toEqual([[account, 'admin'], [ben.accountId, 'writer']].sort());
  await home.app.removePerson(ann.accountId);
  await publishHomeDelegation(home.app, grants);
  const stopHearing = app.hearFrom(home.app);
  try {
    await vi.waitFor(async () => {
      await home.app.sync();
      await app.sync();
      expect(await roles()).toEqual([null, 'writer']);
    }, { timeout: 20_000, interval: 200 });
  } finally {
    stopHearing();
    await app.close();
  }
});

it('a new device alone signs in, gets the page\'s keys with its join and reads', { timeout: 120_000 }, async () => {
  const p = await page(undefined, 'writer', { intervalMs: 5_000, quietMs: 180_000 });
  const ann = await member(72051, ACME), ben = await member(72052, ACME);
  await p.join(ben);
  const late = await p.attest(ben);
  await p.app.write('notes', 'add', 'written before'); await p.app.sync();
  await leaveAlone(p); await closePages();
  await left(ben);

  const at = await p.attest(ann), device = await p.device(at.identity);
  await device.join(at.attestation);
  expect(device.session.getGroupKey(p.group)).not.toBeNull();
  await device.sync();
  expect(await device.query('notes', null)).toEqual(['written before']);
  const other = await p.device(late.identity);
  await other.join(late.attestation).catch(() => {});
  await other.sync().catch(() => {});
  expect(other.session.getGroupKey(p.group)).toBeNull();
});

it('a new device alone signs in to Home and opens a private page with what Home keeps for it', { timeout: 120_000 }, async () => {
  const windows = { intervalMs: 5_000, quietMs: 180_000 };
  const home = await page({}, 'writer', windows), p = await page({}, null, windows);
  const secret = crypto.getRandomValues(new Uint8Array(32)), keyring = await homeKeyringIdentity(Uint8Array.from(secret), p.genesis.logId);
  await p.app.admitMember({ principalHex: keyring.publicKeyHex, role: 'owner', keyringScope: 'home', wrapKeyHex: hex(keyring.wrapPublicKey) });
  await p.app.write('notes', 'add', 'on the page'); await p.app.sync();
  await home.app.write('notes', 'add', hex(secret)); await home.app.sync();
  await leaveAlone(home); await closePages();

  // The owner's new laptop: signed in, nobody else there
  const base = `${home.h.page_url.replace(/\/?$/u, '/')}_tendril/log`, identity = createLogIdentity();
  const attestation = await (await req(`${base}/attest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }) })).json();
  const laptop = await home.device(identity);
  await laptop.join({ accountId: home.h.account!, attestation: attestation as never });
  await laptop.sync();
  const [kept] = await laptop.query('notes', null) as string[];
  const opened = await p.device(await homeKeyringIdentity(Uint8Array.from(kept!.match(/../gu)!, byte => parseInt(byte, 16)), p.genesis.logId));
  await opened.sync();
  expect(await opened.query('notes', null)).toEqual(['on the page']);
});
