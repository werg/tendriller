/**
 * Trusted contacts (server/src/home-guardians.ts): guardian keys, invitations and acceptances
 * between accounts' Personal Homes, and a contact's route to a Home it guards. The route answers
 * only an accepted contact whose guardian key the Home's log lists, only the log methods a
 * non-member session needs, and only that key's own `recovery_share`.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity, encodeLogValue, LOG_WIRE_TYPE,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { bytesToHex, createAuthorityEntry } from '@chronolog/peer-session';
import { LogEntrance } from '@chronolog/peer-session/entrance';
import { sha256Hex } from '../src/ids';
import { provisionHomeWithSteward } from '../src/steward';
import { inDO, req } from './helpers';

async function accountWithHome(email: string) {
  const accountId = crypto.randomUUID();
  const subject = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, email),
    env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .bind(subject, accountId, email.split('@')[0]!, email, now),
    env.ACCOUNTS.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(subject, email),
    env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(token), accountId, now, now + 3600_000),
  ]);
  const home = await provisionHomeWithSteward(env, { accountId, name: `${email} Home` });
  const step1 = await req(home.open_url, { headers: { Cookie: `__Host-tendriller=${token}` }, redirect: 'manual' });
  const loc = step1.headers.get('Location')!;
  const step2 = await req(loc, { redirect: 'manual' });
  const cookie = step2.headers.get('Set-Cookie')!.split(';')[0]!;
  const origin = new URL(loc).origin;
  /** A request from the account's signed-in Home browser. */
  const fetcher = (input: string | URL | Request, init: RequestInit = {}) =>
    req(String(input instanceof Request ? input.url : input), { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), Cookie: cookie, Origin: origin } });
  type GuardianApiBody = {
    error: { code: string };
    link: string;
    contact: { id: string };
    incoming: unknown[];
    contacts: Array<{ email: string }>;
    guarding: unknown[];
    [key: string]: unknown;
  };
  const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetcher(`${origin}/_tendril/account/${path}`, body === undefined && method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json().catch(() => null) as GuardianApiBody };
  };
  return { accountId, email, home, origin, fetcher, api };
}

describe('trusted contacts between Personal Homes', () => {
  it('keys, invitations and acceptance: email-bound, self-proof, and only the invited account', async () => {
    const owner = await accountWithHome('tc-owner@example.test');
    const ana = await accountWithHome('tc-ana@example.test');
    const eve = await accountWithHome('tc-eve@example.test');
    const anaKey = createLogIdentity();
    // A guardian key is an ML-DSA-65 and an ML-KEM-768 key, set from the account's own Home only
    expect((await ana.api('guardian-key', { publicKeyHex: 'ab', wrapKeyHex: 'cd' }, 'PUT')).status).toBe(400);
    const spoofed = await ana.fetcher(`${ana.origin}/_tendril/account/guardian-key`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.test' },
      body: JSON.stringify({ publicKeyHex: anaKey.publicKeyHex, wrapKeyHex: bytesToHex(anaKey.wrapPublicKey) }) });
    expect(spoofed.status).toBe(403);
    // Nobody else reads it: without Ana's session the route is not reached
    expect((await req(`${ana.origin}/_tendril/account/guardian-key`, { anonymous: true, redirect: 'manual' })).status).toBeGreaterThanOrEqual(300);
    expect((await eve.fetcher(`${ana.origin}/_tendril/account/guardian-key`, { redirect: 'manual' })).status).toBeGreaterThanOrEqual(300);

    // Inviting: never oneself, a link for anyone (no email) or bound to an email
    expect((await owner.api('guardians/invite', { email: owner.email })).body.error.code).toBe('guardian_self');
    const toAna = await owner.api('guardians/invite', { email: ana.email, label: 'Ana' });
    expect(toAna.status).toBe(201);
    expect(toAna.body.link).toMatch(/\/home#guardian-invite=[A-Za-z0-9_-]{32}$/u);
    const token = toAna.body.link.split('guardian-invite=')[1];
    // Eve sees nothing addressed to Ana, and her token use is refused
    expect((await eve.api('guardians')).body.incoming).toEqual([]);
    expect((await eve.api('guardians/accept', { id: toAna.body.contact.id })).status).toBe(410);
    expect((await eve.api('guardians/accept', { token })).body.error.code).toBe('wrong_invite_email');
    // Ana sees it in her Home; accepting needs her key published first
    const anaView = await ana.api('guardians');
    expect(anaView.body.incoming).toEqual([expect.objectContaining({ id: toAna.body.contact.id, from: owner.email, label: 'Ana' })]);
    expect((await ana.api('guardians/accept', { id: toAna.body.contact.id })).body.error.code).toBe('guardian_key_required');
    expect((await ana.api('guardian-key', { publicKeyHex: anaKey.publicKeyHex, wrapKeyHex: bytesToHex(anaKey.wrapPublicKey) }, 'PUT')).status).toBe(200);
    expect((await ana.api('guardians/accept', { token })).status).toBe(200);
    expect((await ana.api('guardians/accept', { token })).status).toBe(410);
    // The owner sees Ana accepted, with her keys; Ana sees the Home she guards
    const ownerView = await owner.api('guardians');
    expect(ownerView.body.contacts).toEqual([expect.objectContaining({ label: 'Ana', state: 'accepted', email: ana.email, publicKeyHex: anaKey.publicKeyHex })]);
    expect((await ana.api('guardians')).body.guarding).toEqual([expect.objectContaining({ homeId: owner.home.id, owner: owner.email })]);
    // A link invitation is accepted by whoever holds it, once; Ana leaves and the owner removes
    const link = await owner.api('guardians/invite', {});
    const eveKey = createLogIdentity();
    await eve.api('guardian-key', { publicKeyHex: eveKey.publicKeyHex, wrapKeyHex: bytesToHex(eveKey.wrapPublicKey) }, 'PUT');
    expect((await eve.api('guardians/accept', { token: link.body.link.split('guardian-invite=')[1] })).status).toBe(200);
    expect((await eve.api('guardians/leave', { homeId: owner.home.id })).status).toBe(200);
    expect((await owner.api('guardians')).body.contacts.map(c => c.email)).toEqual([ana.email]);
    expect((await owner.api('guardians/remove', { id: toAna.body.contact.id })).status).toBe(200);
    expect((await ana.api('guardians')).body.guarding).toEqual([]);
  });

  it('a contact reaches the guarded Home\'s log only while it lists the contact\'s key, and submits only its own recovery_share', { timeout: 120_000 }, async () => {
    const owner = await accountWithHome('tc-route-owner@example.test');
    const ana = await accountWithHome('tc-route-ana@example.test');
    const eve = await accountWithHome('tc-route-eve@example.test');
    const anaKey = createLogIdentity(), eveKey = createLogIdentity();
    await ana.api('guardian-key', { publicKeyHex: anaKey.publicKeyHex, wrapKeyHex: bytesToHex(anaKey.wrapPublicKey) }, 'PUT');
    await eve.api('guardian-key', { publicKeyHex: eveKey.publicKeyHex, wrapKeyHex: bytesToHex(eveKey.wrapPublicKey) }, 'PUT');
    const invite = await owner.api('guardians/invite', { email: ana.email });
    expect((await ana.api('guardians/accept', { id: invite.body.contact.id })).status).toBe(200);

    // The owner's Home log
    const logHost = connectLogService(`${owner.origin}/_tendril/log`, { fetch: owner.fetcher });
    const ownerDevice = createLogIdentity();
    const genesis = await createLog(logHost, { creator: ownerDevice, creatorAccountId: owner.accountId, signers: { devices: [ownerDevice.id] } });
    const sandbox = () => new QuickJsSandbox({ wasmModule: quickJsWasm });
    const app = await LogApplicationSession.open({ genesis, identity: ownerDevice, host: logHost, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: sandbox() });

    const route = (who: typeof ana, homeId = owner.home.id) => `${who.origin}/_tendril/account/guarding/${homeId}/log`;
    const call = async (who: typeof ana, method: string, args: unknown[], homeId?: string) => {
      const res = await who.fetcher(`${route(who, homeId)}/${method}`, { method: 'POST', headers: { 'Content-Type': LOG_WIRE_TYPE }, body: encodeLogValue(args) as BodyInit });
      return { status: res.status, text: await res.text() };
    };
    // Eve is no contact of the owner's Home; Ana is, but the log does not name her yet
    expect((await call(eve, 'info', [])).status).toBe(403);
    expect((await call(ana, 'info', [])).text).toContain('guardian_not_listed');
    const anaHome = await inDO(ana.home.id, t => t.tid);
    expect((await call(ana, 'info', [], anaHome)).status).toBe(403);

    // The owner names Ana (with no delay, to keep the test short)
    expect(await app.setGuardians({ guardians: [{ publicKeyHex: anaKey.publicKeyHex, wrapPublicKey: anaKey.wrapPublicKey, label: 'Ana' }], threshold: 1, delayMs: 0 })).toBe(null);
    expect((await ana.api('guardians')).body.guarding).toEqual([expect.objectContaining({ homeId: owner.home.id, logId: genesis.logId })]);
    expect((await call(ana, 'info', [])).status).toBe(200);
    // Only the listed methods, only this Home's log
    expect((await call(ana, 'openLog', [])).status).toBe(404);
    expect((await call(ana, 'pullAfter', ['ab'.repeat(32), null])).text).toContain('FORBIDDEN');
    // A fact other than Ana's own recovery_share is refused before it reaches the log
    const other = createAuthorityEntry({ logId: genesis.logId, author: anaKey, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: 'acct:acct:ana', role: 'admin', target: 'page' }] });
    expect((await call(ana, 'submitEntries', [genesis.logId, { domain: 'authority', items: [other] }])).status).toBe(403);

    // A recovery request (the owner's account, signed in), and Ana's approval through her route
    const device = createLogIdentity();
    const recovering = await LogApplicationSession.open({ genesis, identity: device, host: logHost, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: sandbox() });
    const attestRes = await owner.fetcher(`${owner.origin}/_tendril/log/attest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: device.publicKeyHex }) });
    expect(attestRes.status, await attestRes.clone().text()).toBe(200);
    const asked = await recovering.requestRecovery({ label: 'new laptop', attestation: await attestRes.json() as never });
    // A share signed by a key other than Ana's own is refused on her route
    const stranger = createAuthorityEntry({ logId: genesis.logId, author: eveKey, authorTimeMs: Date.now(),
      assertions: [{ relation: 'recovery_share', principalHex: device.id, sealedShare: { encapsulatedKeyHex: 'ab'.repeat(1088), ciphertextHex: 'cd'.repeat(64) } } as never] });
    expect((await call(ana, 'submitEntries', [genesis.logId, { domain: 'authority', items: [stranger] }])).status).toBe(403);
    const guardianHost = connectLogService(route(ana), { fetch: ana.fetcher, signals: false });
    const guardianEntrance = new LogEntrance({ host: guardianHost, logId: genesis.logId, identity: anaKey });
    const guardian = await LogApplicationSession.open({ genesis, identity: anaKey, host: guardianHost,
      store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: sandbox() });
    await guardian.sync();
    expect(guardian.recoveryRequests().map(r => r.label)).toEqual(['new laptop']);
    await guardianEntrance.approveRecovery(device.id, { code: asked.code });
    // The recovered device holds what the owner's account holds: the owner grant
    expect(await recovering.completeRecovery()).toMatchObject({ role: 'owner' });
    // Ana got a notice when the request appeared
    let notice: { reason: string } | null = null;
    for (let i = 0; i < 50 && !notice; i++) {
      notice = await env.ACCOUNTS.prepare("SELECT reason FROM account_notices WHERE account_id = ? AND kind = 'guardian_request'").bind(ana.accountId).first<{ reason: string }>();
      if (!notice) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(notice?.reason).toContain(owner.email);

    // Once the owner drops Ana from the log, her route closes
    expect(await app.setGuardians(null)).toBe(null);
    expect((await call(ana, 'info', [])).text).toContain('guardian_not_listed');
    for (const s of [guardian, recovering, app]) await s.close();
  });
});
