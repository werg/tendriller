// Trusted contacts for a Personal Home (session/log-home-guardians.ts, session/log-recovery.ts):
// the owner invites contacts who accept in their own Homes and names them on Home's log; a fresh
// device of the account asks, a live device can cancel, and after the delay two contacts approve
// through their own Homes so the device takes Home's role and keys with no owner device online.
// The recovered Home then opens a linked private page. The host's routes are faked here as
// server/src/home-guardians.ts serves them (server/test/home-guardians.public.test.ts tests those).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime, decodeLogValue, deviceSubjectOf, encodeLogWire,
} from '@chronolog/peer-session/log-service';
import { bytesToHex, decodeEntry, principalOfSubject, readEntry } from '@chronolog/peer-session';
import { openLogPage } from '../../session/log-page.ts';
import { admissionExtensions, pageOwnerExtensions } from '../../session/log-admission.ts';
import { homeExtensions, homeGuardianRoutes } from '../../session/log-home.ts';
import { HOME_GUARDIAN_ENTRY, guardianIdentity } from '../../session/log-home-guardians.ts';
import { homeSealSlot } from './helpers/home-seal.ts';
import { fake } from './helpers/fake.ts';
import { carrying, present } from './helpers/present.ts';

const DAY = 24 * 60 * 60 * 1000;
const PAGE = 'https://notes.test/';
const LOG_METHODS = new Set(['info', 'genesisOf', 'boot', 'standing', 'pullAfter', 'entriesNamed', 'getContent', 'submitEntries', 'selfAdmit']);

interface Clock {
  offset: number;
  readonly now: number;
}

interface GuardianHost {
  service: LogService;
  handler: ReturnType<typeof createLogServiceHandler>;
  fetchAs: (account: string | null) => (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  setHomeInbox: (key: string | null) => void;
  readonly logId: string | null;
  readonly homeSeal: ReturnType<typeof homeSealSlot>['seal'];
}

/** A page host (Home or a private page) on a shared fake clock: its log service and the page routes. */
function pageHost(clock: Clock, { owner }: { owner: string }): GuardianHost {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: (origin: string) => origin.endsWith('.test'), store: new MemoryBytesStore(), now: () => clock.now });
  const handler = createLogServiceHandler({
    call: async (method: string, args: unknown[]) => Reflect.apply(Reflect.get(service, method), service, args),
  }, { prefix: '/_tendril/log' });
  let logId: string | null = null, homeInbox: string | null = null;
  const homeSeal = homeSealSlot();
  const fetchAs = (account: string | null) => async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      let genesisWire: string | undefined;
      if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost */ }
      return Response.json({
        logId, ...(genesisWire ? { genesisWire } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex,
        finality: 'host', accountId: account, role: account === owner ? 'owner' : account ? 'guest' : null,
        ...(account === owner ? { homeInbox } : {}),
      });
    }
    if (url.pathname === '/_tendril/log/home-seal') return homeSeal.respond(request);
    if (url.pathname === '/_tendril/log/attest') {
      const { deviceHex } = await request.json() as { deviceHex: string };
      return Response.json(service.issueJoinAttestation(present(logId), { deviceHex, accountId: present(account), issuedAtMs: clock.now }));
    }
    const res = present(await handler(await homeSeal.request(request)));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      logId = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } }).result?.logId ?? logId;
    }
    return res;
  };
  return { service, handler, fetchAs, setHomeInbox: key => { homeInbox = key; }, get logId() { return logId; }, get homeSeal() { return homeSeal.seal; } };
}

interface GuardianInvite {
  id: string;
  owner: string;
  email: string | null;
  label: string;
  token: string;
  guardian: string | null;
  acceptedAt: number | null;
}

/**
 * The host's account directory as server/src/home-guardians.ts keeps it: guardian keys, invitations
 * and acceptances, and a contact's route to the Homes it guards, answered only while the Home's log
 * lists the contact's key, and for submitted facts only its own `recovery_share`.
 */
function accountDirectory() {
  const emails = new Map<string, string>();
  const homes = new Map<string, { homeId: string; host: GuardianHost }>();
  const keys = new Map<string, { publicKeyHex: string; wrapKeyHex: string }>();
  const invites: GuardianInvite[] = [];
  let serial = 0, proxied = 0;
  const error = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });
  const contactOf = (owner: string, guardian: string) => invites.find(i => i.owner === owner && i.guardian === guardian && i.acceptedAt);
  async function route(account: string, sub: string, request: Request): Promise<Response> {
    const body = request.method === 'GET' ? {} : await request.clone().json().catch(() => ({})) as Record<string, string>;
    if (sub === 'guardian-key') {
      if (request.method === 'PUT') {
        keys.set(account, { publicKeyHex: body.publicKeyHex, wrapKeyHex: body.wrapKeyHex });
        return Response.json({ ok: true });
      }
      return Response.json(keys.get(account) ?? { publicKeyHex: null, wrapKeyHex: null });
    }
    if (sub === 'guardians') {
      const mine = invites.filter(i => i.owner === account);
      return Response.json({
        contacts: mine.map(i => ({
          id: i.id, label: i.label, email: i.guardian ? emails.get(i.guardian) : i.email,
          state: i.guardian ? 'accepted' : 'invited', ...(i.guardian ? keys.get(i.guardian) : {}),
        })),
        incoming: invites.filter(i => !i.guardian && i.email === emails.get(account)).map(i => ({ id: i.id, from: emails.get(i.owner), label: i.label })),
        // As the guarded Home's object reads its log: whether it names this contact, and its pending requests
        guarding: await Promise.all(invites.filter(i => i.guardian === account && i.acceptedAt).map(async i => {
          const home = homes.get(i.owner)!;
          const regs = await home.host.service.authorityRegisters(present(home.host.logId));
          const key = keys.get(account)?.publicKeyHex;
          const listed = !!key && !!regs.guardians?.guardians.some(g => g.principalHex === principalOfSubject(deviceSubjectOf(key)));
          return { homeId: home.homeId, owner: emails.get(i.owner), logId: home.host.logId, listed, pending: listed ? regs.recoveryRequests?.size ?? 0 : 0 };
        })),
        key: keys.get(account) ?? null,
      });
    }
    if (sub === 'guardians/invite') {
      const invite: GuardianInvite = {
        id: `g${++serial}`, owner: account, email: body.email ?? null, label: body.label ?? '',
        token: `token-${serial}-${'x'.repeat(16)}`, guardian: null, acceptedAt: null,
      };
      invites.push(invite);
      return Response.json({ contact: { id: invite.id, state: 'invited' }, link: `https://service.test/home#guardian-invite=${invite.token}` }, { status: 201 });
    }
    if (sub === 'guardians/accept') {
      const invite = invites.find(i => !i.guardian && (body.token ? i.token === body.token : i.id === body.id && i.email === emails.get(account)));
      if (!invite || invite.owner === account) return error(410, 'invite_unavailable');
      if (invite.email && invite.email !== emails.get(account)) return error(403, 'wrong_invite_email');
      if (!keys.has(account)) return error(409, 'guardian_key_required');
      Object.assign(invite, { guardian: account, acceptedAt: Date.now() });
      return Response.json({ accepted: true });
    }
    const proxy = /^guarding\/([a-z]{12})\/log\/([a-zA-Z]+)$/u.exec(sub);
    if (proxy) {
      const entry = [...homes].find(([, h]) => h.homeId === proxy[1]);
      if (!entry || !contactOf(entry[0], account)) return error(403, 'guardian_not_contact');
      const home = entry[1];
      const key = keys.get(account)?.publicKeyHex;
      const regs = await home.host.service.authorityRegisters(present(home.host.logId));
      const keyId = key ? principalOfSubject(deviceSubjectOf(key)) : null;
      if (!keyId || !regs.guardians?.guardians.some(g => g.principalHex === keyId)) return error(403, 'guardian_not_listed');
      if (!LOG_METHODS.has(proxy[2])) return error(404, 'not_found');
      proxied += 1;
      const reqUrl = new URL(request.url);
      if (request.method === 'GET') {
        return present(await home.host.handler(new Request(new URL(`/_tendril/log/${proxy[2]}${reqUrl.search}`, PAGE), {
          method: 'GET',
          headers: request.headers.get('accept') ? { accept: request.headers.get('accept')! } : {},
        })));
      }
      const bodyBytes = new Uint8Array(await request.arrayBuffer());
      if (proxy[2] === 'submitEntries' || proxy[2] === 'selfAdmit') {
        const arg1 = (decodeLogValue(bodyBytes) as unknown[])[1] as { domain?: string; items?: Array<{ entry: Uint8Array }> } | null;
        const items = proxy[2] === 'selfAdmit'
          ? (arg1 && typeof arg1 === 'object' ? [arg1 as unknown as { entry: Uint8Array }] : null)
          : (arg1?.domain === 'authority' && Array.isArray(arg1.items) ? arg1.items : null);
        if (!items || items.length === 0) return error(403, 'forbidden');
        for (const item of items) {
          const parsed = readEntry(decodeEntry(item.entry));
          if (parsed.by !== keyId || parsed.says.some(s => s.relation !== 'recovery_share' && s.relation !== 'recovery_number')) return error(403, 'forbidden');
        }
      }
      return present(await home.host.handler(new Request(new URL(`/_tendril/log/${proxy[2]}${reqUrl.search}`, PAGE), {
        method: 'POST',
        headers: { 'content-type': request.headers.get('content-type') ?? 'application/json', ...(request.headers.get('accept') ? { accept: request.headers.get('accept')! } : {}) },
        body: bodyBytes,
      })));
    }
    return error(404, 'not_found');
  }
  return {
    keys,
    /** Log calls contacts made to the Homes they guard. */
    get proxied() { return proxied; },
    addAccount(account: string, email: string, home?: { homeId: string; host: GuardianHost }) {
      emails.set(account, email);
      if (home) homes.set(account, home);
    },
    fetchAs: (account: string) => async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
      return route(account, url.pathname.replace(/^\/_tendril\/account\//u, ''), new Request(url, init));
    },
  };
}

const imports = {
  'app/notes': `export default {
    reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), { text: String(tx.payload.arguments.text) }] }; },
    query(state) { return state; },
  };`,
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

test('trusted contacts: set up from accepted invitations, a live device cancels, two contacts recover Home on a fresh device with no owner device online, which then opens a linked private page', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const builtins = createBuiltinRuntime();
  const clock: Clock = { offset: 0, get now() { return Date.now() + this.offset; } };
  const directory = accountDirectory();
  /** A Home device of `account` on `host`, with Home's methods and the page owner methods (recovery.*). */
  const openHome = async (host: GuardianHost, account: string, base: string) => {
    const opened = await openLogPage({
      base, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
      definition: home.definition, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50,
      fetch: host.fetchAs(account), now: () => clock.now,
    });
    let published: string | null = null;
    const methods = {
      ...pageOwnerExtensions(opened.app, { definition: home.definition, onJoined: opened.bindTopics, signIn: opened.signIn }).methods,
      ...homeExtensions(opened.app, {
        identity: opened.identity, backup: fake(async () => ({})),
        inbox: async (input?: { wrapKeyHex: string }) => { if (input) published = input.wrapKeyHex; return { wrapKeyHex: published }; },
        guardians: homeGuardianRoutes(base, directory.fetchAs(account)),
      }).methods,
    };
    return { ...opened, methods };
  };

  // The owner's Home and the Homes of Ana and Ben, who will help; Chris has a key but no Home open here
  const ownerHost = pageHost(clock, { owner: 'acct:owner' }), anaHost = pageHost(clock, { owner: 'acct:ana' }), benHost = pageHost(clock, { owner: 'acct:ben' });
  directory.addAccount('acct:owner', 'owner@example.test', { homeId: 'homeownerabc', host: ownerHost });
  directory.addAccount('acct:ana', 'ana@example.test', { homeId: 'homeanaabcde', host: anaHost });
  directory.addAccount('acct:ben', 'ben@example.test', { homeId: 'homebenabcde', host: benHost });
  directory.addAccount('acct:chris', 'chris@example.test');
  const owner = await openHome(ownerHost, 'acct:owner', 'https://owner.home.test/');
  const ana = await openHome(anaHost, 'acct:ana', 'https://ana.home.test/');
  const ben = await openHome(benHost, 'acct:ben', 'https://ben.home.test/');
  ownerHost.setHomeInbox((await owner.methods['homeInbox.ensure']()).inbox);

  // Invitations: Ana and Ben by email, Chris by link
  await owner.methods['homeGuardians.invite']({ email: 'ana@example.test', label: 'Ana' });
  await owner.methods['homeGuardians.invite']({ email: 'ben@example.test', label: 'Ben' });
  const chrisLink = await owner.methods['homeGuardians.invite']({ label: 'Chris' });
  const pending = await owner.methods['homeGuardians.status']();
  assert.deepEqual(pending.contacts.map(c => [c.label, c.state, c.onLog]), [['Ana', 'invited', false], ['Ben', 'invited', false], ['Chris', 'invited', false]]);
  await assert.rejects(owner.methods['homeGuardians.setup']({ threshold: 2 }), { code: 'RECOVERY_GUARDIANS_REQUIRED' }, 'nobody accepted yet');

  // Each contact accepts in its own Home, which makes (once) its guardian key in its owner-only access directory
  const anaStatus = await ana.methods['homeGuardians.status']();
  assert.deepEqual(anaStatus.incoming.map(i => i.from), ['owner@example.test']);
  await ana.methods['homeGuardian.accept']({ id: anaStatus.incoming[0].id });
  assert.equal((ana.app.topic('homeAccess') as { links: Record<string, { pageId: string }> }).links[HOME_GUARDIAN_ENTRY].pageId, 'home-guardian');
  const anaKey = (await ana.methods['homeGuardian.ensure']()).publicKeyHex;
  assert.equal(anaKey, directory.keys.get('acct:ana')!.publicKeyHex, 'one key per account, published once');
  await ben.methods['homeGuardian.accept']({ id: (await ben.methods['homeGuardians.status']()).incoming[0].id });
  const chris = guardianIdentity('c4'.repeat(32));
  directory.keys.set('acct:chris', { publicKeyHex: chris.publicKeyHex, wrapKeyHex: bytesToHex(chris.wrapPublicKey) });
  const accepted = await directory.fetchAs('acct:chris')('https://chris.home.test/_tendril/account/guardians/accept', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: chrisLink.link.split('guardian-invite=')[1] }),
  });
  assert.equal(accepted.status, 200);
  // Home's reserved entries never show as linked pages
  assert.equal((await ana.methods['homeDevices.roster']()).pages.some(p => p.pageId === 'home-guardian'), false);

  // Any 2 of the 3 contacts: Home's log names their keys and the owner's account
  const set = carrying(await owner.methods['homeGuardians.setup']({ threshold: 2 }), 'guardians');
  const guardians = present(set.guardians);
  assert.equal(guardians.threshold, 2);
  assert.equal(guardians.accountId, 'acct:owner');
  assert.equal(guardians.delayMs, DAY);
  assert.deepEqual(guardians.contacts.map(c => c.label), ['Ana', 'Ben', 'Chris']);
  const status = await owner.methods['homeGuardians.status']({ guarding: false });
  assert.deepEqual(status.contacts.map(c => c.onLog), [true, true, true]);
  // The guardians' recovery keyring holds what a device of the owner's account holds: Home's owner-only access group too
  const groups = [...present(owner.app.session.authority).latest().registers.groups.keys()];
  assert.ok(groups.length > 0 && groups.every(g => owner.app.holdsGroup(g, guardians.keyringHex)), 'the keyring holds the access group');

  // A private page of the account, linked to Home while the owner's laptop has it open
  const pageHostA = pageHost(clock, { owner: 'acct:owner' });
  pageHostA.setHomeInbox((await owner.methods['homeInbox.ensure']()).inbox);
  const laptop = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: pageHostA.fetchAs('acct:owner'), now: () => clock.now });
  await (await laptop.app.write('notes', 'add', { command: 'add', arguments: { text: 'private' } })).finalized();
  assert.ok(pageHostA.homeSeal, 'the page sealed its Home keyring secret to Home');
  await laptop.app.close();

  // A stranger's device (not signed in as the owner) cannot ask the contacts
  const stranger = await openLogPage({
    base: 'https://owner.home.test/', store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: ownerHost.fetchAs('acct:eve'), now: () => clock.now,
  });
  await assert.rejects(pageOwnerExtensions(stranger.app, { signIn: stranger.signIn }).methods['recovery.request']({ label: 'not mine' }), /AUTHORITY_RECOVERY_ACCOUNT/u);
  await stranger.app.close();

  // A fresh device of the owner asks; the owner's live device sees it and cancels it
  const phone = await openHome(ownerHost, 'acct:owner', 'https://owner.home.test/');
  const asked = await phone.methods['recovery.request']({ label: 'new phone' });
  assert.match(asked.code, /^[0-9a-f]{64}$/u);
  await owner.app.sync();
  const seen = await owner.methods['homeGuardians.status']({ guarding: false });
  assert.deepEqual(seen.recovery.requests.map(r => [r.principalHex, r.label]), [[phone.app.id, 'new phone']]);
  await owner.methods['homeGuardians.cancel'](phone.app.publicKeyHex);
  await phone.app.sync();
  assert.equal((await phone.methods['recovery.status']()).self.request, null);
  // Nothing to approve: the contact's status lists the Home from the host's answer without opening its log
  const calls = directory.proxied;
  const quiet = (await ana.methods['homeGuardians.status']()).guarding;
  assert.deepEqual(quiet.map(h => [h.homeId, h.listed, 'requests' in h ? h.requests.length : -1]), [['homeownerabc', true, 0]]);
  assert.equal(directory.proxied, calls);

  // The owner's devices are gone. A fresh tablet signed in as the owner holds Home's role but none of its keys
  await phone.app.close();
  await owner.app.close();
  const tablet = await openHome(ownerHost, 'acct:owner', 'https://owner.home.test/');
  assert.equal(tablet.app.status.awaitingKeys, true);
  const asked2 = await tablet.methods['recovery.request']({ label: 'tablet' });
  assert.notEqual(asked2.code, asked.code, 'the code is the device\'s own');
  // The contacts see the request with its code, on the Home's log
  const view = (await ana.methods['homeGuardians.status']()).guarding;
  assert.deepEqual(view.map(h => [h.homeId, h.listed, 'threshold' in h ? h.threshold : undefined, 'requests' in h ? h.requests.length : -1]), [['homeownerabc', true, 2, 1]]);
  const [guarded] = view;
  assert.ok('requests' in guarded);
  assert.equal(guarded.requests[0].label, 'tablet');
  assert.equal(guarded.requests[0].readyAtMs - guarded.requests[0].requestedAtMs, DAY);
  // Before the day has passed a contact cannot approve
  await assert.rejects(ana.methods['homeGuardian.approve']('homeownerabc', tablet.app.publicKeyHex, asked2.code), /AUTHORITY_RECOVERY_DELAY/u);

  // A contact reaches only the Homes it guards
  const outsider = directory.fetchAs('acct:chris');
  const reach = await outsider('https://chris.home.test/_tendril/account/guarding/homeanaabcde/log/info', { method: 'POST', body: '[]' });
  assert.equal(reach.status, 403);

  // After the delay, Ana and Ben approve from their Homes; the tablet takes Home's role and keys
  clock.offset += DAY + 60_000;
  const approved = await ana.methods['homeGuardian.approve']('homeownerabc', tablet.app.publicKeyHex, asked2.code);
  assert.equal(approved.requests[0].answered, true);
  await assert.rejects(tablet.methods['recovery.complete'](), /RECOVERY_SHARES_BELOW_THRESHOLD/u);
  await ben.methods['homeGuardian.approve']('homeownerabc', tablet.app.publicKeyHex, asked2.code);
  const done = await tablet.methods['recovery.complete']();
  // The recovered device holds what the owner's account holds: the owner grant
  assert.equal(done.role, 'owner');
  assert.ok(done.keys >= 1, 'the keyring held Home\'s owner-only access group');
  assert.equal(tablet.app.status.awaitingKeys, false);
  assert.deepEqual((await tablet.methods['recovery.status']()).requests, []);

  // The recovered Home opens the linked private page's seal; a new page device unlocks with it
  const { secret } = await tablet.methods['homeLink.secret']({ logId: present(pageHostA.logId), origin: new URL(PAGE).origin, pageId: 'notes', seal: present(pageHostA.homeSeal) });
  const pagePhone = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: pageHostA.fetchAs('acct:owner'), now: () => clock.now });
  const unlocked = await admissionExtensions(pagePhone.app).methods['admission.keyring.unlock'](secret);
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual((pagePhone.app.topic('notes') as Array<{ text: string }>).map(n => n.text), ['private']);

  for (const s of [pagePhone, tablet, ana, ben]) await s.app.close();
  chris.signingSeed.fill(0);
  chris.wrapSecretKey.fill(0);
});
