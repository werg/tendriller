// One Node peer of the scale harness, run as a child process (`fork`) of scripts/bench/scale/run.mjs.
// It is a real device of the page's owner account: its own Ed25519 signer, X25519 and X-Wing wrap
// keys in a native SQLite device store, a Chronolog ApplicationSession opened from the host's
// genesis bootstrap exactly as the agent program opens a page (docs/tutorial/shared/native-page.mjs),
// and the workspace's own installed @tendriller/core + @chronolog/peer-session (the code the page
// ships). It authenticates on the page origin with the owner's page session cookie, as a browser
// of the owner account does.
//
// Roles:
//  - `admin`: enrolls and is admitted by an online member (host-attested owner-account
//    auto-admission), then runs the admission controller (it admits every new owner device, as the
//    agent does) and participation (host sync, discovery push, admin checkpoint writer). It also
//    executes the parent's bulk commands: admitMember / removeMember (key rotation) / checkpoints.
//  - `author`: keys made first, admitted directly by the admin (`admitMember`, writer only), then a
//    session with only the host sync link (push + pull, no P2P): it authors operations.
//
// IPC: parent sends { id, cmd, args }; the peer answers { id, ok, value | error }. Unsolicited
// { event, ... } messages report progress (admission notices, checkpoint writer events).
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const config = JSON.parse(process.env.SCALE_PEER_CONFIG);
const { app, pageUrl, port, applicationId, cookie, storeDir, role, label } = config;
const mod = path => import(pathToFileURL(join(app, 'node_modules', path)).href);
const ps = await mod('@chronolog/peer-session/index.mjs');
const native = await mod('@chronolog/peer-session/native.mjs');
const mirror = await mod('@chronolog/peer-session/mirror.mjs');
const kernel = await mod('@chronolog/peer-session/kernel.mjs');
const core = path => mod(`@tendriller/core/${path}`);
const { createPeersClient } = await core('peers.mjs');
const admissionModule = await core('session/admission.mjs');
const { createAdmission, openPageGenesis } = admissionModule;
const hostSync = await core('session/host-sync.mjs');
const { participateApplication } = await core('session/participation.mjs');
const timeline = await core('session/timeline.mjs');
const { definition, imports, topics } = await import(pathToFileURL(join(app, 'pages', config.slug ?? 'scale', 'domain.mjs')).href);
const { WebSocket: UndiciWebSocket, getGlobalDispatcher } = await import('undici');

const send = message => { try { process.send?.(message); } catch {} };
const event = (name, detail = {}) => send({ event: name, label, at: Date.now(), ...detail });

// --- Page-origin transport: the loopback page origin with the host port, the owner's cookie, an Origin header.
const local = new URL(pageUrl); local.port = String(port);
const base = new URL('_tendril/', local).href;
const origin = local.origin;
const net = { requests: 0, bytesOut: 0, bytesIn: 0, ms: 0, byRoute: {}, lastMailboxMeta: null, lastControlMeta: null, errors: 0 };
const routeOf = url => { const path = new URL(url).pathname.replace(/^\/s\/[^/]+\//, '/'); return path.replace(/[0-9a-f]{64}/g, ':hash'); };
function account(url, method, outBytes, inBytes, ms, status) {
  const key = `${method} ${routeOf(url)}`;
  const row = net.byRoute[key] ??= { n: 0, out: 0, in: 0, ms: 0, errors: 0 };
  row.n++; row.out += outBytes; row.in += inBytes; row.ms += ms; if (status >= 400) { row.errors++; net.errors++; }
  net.requests++; net.bytesOut += outBytes; net.bytesIn += inBytes; net.ms += ms;
}
const bodyBytes = body => body == null ? 0 : typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength ?? 0;
async function pageFetch(url, init = {}) {
  const target = new URL(url);
  if (target.hostname.endsWith('.localhost') && !target.port) target.port = String(port);
  const headers = new Headers(init.headers);
  headers.set('Cookie', cookie);
  headers.set('Origin', origin);
  const started = performance.now();
  const { credentials: _c, cache: _k, ...rest } = init;
  const response = await fetch(target.href, { ...rest, headers, redirect: 'manual' });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const ms = performance.now() - started;
  account(target.href, init.method ?? 'GET', bodyBytes(init.body), bytes.byteLength, ms, response.status);
  const scope = /\/sync\/(control|mailbox)$/.exec(target.pathname)?.[1];
  if (scope && response.ok) {
    try { const meta = mirror.decodeHttpSyncPayload(bytes).meta; const plain = meta instanceof Map ? Object.fromEntries(meta) : meta;
      if (scope === 'mailbox') net.lastMailboxMeta = plain; else net.lastControlMeta = plain; } catch {}
  }
  return new Response(response.status === 204 || response.status === 304 ? null : bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
}
async function request(path, { method = 'GET', body, signal } = {}) {
  const response = await pageFetch(new URL(path, base).href, { method, ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const text = await response.text();
  let value = null; try { value = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) throw Object.assign(Error(`${value?.error?.message ?? 'host request failed'} (${response.status} ${path})`), { status: response.status, code: value?.error?.code ?? `http_${response.status}` });
  return value;
}
const socket = (url, protocols) => {
  const target = new URL(url); if (target.hostname.endsWith('.localhost') && !target.port) target.port = String(port);
  return new UndiciWebSocket(target.href, { protocols, dispatcher: getGlobalDispatcher(), headers: { Cookie: cookie, Origin: origin } });
};
const peers = createPeersClient({ base, applicationId, request, fetch: pageFetch, socket });

// --- Device and session
await mkdir(storeDir, { recursive: true });
const device = await native.openNativeDevice({ path: join(storeDir, 'device.sqlite'), create: true, quotaBytes: 8 * 1024 * 1024 * 1024 });
const keys = { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, pqWrapKey: device.pqWrapKey?.publicKey };
let session, admission, participation, link, opened;
const checkpointEvents = [];

async function open() {
  const started = performance.now();
  opened = await openPageGenesis({ store: device.store, identity: device.identity, wrapKey: device.wrapKey,
    ...(keys.pqWrapKey ? { pqWrapKey: keys.pqWrapKey } : {}), peers, applicationId, imports, topics, create: false });
  const genesisMs = performance.now() - started;
  session = await ps.createApplicationSession({ device, applicationId, genesis: opened.genesisBytes, casNodes: opened.casNodes,
    casMirrors: [base.replace(/\/+$/, '')], ...(opened.epoch0Key ? { epochKeys: new Map([[0, opened.epoch0Key]]) } : {}), definition });
  if (opened.controlSnapshot && session.wantsControlSnapshot?.()) await session.importControlSnapshot(opened.controlSnapshot).catch(() => false);
  if (opened.publicOps.length > 0 || (opened.checkpoints?.length ?? 0) > 0)
    await session.mergeFacts({ publicOps: opened.publicOps, encryptedEnvelopes: [], casNodes: opened.casNodes, retentions: [], evidence: opened.checkpoints ?? [] });
  if (role === 'admin' || role === 'member') {
    admission = createAdmission(session, { peers, wrapKey: device.wrapKey, ...(keys.pqWrapKey ? { pqWrapKey: keys.pqWrapKey } : {}),
      ...(opened.controlRevision ? { initialControlRevision: opened.controlRevision } : {}), store: device.store, subject: 'device',
      onEvent: notice => event('admission', { kind: notice.kind, publicKey: notice.publicKey, ...(notice.error ? { error: String(notice.error) } : {}) }) });
    // `rtc: 'native'`: direct WebRTC through the agent program's own stack (session/native-rtc.mjs,
    // werift); otherwise direct connections are off and peers that meet use the host relay.
    const participate = config.rtc === 'native' ? (await core('session/native-rtc.mjs')).participateNativeApplication : participateApplication;
    participation = participate(session, { peers, writerKind: 'agent',
      ...(config.rtc === 'native' ? {} : { openDirectConnection: async () => { throw Object.assign(Error('direct connections are off in the scale harness'), { code: 'direct_unavailable' }); } }),
      onNotification: notification => admission.notify(notification),
      ...(opened.fromCache ? {} : { controlSnapshotOps: opened.controlSnapshotOps ?? 0 }),
      onCheckpoint: item => { checkpointEvents.push({ at: Date.now(), ...item }); if (checkpointEvents.length > 500) checkpointEvents.shift(); event('checkpoint', item); },
      ...(config.checkpointDefaults ? { checkpointOptions: { defaults: { ...(await core('session/checkpoint-writer.mjs')).CHECKPOINT_DEFAULTS, ...config.checkpointDefaults } } } : {}) });
  } else {
    // Authors sync control (keys, membership) through the shared link. With `pushOnly` (default)
    // the link's mailbox scope is held and the author pushes only its own envelopes (`pushOwn`):
    // it never folds the other authors' ops, so seeding scales with the number of authors.
    link = hostSync.acquireHostSync(session, peers, config.pushOnly === false ? {} : { holdMailbox: () => true });
  }
  return { genesisMs: Math.round(genesisMs), openMs: Math.round(performance.now() - started), fromCache: Boolean(opened.fromCache) };
}

const until = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) { if (Date.now() > deadline) throw Error(`timeout: ${label}`); await new Promise(resolve => setTimeout(resolve, 50)); }
};
const me = () => session.device.identity.publicKey;
const synchronize = () => link ? link.synchronize() : hostSync.synchronizeHost(session, peers);

function stats() {
  const status = session?.status ?? {};
  const counters = ps.perfCounters?.() ?? {};
  const mem = process.memoryUsage();
  return {
    label, role, publicKey: keys.publicKey,
    held: { private: session?.factIds('private').size ?? 0, public: session?.factIds('public').size ?? 0 },
    epoch: session?.currentEpoch?.() ?? null,
    members: session ? (session.admission.roster().members ?? []).length : null,
    isAdmin: session ? session.isAdministrator(me()) : false, canAuthor: status.canAuthor ?? null,
    keyState: status.keyState ?? null, snapshot: status.snapshot ?? null, controlSnapshot: status.controlSnapshot ?? null,
    history: status.extensions?.history ?? null, hostStorage: status.extensions?.hostStorage ?? null, stuck: Boolean(status.stuck),
    rss: mem.rss, heapUsed: mem.heapUsed, external: mem.external,
    counters: Object.fromEntries(Object.entries(counters).filter(([key]) => /materialize|replay|decrypt|merge|sqlite|cas|verify|reducer\./i.test(key))),
    net: { ...net, byRoute: net.byRoute },
    rounds: session ? hostSync.hostRoundsStarted(session) : 0, lastRound: session ? hostSync.lastHostRound(session) : null,
    checkpoints: checkpointEvents.slice(-20), participation: participation?.status ?? null,
  };
}

let opCounter = 0, profiler = null;
const pushedOwn = new Set();
/** Push this author's envelopes the host has not been sent yet: sync-v3 requests with `push` only (no ranges, so the host sends nothing back). */
async function pushOwn() {
  const ids = [...session.factIds('private').ids('')].filter(id => !pushedOwn.has(id));
  let sent = 0, refused = 0;
  for (let index = 0; index < ids.length; index += 64) {
    const chunk = ids.slice(index, index + 64);
    const facts = await session.exportFactsById('private', chunk);
    const push = facts.encryptedEnvelopes.map(bytes => ({ id: ps.bytesToHex(kernel.encryptedEnvelopeDigest(bytes)), bytes }));
    const body = mirror.encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push, want: [] });
    const response = await pageFetch(new URL('sync/mailbox', base).href, { method: 'POST', headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' }, body: body.slice() });
    if (!response.ok) throw Error(`push-only mailbox request failed: ${response.status}`);
    const reply = mirror.decodeHttpSyncPayload(new Uint8Array(await response.arrayBuffer()));
    refused += reply.rejected?.length ?? 0;
    for (const id of chunk) pushedOwn.add(id);
    // What the host stored is delivered: a later rotation does not rewrap it (as `connectHttpSync` settles).
    const rejected = new Set((reply.rejected ?? []).map(item => item.id));
    await session.settleDelivered(push.map(item => item.id).filter(id => !rejected.has(id)));
    sent += push.length;
  }
  return { sent, refused };
}
const handlers = {
  keys: async () => keys,
  open: async () => open(),
  async waitAdmitted({ timeoutMs = 300_000, admin = false } = {}) {
    const started = performance.now();
    await until(() => session.isReader(me()) && session.status?.canAuthor !== false && session.hasEpochKey?.(session.currentEpoch()) !== false
      && (!admin || session.isAdministrator(me())), timeoutMs, `${label} admitted`);
    return { ms: Math.round(performance.now() - started) };
  },
  /** Author `inputs` (topic `notes` updates), `concurrency` submissions in flight; returns timings and rejections. */
  async author({ inputs, concurrency = 32, sync = true }) {
    const started = performance.now();
    const rejections = [], stuck = []; let bytes = 0, submitMs = 0, waitMs = 0;
    const before = { ...(ps.perfCounters?.() ?? {}) };
    for (let index = 0; index < inputs.length; index += concurrency) {
      const batch = inputs.slice(index, index + concurrency);
      const pending = [];
      for (const input of batch) {
        bytes += input.text?.length ?? 0;
        const t = performance.now();
        pending.push(await session.submit({ operationId: `${label}-${process.pid}-${++opCounter}`, updates: [{ topic: 'notes', input }] }));
        submitMs += performance.now() - t;
      }
      const w = performance.now();
      // A wait that times out (OPERATION_WAIT_TIMEOUT) is recorded with the op's inspection and the
      // session's key state, not thrown: a stuck op is a finding, the rest of the run still measures.
      const done = await Promise.all(pending.map(operation => operation.materialized().catch(error => {
        const status = session.status ?? {};
        stuck.push({ error: String(error?.message ?? error).slice(0, 120), op: inspect(operation).slice(0, 600),
          epoch: session.currentEpoch(), hasKey: session.hasEpochKey?.(session.currentEpoch()) ?? null, keyState: status.keyState ?? null, stuckStatus: Boolean(status.stuck), pendingDependencies: (status.pendingDependencies ?? []).slice(0, 4) });
        return { outcome: 'timeout' };
      })));
      waitMs += performance.now() - w;
      for (const item of done) if (item.outcome !== 'accepted') rejections.push(item.rejectionCode ?? item.outcome ?? 'rejected');
    }
    const authoredMs = performance.now() - started;
    let pushed = null;
    if (sync) { await synchronize(); if (config.pushOnly !== false) pushed = await pushOwn(); }
    const after = ps.perfCounters?.() ?? {};
    const delta = Object.fromEntries(Object.keys(after).filter(key => /materialize|rematerialize|reducer\.\w+\.[^.]+:default\.(calls|ms)|envelope.decrypt|merge/.test(key))
      .map(key => [key, Math.round((after[key] - (before[key] ?? 0)) * 10) / 10]));
    return { ops: inputs.length, bytes, authoredMs: Math.round(authoredMs), submitMs: Math.round(submitMs), waitMs: Math.round(waitMs), totalMs: Math.round(performance.now() - started), counters: delta, pushed, rejections, stuck: stuck.slice(0, 5), stuckCount: stuck.length };
  },
  sync: async () => { const started = performance.now(); const result = await synchronize();
    return { ms: Math.round(performance.now() - started), control: result?.control?.converged ?? null, mailbox: result?.mailbox?.converged ?? null, pulled: result?.mailbox?.pulled ?? 0 }; },
  /** Wait until this peer holds at least `count` private facts (envelopes), syncing meanwhile. */
  async waitHeld({ count, timeoutMs = 600_000 }) {
    const started = performance.now();
    const deadline = Date.now() + timeoutMs;
    while (session.factIds('private').size < count) {
      if (Date.now() > deadline) throw Error(`timeout: ${label} holds ${session.factIds('private').size}/${count}`);
      await synchronize().catch(() => {});
      if (session.factIds('private').size < count) await new Promise(resolve => setTimeout(resolve, 250));
    }
    // Materialization caught up too.
    await session.readView().then(view => view.release());
    return { ms: Math.round(performance.now() - started), held: session.factIds('private').size };
  },
  /** Admit members directly (administrator `admitMember`), `members` as { publicKey, wrapKey, pqWrapKey, writer?, administrator? }. */
  async admit({ members, concurrency = 1, label: memberLabel = 'scale member', timeoutMs = 300_000 }) {
    const started = performance.now();
    const perMember = [], before = new Set(session.factIds('public').ids(''));
    for (let index = 0; index < members.length; index += concurrency) {
      const pending = [];
      for (const member of members.slice(index, index + concurrency)) {
        const t0 = performance.now();
        pending.push(session.admitMember({ publicKey: member.publicKey, wrapKey: member.wrapKey, ...(member.pqWrapKey ? { pqWrapKey: member.pqWrapKey } : {}),
          label: memberLabel, subject: 'device', reader: true, writer: member.writer !== false, administrator: member.administrator === true, publisher: false })
          .then(operation => withTimeout(operation.materialized(), timeoutMs, () => `admitMember did not materialize in ${timeoutMs} ms: ${inspect(operation)}`))
          .then(done => { perMember.push(performance.now() - t0); return done; }));
      }
      for (const done of await Promise.all(pending)) if (done.outcome !== 'accepted') throw Error(`admitMember rejected: ${done.rejectionCode}`);
    }
    const signedMs = performance.now() - started;
    const exported = await opBytes(before);
    await synchronize();
    return { admitted: members.length, signedMs: Math.round(signedMs), totalMs: Math.round(performance.now() - started),
      perMemberMs: summarize(perMember), opBytes: exported };
  },
  /** Remove a member and rotate the key groups; the op size is the rotation's lockbox fan-out. */
  async remove({ publicKey }) {
    const started = performance.now(), before = new Set(session.factIds('public').ids('')), epochBefore = session.currentEpoch();
    const operation = await session.removeMember(publicKey, { rotateEpoch: true });
    const done = await withTimeout(operation.materialized(), 300_000, () => `removeMember did not materialize: ${inspect(operation)}`);
    if (done.outcome !== 'accepted') throw Error(`removeMember rejected: ${done.rejectionCode}`);
    const signedMs = performance.now() - started;
    const exported = await opBytes(before);
    const syncStarted = performance.now();
    const synced = await withTimeout(synchronize(), 120_000, () => 'host sync after the removal did not finish in 120 s').then(result => ({ control: result?.control?.converged ?? null }), error => ({ error: String(error?.message ?? error).slice(0, 300) }));
    return { signedMs: Math.round(signedMs), syncMs: Math.round(performance.now() - syncStarted), synced, refusal: hostSync.lastHostRound(session)?.error ?? null, epochBefore, epochAfter: session.currentEpoch(), opBytes: exported };
  },
  /** Export an admin checkpoint and upload it; sizes and times. */
  async checkpoint({ upload = true } = {}) {
    const started = performance.now();
    const bytes = await session.exportMaterializedSnapshot();
    const exportMs = performance.now() - started;
    if (!bytes) return { exported: false, exportMs: Math.round(exportMs) };
    const header = await (await mod('@chronolog/peer-session/kernel.mjs')).readSnapshotBundleHeader(bytes, session.logId).catch(error => ({ error: String(error?.message ?? error) }));
    let answer = null, uploadMs = null;
    if (upload) { const t0 = performance.now(); answer = await peers.uploadSnapshot(bytes).catch(error => ({ error: String(error?.message ?? error) })); uploadMs = Math.round(performance.now() - t0); }
    return { exported: true, bytes: bytes.byteLength, exportMs: Math.round(exportMs), uploadMs, answer,
      header: header?.error ? header : { ops: header?.ops?.count ?? null, envelopes: header?.envelopes?.count ?? null, epoch: header?.epoch ?? null } };
  },
  /** Wait until the `notes` query returns `count` notes (this device holds the page's current data). */
  async waitNotes({ count, timeoutMs = 600_000 }) {
    const started = performance.now(), deadline = Date.now() + timeoutMs;
    let seen = null;
    for (;;) {
      // The notes query is paged (newest 200 by default); `{ count: true }` is the total.
      const result = await session.query('notes', { count: true }).catch(() => null);
      seen = typeof result?.value === 'number' ? result.value : null;
      if (seen === count) break;
      if (Date.now() > deadline) throw Error(`timeout: ${label} shows ${seen}/${count} notes`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return { ms: Math.round(performance.now() - started), notes: seen };
  },
  /** In-process CPU profile (node:inspector, no port): `start`, then `stop` writes `path`. */
  async profile({ action, path }) {
    const inspector = await import('node:inspector/promises');
    profiler ??= new inspector.Session();
    if (action === 'start') { profiler.connect(); await profiler.post('Profiler.enable'); await profiler.post('Profiler.setSamplingInterval', { interval: 1000 }); await profiler.post('Profiler.start'); return true; }
    const { profile } = await profiler.post('Profiler.stop');
    const { writeFile } = await import('node:fs/promises'); await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, JSON.stringify(profile)); profiler.disconnect(); profiler = null;
    return { path };
  },
  /** Author one note now; returns the wall-clock time just before submit. */
  async put({ text, noteId }) {
    const t0 = Date.now();
    const op = await session.submit({ operationId: `${label}-put-${++opCounter}`, updates: [{ topic: 'notes', input: { action: 'putNote', noteId: noteId ?? `${label}-${opCounter}`, text } }] });
    const done = await op.materialized().catch(error => ({ outcome: String(error?.message ?? error) }));
    return { t0, localMs: Date.now() - t0, outcome: done.outcome };
  },
  /** Resolve with the wall-clock time at which every one of `texts` is in this device's notes (or null at timeout). */
  async watch({ texts, timeoutMs = 120_000 }) {
    const wanted = new Set(texts), started = Date.now();
    const seen = async () => { const value = (await session.query('notes', null).catch(() => null))?.value;
      if (!Array.isArray(value)) return false; const have = new Set(value.map(note => note.text)); return [...wanted].every(text => have.has(text)); };
    if (await seen()) return { at: Date.now() };
    return new Promise(resolve => {
      let busy = false, again = false;
      const check = async () => { if (busy) { again = true; return; } busy = true;
        try { if (await seen()) { stop(); clearTimeout(timer); resolve({ at: Date.now() }); return; } } finally { busy = false; }
        if (again) { again = false; void check(); } };
      const stop = session.onChange(() => void check());
      const timer = setTimeout(() => { stop(); resolve({ at: null, waitedMs: Date.now() - started }); }, timeoutMs);
    });
  },
  /** Peer links of this device and its process CPU/memory. */
  async usage() {
    const status = participation?.status ?? null; const cpu = process.cpuUsage(), mem = process.memoryUsage();
    return { connectedPeers: status?.connectedPeers?.length ?? 0, pending: status?.pendingConnections ?? 0, phase: status?.phase ?? null,
      cpuMs: Math.round((cpu.user + cpu.system) / 1000), rss: mem.rss, heapUsed: mem.heapUsed, net: { requests: net.requests, bytesIn: net.bytesIn, bytesOut: net.bytesOut, byRoute: net.byRoute } };
  },
  /** How many `$admission` setMember ops this replica holds for `publicKey` (duplicate admissions by racing admins). */
  async admissionsFor({ publicKey }) {
    const facts = await session.exportFacts();
    let n = 0; const authors = [];
    for (const raw of facts.publicOps) { try { const op = kernel.decodeSignedOperation(raw); const core = kernel.decodeOperationCore(op.coreBytes);
      for (const update of core.updates ?? []) if (update.topic === '$admission' && (update.input?.publicKey ?? update.input?.attestation?.payload?.publicKey ?? update.input?.member?.publicKey) === publicKey) { n++; authors.push(ps.bytesToHex(core.author).slice(0, 8)); } } catch {} }
    return { n, authors, member: session.isMember(publicKey) };
  },
  stats: async () => stats(),
  perf: async () => timeline.timeline(),
  async notes() {
    let error = null;
    const [count, page] = await Promise.all([{ count: true }, null].map(input => session.query('notes', input).catch(cause => { error ??= String(cause?.message ?? cause).slice(0, 300); return null; })));
    return { count: typeof count?.value === 'number' ? count.value : null, page: Array.isArray(page?.value) ? page.value.length : null, ...(error ? { error } : {}) };
  },
  async close() { await admission?.close().catch(() => {}); await participation?.close().catch(() => {}); link?.release(); await session?.close().catch(() => {}); await device.close?.(); setTimeout(() => process.exit(0), 50); return true; },
};

const withTimeout = (promise, ms, message) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error(message())), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
const inspect = operation => { try { return JSON.stringify(session.inspectOperation(operation.opId ?? operation.operationId), (_k, v) => typeof v === 'bigint' ? String(v) : v).slice(0, 1500); }
  catch (error) { return `uninspectable: ${error?.message}`; } };
/** Bytes of the public ops that appeared since `before` (the admission / rotation ops just authored). */
async function opBytes(before) {
  const ids = [...session.factIds('public').ids('')].filter(id => !before.has(id));
  if (!ids.length) return { n: 0, total: 0, max: 0 };
  try { const sizes = (await session.exportFactsById('public', ids)).publicOps.map(op => op.byteLength);
    return { n: sizes.length, total: sizes.reduce((a, b) => a + b, 0), max: Math.max(0, ...sizes) }; } catch { return null; }
}
function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), at = q => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { n: values.length, median: Math.round(at(0.5)), p90: Math.round(at(0.9)), max: Math.round(sorted.at(-1)) };
}

process.on('message', async ({ id, cmd, args }) => {
  try { send({ id, ok: true, value: await handlers[cmd](args ?? {}) }); }
  catch (error) { send({ id, ok: false, error: String(error?.stack ?? error).slice(0, 3000) }); }
});
// The harness owns this process: when it goes away, so does the peer.
process.on('disconnect', () => process.exit(0));
process.on('unhandledRejection', error => event('unhandled', { error: String(error?.stack ?? error).slice(0, 1000) }));
send({ event: 'ready', label, keys });
