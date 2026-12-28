import { INLINE_BYTES, PAGE_READ_PARALLEL, STAGE_WRITE_PARALLEL, transact, lastNotaryKeys, notaryLogBytes, sweepNotaryGarbage } from '../src/log-r2-store';
import { invalidateLogBoot, readLogPull } from '../src/log-edge';
import { env } from 'cloudflare:workers';
import { expect, it, vi } from 'vitest';
import {
  connectLogService,
  LOG_SIGNAL_PROTOCOL,
  decodeLogWire,
  encodeLogWire,
  createLog,
  createLogIdentity,
  groupEpoch,
  generateEpochKey,
  sealGroupLockbox,
  LogSession,
  signHostRequest,
  notaryPolicy,
  LogApplicationSession,
  MemoryBytesStore,
  ContentAddressedStore,
} from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { createAuthorityEntry, deviceSubjectOf, publicNames, signLogSignalFrame } from '@chronolog/peer-session';
import { anchorDutyDue, runPageAnchorDuty } from '../src/log-service';
import { computeCasHash, encodeCasNode, QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { route } from '../src/router';
import { createPureR2LogStore, invalidateNotaryPage, setNotaryPageState } from '../src/notary-log';
import type { Env } from '../src/env';
import { apiJson, create, inDO, req } from './helpers';

it('serves complete signed log RPCs without obtaining a page DO stub', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const group = 'a'.repeat(64),
    key = generateEpochKey();
  const { logId, domains } = await createLog(connectLogService(`${h.page_url}_tendril/log`, { fetch: req }), {
    creator: owner, creatorAccountId: h.account!,
    initialGroups: [groupEpoch(group, key)],
    domains: [{ domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] }],
  });
  const get = vi.fn(() => {
    throw Error('A log RPC woke the page DO');
  });
  const e = { ...env, TENDRIL: { get, idFromName: (id: string) => id } } as unknown as Env;
  const base = new URL('/_tendril/log', h.page_url).href;
  const host = connectLogService(base, {
    signals: false,
    fetch: (url, init) => {
      return route(new Request(url, init), e);
    },
  });
  const info = await host.info();
  // One service key: the sign-in issuer the log trusts, and a voter id this page's log does not name
  expect(info.issuerPublicKeyHex).toMatch(/^[a-f0-9]{3904}$/u);
  expect(info.voterId).toBeTruthy();
  expect((await host.genesisOf(logId)).trustedIssuers).toEqual([info.issuerPublicKeyHex]);
  expect((await host.genesisOf(logId)).logId).toBe(logId);
  expect((await host.boot({ logId })).genesis.logId).toBe(logId);
  const topic = { hash: 'a'.repeat(64), reduce: () => ({ state: [] }) };
  const session = new LogSession({
    logId,
    host,
    identity: owner,
    domains,
    programs: [topic],
    initialBindings: [{ domain: 'feed', topic: 'feed', programHash: topic.hash, initialState: [] }],
  });
  await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n: 1 } });
  await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n: 2 } });
  expect((await session.syncWithHost()).pushedCount).toBe(2);
  expect(
    (
      await host.submitEntries(logId, {
        domain: 'authority',
        items: [createAuthorityEntry({
          logId,
          author: owner,
          authorTimeMs: Date.now(),
          assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }],
        })],
      })
    )[0]?.ok,
  ).toBe(true);
  const pulled = await host.pullAfter(logId, 'feed', '', { votesAfter: '' });
  expect(pulled.entries).toHaveLength(2);
  // The service's cursor only pages: a pull after it holds nothing new
  expect((await host.pullAfter(logId, 'feed', pulled.next)).entries).toHaveLength(0);
  // Creating the log woke the page's object, whose alarm may have signed what was there by now
  expect((pulled.votes ?? []).every((v) => v.domain === 'votes/feed')).toBe(true);
  const data = new Uint8Array([5, 6, 7]),
    hash = computeCasHash(data, []),
    encoded = encodeCasNode(data, []);
  const auth = { logId, to: host.address, signer: owner, issuedAtMs: Date.now() };
  expect(
    await host.putContent(
      signHostRequest({
        ...auth,
        action: 'put_content',
        body: { nodes: [{ hash, encoded, partition: 'public' as const }], roots: [hash] },
      }),
    ),
  ).toMatchObject({ stored: 1 });
  expect((await host.getContent(logId, publicNames([hash]))).nodes[0]?.encoded).toEqual(encoded);
  const box = await sealGroupLockbox({
    logId,
    group,
    epochKey: key,
    recipientHex: owner.id,
    recipientWrapPublicKey: owner.wrapPublicKey,
  });
  expect(
    (await host.storeLockboxes(logId, signHostRequest({ ...auth, action: 'store_lockboxes', body: { lockboxes: [box] } })))
      .ok,
  ).toBe(true);
  const asked = { group, epoch: null, recipientHex: owner.id };
  expect((await host.fetchLockbox(logId, signHostRequest({ ...auth, action: 'fetch_lockbox', body: asked })))?.recipientHex).toBe(owner.id);
  expect(
    await host.listLockboxes(
      logId,
      signHostRequest({ ...auth, action: 'list_lockboxes', body: { recipientHex: owner.id } }),
    ),
  ).toHaveLength(1);
  expect(
    await host.lockboxPresence(logId, signHostRequest({ ...auth, action: 'lockbox_presence', body: { epochs: [] } })),
  ).toEqual([]);
  expect(get).toHaveBeenCalledTimes(0);
  expect(await inDO(h.id, (t) => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM log_store')!.n)).toBe(0);
});

it('publishes one atomic snapshot across concurrent R2 writers', async () => {
  const a = createPureR2LogStore(env, 'cas-test'),
    b = createPureR2LogStore(env, 'cas-test');
  const next = Uint8Array.of(1);
  const won = await Promise.all(
    [a, b].map((s, i) =>
      s.conditionalBatch!({ key: 'head', expected: null }, [
        { key: 'head', value: next },
        { key: `value/${i}`, value: next },
      ]),
    ),
  );
  expect(won.filter(Boolean)).toHaveLength(1);
  expect(await a.keys!('value/')).toEqual([`value/${won.indexOf(true)}`]);
});

it('stages immutable R2 writes concurrently and drains them before publishing or cleaning up', async () => {
  const tid = 'parallel-r2-stage-test';
  const manifest = `t/${tid}/log-store/manifest`;
  let active = 0, peak = 0, fail = true, stagedWrites = 0;
  const files = new Proxy(env.FILES, { get(target, name) {
    const fn = Reflect.get(target, name, target) as unknown;
    if (typeof fn !== 'function') return fn;
    return async (...args: unknown[]) => {
      const call = () => (fn as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      if (name === 'delete' || (name === 'put' && args[0] === manifest)) expect(active).toBe(0);
      if (name !== 'put' || args[0] === manifest) return call();
      active++;
      peak = Math.max(peak, active);
      const first = stagedWrites++ === 0;
      try {
        await new Promise(resolve => setTimeout(resolve, first ? 0 : 20));
        if (fail && first) throw Error('injected immutable write failure');
        return await call();
      } finally { active--; }
    };
  } });
  const write = createPureR2LogStore({ ...env, FILES: files } as Env, tid);
  const entries = Array.from({ length: STAGE_WRITE_PARALLEL + 1 }, (_, n) => ({ key: `rows/${n}`, value: new Uint8Array(INLINE_BYTES + 1).fill(n) }));
  await expect(write.putMany!(entries)).rejects.toThrow('injected immutable write failure');
  expect(peak).toBe(STAGE_WRITE_PARALLEL);
  // Failed staging never publishes a manifest; staged objects are reused on retry or swept after grace
  expect(await env.FILES.get(manifest)).toBeNull();

  fail = false;
  await createPureR2LogStore({ ...env, FILES: files } as Env, tid).putMany!(entries);
  const cold = createPureR2LogStore(env, tid);
  expect(await cold.getMany!(entries.map(entry => entry.key))).toEqual(entries.map(entry => entry.value));
});

it('pushes one post-commit notice only to the live room, with no SQLite log writes', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req });
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  const answer = await req(`${h.page_url}_tendril/log/signals`, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL },
  });
  expect(answer.status).toBe(101);
  const ws = answer.webSocket!;
  ws.accept();
  const frame = () =>
    new Promise<{ signals: { topic: string }[] }>((resolve) =>
      ws.addEventListener('message', (ev) => resolve(decodeLogWire(String(ev.data)) as { signals: { topic: string }[] }), {
        once: true,
      }),
    );
  const ready = frame();
  ws.send(encodeLogWire(signHostRequest({ logId, to: new URL(h.page_url).origin, signer: owner, action: 'signal_poll', issuedAtMs: Date.now(), body: { ring: null, after: 0 } })));
  expect((await ready as { error?: string }).error).toBeUndefined();
  try {
    await inDO(h.id, (t) => {
      for (const op of ['INSERT', 'UPDATE', 'DELETE'])
        t.db.run(
          `CREATE TRIGGER forbid_log_${op} BEFORE ${op} ON log_store BEGIN SELECT RAISE(ABORT,'unexpected SQLite log write'); END`,
        );
    });
    const received = frame(),
      paths: string[] = [];
    const get = vi.fn((id: DurableObjectId) => ({
      fetch: (url: string, init: RequestInit) => {
        paths.push(new URL(url).pathname);
        return env.TENDRIL.get(id).fetch(url, init);
      },
    }));
    const e = { ...env, TENDRIL: { get, idFromName: (id: string) => env.TENDRIL.idFromName(id) } } as unknown as Env;
    const api = connectLogService(new URL('/_tendril/log', h.page_url).href, {
      signals: false,
      fetch: (url, init) => route(new Request(url, init), e),
    });
    expect(
      (
        await api.submitEntries(logId, {
          domain: 'authority',
          items: [createAuthorityEntry({
            logId,
            author: owner,
            authorTimeMs: Date.now(),
            assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }],
          })],
        })
      )[0]?.ok,
    ).toBe(true);
    expect((await received).signals.map((s) => s.topic)).toEqual(['$log']);
    expect(paths).toEqual(['/log/push-signal']);
  } finally {
    ws.close();
  }
});

it('preserves authenticated read nonces and shares durable guest budgets across fact and content RPCs', async () => {
  const h = await create(),
    owner = createLogIdentity(),
    guest = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req });
  const { logId, domains } = await createLog(host, {
    creator: owner, creatorAccountId: h.account!,
    domains: [{ domain: 'feed', topics: ['feed'], privacy: { content: 'public' }, isDefaultDomain: true }],
    initialAuthority: [
      // Anyone writes in the feed as a guest, within these limits
      { relation: 'grant', subject: '@anyone', role: 'writer', target: 'domain:feed' },
      { relation: 'domain_guest_limits', domain: 'feed', limits: { windowMs: 3600_000, perKey: 2, perDomain: 10, perAccount: 2 } },
    ],
  });
  const lockboxesReq = signHostRequest({
    logId,
    to: host.address,
    signer: owner,
    action: 'store_lockboxes',
    issuedAtMs: Date.now(),
    body: { lockboxes: [] },
  });
  expect((await host.storeLockboxes(logId, lockboxesReq)).ok).toBe(true);
  expect(await host.storeLockboxes(logId, lockboxesReq)).toMatchObject({ ok: false, reason: 'REQUEST_REPLAYED' });
  const prog = { hash: 'a'.repeat(64), reduce: () => ({ state: [] }) };
  const session = new LogSession({
    logId,
    identity: guest,
    host,
    domains,
    programs: [prog],
    initialBindings: [{ domain: 'feed', topic: 'feed', programHash: prog.hash, initialState: [] }],
  });
  await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n: 1 } });
  expect((await session.syncWithHost()).pushedCount).toBe(1);
  const data = Uint8Array.of(9),
    hash = computeCasHash(data, []);
  const upload = () =>
    host.putContent(
      signHostRequest({
        logId,
        to: host.address,
        signer: guest,
        issuedAtMs: Date.now(),
        action: 'put_content',
        body: { roots: [hash], nodes: [{ hash, encoded: encodeCasNode(data, []), partition: 'public' as const }] },
      }),
    );
  expect(await upload()).toMatchObject({ stored: 1 });
  expect(await upload()).toMatchObject({ stored: 1 });
  // A guest's entries count against its budget (2 * perKey = 4 taken by the service per batch, 2 counted by replicas);
  // uploads count durably on the page object against perKey (2 here)
  for (const n of [2, 3, 4, 5, 6]) await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n } });
  expect((await session.syncWithHost()).pushedCount).toBe(4);
  await expect(upload()).rejects.toThrow(/CONTENT_RATE_LIMITED/u);
});

it('counts a guest upload on the page object, once per signed upload; a joined device\'s upload never wakes it', async () => {
  const h = await create(),
    owner = createLogIdentity(),
    guest = createLogIdentity();
  const { logId } = await createLog(connectLogService(`${h.page_url}_tendril/log`, { fetch: req }), {
    creator: owner, creatorAccountId: h.account!,
    domains: [{ domain: 'feed', topics: ['feed'], privacy: { content: 'public' }, isDefaultDomain: true }],
    initialAuthority: [
      { relation: 'grant', subject: '@anyone', role: 'writer', target: 'domain:feed' },
      { relation: 'domain_guest_limits', domain: 'feed', limits: { windowMs: 3600_000, perKey: 5, perDomain: 10, perAccount: 5 } },
    ],
  });
  const meterCalls: string[] = [];
  const tendrils = new Proxy(env.TENDRIL, {
    get(target, prop) {
      if (prop === 'get') return (id: DurableObjectId) => {
        const stub = target.get(id);
        return new Proxy(stub, { get(s, p) {
          if (p === 'fetch') return (input: RequestInfo, init?: RequestInit) => {
            if (String(input instanceof Request ? input.url : input).endsWith('/log/guest-upload')) meterCalls.push(String(init?.body ?? ''));
            return s.fetch(input as Request, init);
          };
          const value = Reflect.get(s, p, s);
          return typeof value === 'function' ? value.bind(s) : value;
        } });
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const e = { ...env, TENDRIL: tendrils } as unknown as Env;
  const host = connectLogService(new URL('/_tendril/log', h.page_url).href, {
    signals: false,
    fetch: (url, init) => route(new Request(url, init), e),
  });
  const upload = (signer: ReturnType<typeof createLogIdentity>, byte: number) => {
    const data = Uint8Array.of(byte),
      hash = computeCasHash(data, []);
    return host.putContent(
      signHostRequest({
        logId,
        to: host.address,
        signer,
        issuedAtMs: Date.now(),
        action: 'put_content',
        body: { roots: [hash], nodes: [{ hash, encoded: encodeCasNode(data, []), partition: 'public' as const }] },
      }),
    );
  };
  expect(await upload(owner, 1)).toMatchObject({ stored: 1 });
  expect(meterCalls).toEqual([]);
  expect(await upload(guest, 2)).toMatchObject({ stored: 1 });
  expect(meterCalls).toHaveLength(1);
  // The object counts an upload id once: a retried transaction sends the same id again
  const { countGuestUpload } = await import('../src/log-service');
  const sent = JSON.parse(meterCalls[0]!) as Record<string, unknown>;
  const counts = await inDO(h.id, t => {
    const again = countGuestUpload(t, sent);
    return { again, window: t.db.get<{ counts: Record<string, number> }>(`guest_uploads:${logId}`, { counts: {} }).counts };
  });
  expect(counts.again).toEqual({ ok: true });
  expect(counts.window.log).toBe(1);
  // Past a limit it refuses, naming the subject
  expect(await inDO(h.id, t => countGuestUpload(t, { ...sent, uploadId: 'f'.repeat(32), subjects: [['log', 1]] }))).toEqual({ ok: false, subject: 'log' });
});

/** A signal socket of `signer` on the page's log: frames go out on it (the only way to send one), answered on it. */
async function signalSocket(pageUrl: string, logId: string, signer: ReturnType<typeof createLogIdentity>) {
  const answer = await req(`${pageUrl}_tendril/log/signals`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } });
  expect(answer.status).toBe(101);
  const ws = answer.webSocket!;
  const frames: { relayed?: number; result?: unknown; error?: string }[] = [];
  const waiters: (() => void)[] = [];
  ws.addEventListener('message', ev => { frames.push(decodeLogWire(String(ev.data)) as never); for (const w of waiters.splice(0)) w(); });
  ws.accept();
  const nth = async (n: number) => { while (frames.length < n) await new Promise<void>(resolve => waiters.push(resolve)); return frames[n - 1]!; };
  ws.send(encodeLogWire(signHostRequest({ logId, to: new URL(pageUrl).origin, signer, action: 'signal_poll', issuedAtMs: Date.now(), body: { ring: null, after: 0 } })));
  expect((await nth(1)).error).toBeUndefined();
  let relays = 0;
  return {
    async send(frame: Uint8Array) {
      const relay = ++relays;
      ws.send(encodeLogWire({ relay, args: [logId, frame, null, [['ml-dsa-65', signer.publicKey]]] }));
      for (let n = 1; ; n++) { const f = await nth(n); if (f.relayed === relay) return f; }
    },
    close: () => ws.close(),
  };
}

it('relays a signed signal frame through the page object to its listeners, once', async () => {
  const h = await create(),
    owner = createLogIdentity(),
    member = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { logId } = await createLog(host, {
    creator: owner, creatorAccountId: h.account!,
    initialAuthority: [{ relation: 'admit', principalHex: member.id }, { relation: 'grant', subject: deviceSubjectOf(member.id), role: 'reader', target: 'page' }],
  });
  const answer = await req(`${h.page_url}_tendril/log/signals`, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL },
  });
  const ws = answer.webSocket!;
  ws.accept();
  const next = () =>
    new Promise<{ signals: { from: string; topic: string; payload: { f?: Uint8Array } }[] }>((resolve) =>
      ws.addEventListener('message', (ev) => resolve(decodeLogWire(String(ev.data)) as never), { once: true }),
    );
  const ready = next();
  ws.send(encodeLogWire(signHostRequest({ logId, to: host.address, signer: member, action: 'signal_poll', issuedAtMs: Date.now(), body: { ring: null, after: 0 } })));
  expect((await ready as { error?: string }).error).toBeUndefined();
  try {
    const issuedAtMs = Date.now();
    const frame = signLogSignalFrame(owner.signingSeed, {
      logId,
      author: owner.id,
      session: 'ab'.repeat(16),
      seq: 1,
      issuedAtMs,
      expiresAtMs: issuedAtMs + 30_000,
      topic: 'chat',
      to: null,
      body: { kind: 'clear', text: '"hi"' },
    }).bytes;
    const received = next();
    const sender = await signalSocket(h.page_url, logId, owner);
    try {
      expect(await sender.send(frame)).toMatchObject({ result: { seq: expect.any(Number) } });
      const [signal] = (await received).signals;
      expect(signal).toMatchObject({ from: owner.id, topic: 'chat' });
      expect(signal!.payload.f).toEqual(frame);
      // The same frame again is a replay, refused before anyone hears it
      expect(await sender.send(frame)).toMatchObject({ error: expect.stringMatching(/SIGNAL_REQUEST_REPLAYED/u) });
    } finally { sender.close(); }
  } finally {
    ws.close();
  }
});

it('refuses a member removed through the Worker at once, with no notice to the page object', async () => {
  const h = await create(),
    owner = createLogIdentity(),
    member = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { logId } = await createLog(host, {
    creator: owner, creatorAccountId: h.account!,
    domains: [{ domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] }],
    initialAuthority: [{ relation: 'admit', principalHex: member.id }, { relation: 'grant', subject: deviceSubjectOf(member.id), role: 'writer', target: 'page' }],
  });
  const frame = (seq: number) => {
    const issuedAtMs = Date.now();
    return signLogSignalFrame(member.signingSeed, {
      logId, author: member.id, session: 'cd'.repeat(16), seq, issuedAtMs, expiresAtMs: issuedAtMs + 30_000,
      topic: 'chat', to: null, body: { kind: 'clear', text: '"hi"' },
    }).bytes;
  };
  // The object relays the member's frames from its memory copy of the log's head
  const sender = await signalSocket(h.page_url, logId, member);
  expect(await sender.send(frame(1))).toMatchObject({ result: { seq: expect.any(Number) } });
  // A Worker whose notices to the page object never arrive
  const lost = new Set<string>();
  const real = env.TENDRIL;
  const e = {
    ...env,
    TENDRIL: {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = real.get(id);
        return {
          fetch: (input: string, init?: RequestInit) => {
            const path = new URL(input).pathname;
            if (path === '/log/log-changed' || path === '/log/push-signal') {
              lost.add(path);
              return Promise.resolve(new Response(null, { status: 503 }));
            }
            return stub.fetch(input, init);
          },
        };
      },
    },
  } as unknown as Env;
  const lossy = connectLogService(`${h.page_url}_tendril/log`, { signals: false, fetch: (url, init) => route(new Request(url, init), e) });
  const removal = createAuthorityEntry({ logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'revoke_device', principalHex: member.id }] });
  expect((await lossy.submitEntries(logId, { domain: 'authority', items: [removal] }))[0]?.ok).toBe(true);
  // Whatever notice the Worker sent the object was lost. The next frame on the socket reads the
  // authority the Worker committed, so the object reads the head again first and refuses it.
  expect(await sender.send(frame(2))).toMatchObject({ error: expect.stringMatching(/SIGNAL_UNAUTHORIZED/u) });
  sender.close();
}, 60_000);

it('tells a page of writes from its first listener until a notice finds nobody', async () => {
  const h = await create(), owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  const lease = () => env.ACCOUNTS.prepare('SELECT signal_listeners_until FROM tendrils WHERE id=?').bind(h.id).first<number | null>('signal_listeners_until');
  const write = async (role: 'reader' | 'writer') => expect((await host.submitEntries(logId, { domain: 'authority', items: [createAuthorityEntry({
    logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: '@anyone', role, target: 'page' }],
  })] }))[0]?.ok).toBe(true);
  const listener = await signalSocket(h.page_url, logId, owner);
  await vi.waitFor(async () => expect(await lease()).toBeGreaterThan(Date.now()));
  await write('reader');
  expect(await lease()).toBeGreaterThan(Date.now());
  listener.close();
  await vi.waitFor(() => inDO(h.id, t => { expect(t.ctx.getWebSockets('log-signals').filter(ws => ws.readyState === WebSocket.OPEN)).toHaveLength(0); }));
  await write('writer');
  await vi.waitFor(async () => expect(await lease()).toBeNull());
  // Listened to again, it is told again
  const again = await signalSocket(h.page_url, logId, owner);
  await vi.waitFor(async () => expect(await lease()).toBeGreaterThan(Date.now()));
  again.close();
}, 60_000);

it('keeps a write dated too far ahead queued with a retry time instead of storing it', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  const ahead = Date.now() + 10 * 60_000;
  const [result] = await host.submitEntries(
    logId,
    { domain: 'authority', items: [createAuthorityEntry({ logId, author: owner, authorTimeMs: ahead, assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] })] },
  );
  expect(result).toMatchObject({ ok: false, code: 'FACT_FROM_FUTURE' });
  expect((result as { retryAtMs?: number }).retryAtMs).toBeGreaterThan(Date.now());
  expect((result as { retryAtMs?: number }).retryAtMs).toBeLessThanOrEqual(ahead);
});

it('anchors a page log by default as its only signer, debounced on the page object\'s alarm', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { issuerPublicKeyHex } = await host.info();
  const finality = (body?: unknown) =>
    req(`${h.page_url}_tendril/log/finality`, body === undefined ? {} : { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const domains = [{ domain: 'feed', privacy: { content: 'public' as const }, isDefaultDomain: true, topics: ['feed'] }];
  expect(await (await finality()).json()).toEqual({ finality: 'host', fixed: false });
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account!, domains, finality: notaryPolicy(issuerPublicKeyHex) });
  // The genesis fixes it from now on
  expect((await finality({ finality: 'owners' })).status).toBe(409);
  expect(await (await finality()).json()).toEqual({ finality: 'host', fixed: true });
  const fact = createAuthorityEntry({ logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] });
  expect((await host.submitEntries(logId, { domain: 'authority', items: [fact] }))[0]?.ok).toBe(true);
  // A write made the duty due on the page object; its alarm (or this run) signs a vote covering it
  await vi.waitFor(async () => expect(await inDO(h.id, (t) => anchorDutyDue(t))).not.toBeNull());
  await vi.waitFor(async () => {
    await inDO(h.id, (t) => runPageAnchorDuty(t));
    const pulled = await host.pullAfter(logId, 'authority', '', { votesAfter: '' });
    expect((pulled.votes ?? []).length).toBeGreaterThan(0);
  });
  // Debounced: within the anchor interval nothing more is signed
  expect(await inDO(h.id, (t) => runPageAnchorDuty(t))).toBe(0);
  const next = (await inDO(h.id, (t) => anchorDutyDue(t)))!;
  expect(next).toBeGreaterThan(Date.now());
  expect(next).toBeLessThanOrEqual(Date.now() + 60_000);
});

it('signs the closing statement once the window behind the last write passes, then owes nothing until the next write', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { issuerPublicKeyHex } = await host.info();
  const domains = [{ domain: 'feed', privacy: { content: 'public' as const }, isDefaultDomain: true, topics: ['feed'] }];
  const quietMs = 1_500;
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account!, domains, finality: notaryPolicy(issuerPublicKeyHex, { intervalMs: 200, quietMs }) });
  const writtenAt = Date.now();
  const fact = createAuthorityEntry({ logId, author: owner, authorTimeMs: writtenAt, assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] });
  expect((await host.submitEntries(logId, { domain: 'authority', items: [fact] }))[0]?.ok).toBe(true);
  const votes = async () => (await host.pullAfter(logId, 'authority', '', { votesAfter: '' })).votes ?? [];
  await vi.waitFor(async () => {
    await inDO(h.id, (t) => runPageAnchorDuty(t));
    expect((await votes()).length).toBeGreaterThan(0);
  }, { timeout: 10_000, interval: 100 });
  // ...and then it owes nothing: no alarm until the next write
  await vi.waitFor(async () => {
    await inDO(h.id, (t) => runPageAnchorDuty(t));
    expect(await inDO(h.id, (t) => anchorDutyDue(t))).toBeNull();
  }, { timeout: 15_000, interval: 250 });
});

it('settles application writes on the page object\'s own alarm: a statement lists each, and the closing one seals the cut past them', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { issuerPublicKeyHex } = await host.info();
  const domains = [{ domain: 'feed', privacy: { content: 'public' as const }, isDefaultDomain: true, topics: ['feed'] }];
  const quietMs = 1_500;
  const { logId, domains: made } = await createLog(host, { creator: owner, creatorAccountId: h.account!, domains, finality: notaryPolicy(issuerPublicKeyHex, { intervalMs: 200, quietMs }) });
  const topic = { hash: 'a'.repeat(64), reduce: () => ({ state: [] }) };
  const session = new LogSession({ logId, host, identity: owner, domains: made, programs: [topic], initialBindings: [{ domain: 'feed', topic: 'feed', programHash: topic.hash, initialState: [] }] });
  // Writes as a page's devices send them: one at a time, then a batch, a moment apart
  await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n: 1 } });
  expect((await session.syncWithHost()).pushedCount).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n: 2 } });
  await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { n: 3 } });
  expect((await session.syncWithHost()).pushedCount).toBe(2);
  const entries = (await host.pullAfter(logId, 'feed', '')).entries, written = entries.map((e) => e.id);
  expect(written).toHaveLength(3);
  const votes = async () => (await host.pullAfter(logId, 'feed', '', { votesAfter: '' })).votes ?? [];
  await vi.waitFor(async () => {
    expect((await votes()).length).toBeGreaterThan(0);
  }, { timeout: 15_000, interval: 250 });
});

it('a device\'s writes on a private page the host anchors become final on the device within the window', { timeout: 60_000 }, async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req });
  const { issuerPublicKeyHex } = await host.info();
  const group = 'a'.repeat(64);
  const genesis = await createLog(host, { creator: owner, creatorAccountId: h.account!, initialGroups: [groupEpoch(group, generateEpochKey())],
    domains: [{ domain: 'app', isDefaultDomain: true, topics: ['notes'] }], finality: notaryPolicy(issuerPublicKeyHex, { intervalMs: 200, quietMs: 1_500 }) });
  const sandbox = () => new QuickJsSandbox({ wasmModule: quickJsWasm });
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const setup = new LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: sandbox() } });
  await setup.bootFromHost();
  const program = 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] } }, query(state) { return state ?? [] } }';
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(program), [], 'public')}`;
  expect((await setup.bindTopic({ domain: 'app', topic: 'notes', module, initialState: [] })).ok).toBe(true);
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: sandbox() });
  try {
    await app.sync();
    const op = await app.write('notes', 'add', 'one');
    expect((await op.materialized()).outcome).toBe('accepted');
    await vi.waitFor(async () => {
      await app.sync();
      expect((await op.inspect()).finalized, JSON.stringify(app.session.finality('app'))).toBe(true);
    }, { timeout: 30_000, interval: 500 });
  } finally { await app.close(); }
});

it('a page written to without a pause as long as the window settles on its own alarm, and gets a checkpoint meanwhile', { timeout: 90_000 }, async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req });
  const { issuerPublicKeyHex } = await host.info();
  const quietMs = 3_000;
  const domains = [{ domain: 'feed', privacy: { content: 'public' as const }, isDefaultDomain: true, topics: ['notes'] }];
  const genesis = await createLog(host, { creator: owner, creatorAccountId: h.account!, domains, finality: notaryPolicy(issuerPublicKeyHex, { intervalMs: 200, quietMs }) });
  const sandbox = () => new QuickJsSandbox({ wasmModule: quickJsWasm });
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const setup = new LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: sandbox() } });
  await setup.bootFromHost();
  const program = 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] } }, query(state) { return state ?? [] } }';
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(program), [], 'public')}`;
  expect((await setup.bindTopic({ domain: 'feed', topic: 'notes', module, initialState: [] })).ok).toBe(true);
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: sandbox() });
  try {
    await app.sync();
    const final = () => app.session.finalCommands('feed', { limit: 1000 }).length;
    // Nothing here runs the duty: only the page object's alarm does, as on a deployed page
    let written = 0;
    for (const until = Date.now() + 5 * quietMs; Date.now() < until;) {
      const op = await app.write('notes', 'add', written++);
      expect((await op.materialized()).outcome).toBe('accepted');
      await app.sync();
      await new Promise(resolve => setTimeout(resolve, quietMs / 5));
    }
    // Still being written to, and all but the last few windows are final and in a checkpoint
    expect(final(), JSON.stringify(app.session.finality('feed'))).toBeGreaterThan(written / 3);
    expect((await app.publishCheckpoint('feed')).length).toBeGreaterThan(0);
    expect((await host.getLatestCheckpoint(genesis.logId, 'feed'))!.throughMs).toBeGreaterThan(Date.now() - 4 * quietMs);
    // After the last write the alarm goes on by itself until all is final, and then stops
    await vi.waitFor(async () => { await app.sync(); expect(final()).toBe(written); }, { timeout: 30_000, interval: 500 });
    await vi.waitFor(async () => expect(await inDO(h.id, t => anchorDutyDue(t))).toBeNull(), { timeout: 10_000, interval: 250 });
  } finally { await app.close(); }
});

it('signs nothing for a page log its owners anchor, and refuses to be named its signer there', async () => {
  const h = await create(),
    owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: req, signals: false });
  const { issuerPublicKeyHex } = await host.info();
  const put = await req(`${h.page_url}_tendril/log/finality`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ finality: 'owners' }) });
  expect(put.status).toBe(200);
  await expect(createLog(host, { creator: owner, creatorAccountId: h.account!, finality: notaryPolicy(issuerPublicKeyHex) })).rejects.toThrow(/keeps its host out/u);
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  const fact = createAuthorityEntry({ logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] });
  expect((await host.submitEntries(logId, { domain: 'authority', items: [fact] }))[0]?.ok).toBe(true);
  expect(await inDO(h.id, (t) => anchorDutyDue(t))).toBeNull();
  expect((await host.pullAfter(logId, 'authority', '', { votesAfter: '' })).votes ?? []).toEqual([]);
});


it('concurrent public pulls fill once per exact page link, notice and format', async () => {
  const base='https://service.test';
  const page=crypto.randomUUID();
  let reads=0;
  const pull=(stamp:string,key='one',accept='',route='pullAfter')=>readLogPull(base,page,key,
    new URL(base+'/log/'+route+'?a=page&s='+stamp),accept,undefined,async()=>{
      reads++;
      await new Promise(resolve=>setTimeout(resolve,15));
      return new Response(key+stamp+accept,{headers:{'Cache-Control':'public, max-age=30'}});
    });
  const copies=await Promise.all(Array.from({length:12},async()=> (await pull('one')).text()));
  expect(copies).toEqual(Array(12).fill('oneone'));
  expect(reads).toBe(1);
  expect(await (await pull('two')).text()).toBe('onetwo');
  expect(await (await pull('one','two')).text()).toBe('twoone');
  await pull('one','one','','getContent');
  await pull('one','one','application/cbor','getContent');
  expect(reads).toBe(5);
});

it('a failed or private pull never supplies another reader or leaves a stuck fill',async()=>{
  const base='https://service.test', page=crypto.randomUUID(), url=new URL(base+'/pullAfter?a=private&s=one');
  const get=(load:()=>Promise<Response>)=>readLogPull(base,page,'link',url,'',undefined,load);
  await expect(get(async()=>{throw Error('interrupted');})).rejects.toThrow('interrupted');
  const responses: Record<string,string>[] = [
    {'cache-control':'no-store'},
    {'cache-control':'public, max-age=30','set-cookie':'a=b'},
  ];
  for (const headers of responses) {
    const results=await Promise.all(['a','b'].map(async name=>(await get(async()=>new Response(name,{headers}))).text()));
    expect(results).toEqual(['a','b']);
  }
});

it('loads a bounded page of external records concurrently in key order and drains a failed read', async () => {
  const tid = 'bounded-body-reads';
  const entries = Array.from({ length: 8 }, (_, i) => ({ key: 'row/' + i, value: new Uint8Array(INLINE_BYTES + 1).fill(i) }));
  await createPureR2LogStore(env, tid).putMany!(entries);
  async function scan(fail: boolean) {
    let count = 0, active = 0, peak = 0;
    const files = new Proxy(env.FILES, { get(target, name) {
      if (name === 'get') return async (key: string) => {
        if (key.endsWith('/manifest') || key.includes('/index/')) return target.get(key);
        const n = count++;
        peak = Math.max(peak, ++active);
        try {
          if (fail && n === 1) throw Error('body read interrupted');
          await new Promise(resolve => setTimeout(resolve, n === 0 ? 10 : 1));
          return await target.get(key);
        } finally { active--; }
      };
      const fn = Reflect.get(target, name, target) as unknown;
      return typeof fn === 'function' ? fn.bind(target) : fn;
    } });
    const store = createPureR2LogStore({ ...env, FILES: files } as Env, tid);
    const rows = [];
    try {
      for await (const row of store.iteratePrefix!('row/', { after: 'row/0', limit: 5 })) rows.push(row);
      expect(rows).toEqual(entries.slice(1, 6));
      expect(count).toBe(5);
      // Chronolog 0.4 ObjectLog reads large external values (> INLINE_BYTES) one at a time so early-stopping readers do not fetch unused bodies
      expect(peak).toBe(1);
    } finally { expect(active).toBe(0); }
  }
  await expect(scan(true)).rejects.toThrow('body read interrupted');
  await scan(false);
});

it('reuses completed small immutable content without another edge lookup and isolates the page link', async () => {
  const page = crypto.randomUUID(), base = 'https://service.test';
  const get = (link:string) => readLogPull(base,page,link,new URL(base+'/getContent?l=log1&h=one'),'application/cbor',undefined,
    async () => new Response(link,{headers:{'cache-control':'public, max-age=60, immutable','server-timing':'private'}}));
  expect(await (await get('a')).text()).toBe('a');
  const open = vi.spyOn(caches, 'open');
  try {
    const next = await get('a');
    expect(next.headers.has('server-timing')).toBe(false);
    expect(await next.text()).toBe('a');
    expect(open).not.toHaveBeenCalled();
    expect(await (await get('b')).text()).toBe('b');
  } finally { open.mockRestore(); }
  // Public open-read pages share one canonical edge/isolate cache key across rooms and logIds!
  let loads = 0;
  const pubGet = (roomId: string, logId: string, h: string) =>
    readLogPull(base, roomId, '', new URL(`${base}/getContent?l=${logId}&h=${h}&e=deflate-raw`), 'application/cbor', undefined,
      async () => { loads += 1; return new Response(`cas:${h}`, { headers: { 'cache-control': 'public, max-age=31536000, immutable' } }); }, logId);
  const hashTag = 'shared-' + crypto.randomUUID().slice(0, 8);
  expect(await (await pubGet('room-a', 'log-a', hashTag)).text()).toBe(`cas:${hashTag}`);
  expect(await (await pubGet('room-b', 'log-b', hashTag)).text()).toBe(`cas:${hashTag}`);
  expect(loads).toBe(1);
  for (const query of [
    `h=${hashTag}&e=deflate-raw`,
    `l=log-a&h=${hashTag}&e=deflate-raw&unknown=1`,
    `l=other&h=${hashTag}&e=deflate-raw`,
  ]) {
    const invalid = await readLogPull(base, 'room-a', '', new URL(`${base}/getContent?${query}`),
      'application/cbor', undefined, async () => new Response(null, { status: 400 }), 'log-a');
    expect(invalid.status).toBe(400);
  }
  // Public GET /getBlob shares one canonical edge cache entry across open rooms and logIds.
  let blobLoads = 0;
  const blobHash = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  const pubBlob = (roomId: string, logId: string) =>
    readLogPull(base, roomId, '', new URL(`${base}/getBlob?l=${logId}&h=${blobHash}&t=wasm`), 'application/wasm', undefined,
      async () => {
        blobLoads += 1;
        return new Response(new Uint8Array([0x00, 0x61, 0x73, 0x6d]), {
          headers: { 'content-type': 'application/wasm', 'cache-control': 'public, max-age=31536000, immutable' },
        });
      }, logId);
  expect(new Uint8Array(await (await pubBlob('room-a', 'log-a')).arrayBuffer())).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
  expect(new Uint8Array(await (await pubBlob('room-b', 'log-b')).arrayBuffer())).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
  expect(blobLoads).toBe(1);
  // Compressed pack streams (`t=pack&e=gzip`) share one canonical public edge entry, distinct from raw.
  let packLoads = 0;
  const pubPack = (roomId: string, logId: string, encoding: string) =>
    readLogPull(base, roomId, '', new URL(`${base}/getBlob?l=${logId}&h=${blobHash}&t=pack${encoding}`), 'application/vnd.chronolog-pack', undefined,
      async () => {
        packLoads += 1;
        return new Response(new Uint8Array([0x43, 0x4c, 0x50, 0x4b, 0x01, 0, 0, 0, 0]), {
          headers: { 'content-type': 'application/vnd.chronolog-pack', 'x-chronolog-encoding': encoding ? 'gzip' : 'raw', 'cache-control': 'public, max-age=31536000, immutable' },
        });
      }, logId);
  expect((await pubPack('room-a', 'log-a', '&e=gzip')).headers.get('x-chronolog-encoding')).toBe('gzip');
  expect((await pubPack('room-b', 'log-b', '&e=gzip')).headers.get('x-chronolog-encoding')).toBe('gzip');
  expect(packLoads).toBe(1);
  expect((await pubPack('room-a', 'log-a', '')).headers.get('x-chronolog-encoding')).toBe('raw');
  expect(packLoads).toBe(2);
});

it('consolidates sparse additions and keeps quotas, ordering, and cold reads after garbage collection', async () => {
  const tid = 'packed-cold-consolidation';
  const db = createPureR2LogStore(env, tid);
  const known = new Map<string, Uint8Array>();
  for (let round = 0; round < 5; round++) {
    const rows = Array.from({length: 12}, (_, i) => ({
      key: 'jobs/' + String((i * 5 + round + 30) % 60).padStart(3, '0'),
      value: new Uint8Array(i === 3 ? 5000 : 7).fill(round),
    }));
    await db.putMany!(rows);
    for (const {key, value} of rows) known.set(key, value);
  }
  const last = 'jobs/059';
  expect(await lastNotaryKeys(env, tid, ['jobs/', 'nothing/'])).toEqual([last, null]);
  expect(await db.compareAndSwap!(last, Uint8Array.of(9), Uint8Array.of(8))).toBe(false);
  await db.delete!(last);
  known.delete(last);
  await sweepNotaryGarbage(env, tid, Date.now() + 3600000);
  const files = new Proxy(env.FILES, { get(target, name) {
    const fn = Reflect.get(target, name, target) as unknown;
    return typeof fn === 'function' ? fn.bind(target) : fn;
  } });
  const cold = { ...env, FILES: files } as Env;
  const reader = createPureR2LogStore(cold, tid);
  const keys = [...known.keys()].sort();
  expect(await lastNotaryKeys(cold,tid,['jobs/'])).toEqual([keys.at(-1)]);
  expect(await reader.keys!('jobs/')).toEqual(keys);
  expect(await reader.getMany!(keys)).toEqual(keys.map(k=>known.get(k)));
  expect(await notaryLogBytes(cold, tid)).toBe([...known.values()].reduce((sum,v)=>sum+v.length,0));
});

it('a write invalidates anonymous boot across page links and empty cursor encodings', async () => {
  const base = 'https://service.test', page = crypto.randomUUID(), logId = crypto.randomUUID();
  let revision = 1;
  const read = async (link: string, request: object) => {
    const url = new URL('/log/boot', base);
    url.searchParams.set('a', encodeLogWire([request]));
    const response = await readLogPull(base, page, link, url, '', undefined,
      async () => new Response(String(revision), { headers: { 'cache-control': 'public, max-age=300' } }), logId);
    return response.text();
  };
  expect(await read('', { logId, cursors: {} })).toBe('1');
  revision++;
  expect(await read('', { logId, cursors: {} })).toBe('1');
  await invalidateLogBoot(base, page, logId);
  expect(await read('', { logId, cursors: {} })).toBe('2');
  revision++;
  expect(await read('reader', { logId })).toBe('2');
  expect(await read('', { logId, checkpoints: false })).toBe('3');
});

it('a boot begun before a write cannot refill the invalidated entry', async () => {
  const base = 'https://service.test', page = crypto.randomUUID(), logId = crypto.randomUUID();
  const url = new URL('/log/boot', base);
  url.searchParams.set('a', encodeLogWire([{ logId }]));
  const read = (load: () => Promise<Response>) => readLogPull(base, page, '', url, '', undefined, load, logId);
  const answer = (value: string) => new Response(value, { headers: { 'cache-control': 'public, max-age=300' } });
  await read(async () => {
    await invalidateLogBoot(base, page, logId);
    return answer('old');
  });
  expect(await (await read(async () => answer('new'))).text()).toBe('new');
});

it('separates gzip and plain log-edge caches, invalidates both boot variants, and preserves content-encoding on memoized content hits', async () => {
  const base = 'https://service.test', page = crypto.randomUUID(), logId = crypto.randomUUID();
  const bootUrl = new URL('/log/boot', base);
  bootUrl.searchParams.set('a', encodeLogWire([{ logId }]));
  let plainLoads = 0, gzLoads = 0;
  const readBoot = (gz: boolean) => readLogPull(base, page, '', bootUrl, '', undefined, async () => {
    if (gz) {
      gzLoads++;
      return new Response('boot-gz', { headers: { 'cache-control': 'public, max-age=300', 'content-encoding': 'gzip' }, encodeBody: 'manual' as const } as ResponseInit);
    }
    plainLoads++;
    return new Response('boot-plain', { headers: { 'cache-control': 'public, max-age=300' } });
  }, logId, gz);
  expect(await (await readBoot(false)).text()).toBe('boot-plain');
  expect(await (await readBoot(true)).text()).toBe('boot-gz');
  expect(await (await readBoot(false)).text()).toBe('boot-plain');
  expect(await (await readBoot(true)).text()).toBe('boot-gz');
  expect([plainLoads, gzLoads]).toEqual([1, 1]);
  await invalidateLogBoot(base, page, logId);
  await readBoot(false);
  await readBoot(true);
  expect([plainLoads, gzLoads]).toEqual([2, 2]);

  const contentUrl = new URL(`/log/getContent?l=${logId}&h=${'b'.repeat(64)}`, base);
  const rawPayload = Uint8Array.from([31, 139, 8, 0, 1, 2, 3, 4]);
  let contentLoads = 0;
  const readContent = (gz: boolean) => readLogPull(base, page, 'k', contentUrl, 'application/cbor', undefined, async () => {
    contentLoads++;
    return gz
      ? new Response(rawPayload, { headers: { 'cache-control': 'public, max-age=300, immutable', 'content-type': 'application/cbor', 'content-encoding': 'gzip', 'content-length': String(rawPayload.length) }, encodeBody: 'manual' as const } as ResponseInit)
      : new Response(Uint8Array.from([9, 9]), { headers: { 'cache-control': 'public, max-age=300, immutable', 'content-type': 'application/cbor', 'content-length': '2' } });
  }, logId, gz);
  const firstGz = await readContent(true);
  expect(firstGz.headers.get('content-encoding')).toBe('gzip');
  const secondGz = await readContent(true);
  expect(secondGz.headers.get('content-encoding')).toBe('gzip');
  expect(new Uint8Array(await secondGz.arrayBuffer())).toEqual(rawPayload);
  const firstPlain = await readContent(false);
  expect(firstPlain.headers.get('content-encoding')).toBeNull();
  expect(new Uint8Array(await firstPlain.arrayBuffer())).toEqual(Uint8Array.from([9, 9]));
  expect(contentLoads).toBe(2);
});

it('a failed anchoring run stays owed and retries, ever less often; a page without a log owes nothing', async () => {
  const { anchorDutyDue, noteAnchorDue, runAnchorDutyIfDue } = await import('../src/log-anchors');
  const h = await create();
  const failing = {
    genesisOf: async () => { throw Error('R2 unavailable'); },
    anchor: async () => [],
    nextAnchorAt: async () => null,
  };
  const { before, after } = await inDO(h.id, async t => {
    noteAnchorDue(t);
    const before = anchorDutyDue(t);
    await expect(runAnchorDutyIfDue(t, 'a'.repeat(64), failing as never, 'k')).rejects.toThrow(/R2 unavailable/u);
    return { before, after: anchorDutyDue(t) };
  });
  expect(before).not.toBeNull();
  expect(after).not.toBeNull();
  expect(after!).toBeGreaterThan(before!);
  // While it keeps failing the pauses grow, up to an hour; a new write asks at once again
  const { pauses, afterWrite } = await inDO(h.id, async t => {
    const pauses: number[] = [];
    let now = 0;
    try {
      for (let i = 0; i < 9; i++) {
        now = anchorDutyDue(t)!;
        t.now = () => now;
        await expect(runAnchorDutyIfDue(t, 'a'.repeat(64), failing as never, 'k')).rejects.toThrow(/R2 unavailable/u);
        pauses.push(anchorDutyDue(t)! - now);
      }
      noteAnchorDue(t);
      return { pauses, afterWrite: anchorDutyDue(t)! - now };
    } finally { Reflect.deleteProperty(t, 'now'); }
  });
  expect(pauses.every((p, i) => i === 0 || p >= pauses[i - 1]!)).toBe(true);
  expect(pauses.at(-1)).toBe(3_600_000);
  expect(afterWrite).toBe(0);
  // Nearest rejected case: with no page log the duty is dropped, not retried
  expect(await inDO(h.id, async t => {
    noteAnchorDue(t);
    const ran = await runAnchorDutyIfDue(t, null, failing as never, 'k');
    return [ran, anchorDutyDue(t)];
  })).toEqual([0, null]);
});

it('a deleted page tells its devices that it is gone without waking its object; an archived one does not say so', async () => {
  const pageWithLog = async () => {
    const h = await create(), owner = createLogIdentity();
    const { logId } = await createLog(connectLogService(`${h.page_url}_tendril/log`, { fetch: req }), {
      creator: owner, creatorAccountId: h.account!, domains: [{ domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] }],
    });
    return { h, logId };
  };
  const woken: string[] = [];
  const e = { ...env, TENDRIL: { idFromName: (id: string) => id, get: (id: string) => {
    woken.push(id);
    return env.TENDRIL.get(env.TENDRIL.idFromName(id));
  } } } as unknown as Env;
  const ask = (url: URL, init?: RequestInit) => route(new Request(url, init), e);
  const upgrade = { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': LOG_SIGNAL_PROTOCOL } };

  const { h, logId } = await pageWithLog(), archived = await pageWithLog();
  const bases = [new URL('_tendril/log/', h.page_url), new URL('/_tendril/log/', h.page_url)];
  expect(await connectLogService(bases[0]!.href, { signals: false, fetch: (url, init) => ask(new URL(url), init) }).genesisOf(logId)).toMatchObject({ logId });
  expect((await req(`${h.page_url}_tendril/manage`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=delete-page&confirm=DELETE' })).status).toBe(200);
  await apiJson(archived.h, 'POST', 'archive', undefined, 200);
  invalidateNotaryPage(h.id); invalidateNotaryPage(archived.h.id);

  woken.length = 0;
  for (const base of bases) {
    const host = connectLogService(base.href, { signals: false, fetch: (url, init) => ask(new URL(url), init) });
    await expect(host.pullAfter(logId, 'feed', '')).rejects.toThrow(/^LOG_GONE: this page was deleted$/u);
    await expect(host.boot({ logId })).rejects.toThrow(/^LOG_GONE/u);
    expect((await ask(new URL('signals', base), upgrade)).status).toBe(410);
  }
  expect(woken).toEqual([]);
  // Opening the page asks its object, which knows no link of it any more
  const page = await ask(new URL('page', bases[0]));
  expect([page.status, await page.json()]).toEqual([410, { error: 'LOG_GONE: this page was deleted' }]);

  const kept = connectLogService(new URL('_tendril/log', archived.h.page_url).href, { signals: false, fetch: (url, init) => ask(new URL(url), init) });
  await expect(kept.pullAfter(archived.logId, 'feed', '')).rejects.toThrow(/^disabled/u);
  // A database that does not answer says nothing about the page
  const broken = { ...e, ACCOUNTS: { prepare: () => { throw Error('D1 unavailable'); } } } as unknown as Env;
  await expect(route(new Request(new URL('pullAfter?a=[]', bases[0])), broken).then(r => r.status, () => 500)).resolves.not.toBe(410);
});

it('a log its administrators deleted is gone; one the host lost can still be restored', async () => {
  const h = await create(), owner = createLogIdentity();
  const host = connectLogService(`${h.page_url}_tendril/log`, { signals: false, fetch: req });
  const { logId } = await createLog(host, { creator: owner, creatorAccountId: h.account!, domains: [{ domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] }] });
  await setNotaryPageState(env, h.id, { logId: null, lost: logId });
  await env.ACCOUNTS.prepare('UPDATE tendrils SET log_id=NULL WHERE id=?').bind(h.id).run();
  invalidateNotaryPage(h.id);
  await expect(host.pullAfter(logId, 'feed', '')).rejects.toThrow(/^LOG_NOT_FOUND/u);
  await setNotaryPageState(env, h.id, { logId: null, deleted: logId });
  await expect(host.pullAfter(logId, 'feed', '')).rejects.toThrow(/^LOG_GONE: this log was deleted$/u);
});
