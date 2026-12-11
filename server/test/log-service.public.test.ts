import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  LogSession,
  admitPrincipal,
  createPseudonym,
  generateEpochKey,
  groupEpoch,
  sealGroupLockbox,
  type LogPrincipalIdentity,
  connectLogService,
  createLog,
  createLogIdentity,
  createSqlLogStorage,
  createTakeover,
  decodeLogWire,
  transferLog,
  encodeLogWire,
  openLogServiceHost,
  LOG_SIGNAL_PROTOCOL,
  type LogServiceApi,
  LogApplicationSession,
  MemoryBytesStore,
  QuickJsSandbox,
} from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { createAuthorityFact, signHostRequest } from '@chronolog/peer-session';
import { doLogSqlRunner, isUngrantedAccount, sweepPageLogContent } from '../src/log-service';
import { api, apiJson, create, dashboard, inDO, req, type Handle } from './helpers';

const notes = {
  hash: 'n'.repeat(64),
  reduce: (state: unknown, _command: string, input: unknown) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

function logBase(h: Handle): string {
  const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`;
  return `${base}_tendril/log`;
}

/** The page's log service, as its signed-in owner (`anonymous`: as a visitor on the page origin). */
function client(h: Handle, anonymous = false): LogServiceApi {
  const origin = new URL(h.page_url).origin;
  return connectLogService(logBase(h), {
    fetch: (input, init) => req(input, { ...init, ...(anonymous ? { anonymous: true, headers: { ...init.headers, Origin: origin } } : {}) }),
  });
}

describe('page log service (Chronolog LogService on the page Durable Object)', () => {
  it('advertises the methods it serves', async () => {
    const h = await create();
    const res = await req(`${logBase(h)}/capabilities`);
    expect(res.status).toBe(200);
    const cap = await res.json() as { tier: string; methods: string[]; hosting: string };
    expect(cap.tier).toBe('worker');
    expect(cap.hosting).toBe('persistent');
    expect(cap.methods).toContain('submitEntry');
    expect(cap.methods).not.toContain('issueJoinAttestation');
  });

  it('keeps a page log path inside the log routes: encoded dot segments never reach the object\'s internal routes', async () => {
    const h = await create();
    // The page path is percent-decoded before it names the internal route: `..%2F..%2Fabuse%2Fstate`
    // would otherwise resolve to the object's `abuse/state` and let anyone disable the page
    for (const path of ['..%2F..%2Fabuse%2Fstate', '..%5C..%5Cabuse%5Cstate', '%2E%2E%2F%2E%2E%2Fabuse%2Fstate', 'capabilities%3Fx%3D1', 'home%2F..%2F..%2Fabuse%2Fstate']) {
      const res = await req(`${logBase(h)}/${path}`, { method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ disabled: true }) });
      expect(res.status, path).toBe(404);
      // Its preflight is refused too, so a browser never learns the path is a route
      const preflight = await req(`${logBase(h)}/${path}`, { method: 'OPTIONS', anonymous: true, headers: { Origin: 'https://elsewhere.example', 'Access-Control-Request-Method': 'POST' } });
      expect(preflight.status, `OPTIONS ${path}`).toBe(404);
      // A cross-origin request that carries a cookie is refused for the path, not for its origin
      for (const method of ['OPTIONS', 'POST']) {
        const crossOrigin = await req(`${logBase(h)}/${path}`, { method, anonymous: true, headers: { Origin: 'https://elsewhere.example', Cookie: 'x=1', 'Access-Control-Request-Method': 'POST' } });
        expect(crossOrigin.status, `${method} ${path} with a cookie`).toBe(404);
      }
    }
    expect((await req(`${logBase(h)}/submitEntry`, { method: 'OPTIONS', anonymous: true, headers: { Origin: 'https://elsewhere.example', 'Access-Control-Request-Method': 'POST' } })).status).toBe(204);
    expect(await inDO(h.id, t => t.db.get('disabled', false))).toBe(false);
    expect((await req(`${logBase(h)}/capabilities`)).status).toBe(200);
  });

  it('lets only the signed-in owner open the page log, once', async () => {
    const h = await create();
    const owner = createLogIdentity({ accountId: h.account! });
    await expect(createLog(client(h, true), { creator: owner })).rejects.toThrow();
    // A page log trusts sign-ins from this page's service only: another issuer could attest anyone as the owner
    await expect(createLog(client(h), { creator: owner, trustedIssuers: [createLogIdentity().publicKeyHex] })).rejects.toThrow(/trusts sign-ins from this page's service only/u);
    const genesis = await createLog(client(h), { creator: owner });
    expect(genesis.creatorAccountId).toBe(h.account);
    await expect(createLog(client(h), { creator: owner })).rejects.toThrow();
    // Every other method is open to visitors: their signatures carry the authority
    expect((await client(h, true).genesisOf(genesis.logId)).logId).toBe(genesis.logId);
  });

  it('serves sessions over HTTP and goes on from its tables after a wake, replaying nothing', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity({ accountId: h.account! });
    const member = createLogIdentity();
    const group = 'e'.repeat(64);
    const key = generateEpochKey();
    const memberPseudonym = createPseudonym();
    const genesis = await createLog(api, {
      creator: owner,
      domains: [
        { domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' },
        { domain: 'team', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' },
      ],
      initialGroups: [groupEpoch(group, key, 1, [memberPseudonym.publicKey])],
    });
    const box = (who: LogPrincipalIdentity) => sealGroupLockbox({
      logId: genesis.logId, group, epoch: 1, epochKey: key,
      recipientPublicKeyHex: who.publicKeyHex, recipientWrapPublicKey: who.wrapPublicKey, pseudonymSeed: memberPseudonym.seed,
    });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: member.publicKeyHex, role: 'writer', lockboxes: [await box(member)] });

    const session = new LogSession({
      logId: genesis.logId,
      identity: member,
      host: client(h, true),
      domains: genesis.domains,
      programs: [notes],
      initialBindings: [
        { domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] },
        { domain: 'team', topic: 'notes', programHash: notes.hash, initialState: [] },
      ],
      hideMetadata: true,
    });
    expect((await session.bootFromHost()).unwrappedLockboxCount).toBe(1);
    await session.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { text: 'hidden' }, authorTimeMs: Date.now() });
    await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text: 'public' }, authorTimeMs: Date.now() });
    expect((await session.syncWithHost()).pushedCount).toBe(2);
    const live = await api.boot({ logId: genesis.logId });

    // A woken object opens the service again from its own tables
    const woken = await inDO(h.id, async t => {
      const identity = decodeLogWire(t.db.get<string>('log_service_identity', '')) as LogPrincipalIdentity;
      const host = openLogServiceHost({ identity, now: () => t.now(), store: createSqlLogStorage(doLogSqlRunner(t.db)) });
      const boot = await host.boot({ logId: genesis.logId });
      return { root: boot.authorityRoot, statements: encodeLogWire([boot.authorityStatement, boot.domainStatements]) };
    });
    // Nothing is replayed or signed again: the woken object serves the statements it committed
    expect(woken.root).toBe(live.authorityRoot);
    expect(woken.statements).toBe(encodeLogWire([live.authorityStatement, live.domainStatements]));
  });

  it('attests a device for the signed-in account once the page has a log', async () => {
    const h = await create();
    const device = createLogIdentity();
    const attest = (anonymous: boolean) => req(`${logBase(h)}/attest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(anonymous ? { Origin: new URL(h.page_url).origin } : {}) },
      body: JSON.stringify({ deviceHex: device.publicKeyHex }),
      anonymous,
    });
    expect((await attest(false)).status).toBe(404);
    await createLog(client(h), { creator: createLogIdentity({ accountId: h.account! }) });
    expect((await attest(true)).status).toBe(401);
    const ok = await attest(false);
    expect(ok.status).toBe(200);
    const body = await ok.json() as { issuerHex: string; signatureHex: string };
    expect(body.issuerHex).toMatch(/^[0-9a-f]+$/);
    expect(body.signatureHex.length).toBeGreaterThan(0);
  });

  it('attests verified organization groups and mirrors the log\'s open roles and org group rules', async () => {
    const h = await create();
    const now = Date.now();
    await env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
      VALUES ('google', ?, ?, 'google-domain:acme.com', 'Acme', ?, ?)`).bind(h.account, h.account, now, now + 86_400_000).run();
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(client(h), { creator: owner });
    const device = createLogIdentity();
    const attested = await req(`${logBase(h)}/attest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: device.publicKeyHex }) });
    expect(attested.status).toBe(200);
    expect(await attested.json()).toMatchObject({ groups: ['google-domain:acme.com'] });

    const settle = async (assertions: Parameters<typeof createAuthorityFact>[0]['assertions']) => {
      const res = await client(h).submitAuthorityFact(genesis.logId, createAuthorityFact({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions }));
      expect(res).toMatchObject({ ok: true });
    };
    await settle([{ relation: 'open_roles', roles: ['reader'] }]);
    await settle([{ relation: 'org_group_role', group: 'github-team:acme/core', role: 'key-courier' }]);
    const mirrored = () => inDO(h.id, t => ({ readers: t.db.get('open_readers', false), writers: t.db.get('open_writers', false), rules: t.db.get('onlog_group_rules', null) }));
    expect(await mirrored()).toEqual({ readers: true, writers: false, rules: [{ ruleId: 'github-team-acme-core', group: 'github-team:acme/core', role: 'writer' }] });
    expect((await env.ACCOUNTS.prepare('SELECT open_readers FROM tendrils WHERE id = ?').bind(h.id).first<{ open_readers: number }>())?.open_readers).toBe(1);
    await settle([{ relation: 'open_roles', roles: ['writer'] }]);
    await settle([{ relation: 'org_group_role', group: 'github-team:acme/core', role: null }]);
    expect(await mirrored()).toEqual({ readers: false, writers: true, rules: [] });
  });

  it('tells a page Worker its log, the sequencer key and who is asking', async () => {
    const h = await create();
    const page = async (anonymous: boolean) => {
      const res = await req(`${logBase(h)}/page`, { ...(anonymous ? { anonymous: true, headers: { Origin: new URL(h.page_url).origin } } : {}) });
      expect(res.status).toBe(200);
      return res.json() as Promise<{ logId: string | null; sequencerPublicKeyHex: string; accountId: string | null; role: string | null }>;
    };
    const before = await page(false);
    expect(before).toMatchObject({ logId: null, accountId: h.account, role: 'owner' });
    expect(before.sequencerPublicKeyHex).toMatch(/^[0-9a-f]+$/);
    const genesis = await createLog(client(h), { creator: createLogIdentity({ accountId: h.account! }) });
    expect((await page(false)).logId).toBe(genesis.logId);
    expect(await page(true)).toMatchObject({ logId: genesis.logId, accountId: null, role: null, sequencerPublicKeyHex: before.sequencerPublicKeyHex });
  });

  it('pushes relayed signals to a reader\'s hibernating signal socket, and refuses an outsider', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity({ accountId: h.account! });
    const reader = createLogIdentity();
    const outsider = createLogIdentity();
    const genesis = await createLog(api, { creator: owner, domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }] });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: reader.publicKeyHex, role: 'reader' });
    const watch = async (who: LogPrincipalIdentity) => {
      const res = await req(`${logBase(h)}/signals`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
      expect(res.status).toBe(101);
      const socket = res.webSocket!;
      const frames: unknown[] = [];
      const waiters: (() => void)[] = [];
      socket.addEventListener('message', event => { frames.push(decodeLogWire(String(event.data))); for (const w of waiters.splice(0)) w(); });
      socket.accept();
      socket.send(encodeLogWire(signHostRequest({ action: 'signal_poll', logId: genesis.logId, body: { ring: null, after: 0 }, issuedAtMs: Date.now(), signer: who })));
      const next = async (n: number) => { while (frames.length < n) await new Promise<void>(resolve => waiters.push(resolve)); return frames[n - 1]; };
      return { socket, next };
    };
    const listening = await watch(reader);
    expect(await listening.next(1)).toMatchObject({ signals: [] });
    await api.sendSignal(signHostRequest({ action: 'signal', logId: genesis.logId, body: { topic: 'ping', payload: { hi: 1 }, to: null }, issuedAtMs: Date.now(), signer: owner }));
    expect(await listening.next(2)).toMatchObject({ signals: [{ topic: 'ping', payload: { hi: 1 }, from: owner.publicKeyHex }] });
    const refused = await watch(outsider);
    expect(await refused.next(1)).toMatchObject({ error: expect.stringMatching(/SIGNAL_UNAUTHORIZED/u) });
    listening.socket.close();
  });

  it('lets a granted agent join the page log as its agent account, and tells the owner its agents', async () => {
    const h = await create();
    const pageRes = await api(h, 'GET', 'log/page');
    expect(pageRes.status).toBe(200);
    const page = await pageRes.json() as { logId: string | null; accountId: string; role: string };
    expect(page).toMatchObject({ logId: null, accountId: `agent:${h.agent.id}`, role: 'agent' });
    const device = createLogIdentity();
    expect((await api(h, 'POST', 'log/attest', { deviceHex: device.publicKeyHex })).status).toBe(404);
    await createLog(client(h), { creator: createLogIdentity({ accountId: h.account! }) });
    const attested = await api(h, 'POST', 'log/attest', { deviceHex: device.publicKeyHex });
    expect(attested.status).toBe(200);
    expect(await attested.json()).toMatchObject({ issuerHex: expect.stringMatching(/^[0-9a-f]+$/u) });
    expect((await api(h, 'POST', 'log/attest', { deviceHex: 'zz' })).status).toBe(400);
    expect((await api(h, 'GET', 'log/page', undefined, {}, 'ta_invalid')).status).toBe(401);
    // The owner's device learns which agent accounts the page grants
    const asOwner = await (await req(`${logBase(h)}/page`)).json() as { agents?: { accountId: string; role: string }[] };
    expect(asOwner.agents).toEqual([{ accountId: `agent:${h.agent.id}`, role: "admin" }]);
    // The service stops serving an agent account the page no longer grants (its devices' pulls,
    // lockbox fetches and writes), before any owner device removes it on the log
    expect(await inDO(h.id, t => [isUngrantedAccount(t, `agent:${h.agent.id}`), isUngrantedAccount(t, 'agent:revoked'), isUngrantedAccount(t, 'mcp:gone'), isUngrantedAccount(t, h.account!)]))
      .toEqual([false, true, true, false]);
  });

  it('opens the page for an email-bound log invite only to that address, and leaves the role to the log', async () => {
    const h = await create();
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(client(h), { creator: owner });
    const app = await LogApplicationSession.open({ genesis, identity: owner, host: client(h), store: new MemoryBytesStore(), syncIntervalMs: 0,
      sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
    try {
      const invite = await app.createInvite({ role: 'reader', maxUses: 1, expiresAtMs: Date.now() + 86_400_000 });
      await app.setRoute(`invite:${invite.inviteId}`, 'supervisor');
      const bind = (body: unknown, anonymous = false) => req(`${logBase(h)}/invite-email`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(anonymous ? { Origin: new URL(h.page_url).origin } : {}) },
        body: JSON.stringify(body), anonymous,
      });
      expect((await bind({ inviteId: invite.inviteId, email: 'boss@acme.test' }, true)).status).toBe(401);
      expect((await bind({ inviteId: 'ab'.repeat(32), email: 'boss@acme.test' })).status).toBe(404);
      expect((await bind({ inviteId: invite.inviteId, email: 'not-an-address' })).status).toBe(400);
      const bound = await bind({ inviteId: invite.inviteId, email: 'Boss@Acme.test' });
      expect(bound.status).toBe(200);
      expect((await bound.json() as { link: string }).link).toMatch(new RegExp(`/invite/${h.id}/${invite.inviteId}$`, 'u'));
      expect((await bind({ inviteId: invite.inviteId, email: 'other@acme.test' })).status).toBe(409);
      // A managing agent binds through its own route
      expect((await api(h, 'POST', 'log/invite-email', { inviteId: invite.inviteId, email: 'boss@acme.test' })).status).toBe(200);

      const account = async (email: string) => {
        const id = crypto.randomUUID();
        await env.ACCOUNTS!.prepare('INSERT INTO accounts(id, created_at, email) VALUES(?, ?, ?)').bind(id, Date.now(), email).run();
        return id;
      };
      const claim = (accountId: string, secret = invite.token, inviteId = invite.inviteId) => inDO(h.id, async t => {
        const res = await t.fetch(new Request('https://tendril.internal/claim/invite', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ account_id: accountId, invite_id: inviteId, secret }),
        }));
        return { status: res.status, body: await res.json() as any };
      });
      const intruder = await account('intruder@evil.test');
      expect((await claim(intruder)).body.error.code).toBe('invite_email_mismatch');
      const boss = await account('boss@acme.test');
      expect((await claim(boss, 'cd'.repeat(32))).body.error.code).toBe('invite_link_invalid');
      const first = await claim(boss);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ role: 'guest', branch: 'supervisor' });
      // The guest's page tells its Worker to redeem the invite on the log, not to self-admit
      const guestPage = await inDO(h.id, t => t.db.get<string | null>(`link_invite:${t.db.get<string>(`invite_link:${invite.inviteId}`, '')}`, null));
      expect(guestPage).toBe(invite.inviteId);
      // The device redeems it with the invite's role; the account that used it may open the page again
      const device = createLogIdentity();
      const guest = await LogApplicationSession.open({ genesis, identity: device, host: client(h, true), store: new MemoryBytesStore(), syncIntervalMs: 0,
        sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
      try {
        await guest.join({ inviteToken: invite.token });
        expect(guest.can('write')).toBe(false);
        expect(guest.can('read')).toBe(true);
      } finally { await guest.close(); }
      expect((await claim(boss)).status).toBe(200);
      expect((await claim(await account('boss@acme.test'))).body.error.code).toBe('invite_exhausted');
      await app.sync();
      const second = await app.createInvite({ role: 'writer', maxUses: 1, expiresAtMs: Date.now() + 86_400_000 });
      await app.revokeInvite(second.inviteId);
      expect((await claim(boss, second.token, second.inviteId)).body.error.code).toBe('invite_revoked');
    } finally { await app.close(); }
  });

  it('serves the release the page log settles, from files stored ahead of it', async () => {
    const h = await create();
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(client(h), {
      creator: owner,
      domains: [{ domain: 'app', label: 'public', isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
    });
    const html = new TextEncoder().encode('<!doctype html><html><head><title>log release</title></head><body><p>served from the page log</p></body></html>');
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', html))].map(b => b.toString(16).padStart(2, '0')).join('');
    const asJson = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(await (await req(`${logBase(h)}/assets`, asJson({ have: [hash] }))).json()).toEqual({ missing: [hash] });
    const up = await req(`${logBase(h)}/assets`, asJson({ assets: [{ hash, bytes: btoa(String.fromCharCode(...html)), type: 'text/html' }] }));
    expect(up.status).toBe(200);
    expect(await (await req(`${logBase(h)}/assets`, asJson({ have: [hash] }))).json()).toEqual({ missing: [] });
    // A visitor does not upload release files
    expect((await req(`${logBase(h)}/assets`, { ...asJson({ have: [hash] }), anonymous: true })).status).toBe(401);
    const app = await LogApplicationSession.open({ genesis, identity: owner, host: client(h), store: new MemoryBytesStore(), syncIntervalMs: 0,
      // Inside workerd the sandbox takes the bundled module (it cannot fetch one by URL)
      sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
    try {
      await app.publishRelease({ treeRoot: `cas:sha256-${'a'.repeat(64)}`, entry: 'index.html', files: { 'index.html': { hash, size: html.byteLength, type: 'text/html' } } });
      const page = await req(h.page_url);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('served from the page log');
      // Withdrawn: the page no longer serves it
      await app.unpublishRelease('main');
      expect(await (await req(h.page_url)).text()).not.toContain('served from the page log');
    } finally {
      await app.close();
    }
  });

  it('sequences concurrent writers one at a time and keeps every accepted write', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(api, {
      creator: owner,
      domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }],
    });
    const writers = Array.from({ length: 4 }, () => createLogIdentity());
    for (const w of writers) await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: w.publicKeyHex, role: 'writer' });
    const sessions = writers.map(w => new LogSession({
      logId: genesis.logId, identity: w, host: client(h, true), domains: genesis.domains, programs: [notes],
      initialBindings: [{ domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] }],
    }));
    for (const [i, s] of sessions.entries()) {
      for (let n = 0; n < 3; n++) await s.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { i, n }, authorTimeMs: Date.now() });
    }
    const pushed = await Promise.all(sessions.map(s => s.syncWithHost()));
    expect(pushed.reduce((sum, r) => sum + r.pushedCount, 0)).toBe(12);
    const pulled = await api.pullAfter(genesis.logId, 'feed', 0);
    expect(pulled.entries).toHaveLength(12);
    expect(new Set(pulled.entries.map(e => e.position)).size).toBe(12);
  });

  it('answers a public pull from the edge cache, and checks a write at the router without trusting a visitor', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(api, {
      creator: owner,
      domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }],
    });
    const visitor = client(h, true);
    const writer = new LogSession({
      logId: genesis.logId, identity: owner, host: visitor, domains: genesis.domains, programs: [notes],
      initialBindings: [{ domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    const write = async (n: number) => {
      await writer.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n }, authorTimeMs: Date.now() + n });
      expect((await writer.syncWithHost()).pushedCount).toBe(1);
    };
    for (let n = 0; n < 3; n++) await write(n);
    // A forged signature (a settled fact's time changed under its old signature) is refused: the
    // router gives no receipt for it, and a visitor's own x-tendril-* header never reaches the page
    const settled = (await visitor.pullAfter(genesis.logId, 'feed', 0)).entries[0]!.publicFact!;
    const forged = { ...settled, authorTime: (settled.authorTime ?? 0) + 1 };
    const refused = await visitor.submitEntry(genesis.logId, { domain: 'feed', publicFact: forged }).catch((e: Error) => ({ ok: false as const, code: e.message }));
    expect(refused.ok).toBe(false);

    const origin = new URL(h.page_url).origin;
    const get = (search: string) => req(`${logBase(h)}/pullAfter?${search}`, { anonymous: true, headers: { Origin: origin } });
    const a = `a=${encodeURIComponent(encodeLogWire([genesis.logId, 'feed', 0]))}`;
    const first = await get(`${a}&s=ring.1.0`);
    expect(first.headers.get('cache-control')).toBe('public, max-age=30');
    expect((decodeLogWire(await first.text()) as { result: { entries: unknown[] } }).result.entries).toHaveLength(3);
    await write(3);
    // The same pull, after a write: the edge cache answers it without the page object
    const again = await get(`${a}&s=ring.1.0`);
    expect((decodeLogWire(await again.text()) as { result: { entries: unknown[] } }).result.entries).toHaveLength(3);
    // A pull naming a later notice reaches the page and sees the write
    const later = await get(`${a}&s=ring.2.0`);
    expect((decodeLogWire(await later.text()) as { result: { entries: unknown[] } }).result.entries).toHaveLength(4);
    // Without a notice, the last page is not kept
    expect((await get(a)).headers.get('cache-control')).toBe('no-store');
    // The client sends public pulls as GETs
    expect((await visitor.pullAfter(genesis.logId, 'feed', 0)).entries).toHaveLength(4);
  });

  it('sweeps log content no checkpoint retains only when a checkpoint released some, from the daily cleanup', async () => {
    const h = await create();
    const owner = createLogIdentity({ accountId: h.account! });
    await createLog(client(h), { creator: owner, domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }] });
    expect(await inDO(h.id, t => sweepPageLogContent(t))).toBe(0);
    const swept = await inDO(h.id, async t => {
      t.db.set('log_sweep_due', true);
      const n = await sweepPageLogContent(t);
      return { n, due: t.db.get('log_sweep_due', false) };
    });
    expect(swept.due).toBe(false);
    expect(swept.n).toBeGreaterThanOrEqual(0);
  });

  it('hands a page log of several pages to another page after a takeover; the old page stops sequencing it', async () => {
    const from = await create();
    const to = await create();
    const owner = createLogIdentity({ accountId: from.account! });
    const governors = [createLogIdentity(), createLogIdentity()];
    const genesis = await createLog(client(from), {
      creator: owner,
      domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }],
      takeover: { governedSigners: governors.map(g => g.publicKeyHex), governedThreshold: 2 },
    });
    // About 2.4 MiB of entries: more than one export page
    const writer = new LogSession({
      logId: genesis.logId, identity: owner, host: client(from, true), domains: genesis.domains, programs: [notes],
      initialBindings: [{ domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    const blob = 'x'.repeat(150_000);
    for (let i = 0; i < 16; i++) await writer.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { i, blob }, authorTimeMs: Date.now() });
    expect((await writer.syncWithHost()).pushedCount).toBe(16);

    // A visitor may not export the log; a governed signer may
    await expect(client(from, true).exportLog(
      signHostRequest({ action: 'export_log', logId: genesis.logId, body: {}, issuedAtMs: Date.now(), signer: createLogIdentity() }),
    )).rejects.toThrow(/REQUEST_UNAUTHORIZED/);
    const takeover = (t: { anchor: Parameters<typeof createTakeover>[0]['transfer']['anchor']; domainTips: Parameters<typeof createTakeover>[0]['transfer']['domainTips']; successorHex: string }) =>
      createTakeover({ transfer: t, successorHex: t.successorHex, signers: governors });

    // Only the destination page's owner adopts it, into a page with no log yet
    await expect(transferLog({ from: client(from, true), to: client(to, true), logId: genesis.logId, exporter: governors[0]!, takeover }))
      .rejects.toThrow();
    let pages = 0;
    const handed = await transferLog({
      from: client(from, true), to: client(to), logId: genesis.logId, exporter: governors[0]!, takeover,
      onProgress: () => void pages++,
    });
    expect(pages).toBeGreaterThan(2);
    // Anyone may tell the old page (transferLog did): from then on it serves the chain and sequences nothing
    expect(handed.notified).toBe(true);
    await expect(transferLog({ from: client(from, true), to: client(to), logId: genesis.logId, exporter: governors[0]!, takeover }))
      .rejects.toThrow();
    const boot = await client(to, true).boot({ logId: genesis.logId });
    expect(boot.authorityStatement.epoch).toBe(2);
    expect(boot.takeovers).toHaveLength(1);
    expect((await client(to, true).pullAfter(genesis.logId, 'feed', 0)).entries).toHaveLength(16);
    expect((await client(from, true).takeoversOf(genesis.logId))).toHaveLength(1);
    const session = new LogSession({
      logId: genesis.logId, identity: owner, host: client(from, true), domains: genesis.domains, programs: [notes],
      initialBindings: [{ domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text: 'late' }, authorTimeMs: Date.now() });
    // The write waits (retryable) rather than failing: the old page names the new sequencer
    expect((await session.syncWithHost()).rejected).toMatchObject([{ code: 'LOG_HANDED_OVER' }]);
    const moved = new LogSession({
      logId: genesis.logId, identity: owner, host: client(to, true), domains: genesis.domains, programs: [notes],
      initialBindings: [{ domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    await moved.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text: 'moved' }, authorTimeMs: Date.now() });
    expect((await moved.syncWithHost()).pushedCount).toBe(1);
  });
  it('gives a page whose host copy was deleted its own log back from an administrator\'s full replica, and nothing else', async () => {
    const h = await create();
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(client(h), {
      creator: owner,
      domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }],
    });
    const logId = genesis.logId;
    const replica = (identity: LogPrincipalIdentity, store: MemoryBytesStore) => LogSession.open({
      logId, identity, host: client(h, true), domains: genesis.domains, programs: [notes], store,
      initialBindings: [{ domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    const ownerStore = new MemoryBytesStore(), strangerStore = new MemoryBytesStore();
    const writer = await replica(owner, ownerStore);
    for (const text of ['one', 'two']) await writer.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text }, authorTimeMs: Date.now() });
    expect((await writer.syncWithHost()).pushedCount).toBe(2);
    await writer.flush();
    // A stranger reads the public log whole: it holds the history, but administers nothing
    const stranger = createLogIdentity();
    const reader = await replica(stranger, strangerStore);
    await reader.syncWithHost();
    await reader.flush();

    // Archive, delete the host copy, restore the page: it waits for its log
    await apiJson(h, 'POST', 'archive', undefined, 200);
    const bulk = (action: string) => dashboard(h, '/api/account/pages/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: [h.id] }) });
    expect((await (await bulk('delete_host_data')).json() as any).results[0]).toMatchObject({ ok: true, lifecycle: 'host_data_deleted' });
    expect((await (await bulk('restore')).json() as any).results[0]).toMatchObject({ ok: true });
    const pageInfo = async () => (await req(`${logBase(h)}/page`)).json() as Promise<{ logId: string | null; restoreLogId?: string }>;
    expect(await pageInfo()).toMatchObject({ logId: null, restoreLogId: logId });
    await expect(client(h, true).genesisOf(logId)).rejects.toThrow(/LOG_NOT_FOUND/u);
    // Nobody opens a new log over the lost one
    await expect(createLog(client(h), { creator: owner })).rejects.toThrow(/PAGE_LOG_RESTORING/u);
    // Another log is never restored onto the page; Home's proxy restores nothing
    const restoreRequest = (id: string, step: 'begin' | 'complete') => signHostRequest({ action: 'restore_log', logId: id, body: { step }, issuedAtMs: Date.now(), signer: owner });
    const other = 'f'.repeat(64);
    await expect(client(h, true).beginRestore({ genesis: { ...genesis, logId: other }, takeovers: [], request: restoreRequest(other, 'begin') }))
      .rejects.toThrow(/RESTORE_REFUSED: this page lost another log/u);
    await expect(inDO(h.id, async t => (await (await import('../src/log-service')).handleOwnerLogProxy(t,
      new Request('https://tendril.internal/account/log/completeRestore', { method: 'POST', body: encodeLogWire([logId, restoreRequest(logId, 'complete')]) }), 'completeRestore', h.account!)).status))
      .resolves.toBe(404);

    // The stranger's replica stages the history, but only an administrator opens it
    const strangerAgain = await replica(stranger, strangerStore);
    expect(strangerAgain.canRestoreHost).toBe(true);
    await expect(strangerAgain.restoreHost()).rejects.toThrow(/RESTORE_UNAUTHORIZED/u);
    expect((await pageInfo()).logId).toBeNull();
    // The owner's replica resumes it and opens it: the page names its log again
    const restored = await (await replica(owner, ownerStore)).restoreHost();
    expect(restored.restored).toBe(true);
    expect(await pageInfo()).toEqual(expect.objectContaining({ logId }));
    expect((await pageInfo()).restoreLogId).toBeUndefined();
    expect((await client(h, true).pullAfter(logId, 'feed', 0)).entries).toHaveLength(2);
    // It goes on from there
    const after = await replica(owner, ownerStore);
    await after.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text: 'three' }, authorTimeMs: Date.now() });
    expect((await after.syncWithHost()).pushedCount).toBe(1);
    expect((await client(h, true).pullAfter(logId, 'feed', 0)).entries).toHaveLength(3);
    // Restoring it again is refused by the page: it holds its log
    await expect(client(h, true).beginRestore({ genesis: { ...genesis, logId: other }, takeovers: [], request: restoreRequest(other, 'begin') }))
      .rejects.toThrow(/RESTORE_REFUSED: this page has another log/u);

    // A log its administrators delete is not brought back by a device that kept it
    const deleted = await client(h, true).deleteLog(signHostRequest({ action: 'delete_log', logId, body: {}, issuedAtMs: Date.now(), signer: owner }));
    expect(deleted.deletedLogId).toBe(logId);
    expect(await pageInfo()).toMatchObject({ logId: null, deletedLogId: logId });
    await expect((await replica(owner, ownerStore)).restoreHost()).rejects.toThrow(/RESTORE_REFUSED/u);
  });
  it('starts a page over with a new log when its owner gives up on a lost log no device holds', async () => {
    const h = await create();
    const owner = createLogIdentity({ accountId: h.account! });
    const genesis = await createLog(client(h), {
      creator: owner,
      domains: [{ domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' }],
    });
    const lost = genesis.logId;
    await apiJson(h, 'POST', 'archive', undefined, 200);
    const bulk = async (action: string) => ((await (await dashboard(h, '/api/account/pages/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: [h.id] }) })).json()) as any).results[0];
    expect(await bulk('delete_host_data')).toMatchObject({ ok: true, lifecycle: 'host_data_deleted' });
    expect(await bulk('restore')).toMatchObject({ ok: true, lifecycle: 'restoring' });
    const pageInfo = async () => (await req(`${logBase(h)}/page`)).json() as Promise<{ logId: string | null; restoreLogId?: string; deletedLogId?: string }>;
    expect(await pageInfo()).toMatchObject({ logId: null, restoreLogId: lost });
    // No device holds it: the owner starts over (the dashboard's action, or the agent API's restore with start_over)
    const started = await apiJson(h, 'POST', 'restore', { start_over: true }, 200);
    expect(started).toMatchObject({ startedOver: true, abandonedLogId: lost, lifecycle: 'active' });
    const info = await pageInfo();
    expect(info.restoreLogId).toBeUndefined();
    expect(info).toMatchObject({ logId: null, deletedLogId: lost });
    // A new log opens; the lost one can no longer come back as this page's log
    const fresh = await createLog(client(h), { creator: owner });
    expect(fresh.logId).not.toBe(lost);
    expect((await pageInfo()).logId).toBe(fresh.logId);
    // Nothing left to start over
    expect(await bulk('start_over')).toMatchObject({ ok: false, error: { code: 'nothing_to_start_over' } });
  });
});
