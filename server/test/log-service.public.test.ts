import { NotarySignalRoom } from '../src/notary-signals';
import { describe, expect, it, vi } from 'vitest';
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
  decodeLogValue,
  decodeLogWire,
  encodeLogValue,
  encodeLogWire,
  LOG_SIGNAL_PROTOCOL,
  LOG_WIRE_TYPE,
  type LogServiceApi,
  LogApplicationSession,
  MemoryBytesStore,
} from '@chronolog/peer-session/log-service';
import '../src/quickjs';
import { CHRONOLOG_PROTOCOL, createAuthorityEntry, signHostRequest, signLogSignalFrame } from '@chronolog/peer-session';
import { isUngrantedAccount, noteAuthorityMark, refuseOpenLog, signalHostWarm, signalViews } from '../src/log-service';
import { firstCentralAccess } from '../../session/log-central-access.ts';
import { hostAnchorsLog, refuseSettlement, testSettlementWindows } from '../src/log-anchors';
import { api, apiJson, create, dashboard, inDO, req, type Handle } from './helpers';

const notes = {
  hash: 'a'.repeat(64),
  reduce: (state: unknown, _command: string, input: unknown) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

/** A signed signal frame on topic `ping` from `who`. */
/** A signed `ping` frame, to the topic's group or (`to`: the recipient's whole key) to one device. */
function signalFrame(logId: string, who: LogPrincipalIdentity, seq: number, to: LogPrincipalIdentity['id'] | null = null): Uint8Array {
  const issuedAtMs = Date.now();
  return signLogSignalFrame(who.signingSeed, {
    logId, author: who.id, session: 'ab'.repeat(16), seq, issuedAtMs, expiresAtMs: issuedAtMs + 30_000,
    topic: 'ping', to, body: { kind: 'clear', text: '{"hi":1}' },
  }).bytes;
}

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
  it("lets an agent open a page log with its key groups' policies, never with grants on the page", () => {
    const service = 'b'.repeat(64);
    const open = (assertions: Record<string, unknown>[], besides?: Parameters<typeof refuseOpenLog>[4]) => refuseOpenLog({
      genesis: { trustedIssuers: [service], signers: { devices: [] } },
      facts: [{ parts: assertions.map(a => ({ kind: 'assertion', ...a })) }],
    }, 'agent:a1', service, 'host', besides);
    const key = createLogIdentity();
    const wrapKeyHex = Array.from(key.wrapPublicKey, byte => byte.toString(16).padStart(2, '0')).join('');
    expect(open([{ relation: 'wrap_key', wrapKeyHex }, { relation: 'display_name', displayName: 'maker' }, { relation: 'seat_secret', changingHex: 'a'.repeat(64), lastingHex: null }])).toBeNull();
    expect(open([{ relation: 'member_wrap_key', principalHex: key.publicKeyHex, wrapKeyHex }])).toBe('an agent opening a page log may not state member_wrap_key');
    // The programs of its topics, and its own place among the page's agents, no other account's
    expect(open([{ relation: 'bind', topic: 'notes', programHash: 'c'.repeat(64) }, { relation: 'group_member', group: 'grp:agents', member: 'acct:agent:a1' }])).toBeNull();
    for (const member of [{ member: 'acct:agent:a2' }, { member: 'acct:owner' }, { member: 'acct:agent:a1', remove: true }, { member: 'acct:agent:a1', group: 'grp:owners' }]) {
      expect(open([{ relation: 'group_member', group: 'grp:agents', ...member }])).toBe('an agent opening a page log may not state group_member');
    }
    // The host's own keyring goes on just as the host offers it, and no other key does
    const offered = { keyring: key.publicKeyHex, wrapKey: wrapKeyHex }, admitted = firstCentralAccess(offered)!.assertions as never as Record<string, unknown>[];
    expect(admitted.map(a => a.relation)).toEqual(['admit', 'grant', 'member_wrap_key']);
    expect(open(admitted, { central: offered })).toBeNull();
    expect(open(admitted)).toBe('an agent opening a page log may not state admit');
    expect(open(admitted, { central: { ...offered, keyring: createLogIdentity().publicKeyHex } })).toBe('an agent opening a page log may not state admit');
    expect(open([{ ...admitted[0], keyringScope: 'home' }], { central: offered })).toBe('an agent opening a page log may not state admit');
    expect(open([{ ...admitted[1], role: 'owner' }], { central: offered })).toBe('an agent opening a page log may not state grant outside its key groups');
    // So does the keyring sealed to the owner's Home
    const homes = [{ ...admitted[0], keyringScope: 'home', hostHeld: false }, { ...admitted[1], role: 'owner' }, admitted[2]!];
    expect(open(homes, { homeKeyring: key.publicKeyHex })).toBeNull();
    expect(open(homes, { homeKeyring: createLogIdentity().publicKeyHex })).toBe('an agent opening a page log may not state admit');
    expect(open([homes[2]!], { homeKeyring: createLogIdentity().publicKeyHex })).toBe('an agent opening a page log may not state member_wrap_key');
    // The page goes by its owner's Home for people's roles, by no other log and with no other roles
    const home = 'd'.repeat(64), rule = { age: null, at: [['seats'], ['audience'], ['registers']], from: null, need: null, of: [Uint8Array.from({ length: 32 }, () => 0xdd), 'authority'], old: null, sample: null, stronger: 'follow', who: null };
    const follows = [{ relation: 'source', name: 'home', rule }, { relation: 'grant', subject: 'from:home/owner', role: 'admin', target: 'page' }, { relation: 'grant', subject: 'from:home/reader', role: 'reader', target: 'page' },
      { relation: 'revoke_grant', subject: '@signed-in', role: 'reader', target: 'page' }];
    expect(open(follows, { follows: { home } })).toBeNull();
    for (const stated of follows) expect(open([stated])).toContain('may not state');
    expect(open([follows[0]!], { follows: { home: 'e'.repeat(64) } })).toBe('an agent opening a page log may not state source');
    expect(open([{ ...follows[0], rule: { ...rule, who: [Uint8Array.of(1)] } }], { follows: { home } })).toBe('an agent opening a page log may not state source');
    expect(open([{ ...follows[0], name: 'roster' }], { follows: { home } })).toBe('an agent opening a page log may not state source');
    for (const other of [{ role: 'owner' }, { subject: 'from:roster/owner' }, { subject: 'from:home/anyone' }]) expect(open([{ ...follows[1], ...other }], { follows: { home } })).toContain('may not state grant');
    // A declared group (session/log-groups.mjs): who holds its key, and nothing it inherits
    expect(open([{ relation: 'target_policy', target: 'keys:notes', inherit: false }, { relation: 'grant', subject: 'acct:owner', role: 'reader', target: 'keys:notes' }])).toBeNull();
    expect(open([{ relation: 'grant', subject: '@anyone', role: 'writer', target: 'page' }])).toBe('an agent opening a page log may not state grant outside its key groups');
    expect(open([{ relation: 'target_policy', target: 'topic:/', inherit: false }])).toBe('an agent opening a page log may not state target_policy outside its key groups');
    // The page's first release, from an agent that may publish it
    const release = { relation: 'release', branch: 'main', treeRoot: `cas:sha256-${'a'.repeat(64)}`, entry: 'index.html', files: {} };
    expect(open([release], { publish: true })).toBeNull();
    expect(open([release])).toBe('an agent opening a page log may not state release');
    expect(open([release, { relation: 'grant', subject: '@anyone', role: 'writer', target: 'page' }], { publish: true })).toBe('an agent opening a page log may not state grant outside its key groups');
    expect(open([{ relation: 'quorum', quorum: null }])).toBe('an agent opening a page log may not state quorum');
  });

  it("lets a Home's log start with its maker's device among signers, a person's", () => {
    const service = 'b'.repeat(64), maker = createLogIdentity(), other = createLogIdentity();
    const open = (devices: readonly LogPrincipalIdentity['id'][], home: boolean, accountId = 'acct-1') => refuseOpenLog({
      genesis: { trustedIssuers: [service], creator: maker.id, signers: { devices } }, facts: [],
    }, accountId, service, 'host', { home });
    expect(open([maker.id], true)).toBeNull();
    expect(open([], false)).toBeNull();
    for (const list of [[], [other.id]]) expect(open(list, true)).toBe("a Home's signers start with the device that opens it");
    for (const account of ['agent:a1', 'mcp:g1']) expect(open([maker.id], true, account)).toBe("a Home is opened by one of its owner's devices, never by an agent");
  });

  it('advertises the methods it serves', async () => {
    const h = await create();
    const res = await req(`${logBase(h)}/capabilities`);
    expect(res.status).toBe(200);
    const cap = await res.json() as { tier: string; methods: string[]; hosting: string };
    expect(cap.tier).toBe('worker');
    expect(cap.hosting).toBe('persistent');
    expect(cap.methods).toContain('submitEntries');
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
    const owner = createLogIdentity();
    await expect(createLog(client(h, true), { creator: owner, creatorAccountId: h.account! })).rejects.toThrow();
    // A page log trusts sign-ins from this page's service only: another issuer could attest anyone as the owner
    await expect(createLog(client(h), { creator: owner, creatorAccountId: h.account!, trustedIssuers: [createLogIdentity().publicKeyHex] })).rejects.toThrow(/trusts sign-ins from this page's service only/u);
    const genesis = await createLog(client(h), { creator: owner, creatorAccountId: h.account! });
    expect(genesis.creatorAccountId).toBe(h.account);
    await expect(createLog(client(h), { creator: owner, creatorAccountId: h.account! })).rejects.toThrow();
    // Every other method is open to visitors: their signatures carry the authority
    expect((await client(h, true).genesisOf(genesis.logId)).logId).toBe(genesis.logId);
  });

  it('serves sessions over HTTP and goes on from its tables after a wake, replaying nothing', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const member = createLogIdentity();
    const group = 'e'.repeat(64);
    const key = generateEpochKey();
    const memberPseudonym = createPseudonym();
    const genesis = await createLog(api, {
      creator: owner, creatorAccountId: h.account!,
      settings: { team: { readers: { group }, authorTime: 'sealed' } },
      initialGroups: [groupEpoch(group, key, [memberPseudonym.publicKey])],
    });
    const box = (who: LogPrincipalIdentity) => sealGroupLockbox({
      logId: genesis.logId, group, epochKey: key,
      recipientHex: who.id, recipientWrapPublicKey: who.wrapPublicKey, pseudonymSeed: memberPseudonym.seed,
    });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: member.id, role: 'writer', lockboxes: [await box(member)] });

    const session = new LogSession({
      logId: genesis.logId,
      identity: member,
      host: client(h, true),
      genesis,
      programs: [notes],
      initialBindings: [
        { topic: 'feed', programHash: notes.hash, initialState: [] },
        { topic: 'team/notes', programHash: notes.hash, initialState: [] },
      ],
    });
    expect((await session.bootFromHost()).unwrappedLockboxCount).toBe(1);
    await session.authorCommand({ topic: 'team/notes', command: 'add', input: { text: 'hidden' }, authorTimeMs: Date.now() });
    await session.authorCommand({ topic: 'feed', command: 'add', input: { text: 'public' }, authorTimeMs: Date.now() });
    expect(await session.syncWithHost()).toMatchObject({ pushedCount: 2, rejected: [] });
    const live = await api.boot({ logId: genesis.logId });

    // A woken object opens the service again from its own tables
    const woken = await inDO(h.id, async t => {
      const { openStatelessLogHost } = await import('../src/notary-log');
      const boot = await openStatelessLogHost(t.env, t.tid).boot({ logId: genesis.logId });
      return encodeLogWire(boot.deltaEntries);
    });
    expect(woken).toBe(encodeLogWire(live.deltaEntries));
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
    await createLog(client(h), { creator: createLogIdentity(), creatorAccountId: h.account! });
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
    const owner = createLogIdentity();
    const genesis = await createLog(client(h), { creator: owner, creatorAccountId: h.account! });
    const device = createLogIdentity();
    const attested = await req(`${logBase(h)}/attest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: device.publicKeyHex }) });
    expect(attested.status).toBe(200);
    expect(await attested.json()).toMatchObject({ groups: ['google-domain:acme.com'] });

    const settle = async (assertions: Parameters<typeof createAuthorityEntry>[0]['assertions']) => {
      const { entry, keys } = createAuthorityEntry({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions });
      const [res] = await client(h).submitEntries(genesis.logId, { domain: 'authority', items: [{ entry, keys }] });
      expect(res).toMatchObject({ ok: true });
    };
    await settle([{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }]);
    await settle([{ relation: 'grant', subject: 'org:github-team:acme/core', role: 'writer', target: 'page' }]);
    const mirrored = () => inDO(h.id, t => ({ readers: t.db.get('open_readers', false), writers: t.db.get('open_writers', false), rules: t.db.get('onlog_group_rules', null) }));
    expect(await mirrored()).toEqual({ readers: true, writers: false, rules: [{ ruleId: 'github-team-acme-core', group: 'github-team:acme/core', role: 'writer' }] });
    expect((await env.ACCOUNTS.prepare('SELECT open_readers FROM tendrils WHERE id = ?').bind(h.id).first<{ open_readers: number }>())?.open_readers).toBe(1);
    await settle([{ relation: 'grant', subject: '@anyone', role: 'writer', target: 'page' }, { relation: 'revoke_grant', subject: '@anyone', role: 'reader', target: 'page' }]);
    await settle([{ relation: 'revoke_grant', subject: 'org:github-team:acme/core', role: 'writer', target: 'page' }]);
    // Anyone writing reads too: grants are a union
    expect(await mirrored()).toEqual({ readers: true, writers: true, rules: [] });
  });

  it('tells a page Worker its log, its service keys, who anchors it and who is asking', async () => {
    const h = await create();
    const page = async (anonymous: boolean) => {
      const res = await req(`${logBase(h)}/page`, { ...(anonymous ? { anonymous: true, headers: { Origin: new URL(h.page_url).origin } } : {}) });
      expect(res.status).toBe(200);
      return res.json() as Promise<{ logId: string | null; issuerPublicKeyHex: string; anchorKeyHex: string; finality: string; accountId: string | null; role: string | null }>;
    };
    const before = await page(false);
    expect(before).toMatchObject({ logId: null, accountId: h.account, role: 'owner', finality: 'host' });
    expect(before.issuerPublicKeyHex).toMatch(/^[0-9a-f]+$/);
    expect(before.anchorKeyHex).toBe(before.issuerPublicKeyHex);
    // A host that is not a test host names no windows of its own: pages take the default
    expect(before).not.toHaveProperty('settlementWindows');
    const genesis = await createLog(client(h), { creator: createLogIdentity(), creatorAccountId: h.account! });
    expect((await page(false)).logId).toBe(genesis.logId);
    expect(await page(true)).toMatchObject({ logId: genesis.logId, accountId: null, role: null, issuerPublicKeyHex: before.issuerPublicKeyHex, anchorKeyHex: before.anchorKeyHex });
  });

  it('finds the host among weighted signers: an owners page refuses the log, and the host anchors it', () => {
    const host = 'ab'.repeat(32), other = 'cd'.repeat(32);
    const genesis = (keys: unknown[]) => ({ settings: { '/': { order: { verifier: 'anchor-quorum', policy: { signers: { keys }, quorum: 1 } } } } }) as unknown as Parameters<typeof hostAnchorsLog>[0];
    for (const keys of [[host], [{ key: host, weight: 2 }], [other, { key: host, weight: 3 }]]) {
      expect(hostAnchorsLog(genesis(keys), host)).toBe(true);
      expect(refuseSettlement(genesis(keys), host, 'owners')).toMatch(/keeps its host out of finality/);
    }
    expect(hostAnchorsLog(genesis([{ key: other, weight: 2 }]), host)).toBe(false);
    expect(refuseSettlement(genesis([other]), host, 'owners')).toBeNull();
  });

  it('gives page logs a test host\'s short windows only on a loopback origin: production and staging keep the default', () => {
    const windows = JSON.stringify({ quietMs: 30_000, intervalMs: 1_000 });
    for (const base of ['https://service.localhost:8790', 'http://127.0.0.1:8787', 'https://localhost'])
      expect(testSettlementWindows({ PUBLIC_BASE: base, TEST_PAGE_SETTLEMENT_JSON: windows })).toEqual({ quietMs: 30_000, intervalMs: 1_000 });
    // A deployed host ignores the setting, whatever its configuration says
    for (const base of ['https://tendriller.dev', 'https://staging.tendriller.dev', 'https://localhost.example.com', 'https://evil.localhost.example'])
      expect(testSettlementWindows({ PUBLIC_BASE: base, TEST_PAGE_SETTLEMENT_JSON: windows })).toBeNull();
    expect(testSettlementWindows({ PUBLIC_BASE: 'https://service.localhost' })).toBeNull();
    // A test host that names windows outside the bounds fails loudly instead of using the default
    for (const bad of [{ quietMs: 0, intervalMs: 1_000 }, { quietMs: 30_000 }, { quietMs: 1.5e3, intervalMs: 5 }, { quietMs: '30000', intervalMs: 1_000 }])
      expect(() => testSettlementWindows({ PUBLIC_BASE: 'https://service.localhost', TEST_PAGE_SETTLEMENT_JSON: JSON.stringify(bad) })).toThrow(/TEST_PAGE_SETTLEMENT_JSON/u);
  });

  it('pushes relayed signals to hibernating signal sockets, allows public read-only watches, and refuses outsiders on private logs or sends', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const reader = createLogIdentity();
    const outsider = createLogIdentity();
    const genesis = await createLog(api, { creator: owner, creatorAccountId: h.account! });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: reader.publicKeyHex, role: 'reader' });
    const other = createLogIdentity();
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: other.publicKeyHex, role: 'reader' });
    const watch = async (handle: typeof h, logId: string, who: LogPrincipalIdentity) => {
      const res = await req(`${logBase(handle)}/signals`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
      expect(res.status).toBe(101);
      const socket = res.webSocket!;
      const frames: unknown[] = [];
      const waiters: (() => void)[] = [];
      socket.addEventListener('message', event => { frames.push(decodeLogWire(String(event.data))); for (const w of waiters.splice(0)) w(); });
      socket.accept();
      socket.send(encodeLogWire(signHostRequest({ action: 'signal_poll', to: api.address, logId, body: { ring: null, after: 0 }, issuedAtMs: Date.now(), signer: who })));
      const next = async (n: number) => { while (frames.length < n) await new Promise<void>(resolve => waiters.push(resolve)); return frames[n - 1]; };
      // A frame goes out on the sender's own socket (the only way to send one), answered on it
      let relays = 0;
      const send = async (frame: Uint8Array, to: string | null = null) => {
        const relay = ++relays;
        socket.send(encodeLogWire({ relay, args: [logId, frame, to] }));
        for (let n = 1; ; n++) { const f = await next(n) as { relayed?: number; error?: string; result?: unknown }; if (f.relayed === relay) return f; }
      };
      return { socket, next, send };
    };
    const listening = await watch(h, genesis.logId, reader);
    expect(await listening.next(1)).toMatchObject({ signals: [] });
    const ownerSocket = await watch(h, genesis.logId, owner);
    const sent = signalFrame(genesis.logId, owner, 1);
    expect(await ownerSocket.send(sent)).toMatchObject({ result: { seq: expect.any(Number) } });
    expect(await listening.next(2)).toMatchObject({ signals: [{ topic: 'ping', payload: { f: sent }, from: owner.id }] });
    // Public-domain logs allow read-only signal watches but refuse outsider sends.
    const publicViewer = await watch(h, genesis.logId, outsider);
    expect(await publicViewer.next(1)).toMatchObject({ signals: [{ topic: 'ping', payload: { f: sent }, from: owner.id }] });
    expect(await publicViewer.send(signalFrame(genesis.logId, outsider, 1))).toMatchObject({ error: expect.stringMatching(/SIGNAL_(?:UNAUTHORIZED|AUTHOR_UNKNOWN)/u) });
    // A frame addressed to one member reaches that member only: pushed signals name keys by id
    const otherSocket = await watch(h, genesis.logId, other);
    expect(await otherSocket.next(1)).toMatchObject({ signals: [{ topic: 'ping' }] });
    const toReader = signalFrame(genesis.logId, owner, 2, reader.id);
    expect(await ownerSocket.send(toReader, reader.id)).toMatchObject({ result: { seq: expect.any(Number) } });
    expect(await listening.next(3)).toMatchObject({ signals: [{ payload: { f: toReader }, from: owner.id, to: reader.id }] });
    const toOther = signalFrame(genesis.logId, owner, 3, other.id);
    expect(await ownerSocket.send(toOther, other.id)).toMatchObject({ result: { seq: expect.any(Number) } });
    // The other member hears its own frame next, never the reader's; the reader hears nothing more
    expect(await otherSocket.next(2)).toMatchObject({ signals: [{ payload: { f: toOther }, to: other.id }] });
    const toAll = signalFrame(genesis.logId, owner, 4);
    expect(await ownerSocket.send(toAll)).toMatchObject({ result: { seq: expect.any(Number) } });
    expect(await listening.next(4)).toMatchObject({ signals: [{ payload: { f: toAll }, to: null }] });
    // A socket that connects later catches up from the ring alike: its own and the group's frames
    const late = await watch(h, genesis.logId, other);
    const caughtUp = (await late.next(1) as { signals: { payload: { f: Uint8Array } }[] }).signals.map(s => s.payload.f);
    expect(caughtUp).toContainEqual(toOther);
    expect(caughtUp).toContainEqual(toAll);
    expect(caughtUp).not.toContainEqual(toReader);
    late.socket.close();
    otherSocket.socket.close();
    publicViewer.socket.close();
    ownerSocket.socket.close();
    listening.socket.close();
    // Private-domain logs refuse outsider watches outright.
    const priv = await create();
    const privOwner = createLogIdentity();
    const privGenesis = await createLog(client(priv), { creator: privOwner, creatorAccountId: priv.account!, settings: { '/': { readers: { group: 'default' } } } });
    const refused = await watch(priv, privGenesis.logId, outsider);
    expect(await refused.next(1)).toMatchObject({ error: expect.stringMatching(/SIGNAL_UNAUTHORIZED/u) });
  });

  it('pushes and replays a guest only the public part of a change notice: no private domain, id or write count', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const member = createLogIdentity();
    const guest = createLogIdentity();
    const group = 'e'.repeat(64);
    const key = generateEpochKey();
    const memberPseudonym = createPseudonym();
    const genesis = await createLog(api, {
      creator: owner, creatorAccountId: h.account!,
      settings: { team: { readers: { group } } },
      initialGroups: [groupEpoch(group, key, [memberPseudonym.publicKey])],
    });
    const box = sealGroupLockbox({
      logId: genesis.logId, group, epochKey: key,
      recipientHex: member.id, recipientWrapPublicKey: member.wrapPublicKey, pseudonymSeed: memberPseudonym.seed,
    });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: member.id, role: 'writer', lockboxes: [await box] });
    type Notice = { topic: string; payload: Record<string, unknown> };
    const listen = async (who: LogPrincipalIdentity) => {
      const res = await req(`${logBase(h)}/signals`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
      expect(res.status).toBe(101);
      const socket = res.webSocket!;
      const frames: { signals?: Notice[]; error?: string }[] = [];
      socket.addEventListener('message', event => { frames.push(decodeLogWire(String(event.data)) as never); });
      socket.accept();
      socket.send(encodeLogWire(signHostRequest({ action: 'signal_poll', to: api.address, logId: genesis.logId, body: { ring: null, after: 0 }, issuedAtMs: Date.now(), signer: who })));
      await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0));
      expect(frames[0]!.error).toBeUndefined();
      const notices = () => frames.flatMap(f => f.signals ?? []).filter(s => s.topic === '$log').map(s => s.payload);
      return { socket, notices };
    };
    const guestSocket = await listen(guest), ownerSocket = await listen(owner);

    // One private and one public write
    const session = new LogSession({
      logId: genesis.logId, identity: member, host: client(h, true), genesis, programs: [notes],
      initialBindings: [
        { topic: 'feed', programHash: notes.hash, initialState: [] },
        { topic: 'team/notes', programHash: notes.hash, initialState: [] },
      ],
    });
    await session.bootFromHost();
    await session.authorCommand({ topic: 'team/notes', command: 'add', input: { text: 'hidden' }, authorTimeMs: Date.now() });
    await session.authorCommand({ topic: 'feed', command: 'add', input: { text: 'public' }, authorTimeMs: Date.now() });
    expect(await session.syncWithHost()).toMatchObject({ pushedCount: 2, rejected: [] });

    // The owner reads the log: its notices name the private domain's tags
    await vi.waitFor(() => expect(ownerSocket.notices().some(n => n.sealed !== undefined)).toBe(true));
    // Pushed to the guest: a mark and the public tags, nothing else
    await vi.waitFor(() => expect(guestSocket.notices().length).toBeGreaterThan(0));
    const onlyPublic = (notices: Record<string, unknown>[]) => {
      for (const n of notices) expect(Object.keys(n).sort()).toEqual(['entries', 'mark']);
      expect(notices.flatMap(n => (n.entries as string[] | null) ?? []).length).toBeGreaterThan(0);
      expect(JSON.stringify(notices)).not.toMatch(/team|[0-9a-f]{64}/u);
    };
    onlyPublic(guestSocket.notices());
    guestSocket.socket.close();
    ownerSocket.socket.close();
    // Replayed from the ring to a guest that connects later: the same
    const later = await listen(createLogIdentity());
    await vi.waitFor(() => expect(later.notices().length).toBeGreaterThan(0));
    onlyPublic(later.notices());
    later.socket.close();
  });

  it('relays frames sent on an answered signal socket as it relays requests, refusing a removed member on its next frame', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const member = createLogIdentity();
    const outsider = createLogIdentity();
    const genesis = await createLog(api, { creator: owner, creatorAccountId: h.account!, settings: { '/': { readers: { group: 'default' } } } });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: member.publicKeyHex, role: 'writer' });
    const watch = async (who: LogPrincipalIdentity) => {
      const res = await req(`${logBase(h)}/signals`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
      expect(res.status).toBe(101);
      const socket = res.webSocket!;
      const frames: Array<{ relayed?: number; result?: unknown; signals?: Array<{ topic: string }> }> = [];
      const waiters: (() => void)[] = [];
      let closed: number | null = null;
      socket.addEventListener('message', event => { frames.push(decodeLogWire(String(event.data)) as { relayed?: number; result?: unknown; signals?: Array<{ topic: string }> }); for (const w of waiters.splice(0)) w(); });
      socket.addEventListener('close', event => { closed = event.code; for (const w of waiters.splice(0)) w(); });
      socket.accept();
      const next = async (n: number) => { while (frames.length < n && closed === null) await new Promise<void>(resolve => waiters.push(resolve)); return frames[n - 1]; };
      const signals = async () => { const answers: typeof frames = []; for (const f of frames) if (f.relayed === undefined) answers.push(f); return answers; };
      socket.send(encodeLogWire(signHostRequest({ action: 'signal_poll', to: api.address, logId: genesis.logId, body: { ring: null, after: 0 }, issuedAtMs: Date.now(), signer: who })));
      expect(await next(1)).toMatchObject({ signals: [] });
      return { socket, frames, next, signals, closed: () => closed };
    };
    const sender = await watch(member), listener = await watch(owner);
    // A frame on the socket: answered on it, and pushed to the other listener
    const first = signalFrame(genesis.logId, member, 1);
    sender.socket.send(encodeLogWire({ relay: 1, args: [genesis.logId, first, null, [['ml-dsa-65', member.publicKey]]] }));
    expect(await sender.next(2)).toEqual({ relayed: 1, result: { ring: expect.any(String), seq: expect.any(Number) } });
    expect(await listener.next(2)).toMatchObject({ signals: [{ topic: 'ping', payload: { f: first }, from: member.id }] });
    // Refused as by request (an outsider's frame, a replay, another log): an error answer, the socket stays
    sender.socket.send(encodeLogWire({ relay: 2, args: [genesis.logId, signalFrame(genesis.logId, outsider, 1), null] }));
    expect(await sender.next(3)).toEqual({ relayed: 2, error: expect.stringMatching(/SIGNAL_(?:UNAUTHORIZED|AUTHOR_UNKNOWN)/u) });
    sender.socket.send(encodeLogWire({ relay: 3, args: [genesis.logId, first, null] }));
    expect(await sender.next(4)).toEqual({ relayed: 3, error: expect.stringMatching(/SIGNAL_REQUEST_REPLAYED/u) });
    sender.socket.send(encodeLogWire({ relay: 4, args: ['f'.repeat(64), signalFrame(genesis.logId, member, 2), null] }));
    expect(await sender.next(5)).toEqual({ relayed: 4, error: expect.stringMatching(/SIGNAL_UNAUTHORIZED/u) });
    expect(sender.closed()).toBe(null);
    // Each frame reads the authority mark the Worker committed, as the router does for a request
    await env.ACCOUNTS.prepare('UPDATE tendrils SET authority_mark = ? WHERE id = ?').bind('mark-from-d1', h.id).run();
    sender.socket.send(encodeLogWire({ relay: 5, args: [genesis.logId, signalFrame(genesis.logId, member, 2), null, [['ml-dsa-65', member.publicKey]]] }));
    expect(await sender.next(6)).toMatchObject({ relayed: 5, result: { seq: expect.any(Number) } });
    // The object reloaded under that mark already: naming it again keeps its copy
    expect(await inDO(h.id, t => { noteAuthorityMark(t, 'mark-from-d1'); return signalHostWarm(t); })).toBe(true);
    // The member removed through the Worker: its next frame on the open socket is refused (or its
    // socket closed, when a notice reached it first)
    const removal = createAuthorityEntry({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'revoke_device', principalHex: member.id }] });
    expect((await api.submitEntries(genesis.logId, { domain: 'authority', items: [removal] }))[0]?.ok).toBe(true);
    let id = 6, seq = 3;
    await vi.waitFor(async () => {
      if (sender.closed() !== null) return;
      const relay = id++;
      sender.socket.send(encodeLogWire({ relay, args: [genesis.logId, signalFrame(genesis.logId, member, seq++), null] }));
      await vi.waitFor(() => expect(sender.frames.some(f => f.relayed === relay) || sender.closed() !== null).toBe(true), { timeout: 2_000, interval: 20 });
      const answer = sender.frames.find(f => f.relayed === relay);
      if (answer === undefined) expect(sender.closed()).not.toBe(null);
      else expect(answer).toMatchObject({ error: expect.stringMatching(/SIGNAL_UNAUTHORIZED/u) });
    }, { timeout: 5_000, interval: 100 });
    // Anything but a relayed frame closes the socket
    listener.socket.send(encodeLogWire({ hello: true }));
    await listener.next(99);
    expect(listener.closed()).not.toBe(null);
    sender.socket.close();
  });

  it('closes a removed listener\'s signal socket with 4003 before pushing it anything more', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const member = createLogIdentity();
    const genesis = await createLog(api, { creator: owner, creatorAccountId: h.account!, settings: { '/': { readers: { group: 'default' } } } });
    await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: member.publicKeyHex, role: 'reader' });
    const watch = async (who: LogPrincipalIdentity) => {
      const res = await req(`${logBase(h)}/signals`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
      expect(res.status).toBe(101);
      const socket = res.webSocket!;
      const frames: Array<{ relayed?: number; result?: unknown; signals?: Array<{ topic: string }> }> = [];
      let closed: { code: number; reason: string } | null = null;
      socket.addEventListener('message', event => { frames.push(decodeLogWire(String(event.data)) as { relayed?: number; result?: unknown; signals?: Array<{ topic: string }> }); });
      socket.addEventListener('close', event => { closed = { code: event.code, reason: event.reason }; });
      socket.accept();
      socket.send(encodeLogWire(signHostRequest({ action: 'signal_poll', to: api.address, logId: genesis.logId, body: { ring: null, after: 0 }, issuedAtMs: Date.now(), signer: who })));
      await vi.waitFor(() => expect(frames[0]).toMatchObject({ signals: [] }), { timeout: 5_000, interval: 20 });
      return { socket, frames, closed: () => closed };
    };
    const listener = await watch(member), sender = await watch(owner);
    const pings = () => listener.frames.flatMap(f => (f.signals ?? []).filter((s: { topic: string }) => s.topic === 'ping'));
    // Heard while a member
    sender.socket.send(encodeLogWire({ relay: 1, args: [genesis.logId, signalFrame(genesis.logId, owner, 1), null] }));
    await vi.waitFor(() => expect(pings()).toHaveLength(1), { timeout: 5_000, interval: 20 });
    // Removed through the Worker: the next push for it re-checks and closes its socket instead
    const removal = createAuthorityEntry({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'revoke_device', principalHex: member.id }] });
    expect((await api.submitEntries(genesis.logId, { domain: 'authority', items: [removal] }))[0]?.ok).toBe(true);
    sender.socket.send(encodeLogWire({ relay: 2, args: [genesis.logId, signalFrame(genesis.logId, owner, 2), null] }));
    await vi.waitFor(() => expect(sender.frames.some(f => f.relayed === 2 && f.result)).toBe(true), { timeout: 5_000, interval: 20 });
    await vi.waitFor(() => expect(listener.closed()).toEqual({ code: 4003, reason: 'Signal access revoked' }), { timeout: 5_000, interval: 20 });
    expect(pings()).toHaveLength(1);
    sender.socket.close();
  });

  it('lets a granted agent join the page log as its agent account, and tells the owner its agents', async () => {
    const h = await create();
    const pageRes = await api(h, 'GET', 'log/page');
    expect(pageRes.status).toBe(200);
    const page = await pageRes.json() as { logId: string | null; accountId: string; role: string };
    expect(page).toMatchObject({ logId: null, accountId: `agent:${h.agent.id}`, role: 'agent', nowMs: expect.any(Number) });
    const device = createLogIdentity();
    expect((await api(h, 'POST', 'log/attest', { deviceHex: device.publicKeyHex })).status).toBe(404);
    await createLog(client(h), { creator: createLogIdentity(), creatorAccountId: h.account! });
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
    const owner = createLogIdentity();
    const genesis = await createLog(client(h), { creator: owner, creatorAccountId: h.account! });
    const app = await LogApplicationSession.open({ genesis, identity: owner, host: client(h), store: new MemoryBytesStore(), syncIntervalMs: 0 });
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
        return { status: res.status, body: await res.json() as { error: { code: string }; role?: string; branch?: string } };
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
      const guest = await LogApplicationSession.open({ genesis, identity: device, host: client(h, true), store: new MemoryBytesStore(), syncIntervalMs: 0 });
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
    const owner = createLogIdentity();
    const genesis = await createLog(client(h), {
      creator: owner, creatorAccountId: h.account!,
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
      });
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
    const owner = createLogIdentity();
    const genesis = await createLog(api, {
      creator: owner, creatorAccountId: h.account!,
    });
    const writers = Array.from({ length: 4 }, () => createLogIdentity());
    for (const w of writers) await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: w.publicKeyHex, role: 'writer' });
    const sessions = writers.map(w => new LogSession({
      logId: genesis.logId, identity: w, host: client(h, true), genesis, programs: [notes],
      initialBindings: [{ topic: 'feed', programHash: notes.hash, initialState: [] }],
    }));
    for (const [i, s] of sessions.entries()) {
      for (let n = 0; n < 3; n++) await s.authorCommand({ topic: 'feed', command: 'add', input: { i, n }, authorTimeMs: Date.now() });
    }
    const pushed = await Promise.all(sessions.map(s => s.syncWithHost()));
    expect(pushed.reduce((sum, r) => sum + r.pushedCount, 0)).toBe(12);
    const pulled = await api.pullAfter(genesis.logId, '/', '');
    expect(pulled.entries).toHaveLength(12);
    expect(new Set(pulled.entries.map(e => e.id)).size).toBe(12);
  });

  it('answers a public pull from the edge cache, and checks a write at the router without trusting a visitor', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const genesis = await createLog(api, {
      creator: owner, creatorAccountId: h.account!,
    });
    const visitor = client(h, true);
    const writer = new LogSession({
      logId: genesis.logId, identity: owner, host: visitor, genesis, programs: [notes],
      initialBindings: [{ topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    const write = async (n: number) => {
      await writer.authorCommand({ topic: 'feed', command: 'add', input: { n }, authorTimeMs: Date.now() + n });
      expect((await writer.syncWithHost()).pushedCount).toBe(1);
    };
    for (let n = 0; n < 3; n++) await write(n);
    // A forged signature (corrupted entry bytes) is refused: the
    // router gives no receipt for it, and a visitor's own x-tendril-* header never reaches the page
    const settled = (await visitor.pullAfter(genesis.logId, '/', '')).entries[0]!.entry!;
    const forged = settled.slice(); forged[12]! ^= 0xff;
    const refused = await visitor.submitEntries(genesis.logId, { domain: '/', items: [{ entry: forged, keys: [['ml-dsa-65', owner.publicKey]] }] })
      .then(r => r[0] ?? { ok: false as const, code: 'empty' })
      .catch((e: Error) => ({ ok: false as const, code: e.message }));
    expect(refused.ok).toBe(false);

    const origin = new URL(h.page_url).origin;
    const get = (search: string) => req(`${logBase(h)}/pullAfter?protocol=${CHRONOLOG_PROTOCOL}&${search}`, { anonymous: true, headers: { Origin: origin } });
    const a = `a=${encodeURIComponent(encodeLogWire([genesis.logId, '/', '']))}`;
    const first = await get(`${a}&s=ring.1.0`);
    expect(first.headers.get('cache-control')).toBe('public, max-age=30');
    expect((decodeLogValue(new Uint8Array(await first.arrayBuffer())) as { result: { entries: unknown[] } }).result.entries).toHaveLength(3);
    await write(3);
    // The same pull, after a write: the edge cache answers it without the page object
    const again = await get(`${a}&s=ring.1.0`);
    expect((decodeLogValue(new Uint8Array(await again.arrayBuffer())) as { result: { entries: unknown[] } }).result.entries).toHaveLength(3);
    // A pull naming a later notice reaches the page and sees the write
    const later = await get(`${a}&s=ring.2.0`);
    expect((decodeLogValue(new Uint8Array(await later.arrayBuffer())) as { result: { entries: unknown[] } }).result.entries).toHaveLength(4);
    // Without a notice, the last page is not kept
    expect((await get(a)).headers.get('cache-control')).toBe('no-store');
    // The client sends public pulls as GETs
    expect((await visitor.pullAfter(genesis.logId, '/', '')).entries).toHaveLength(4);
  });

  it('gives a page whose host copy was deleted its own log back from an administrator\'s full replica, and nothing else', async () => {
    const h = await create();
    const owner = createLogIdentity();
    const genesis = await createLog(client(h), {
      creator: owner, creatorAccountId: h.account!,
    });
    const logId = genesis.logId;
    const replica = (identity: LogPrincipalIdentity, store: MemoryBytesStore) => LogSession.open({
      logId, genesis, identity, host: client(h, true), programs: [notes], store,
      initialBindings: [{ topic: 'feed', programHash: notes.hash, initialState: [] }],
    });
    const ownerStore = new MemoryBytesStore(), strangerStore = new MemoryBytesStore();
    const writer = await replica(owner, ownerStore);
    await writer.bootFromHost();
    for (const text of ['one', 'two']) await writer.authorCommand({ topic: 'feed', command: 'add', input: { text }, authorTimeMs: Date.now() });
    expect((await writer.syncWithHost()).pushedCount).toBe(2);
    await writer.flush();
    // A stranger reads the public log whole: it holds the history, but administers nothing
    const stranger = createLogIdentity();
    const reader = await replica(stranger, strangerStore);
    await reader.bootFromHost();
    await reader.syncWithHost();
    await reader.flush();

    // Archive, delete the host copy, restore the page: it waits for its log
    await apiJson(h, 'POST', 'archive', undefined, 200);
    const bulk = (action: string) => dashboard(h, '/api/account/pages/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: [h.id] }) });
    expect((await (await bulk('delete_host_data')).json() as { results: unknown[] }).results[0]).toMatchObject({ ok: true, lifecycle: 'host_data_deleted' });
    expect((await (await bulk('restore')).json() as { results: unknown[] }).results[0]).toMatchObject({ ok: true });
    const pageInfo = async () => (await req(`${logBase(h)}/page`)).json() as Promise<{ logId: string | null; restoreLogId?: string }>;
    expect(await pageInfo()).toMatchObject({ logId: null, restoreLogId: logId });
    await expect(client(h, true).genesisOf(logId)).rejects.toThrow(/LOG_NOT_FOUND/u);
    // Nobody opens a new log over the lost one
    await expect(createLog(client(h), { creator: owner, creatorAccountId: h.account! })).rejects.toThrow(/PAGE_LOG_RESTORING/u);
    // Another log is never restored onto the page; Home's proxy restores nothing
    const other = 'f'.repeat(64);
    const giveRequest = (id: string) => signHostRequest({ action: 'give_copy', to: client(h, true).address, logId: id, body: { copy: 1, part: 0, last: true } as never, issuedAtMs: Date.now(), signer: owner });
    await expect(client(h, true).giveCopy(other, { genesis: { ...genesis, logId: other }, entries: [], keys: [] } as never, giveRequest(other)))
      .rejects.toThrow(/RESTORE_REFUSED/u);
    await expect(inDO(h.id, async t => (await (await import('../src/log-service')).handleOwnerLogProxy(t,
      new Request(`https://tendril.internal/account/log/giveCopy?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'content-type': LOG_WIRE_TYPE }, body: encodeLogValue([logId, { genesis, entries: [], keys: [] }, giveRequest(logId)]) as BodyInit }), 'giveCopy', h.account!)).status))
      .resolves.toBe(404);

    // The stranger's replica holds the history, but only an administrator may restore the host
    const strangerAgain = await replica(stranger, strangerStore);
    expect(strangerAgain.canRestoreHost).toBe(false);
    await expect(strangerAgain.restoreHost()).rejects.toThrow(/COPY_UNAUTHORIZED/u);
    expect((await pageInfo()).logId).toBeNull();
    // The owner's replica resumes it and opens it: the page names its log again
    const restored = await (await replica(owner, ownerStore)).restoreHost();
    expect(restored.restored).toBe(true);
    expect(await pageInfo()).toEqual(expect.objectContaining({ logId }));
    expect((await pageInfo()).restoreLogId).toBeUndefined();
    expect((await client(h, true).pullAfter(logId, '/', '')).entries).toHaveLength(2);
    // It goes on from there
    const after = await replica(owner, ownerStore);
    await after.authorCommand({ topic: 'feed', command: 'add', input: { text: 'three' }, authorTimeMs: Date.now() });
    expect((await after.syncWithHost()).pushedCount).toBe(1);
    expect((await client(h, true).pullAfter(logId, '/', '')).entries).toHaveLength(3);
    // Restoring it again is refused by the page: it holds its log
    await expect(client(h, true).giveCopy(other, { genesis: { ...genesis, logId: other }, entries: [], keys: [] } as never, giveRequest(other)))
      .rejects.toThrow(/RESTORE_REFUSED/u);

    // A log its administrators delete is not brought back by a device that kept it
    const deleted = await client(h, true).deleteLog(signHostRequest({ action: 'delete_log', to: client(h, true).address, logId, body: {}, issuedAtMs: Date.now(), signer: owner }));
    expect(deleted.deletedLogId).toBe(logId);
    expect(await pageInfo()).toMatchObject({ logId: null, deletedLogId: logId });
    await expect((await replica(owner, ownerStore)).restoreHost()).rejects.toThrow(/^LOG_GONE: this log was deleted$/u);
    await expect(client(h, true).giveCopy(logId, { genesis, entries: [], keys: [] } as never, giveRequest(logId))).rejects.toThrow(/RESTORE_REFUSED/u);
  });
  it('starts a page over with a new log when its owner gives up on a lost log no device holds', async () => {
    const h = await create();
    const owner = createLogIdentity();
    const genesis = await createLog(client(h), {
      creator: owner, creatorAccountId: h.account!,
    });
    const lost = genesis.logId;
    await apiJson(h, 'POST', 'archive', undefined, 200);
    const bulk = async (action: string) => ((await (await dashboard(h, '/api/account/pages/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: [h.id] }) })).json()) as { results: unknown[] }).results[0];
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
    const fresh = await createLog(client(h), { creator: owner, creatorAccountId: h.account! });
    expect(fresh.logId).not.toBe(lost);
    expect((await pageInfo()).logId).toBe(fresh.logId);
    // Nothing left to start over
    expect(await bulk('start_over')).toMatchObject({ ok: false, error: { code: 'nothing_to_start_over' } });
  });
});

it('projects one push per listener in order from a single batch, failing closed', async () => {
  const notice = { from: 'service', to: null, seq: 4, topic: '$log', payload: { sealed: ['private'] }, sentAtMs: 1 };
  const filtered = { ...notice, payload: {} };
  const ids = [createLogIdentity(), createLogIdentity(), createLogIdentity(), createLogIdentity()];
  const principals = ids.map(i => i.publicKeyHex);
  const expected = [notice, null, filtered, null];
  const signalForMany = vi.fn(async () => expected);
  expect(await signalViews({ signalForMany }, 'log', principals, notice)).toEqual(expected);
  expect(signalForMany).toHaveBeenCalledExactlyOnceWith('log', ids.map(i => i.id), notice);
  signalForMany.mockRejectedValueOnce(new Error('head unavailable')).mockResolvedValueOnce([notice]);
  for (let i = 0; i < 2; i++) {
    expect(await signalViews({ signalForMany }, 'log', principals, notice)).toEqual(principals.map(() => null));
  }

});

it('delivers live public facts once and retains only a compact change notice for reconnect', async () => {
  const room = new NotarySignalRoom();
  const notice = { from: 'service', to: null, seq: 0, topic: '$log', payload: { entries: ['public'] }, sentAtMs: Date.now() };
  const publicBatch = { domain: '/', entries: [] };
  const live = room.append({ ...notice, publicBatch });
  expect(live).toHaveProperty('publicBatch', publicBatch);
  const replay = await room.read('reader', null, async signal => signal);
  expect(replay.signals).toEqual([{ ...notice, seq: 1 }]);
});
