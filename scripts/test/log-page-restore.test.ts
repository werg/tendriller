// Host loss (`session/log-page.ts`): the page's host keeps its notary key but loses its copy
// of the page log (its host copy deleted, or its store lost). A device that kept the whole
// verified history and administers the log gives it back as it opens the page; other devices
// wait for one, and none starts a new log over the lost one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogService,
  MemoryBytesStore,
  createLogIdentity,
  createLogServiceHandler,
  createBuiltinRuntime,
  decodeLogValue,
  encodeLogWire,
} from '@chronolog/peer-session/log-service';
import { giveAwayAgentCreation, openLogPage, syncOwnerRole, readPageBuilderPolicy } from '../../session/log-page.ts';
import { setGuestDeciders } from '../../session/log-grants.ts';
import type { LogApplicationSession } from '../../session/log-primitives.ts';
import type { Thrown } from './helpers/present.ts';
import { present } from './helpers/present.ts';

const BASE = 'https://page.test/';

const imports = {
  'app/notes': `export default {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
      const notes = Array.isArray(state) ? state : [];
      if (tx.payload?.command !== 'add') return { ok: false, code: 'unknown_command' };
      return { ok: true, state: [...notes, { text: String(tx.payload.arguments.text) }] };
    },
    query(state) { return state; },
  };`,
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

type NoteItem = { text: string };
type NotesApp = { topic(name: string): unknown };
type PageHostOptions = { owner?: string; pageOwner?: string | null };

/**
 * A page host whose log service can lose the page's log: `loseLog({ forget })` swaps in a service
 * with the same notary key over an empty store (`forget`: the page record drops its log id and
 * names it as the log to restore, as a deleted host copy's tombstone does).
 */
function pageHost({ owner = 'acct:owner', pageOwner = null }: PageHostOptions = {}) {
  const identity = createLogIdentity();
  let service = new LogService({ identity, origins: [new URL(BASE).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method: string, args: unknown[]) => Reflect.apply(Reflect.get(service, method) as (...params: unknown[]) => unknown, service, args) }, { prefix: '/_tendril/log' });
  let logId: string | null = null;
  let restoreLogId: string | null = null;
  let deletedLogId: string | null = null;
  let gone = false;
  const calls: string[] = [];
  const fetchAs = (account: string | null): typeof globalThis.fetch => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    const method = url.pathname.slice('/_tendril/log/'.length);
    calls.push(method);
    if (gone) return Response.json({ error: 'LOG_GONE: this page was deleted' }, { status: 410 });
    if (method === 'page') {
      let genesisWire: string | undefined;
      if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost */ }
      return Response.json({ logId, ...(genesisWire ? { genesisWire } : {}), ...(restoreLogId ? { restoreLogId } : {}), ...(logId === null && deletedLogId ? { deletedLogId } : {}), ...(pageOwner ? { owner: pageOwner } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account,
        role: account === owner ? 'owner' : account ? 'guest' : null });
    }
    if (method === 'attest') {
      const { deviceHex } = await request.json() as { deviceHex: string };
      return Response.json(service.issueJoinAttestation(logId ?? '', { deviceHex, accountId: account ?? '', issuedAtMs: Date.now() }));
    }
    if (method === 'openLog' && (account !== owner || restoreLogId)) return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
    const rawReqBytes = method === 'giveCopy' ? new Uint8Array(await request.clone().arrayBuffer()) : null;
    const res = await handler(request);
    if (!res) return new Response(null, { status: 404 });
    if (method === 'openLog' && res.ok) {
      logId = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } }).result?.logId ?? logId;
    }
    // The page's log is its own again once a restore completes (`giveCopy` final step has `end: 'log'`)
    if (method === 'giveCopy' && res.ok && rawReqBytes) {
      const args = decodeLogValue(rawReqBytes) as readonly unknown[];
      if ((args[2] as { body?: { end?: string } } | undefined)?.body?.end === 'log') { logId = restoreLogId ?? logId; restoreLogId = null; }
    }
    return res;
  };
  return {
    fetchAs, calls,
    /** The page is deleted: nothing of it exists on the host any more. */
    deletePage(): void { gone = true; },
    get logId(): string | null { return logId; },
    get service(): LogService { return service; },
    loseLog({ forget = false }: { forget?: boolean } = {}): void {
      service = new LogService({ identity, origins: [new URL(BASE).origin], store: new MemoryBytesStore() });
      if (forget) { restoreLogId = logId; logId = null; }
    },
    /** The owner starts the page over (server/src/log-service.ts `abandonLostLog`): the lost log is set aside for good. */
    startOver(): void { deletedLogId = restoreLogId; restoreLogId = null; },
  };
}

const notesOf = (app: NotesApp): string[] => (app.topic('notes') as NoteItem[]).map(n => n.text);

// A device that may admit seals the page keys to new members as it folds their admission
const handKeys = async (page: { app: { sync(): Promise<unknown> } }): Promise<void> => { await page.app.sync(); await page.app.sync(); };

test('a page whose host copy was deleted is restored by the owner\'s device that kept it; others wait, none starts a new log', { timeout: 180_000 }, async t => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = async (account: string, store: MemoryBytesStore) => {
    const page = await openLogPage({ settlement: { quietMs: 3_000, intervalMs: 20 }, base: BASE, store, imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
    t.after(() => page.app.close());
    return page;
  };
  const ownerStore = new MemoryBytesStore(), guestStore = new MemoryBytesStore();
  const first = await open('acct:owner', ownerStore);
  assert.equal(first.created, true);
  const logId = host.logId;
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).finalized();
  // A writer of another account joins and writes too
  const guest = await open('acct:guest', guestStore);
  assert.ok(guest.app.isWriter() && !guest.app.isAdministrator());
  await handKeys(first);
  await guest.app.sync();
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'by guest' } })).finalized();
  await first.app.sync();
  assert.deepEqual(notesOf(first.app), ['kept', 'by guest']);
  assert.equal(first.app.status.canRestoreHost, true);
  await first.app.close();
  await guest.app.close();

  // The host copy is deleted: the page record names the lost log, the service holds nothing
  host.loseLog({ forget: true });
  // A new device holds nothing of the log: it waits for one that does, and opens no new log
  await assert.rejects(open('acct:owner', new MemoryBytesStore()), (error: Thrown) => error.code === 'PAGE_LOG_AWAITING_RESTORE');
  // The writer kept the log but is no administrator: it opens from its store and waits
  const waiting = await open('acct:guest', guestStore);
  assert.equal(waiting.awaitingRestore, true);
  assert.equal(waiting.offline, true);
  assert.deepEqual(notesOf(waiting.app), ['kept', 'by guest']);
  await waiting.app.close();
  assert.equal(host.calls.includes('openLog'), true, 'only the first open created the log');
  assert.equal(host.calls.filter(m => m === 'openLog').length, 1);
  assert.equal(host.logId, null);

  // The owner's device that kept the whole history gives the host the log back as it opens
  const restored = await open('acct:owner', ownerStore);
  assert.equal(restored.created, false);
  assert.equal(restored.restored, true, 'the host got the log back');
  assert.equal(restored.page.logId, logId);
  assert.equal(host.logId, logId);
  assert.equal(host.calls.filter(m => m === 'openLog').length, 1, 'no new log');
  assert.deepEqual(notesOf(restored.app), ['kept', 'by guest']);
  // It goes on from the restored log, and the writer syncs on from where it was
  await (await restored.app.write('notes', 'add', { command: 'add', arguments: { text: 'after restore' } })).materialized();
  const back = await open('acct:guest', guestStore);
  assert.equal(back.awaitingRestore, undefined);
  await handKeys(restored);
  await back.app.sync();
  assert.deepEqual(notesOf(back.app), ['kept', 'by guest', 'after restore']);
  await (await back.app.write('notes', 'add', { command: 'add', arguments: { text: 'guest again' } })).materialized();
  await back.app.sync();
  // A new device of the owner's account joins the restored log and reads it all
  const fresh = await open('acct:owner', new MemoryBytesStore());
  assert.equal(fresh.joined, true);
  await handKeys(restored);
  await fresh.app.sync();
  await fresh.app.caughtUp();
  assert.deepEqual(notesOf(fresh.app), ['kept', 'by guest', 'after restore', 'guest again']);
  // The host that got the log back goes on anchoring it: its statements continue the chain the
  // devices hold, so the restored log's writes become final. (Fails on Chronolog 2207779f: the
  // restored service signs its chain again from seq 0, an equivocation, and finality stalls.)
  await restored.app.sync();
  assert.deepEqual(restored.app.session.finality('app').forks.map(e => e.by), [], 'the restored host continues its anchor chain');
  for (const s of [restored, back, fresh]) await s.app.close();
});

test('a host whose store lost the page log while its record kept the log id is restored the same way', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account: string, store: MemoryBytesStore) => openLogPage({ settlement: { quietMs: 3_000, intervalMs: 20 }, base: BASE, store, imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const ownerStore = new MemoryBytesStore();
  const first = await open('acct:owner', ownerStore);
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'one' } })).finalized();
  await first.app.close();
  const logId = host.logId;
  assert.ok(logId);

  host.loseLog();
  await assert.rejects(open('acct:owner', new MemoryBytesStore()), (error: Thrown) => error.code === 'PAGE_LOG_AWAITING_RESTORE');
  const again = await open('acct:owner', ownerStore);
  assert.equal(again.restored, true);
  assert.equal(host.logId, logId);
  assert.equal((await host.service.heldGenesis(logId)).logId, logId);
  await (await again.app.write('notes', 'add', { command: 'add', arguments: { text: 'two' } })).materialized();
  await again.app.sync();
  assert.deepEqual(notesOf(again.app), ['one', 'two']);
  await again.app.close();
});

test('with no device holding the lost log, the owner starts the page over: a new log, and the old one is not brought back', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account: string, store: MemoryBytesStore) => openLogPage({ settlement: { quietMs: 3_000, intervalMs: 20 }, base: BASE, store, imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const ownerStore = new MemoryBytesStore(), guestStore = new MemoryBytesStore();
  const first = await open('acct:owner', ownerStore);
  const lost = host.logId;
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'old' } })).finalized();
  const guest = await open('acct:guest', guestStore);
  await guest.app.sync();
  for (const s of [first, guest]) await s.app.close();
  host.loseLog({ forget: true });
  // Only the writer kept it, and it cannot restore it: the page waits
  const waiting = await open('acct:guest', guestStore);
  assert.equal(waiting.awaitingRestore, true);
  await waiting.app.close();
  await assert.rejects(open('acct:owner', new MemoryBytesStore()), (error: Thrown) => error.code === 'PAGE_LOG_AWAITING_RESTORE');

  // The owner gives up on it (Home's "Start over with a new log", tendril page restore --start-over)
  host.startOver();
  const fresh = await open('acct:owner', new MemoryBytesStore());
  assert.equal(fresh.created, true);
  assert.notEqual(host.logId, lost);
  assert.deepEqual(notesOf(fresh.app), []);
  // The device that kept the old log joins the new one; it does not bring the old one back
  const back = await open('acct:guest', guestStore);
  assert.equal(back.page.logId, host.logId);
  assert.equal(back.awaitingRestore, undefined);
  await handKeys(fresh);
  await back.app.sync();
  assert.deepEqual(notesOf(back.app), []);
  for (const s of [fresh, back]) await s.app.close();
});

/** The device `identity` as a member who may write on `owner`'s page: whoever vouches for a build does it from there. */
const joinAsWriter = async (owner: LogApplicationSession, options: Parameters<typeof openLogPage>[0], host: ReturnType<typeof pageHost>, account: string, identity: ReturnType<typeof createLogIdentity>) => {
  await owner.grant({ subject: account, role: 'writer', target: 'page' });
  await owner.sync();
  const { app, background } = await openLogPage({ ...options, builders: undefined, identity, store: new MemoryBytesStore(), fetch: host.fetchAs(account) });
  await background;
  await app.sync();
  return app;
};
/** Writes to `$builders` as `app`, and has `owner` know it. */
const sayBuild = async (app: LogApplicationSession, owner: LogApplicationSession, input: Record<string, unknown>) => {
  await app.sync();
  const { outcome, rejectionCode } = await (await app.submit({ updates: [{ topic: '$builders', input }] })).materialized();
  await app.sync();
  await owner.sync();
  return outcome === 'accepted' ? outcome : rejectionCode;
};

/** Waits for the page's final builder policy to be as `wanted`: only that one says whose builds count. The host closes a time once it has passed. */
const finalBuilders = async (host: ReturnType<typeof pageHost>, app: LogApplicationSession, wanted: (state: { claims: object; distrusted: object }) => boolean) => {
  const domain = present(app.session.domainOfTopic('$builders')), deadline = Date.now() + 30_000;
  for (;;) {
    await host.service.vote();
    await app.sync();
    const read = await app.session.queryFinal(domain, '$builders', {});
    if (read.kind === 'final' && wanted(read.value as Parameters<typeof wanted>[0])) return;
    assert.ok(Date.now() < deadline, 'the builder policy becomes final');
    await new Promise(resolve => setTimeout(resolve, 250));
  }
};

test('public pages can seed a builder quorum, audit and re-open as deferred workers', async t => {
  const host = pageHost(), store = new MemoryBytesStore();
  const identities = [createLogIdentity(), createLogIdentity(), createLogIdentity()];
  const keys = identities.map(id => id.id);
  const builders = { builders: keys, threshold: 2 };
  const opts = { base: BASE, settlement: { quietMs: 3_000, intervalMs: 20 }, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins: createBuiltinRuntime(), syncIntervalMs: 0 };
  await assert.rejects(openLogPage({ ...opts, builders }), { code: 'PAGE_COMPUTE_PRIVATE' });
  await assert.rejects(openLogPage({ ...opts, builders: { ...builders, builders: [keys[0], keys[0]] } }), { code: 'PAGE_BUILDERS_INVALID' });
  await assert.rejects(openLogPage({ ...opts, compute: 'worker', derive: 'submitters' }), { code: 'PAGE_COMPUTE_INVALID' });
  assert.equal(host.logId, null);
  const { app } = await openLogPage({ ...opts, privateLog: false, builders, compute: 'audit' });
  try {
    assert.equal(app.jetDiagnostics().auditMode, true);
    const policy = await app.query('$builders', {}) as { builders: string[]; threshold: number };
    assert.deepEqual(policy.builders, keys.slice().sort());
    assert.equal(policy.threshold, 2);
    assert.deepEqual(await app.query('$builders', { kind: 'distrusted' }), []);
    const refs = await Promise.all([0, 1, 2].map(n => app.cas.put(new Uint8Array([n]), [], 'public')));
    await app.session.publishContent(refs);
    const [liar, a, b] = await Promise.all(identities.map((identity, i) => joinAsWriter(app, { ...opts, privateLog: false }, host, 'acct:builder' + i, identity)));
    t.after(() => Promise.all([liar, a, b].map(member => member?.close())));
    const submit = async (input: unknown) => (await app.submit({ updates: [{ topic: '$builders', input }] })).finalized();
    assert.equal((await submit({ action: 'prove', verified: { status: 'step-invalid' } })).outcome, 'rejected');
    const cas = (i: number) => 'cas:sha256-' + refs[i], built = { drvRef: cas(0), runtime: 'tendril-build' };
    assert.equal(await sayBuild(liar!, app, { action: 'claim', kind: 'build', ...built, outputRef: cas(2) }), 'accepted');
    const [claim] = Object.keys((await app.query('$builders', {}) as { claims: object }).claims);
    assert.equal((await submit({ action: 'challenge', claim, recomputedOutput: cas(1) })).outcome, 'accepted');
    const vote = { action: 'vote', challenge: claim, outputRef: cas(1), runtime: built.runtime };
    assert.equal(await sayBuild(liar!, app, vote), 'party_cannot_verify');
    assert.equal(await sayBuild(a!, app, vote), 'accepted');
    assert.equal(await sayBuild(a!, app, vote), 'voted_already');
    assert.deepEqual(await app.query('$builders', { kind: 'distrusted' }), []);
    assert.equal(await sayBuild(b!, app, vote), 'accepted');
    await finalBuilders(host, app, state => Object.keys(state.distrusted).length === 1);
    assert.deepEqual(await app.query('$builders', { kind: 'distrusted' }), [keys[0]]);
    assert.deepEqual((await readPageBuilderPolicy(app)).trustedSigners, new Set(keys.slice(1)));
    assert.equal((await submit({ action: 'pardon', signer: keys[0] })).outcome, 'accepted');
    assert.deepEqual(await app.query('$builders', { kind: 'distrusted' }), []);
    assert.deepEqual((await readPageBuilderPolicy(app)).trustedSigners, new Set(keys));
    const change = await app.submit({ updates: [{ topic: '$builders', input: { action: 'configure', quorum: 3 } }] });
    assert.equal((await change.finalized()).outcome, 'accepted');
  } finally { await app.close(); }
  const worker = await openLogPage({ ...opts, compute: 'worker' });
  try {
    assert.equal(worker.app.jetDiagnostics().auditMode, false);
    assert.equal((await worker.app.query('$builders', {}) as { quorum: number }).quorum, 3);
  } finally { await worker.app.close(); }
});

test('governed publication checks bytes, independent audits and the latest sanctions before signing', async t => {
  const { putDerivationNode, putPackageDag } = await import('@chronolog/peer-session/kernel');
  const { claimPageBuild, verifyPageBuild, auditPageBuild, publishSandboxBuild } = await import('../../session/sandbox-build.ts');
  const { preparePublication } = await import('../../session/publication.ts');
  const host = pageHost(), store = new MemoryBytesStore();
  const [one, two, audit] = [createLogIdentity(), createLogIdentity(), createLogIdentity()];
  const options = {
    settlement: { quietMs: 3_000, intervalMs: 20 },
    base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins: createBuiltinRuntime(),
    syncIntervalMs: 0, privateLog: false, builders: { builders: [one.id, two.id],
      auditors: [audit.id], threshold: 2, requireAudit: true },
  };
  const { app } = await openLogPage(options);
  t.after(() => app.close());
  const pub = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('hello') }]);
  const built = { ok: true, files: pub.files, assets: pub.assets, treeRoot: pub.treeRoot };
  const { ref: fn } = await putPackageDag(app.cas, { name: 'test/builder',
    files: { 'index.js': `import { put } from 'chronolog:cas';
      export default { derive() { return { output: 'cas:sha256-' + put('different', []) }; } };` },
    builtins: ['chronolog:cas'] });
  const { ref: drvRef } = await putDerivationNode(app.cas, {
    format: 'chronolog-drv/v2', profile: 'quickjs-inline', fn, inputs: [], params: {},
    limits: { maxMemoryBytes: 32 * 1024 * 1024, maxFuel: 50000 }, verifiable: true,
  });
  const runtime = 'quickjs-ng', outputRef = built.treeRoot;
  const [first, second, auditor] = await Promise.all([one, two, audit].map((identity, i) => joinAsWriter(app, options, host, 'acct:member' + i, identity)));
  t.after(() => Promise.all([first, second, auditor].map(member => member?.close())));
  // What the owner's device built; the others take it from there in place of building it
  const { putBlobDag } = await import('@chronolog/peer-session/kernel');
  await putBlobDag(app.cas, pub.blobs[0], 'public');
  await app.cas.put(pub.tree.bytes, pub.tree.links, 'public');
  const claim = async (member: LogApplicationSession | undefined, output = outputRef) => {
    await present(member).sync();
    await claimPageBuild(present(member), { drvRef, outputRef: output, runtime }, { from: app.cas });
    await present(member).sync();
    await app.sync();
  };
  const settled = (claims: number) => finalBuilders(host, app, state => Object.keys(state.claims).length === claims);
  const check = () => verifyPageBuild(app, { drvRef, outputRef, runtime });
  // The owner may write, but is no builder of the page, and a builder who got something else is none of this tree
  await claim(app);
  await claim(first);
  await claim(second, drvRef);
  await settled(3);
  await assert.rejects(check(), /THRESHOLD_UNMET/u);
  await claim(second);
  await settled(4);
  await assert.rejects(check(), /AUDIT_REQUIRED/u);
  await claim(auditor);
  await settled(5);
  assert.deepEqual(await check(), { outputRef, builders: [one.id, two.id].sort(), auditors: [audit.id] });
  await assert.rejects(verifyPageBuild(app, { drvRef, outputRef, runtime: 'another' }), /THRESHOLD_UNMET/u);
  const claimId = present((await readPageBuilderPolicy(app)).claims.find(c => c.signer === one.id)).id;
  await assert.rejects(auditPageBuild(app, 'f'.repeat(64)), /CLAIM_NOT_FOUND/u);
  const challenge = present((await auditPageBuild(app, claimId)).challenge);
  assert.equal(challenge.claim, claimId);
  assert.notEqual(challenge.recomputedOutput, outputRef);
  const calls: string[] = [];
  const signed: { treeRoot?: string }[] = [];
  const session = Object.create(app, { publishRelease: { value: async (value: { treeRoot?: string }) => { signed.push(value); } } });
  const owner = new Proxy(session, { get(target, key) {
    if (key === 'publishRelease') return target.publishRelease;
    const v = Reflect.get(app, key) as unknown;
    return typeof v === 'function' ? v.bind(app) : v;
  } });
  const request = async (path: string) => {
    calls.push(path);
    return path === '/log/page' ? { logId: app.logId } : { missing: [] };
  };
  const publish = (build: typeof built, send: typeof request) => publishSandboxBuild({ session: owner, request: send, built: build,
    verification: { drvRef, runtime } });
  await assert.rejects(publish({ ...built, assets: [{ ...pub.assets[0], bytes: btoa('changed') }] }, request),
    /TREE_MISMATCH/u);
  assert.deepEqual(calls, []);
  await publish(built, request);
  assert.equal(signed.length, 1);
  assert.equal(signed[0].treeRoot, built.treeRoot);
  // The challenge reaches the log between upload and authorization to sign.
  await assert.rejects(publish(built, async path => {
    if (path === '/log/assets') {
      const op = await app.submit({ updates: [{ topic: '$builders', input: challenge }] });
      assert.equal((await op.finalized()).outcome, 'accepted');
    }
    return request(path);
  }), /COMPUTE_DISPUTED/u);
  assert.equal(signed.length, 1);
});

test('after handing the page to a person the creating agent keeps its copy and waits; a device of theirs restores the log', async t => {
  const agent = 'agent:maker';
  const host = pageHost({ owner: agent });
  const options = { base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(agent),
    settlement: { quietMs: 3_000, intervalMs: 20 },
    builtins: createBuiltinRuntime(), syncIntervalMs: 0 };
  const first = await openLogPage(options);
  t.after(() => first.app.close());
  await first.background;
  await syncOwnerRole(first.app, 'acct:owner');
  const theirs = { ...options, store: new MemoryBytesStore(), fetch: host.fetchAs('acct:owner') };
  const owner = await openLogPage(theirs);
  t.after(() => owner.app.close());
  await first.app.sync();
  await first.app.confirmDevice(owner.app.id);
  await giveAwayAgentCreation(first.app, 'acct:owner');
  assert.equal(first.app.isAdministrator(), false);
  assert.equal(first.app.can('administrator'), true);
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'after handover' } })).finalized();
  const id = host.logId;
  await handKeys(first);
  await owner.app.sync();
  assert.deepEqual(notesOf(owner.app), ['after handover']);
  await first.app.close();
  await owner.app.close();
  host.loseLog({ forget: true });
  const waiting = await openLogPage(options);
  t.after(() => waiting.app.close());
  assert.equal(waiting.awaitingRestore, true);
  assert.equal(waiting.restoreError, undefined, 'it did not try what the host refuses');
  assert.deepEqual(notesOf(waiting.app), ['after handover']);
  const back = await openLogPage(theirs);
  t.after(() => back.app.close());
  assert.equal(back.restored, true, 'their device restored the whole log');
  assert.equal(host.logId, id);
  assert.deepEqual(notesOf(back.app), ['after handover']);
});

test('deferHandover keeps creator governance across background housekeeping until finishHandover runs', async t => {
  const agent = 'agent:maker';
  const host = pageHost({ owner: agent, pageOwner: 'acct:owner' });
  const opened = await openLogPage({
    base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(agent),
    settlement: { quietMs: 3_000, intervalMs: 20 }, builtins: createBuiltinRuntime(), syncIntervalMs: 0,
    deferHandover: true,
  });
  t.after(() => opened.app.close());
  await opened.background;
  // Background granted acct:owner the owner role, but deferred revoking the creating agent's own governance.
  assert.equal(opened.app.isAdministrator(), true, 'creating agent retains govern while handover is deferred');
  await setGuestDeciders(opened.app, 'anyone');
  await present(opened.finishHandover)();
  assert.equal(opened.app.isAdministrator(), false, 'finishHandover relinquishes creator owner role');
  assert.equal(opened.app.can('administrator'), true, 'creating agent keeps admin role after handover');
});

test('an open page stops asking once its host says it was deleted, and keeps asking for a log the host only lost', { timeout: 120_000 }, async t => {
  const builtins = createBuiltinRuntime();
  const opened = async () => {
    const host = pageHost();
    const page = await openLogPage({ settlement: { quietMs: 3_000, intervalMs: 20 }, base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 20 });
    t.after(() => page.app.close());
    await page.background;
    await (await page.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).materialized();
    return { host, app: page.app };
  };
  const until = async (check: () => boolean) => { for (let i = 0; !check(); i++) { assert.ok(i < 1_000, 'it happens in time'); await new Promise(resolve => setTimeout(resolve, 10)); } };
  const callsWithin = async (host: ReturnType<typeof pageHost>, ms: number) => { const before = host.calls.length; await new Promise(resolve => setTimeout(resolve, ms)); return host.calls.length - before; };

  const deleted = await opened();
  deleted.host.deletePage();
  await until(() => deleted.app.status.network === 'paused');
  assert.match(deleted.app.status.syncError ?? '', /^LOG_GONE/u);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await callsWithin(deleted.host, 1_000), 0);
  assert.deepEqual(notesOf(deleted.app), ['kept']);

  const lost = await opened();
  lost.host.loseLog();
  await until(() => lost.app.status.hostMissing);
  assert.equal(lost.app.status.network, 'online');
  assert.ok(await callsWithin(lost.host, 1_000) > 0);
});
