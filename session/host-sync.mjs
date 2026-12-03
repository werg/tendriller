/**
 * The one fact path between a session and its Tendriller host: Chronolog sync-v3
 * (`connectHttpSync`) against `peers.syncEndpoint` (`<base>/sync/{control,mailbox}`).
 *
 * One link per session, shared by participation (which holds it while it owns the
 * network) and the admission controller (which synchronizes once per pass).
 * `mode: 'always'`: every new local or peer-delivered fact is pushed to the host
 * even while peer links are open, so the host's store-and-forward mailbox holds it
 * for peers that are offline now.
 *
 * Public CAS reaches the host beside the facts that need it: a control request that
 * pushes operations also carries the public CAS subgraphs those operations name. Whatever
 * the host reports missing (`meta.casWant`) the Chronolog sync client answers within the same
 * reconcile (`getCasNodes`). Each node is offered at most once per link and nodes the host
 * sent are never offered back.
 *
 * A device that adopted a snapshot bundle covers its history without holding the covered
 * envelopes (`coverMailbox`). Until it holds them, rounds reconcile the mailbox as if it did, so
 * the host sends only envelopes the snapshot does not cover; one background reconcile then
 * fetches the covered envelopes (for the snapshot's verifying replay) after the rounds queued at
 * that time, so neither first data nor `history` waits for history the snapshot already holds.
 * The coverage is one state machine (`coverageTransition`): none → covered → backfilling → held.
 *
 * Every reconcile outside the link (a round's covered mailbox, the backfill, a control pass)
 * stages what it pulls and merges once when it ends (`stageHttpSyncFacts`), as the link does, so
 * a catch-up materializes once instead of once per reply page; and counts the envelopes an
 * adopted, unsettled snapshot covers as held (`settled`: `session.snapshotCoveredFactIds`).
 * Facts the host refuses for good (`refused`: a read-only member's write) and ids it lists but
 * cannot serve (`unavailable`: tombstones) leave later comparisons on every client; a change of
 * this device's access (`readiness.access`) offers and asks for them again.
 */
import { bytesToHex, connectHttpSync, decodeRecord, encodeRecord, HTTP_SYNC_SOURCE, stageHttpSyncFacts } from '@chronolog/peer-session';
import { createHttpSyncClient, decodeHttpSyncPayload, encodeHttpSyncPayload, FactIdSet } from '@chronolog/peer-session/mirror';
import { measure, now as timelineNow } from './timeline.mjs';
import { readinessOf, reads } from './readiness.mjs';

/** Proactive CAS leaves room beneath the host's complete 8 MiB request bound. */
const REQUEST_BUDGET = 3.5 * 1024 * 1024;
const MAX_CAS_PER_REQUEST = 256;
const CAS_REF = /cas:sha256-([0-9a-f]{64})(?![0-9a-f])|(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gu;
// Only explicit `cas:sha256-` refs are pulled (a bare 64-hex string in an op is usually a key, not CAS).
const PULL_REF = /cas:sha256-([0-9a-f]{64})(?![0-9a-f])/gu;
const latin1 = new TextDecoder('latin1');

const links = new WeakMap();
// Per session: facts it authored that the host has not yet received or refused
// (`HttpSyncLink.pendingDelivery`), carried across link reopenings.
const deliveries = new WeakMap();
const deliveryOf = session => {
  let value = deliveries.get(session);
  if (!value) deliveries.set(session, value = { count: 0, listeners: new Set() });
  return value;
};
// Per session: completed host rounds (`synchronize()` through this module), for the
// `history` catch-up state (`history.mjs`).
const rounds = new WeakMap();
const roundsOf = session => {
  let value = rounds.get(session);
  if (!value) rounds.set(session, value = { started: 0, requests: 0, last: null, listeners: new Set() });
  return value;
};
function reportRound(session, round) {
  const value = roundsOf(session);
  value.last = round;
  for (const listener of [...value.listeners]) { try { listener(round); } catch {} }
}

/**
 * The host's mailbox storage as the last mailbox reply described it, published as the session's
 * `hostStorage` status extension: `{ state: 'trimmed', trimmed, bytes, maxBytes, items, maxItems,
 * unavailable }` once the host evicted envelopes for space (it keeps only recent history; older
 * history comes from a checkpoint or peers), `{ state: 'unavailable', unavailable, ... }` when it
 * evicted none but lists envelopes this device lacks and it cannot serve (`unavailable`: covered
 * by a checkpoint), absent otherwise. Set only when a count changes, so an idle page publishes
 * nothing.
 */
const hostStorageSeen = new WeakMap();
function observeHostStorage(session, meta, unavailable = 0) {
  if (!meta || typeof meta !== 'object' || typeof session.setStatusExtension !== 'function') return;
  const field = key => Number((meta instanceof Map ? meta.get(key) : meta[key]) ?? NaN);
  const trimmed = field('mailboxTrimmed');
  if (!Number.isFinite(trimmed)) return;
  const key = `${trimmed}:${unavailable}`;
  if (hostStorageSeen.get(session) === key) return;
  hostStorageSeen.set(session, key);
  const usage = { trimmed, bytes: field('mailboxBytes') || 0, maxBytes: field('mailboxMaxBytes') || 0,
    items: field('mailboxItems') || 0, maxItems: field('mailboxMaxItems') || 0, unavailable };
  const value = trimmed > 0 ? { state: 'trimmed', ...usage } : unavailable > 0 ? { state: 'unavailable', ...usage } : undefined;
  try { session.setStatusExtension('hostStorage', value); } catch {}
}

/**
 * Facts this device holds that the host refused for good, published as the session's
 * `hostRefused` status extension: `{ facts, control, mailbox, codes: { [code]: count } }` (a
 * read-only member's write is `auth`), absent when there are none. They never fail a round's
 * convergence (Chronolog's `refused`); a change of this device's access offers them again.
 */
const hostRefusedSeen = new WeakMap();
function observeHostRefusals(session, result) {
  if (typeof session.setStatusExtension !== 'function') return;
  const control = result?.control?.refused ?? [], mailbox = result?.mailbox?.refused ?? [];
  const codes = {};
  for (const item of [...control, ...mailbox]) { const code = String(item?.code ?? 'refused'); codes[code] = (codes[code] ?? 0) + 1; }
  const value = control.length + mailbox.length > 0 ? { facts: control.length + mailbox.length, control: control.length, mailbox: mailbox.length, codes } : undefined;
  const key = JSON.stringify(value ?? null);
  if (hostRefusedSeen.get(session) === key) return;
  hostRefusedSeen.set(session, key);
  try { session.setStatusExtension('hostRefused', value); } catch {}
}

/** Host rounds started for `session` so far (round `seq` values are 1-based and increasing). */
export function hostRoundsStarted(session) { return roundsOf(session).started; }
/**
 * Sync requests sent to the host for `session` so far. A round's `requests` name the index of
 * the last request of each scope, so its convergence describes the host as of that request.
 */
export function hostRequestsSent(session) { return roundsOf(session).requests; }
/** The last completed or failed host round of `session`, or null. */
export function lastHostRound(session) { return roundsOf(session).last; }
/**
 * Observe completed host rounds: `{ seq, ok, control, mailbox, mailboxHeld, requests, error }`,
 * plus `closed: true` on a failed round whose link its holder closed meanwhile (the failure is
 * that close, not the host). Rounds report when they end, so a long round can report after a
 * later one (compare `seq`).
 * `control` / `mailbox` are `{ converged, pulled, refused, unavailable }` (mailbox null when the
 * round ran no mailbox scope; `refused`: facts held here the host refused for good, `unavailable`:
 * ids it lists but cannot serve, neither failing `converged`); `mailboxHeld` is true when the mailbox scope was deferred during the round;
 * `requests` is `{ control, mailbox }`, the `hostRequestsSent` index of each scope's last
 * request in the round (null when it sent none). Converged roots compare against the host as
 * of that request, so a round that started earlier still proves what its later requests saw.
 */
export function onHostRound(session, listener) {
  const value = roundsOf(session);
  value.listeners.add(listener);
  return () => { value.listeners.delete(listener); };
}

function setDelivery(session, count) {
  const value = deliveryOf(session);
  if (value.count === count) return;
  value.count = count;
  for (const listener of [...value.listeners]) { try { listener(count); } catch {} }
}

/** Facts this session authored that its host has not received yet (stays > 0 while the host is unreachable). */
export function hostPendingDelivery(session) { return deliveryOf(session).count; }
/** Observe `hostPendingDelivery(session)` changes. */
export function onHostPendingDelivery(session, listener) {
  const value = deliveryOf(session);
  value.listeners.add(listener);
  return () => { value.listeners.delete(listener); };
}

/** CAS hashes an encoded operation names (`cas:sha256-<hex>` refs and bare hashes). */
function namedHashes(bytes) {
  const out = new Set();
  for (const match of latin1.decode(bytes).matchAll(CAS_REF)) out.add(match[1] ?? match[0]);
  return out;
}

// --- Snapshot coverage (`coverMailbox`, `coverControl`) ---
/**
 * One coverage per sync scope: the facts an adopted snapshot covers that this session does not
 * hold (`mailbox`: a private snapshot's envelope digests; `control`: a public snapshot's op ids).
 * The states: `none` (nothing covered), `covered` (rounds reconcile the scope as if holding `ids`,
 * so the host sends only what the snapshot does not cover), `backfilling` (one background
 * reconcile without the cover fetches the covered facts; rounds still use the cover) and `held`
 * (cover cleared). `ids` is the covered set (its identity names one coverage).
 *
 * The covered facts are fetched only when something replays them: the verifying replay of a
 * provisional snapshot (`readiness.state === 'provisional'`, `snapshotTrust: 'verify'`), or an
 * explicit audit (`audit()`). A trusted snapshot (`snapshotTrust: 'administrators'`) stays
 * covered: its history is never downloaded or merged.
 */
export const COVERAGE_NONE = Object.freeze({ phase: 'none' });
export const COVERAGE_HELD = Object.freeze({ phase: 'held' });
/**
 * The pure coverage transition: `(state, event) => { state, effects }`. Events:
 * - `{ type: 'cover', ids }`: an adopted snapshot's covered ids not held yet (empty: `none`).
 * - `{ type: 'round-ok', reader, queued, verifying }`: a round completed; a reader with no round
 *   queued after it whose snapshot is being verified starts the backfill (effect `backfill`).
 * - `{ type: 'audit', reader }`: an explicit audit needs the covered facts: a reader backfills now.
 * - `{ type: 'backfill-done', ids, ok, reader, complete }`: the backfill of coverage `ids` ended;
 *   only a successful one by a reader after which every covered id is held (`complete`: the
 *   fast path's after-the-fact check, by count) clears the cover (`held`); anything else keeps it
 *   (`covered`) for a later round's backfill.
 * - `{ type: 'rejected' }`: the adopted snapshot was disproved; its cover goes (`none`) and a
 *   round fetches the history (effect `round`).
 * The cover is never dropped on a failure or while the device does not read.
 */
export function coverageTransition(state, event) {
  const stay = { state, effects: [] };
  const covering = state.phase === 'covered' || state.phase === 'backfilling';
  const backfill = { state: Object.freeze({ phase: 'backfilling', ids: state.ids }), effects: ['backfill'] };
  switch (event?.type) {
    case 'cover':
      return { state: event.ids?.size ? Object.freeze({ phase: 'covered', ids: event.ids }) : COVERAGE_NONE, effects: [] };
    case 'round-ok':
      return state.phase === 'covered' && !event.queued && event.reader && event.verifying ? backfill : stay;
    case 'audit':
      return state.phase === 'covered' && event.reader ? backfill : stay;
    case 'backfill-done':
      if (state.phase !== 'backfilling' || state.ids !== event.ids) return stay;
      return { state: event.ok && event.reader && event.complete !== false ? COVERAGE_HELD : Object.freeze({ phase: 'covered', ids: state.ids }), effects: [] };
    case 'rejected':
      return covering ? { state: COVERAGE_NONE, effects: ['round'] } : stay;
    default:
      return stay;
  }
}

/**
 * The coverage of one scope of a link: the state, the running round's covered reconcile, and the
 * two clients (a round's, counted as round requests, and the background backfill's).
 * `reconcile(client, ids)` reconciles the scope from `ids`; `reads()` says whether this session
 * reads the scope; `held()` defers it (the mailbox while a snapshot waits for its key).
 */
function createCoverage(entry, { scope, roundClient, backfillClient, reconcile, reads, held = () => false }) {
  const facts = scope === 'mailbox' ? 'private' : 'public';
  let state = COVERAGE_NONE, round = null, incomplete = 0, backfilling = null;
  const covers = () => state.phase === 'covered' || state.phase === 'backfilling';
  function dispatch(event) {
    const next = coverageTransition(state, event);
    state = next.state;
    for (const effect of next.effects) {
      if (effect === 'backfill') backfilling = backfill(state.ids);
      else if (effect === 'round') void synchronize(entry, { critical: scope === 'control' }).catch(() => {});
    }
  }
  const heldIds = () => {
    const ids = new FactIdSet();
    for (const id of entry.session.factIds(facts).ids('')) ids.add(id);
    return ids;
  };
  /** One ordinary reconcile (without the cover) fetching the covered facts. */
  function backfill(ids) {
    return (async () => {
      if (entry.link.signal.aborted) return false;
      const startedAt = timelineNow();
      const result = await reconcile(backfillClient, heldIds());
      // Covered facts the host archived come from history segments, not from sync.
      await pullArchive(entry, null, { skipCovered: false });
      measure(`host-sync:${scope}-backfill`, startedAt, { pulled: result.pulled, converged: result.converged });
      return true;
    })().catch(() => false).then(ok => {
      // Every covered fact is held now, or the cover stays for a later backfill. A host that no
      // longer holds some (trimmed for space: they come from peers or a checkpoint) cannot
      // complete it; after two incomplete backfills the cover goes anyway.
      const now = entry.session.factIds(facts);
      let missing = 0;
      for (const id of ids) if (!now.has(id)) missing++;
      if (ok && missing) { incomplete++; measure(`host-sync:${scope}-backfill-incomplete`, timelineNow(), { missing, covered: ids.size, attempt: incomplete }); }
      dispatch({ type: 'backfill-done', ids, ok, reader: reads(), complete: missing === 0 || incomplete >= 2 });
    }).finally(() => { backfilling = null; });
  }
  /**
   * The scope of a round while the cover stands: reconciled from the held facts plus the covered
   * ones, so the host sends only what the snapshot does not cover. Null when nothing is covered,
   * the session does not read the scope, or the scope is held.
   */
  function roundReconcile() {
    if (!covers() || held() || !reads()) return null;
    const ids = heldIds();
    for (const id of state.ids) ids.add(id);
    const startedAt = timelineNow();
    const pass = reconcile(roundClient, ids).then(result => {
      measure(`host-sync:${scope}-covered`, startedAt, { pulled: result.pulled, converged: result.converged });
      return result;
    });
    pass.catch(() => {});
    return pass;
  }
  return {
    get state() { return state; },
    covers,
    /** The covered ids while the cover stands, else null. */
    get ids() { return covers() ? state.ids : null; },
    cover(ids) {
      const now = entry.session.factIds(facts), cover = new Set();
      for (const id of ids) if (typeof id === 'string' && !now.has(id)) cover.add(id);
      incomplete = 0; dispatch({ type: 'cover', ids: cover });
    },
    /** Start the round's covered reconcile unless it already runs (a round, or a join mid-round). */
    startRound() { round ??= roundReconcile(); },
    /** The round's covered reconcile result (started now if the cover arrived mid-round), or null. */
    roundResult() { return round ??= roundReconcile(); },
    endRound() { round = null; },
    roundOk(queued) { dispatch({ type: 'round-ok', reader: reads(), queued, verifying: readinessOf(entry.session).value.state === 'provisional' }); },
    /** Fetch the covered facts for an audit; resolves when they are held (or the backfill ended). */
    async audit() { dispatch({ type: 'audit', reader: reads() }); await backfilling; },
    rejected() { dispatch({ type: 'rejected' }); },
  };
}
// --- end snapshot coverage ---

const emptyReply = () => new Response(encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [] }).slice(), {
  status: 200, headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' },
});

function createEntry(session, peers) {
  const endpoint = peers?.syncEndpoint;
  if (typeof endpoint?.baseUrl !== 'string' || !endpoint.baseUrl) throw TypeError('The host peers client has no sync endpoint');
  const transport = endpoint.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const offered = new Set();
  const entry = {
    refs: 0, holdMailbox: null, link: null, running: null, next: null, refusedCas: new Map(), session, mailboxHeld: false, refusal: null,
    // Per round: the request index of each scope's last request (`hostRequestsSent`).
    requests: { control: null, mailbox: null },
    // Snapshot coverage per scope (`coverMailbox`, `coverControl`, `createCoverage`).
    coverage: null, stopStatus: null,
    // A viewer's host reads (`readViewerFeed`) and archived history (`pullArchive`): the peers
    // client that serves them, the head's ETag, the segments merged, the manifest revision whose
    // segments are all held, a snapshot's covered sequence, and the running read.
    peers, feed: { etag: null, segments: new Set(), history: null, trust: null, skip: null, coverage: null, meta: null }, feedRound: null,
  };
  const counter = roundsOf(session);
  const sent = scope => { counter.requests++; if (scope) entry.requests[scope] = counter.requests; };

  async function casFor(push, bodyBytes, attached, capacity) {
    if (capacity <= 0 || bodyBytes >= REQUEST_BUDGET) return [];
    const roots = new Set();
    for (const item of push) for (const hash of namedHashes(item.bytes)) if (!offered.has(hash) && !attached.has(hash)) roots.add(hash);
    if (!roots.size || typeof session.exportCasNodes !== 'function') return [];
    const nodes = await session.exportCasNodes([...roots], false, { subgraph: true, maxNodes: MAX_CAS_PER_REQUEST * 2 }).catch(() => []);
    const out = [];
    let bytes = bodyBytes;
    for (const node of nodes) {
      if (offered.has(node.hash) || attached.has(node.hash) || node.partition === 'private' || out.some(n => n.hash === node.hash)) continue;
      if (out.length >= capacity || bytes + node.bytes.byteLength + 80 > REQUEST_BUDGET) break;
      out.push({ hash: node.hash, bytes: node.bytes });
      bytes += node.bytes.byteLength + 80;
    }
    return out;
  }

  // The host's error code of a refused sync request (`{ error: { code } }`), kept for this round.
  async function noteRefusal(scope, response) {
    if (response.ok || !scope) return response;
    let code = null;
    try { code = (await response.clone().json())?.error?.code ?? null; } catch {}
    entry.refusal ??= Object.freeze({ scope, status: response.status, code: typeof code === 'string' ? code : null });
    return response;
  }

  /**
   * The link's own requests (counted as round requests, refusals noted). A held mailbox, a scope
   * a snapshot covers (its round reconciles it with the cover instead: `createCoverage`) and a
   * viewer's background control sync (its reads are `readViewerFeed`'s) cost no request.
   */
  async function linkFetch(url, init = {}) {
    const scope = /\/sync\/(control|mailbox)$/u.exec(String(url))?.[1];
    if (scope === 'mailbox' && entry.holdMailbox?.()) { entry.mailboxHeld = true; return emptyReply(); }
    if (scope && entry.coverage[scope].covers()) return emptyReply();
    if (scope === 'control' && !entry.running && viewerReads(entry)) return emptyReply();
    sent(scope);
    return noteRefusal(scope, await (scope === 'control' ? sendControl(url, init) : transport(url, init)));
  }

  /**
   * One control request carrying the public CAS its pushed operations name and the host still
   * wants, and pulling the CAS the host's operations name (`fetchNamedCas`).
   */
  async function sendControl(url, init = {}) {
    if (!(init.body instanceof Uint8Array)) return transport(url, init);
    const request = decodeHttpSyncPayload(init.body);
    const attached = new Set((request.casPush ?? []).map(node => node.hash));
    const cas = await casFor(request.push, init.body.byteLength, attached, MAX_CAS_PER_REQUEST - (request.casPush?.length ?? 0));
    const body = cas.length ? encodeHttpSyncPayload({ ...request, casPush: [...(request.casPush ?? []), ...cas] }).slice() : init.body;
    const response = await transport(url, { ...init, body });
    if (!response.ok) return response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    for (const node of [...(request.casPush ?? []), ...cas]) offered.add(node.hash);
    try {
      const reply = decodeHttpSyncPayload(bytes);
      for (const node of reply.casPush ?? []) offered.add(node.hash);
      // Nodes the host refused stay offered (no retry loop on this link) but are reported.
      // Nested CBOR maps decode as `Map`s.
      const field = (item, key) => item instanceof Map ? item.get(key) : item?.[key];
      const rejected = reply.casRejected;
      if (Array.isArray(rejected)) for (const item of rejected) if (typeof field(item, 'hash') === 'string') entry.refusedCas.set(field(item, 'hash'), String(field(item, 'code') ?? 'refused'));
      if (reply.push?.length) await fetchNamedCas(url, init, reply.push);
    } catch {}
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  // Public CAS reaches this session beside the host's operations that name it, before the link
  // merges them: a rotation's lockbox set, an admission's grant node. Left to replay, each named
  // node is a pending dependency found one at a time (the replay stops at the first), so a page
  // with N admissions or a set of N buckets costs N host round trips and N rematerializations.
  // The host answers each wanted hash with its held subgraph; a hash is asked once per link, and a
  // reply whose named nodes this session already holds costs no request.
  const askedCas = new Set();
  async function fetchNamedCas(url, init, items) {
    const want = new Set();
    for (const item of items) {
      for (const match of latin1.decode(item.bytes).matchAll(PULL_REF)) {
        const hash = match[1];
        if (askedCas.has(hash) || offered.has(hash) || session.cas?.hasSync?.(hash, 'public')) continue;
        want.add(hash);
      }
    }
    for (const hash of want) askedCas.add(hash);
    const list = [...want];
    for (let index = 0; index < list.length; index += MAX_CAS_PER_REQUEST) {
      let casWant = list.slice(index, index + MAX_CAS_PER_REQUEST);
      while (casWant.length) {
        const body = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [], casWant }).slice();
        const response = await transport(url, { ...init, body });
        if (!response.ok) { for (const hash of casWant) askedCas.delete(hash); return; }
        const reply = decodeHttpSyncPayload(new Uint8Array(await response.arrayBuffer()));
        const nodes = reply.casPush ?? [];
        if (nodes.length) {
          for (const node of nodes) offered.add(node.hash);
          await session.mergeFacts({ publicOps: [], evidence: [], retentions: [], encryptedEnvelopes: [],
            casNodes: nodes.map(node => ({ hash: node.hash, bytes: node.bytes, partition: 'public' })) }, { source: HTTP_SYNC_SOURCE });
        }
        if (reply.casMore !== true) break;
        const received = new Set(nodes.map(node => node.hash));
        const pending = casWant.filter(hash => !received.has(hash));
        // A conforming continuation serves at least one requested node per page. Do not
        // loop on a dishonest or stalled reply; leave those hashes available for a later pull.
        if (pending.length === casWant.length) { for (const hash of pending) askedCas.delete(hash); break; }
        casWant = pending;
      }
    }
  }

  entry.link = connectHttpSync(session, {
    baseUrl: endpoint.baseUrl,
    fetch: linkFetch,
    mode: 'always',
    intervalMs: 0,
    pushDelayMs: 250,
    // Leaves room for the CAS a request carries beside its facts.
    maxPushBytesPerRequest: 2 * 1024 * 1024,
  });
  // The reconciles that know a snapshot's coverage, per scope: a round's (counted as round
  // requests) and the background backfill outside rounds. The control clients carry CAS
  // (`sendControl`); the cover is in the ids they reconcile from, not a skipped request.
  const client = fetch => createHttpSyncClient(endpoint.baseUrl, { fetch, maxPushBytesPerRequest: 2 * 1024 * 1024 });
  const mailboxClient = inRound => client(async (url, init) => { sent(inRound ? 'mailbox' : null); return noteRefusal('mailbox', await transport(url, init)); });
  const controlClient = inRound => client(async (url, init) => { sent(inRound ? 'control' : null); return (inRound ? r => noteRefusal('control', r) : r => r)(await sendControl(url, init)); });
  const clients = [mailboxClient(true), mailboxClient(false), controlClient(true), controlClient(false), controlClient(false)];
  const [roundMailbox, backfillMailbox, roundControl, backfillControl] = clients;
  // A critical control pass beside a running round (`controlPass`): not a round request.
  entry.controlClient = clients[4];
  entry.coverage = Object.freeze({
    mailbox: createCoverage(entry, { scope: 'mailbox', roundClient: roundMailbox, backfillClient: backfillMailbox,
      reconcile: (c, ids) => reconcileMailbox(entry, c, ids), reads: () => isReader(session), held: () => Boolean(entry.holdMailbox?.()) }),
    control: createCoverage(entry, { scope: 'control', roundClient: roundControl, backfillClient: backfillControl,
      reconcile: (c, ids) => reconcileControl(entry, c, ids), reads: () => true }),
  });
  // A change of this device's access (reader, writer, administrator, admitted or removed) may
  // make a fact the host refused (`auth`) acceptable, or an id it could not serve servable to it:
  // every client offers and asks for them again (the link does the same for its own client).
  entry.resetRefusals = () => {
    // Archived history this device may now read (a reader's envelope segments) is pulled again.
    entry.feed.history = null;
    for (const client of clients) { client.resetRefused(); client.resetUnavailable(); }
    entry.link.resetRefused?.(); entry.link.resetUnavailable?.();
  };
  entry.stopAccess = readinessOf(session).subscribe(() => entry.resetRefusals(), { fields: ['access'] });
  // A disproved snapshot (`status.snapshotRejections`, scope `state`) ends its coverage.
  const rejectionKey = item => `${item?.sealer}:${item?.frontier?.stateRoot}:${item?.frontier?.historyDigest}`;
  const rejected = new Set((session.status?.snapshotRejections ?? []).map(rejectionKey));
  entry.stopStatus = session.onStatus?.(status => {
    let fresh = false;
    for (const item of status?.snapshotRejections ?? []) {
      const key = rejectionKey(item);
      if (item?.scope === 'control' || rejected.has(key)) continue;
      rejected.add(key); fresh = true;
    }
    if (fresh) { entry.coverage.mailbox.rejected(); entry.coverage.control.rejected(); }
  }) ?? null;
  // Local facts authored so far (a control pass started since the last one is joined).
  entry.localFacts = 0;
  entry.stopFacts = session.onFacts?.(delta => { if (delta?.items?.some(item => item.source === undefined)) entry.localFacts++; }) ?? null;
  setDelivery(session, entry.link.pendingDelivery ?? 0);
  entry.link.onPendingDelivery?.(count => setDelivery(session, count));
  return entry;
}

// The mailbox scope serves readers of a private log (`readiness.access`).
const isReader = session => session.genesis?.privateLog === true && reads(readinessOf(session).value.access);

/**
 * The reconcile options every client outside the link shares: pulled facts are staged and merged
 * once when the reconcile ends (`stageHttpSyncFacts`: per bounded chunk, public ops in author-time
 * order), and the envelopes an adopted, unsettled snapshot covers count as held (`settled`; asked
 * for once by id, never offered).
 */
function stagedReconcile(session, scope) {
  const { onReceive, flush } = stageHttpSyncFacts(session, scope);
  const settled = session.snapshotCoveredFactIds?.(scope) ?? [];
  return { onReceive, flush, ...(settled.length ? { settled } : {}) };
}

/**
 * Facts a settled adopted frontier covers and this session does not hold (`coveredFactIds`): the
 * reconcile counts them as held, so a device booted from a snapshot never downloads covered history
 * (as Chronolog's own HTTP sync link does). Empty while a snapshot is provisional or trusted, so a
 * verifying backfill or an audit still fetches what it replays.
 */
function coveredOf(session, scope) {
  const covered = typeof session.coveredFactIds === 'function' ? session.coveredFactIds(scope) : null;
  return covered?.size ? { covered } : {};
}

/**
 * Reconcile the mailbox scope from `ids` (a private copy); received envelopes merge once when it
 * ends. Own envelopes the host stored settle (`settleDelivered`, as the link's own rounds do), so a
 * later key rotation does not rewrap and push them again.
 */
async function reconcileMailbox(entry, client, ids) {
  const { session } = entry;
  const result = await client.reconcile('mailbox', {
    ids,
    signal: entry.link.signal,
    ...coveredOf(session, 'private'),
    // Only envelopes this session holds can be offered (a covered id it lacks has no bytes here).
    getFacts: async wanted => {
      const held = session.factIds('private'), out = [];
      for (const id of wanted) {
        if (!held.has(id)) continue;
        const bytes = (await session.exportFactsById('private', [id])).encryptedEnvelopes[0];
        if (bytes !== undefined) out.push({ id, bytes });
      }
      return out;
    },
    ...stagedReconcile(session, 'private'),
  });
  if (result?.delivered?.length) await session.settleDelivered(result.delivered);
  return result;
}

/** Reconcile the public control scope from `ids` outside the link (`controlPass`, a covered round, a backfill). */
async function reconcileControl(entry, client, ids, casWant) {
  const { session } = entry;
  return client.reconcile('control', {
    ids,
    signal: entry.link.signal,
    ...coveredOf(session, 'public'),
    getFacts: async wanted => {
      const held = session.factIds('public'), out = [];
      for (const id of wanted) {
        if (!held.has(id)) continue;
        const facts = await session.exportFactsById('public', [id]);
        if (facts.publicOps[0] !== undefined) out.push({ id, bytes: facts.publicOps[0] });
        else if (facts.evidence?.[0] !== undefined) out.push({ id, bytes: encodeRecord(facts.evidence[0]) });
      }
      return out;
    },
    ...stagedReconcile(session, 'public'),
    // The CAS the host asks for while it stores a fact (a checkpoint's coverage, a named graph).
    getCasNodes: hashes => session.exportCasNodes(hashes, false, { subgraph: true, maxNodes: MAX_CAS_PER_REQUEST * 2 }),
    ...(casWant ? { casWant } : {}),
  });
}

/**
 * A critical control pass while a round runs: control (admissions, removals) never waits behind
 * the round's mailbox reconcile. Reconciles the control scope alone, pulls the CAS its replay
 * misses (bounded, as the link does) and pushes the CAS the host still wants. A pass started
 * since the last local fact is joined; otherwise one follow-up pass runs after it. Not a round:
 * it reports nothing to `onHostRound` (rounds keep describing whole-host convergence).
 */
function controlPass(entry) {
  const local = entry.localFacts;
  if (entry.control && entry.control.local === local) return entry.control.promise;
  const previous = entry.control?.promise;
  const pass = { local, promise: null };
  pass.promise = (async () => {
    await previous?.catch(() => {});
    const startedAt = timelineNow();
    // As held: what this session holds plus what an adopted snapshot covers.
    const reconcile = casWant => {
      const ids = new FactIdSet();
      for (const id of entry.session.factIds('public').ids('')) ids.add(id);
      for (const id of entry.coverage.control.ids ?? []) ids.add(id);
      return reconcileControl(entry, entry.controlClient, ids, casWant);
    };
    let result = await reconcile();
    const requested = new Set();
    for (let attempt = 0; attempt < 8 && !entry.link.signal.aborted; attempt++) {
      const missing = (entry.session.missingCasDependencies?.() ?? []).filter(hash => !requested.has(hash)).slice(0, 256);
      if (!missing.length) break;
      for (const hash of missing) requested.add(hash);
      result = await reconcile(missing);
    }
    measure('host-sync:control-pass', startedAt, { pulled: result.pulled, converged: result.converged });
    return Object.freeze({ control: result });
  })().finally(() => { if (entry.control === pass) entry.control = null; });
  pass.promise.catch(() => {});
  entry.control = pass;
  return pass.promise;
}

/** One round: the link synchronizes every scope; covered scopes reconcile beside it. */
function startRound(entry) {
  const counter = roundsOf(entry.session);
  const seq = ++counter.started;
  entry.mailboxHeld = false;
  entry.refusal = null;
  entry.requests = { control: null, mailbox: null };
  // `refused`: facts this device holds that the host refused for good; `unavailable`: ids it
  // lists but cannot serve. Neither fails `converged`.
  const summary = scope => scope ? { converged: scope.converged === true, pulled: scope.pulled ?? 0,
    refused: scope.refused?.length ?? 0, unavailable: scope.unavailable?.length ?? 0 } : null;
  const requests = () => Object.freeze({ ...entry.requests });
  // Covered scopes reconcile beside the link (which skips them); a coverage that arrives
  // mid-round starts when its holder synchronizes (`synchronize`), or after the link's scopes at
  // the latest.
  const { mailbox: mailboxCoverage, control: controlCoverage } = entry.coverage;
  mailboxCoverage.startRound(); controlCoverage.startRound();
  const round = (async () => {
    // Publish the round before sending (`entry.running`): its control scope then never reads
    // as a viewer's background sync.
    await Promise.resolve();
    let result = await entry.link.synchronize();
    const control = await controlCoverage.roundResult();
    if (control) result = { ...result, control };
    // Archived public history the host serves from segments, not by sync (`pullArchive`).
    await pullArchive(entry, result?.control?.meta).catch(() => {});
    const mailbox = await mailboxCoverage.roundResult();
    if (mailbox) { entry.mailboxHeld = false; result = { ...result, mailbox }; }
    // Whether this round deferred the mailbox scope (`holdMailbox`): its holder may need another.
    return { ...result, mailboxHeld: entry.mailboxHeld };
  })().then(result => {
    observeHostStorage(entry.session, result?.mailbox?.meta, result?.mailbox?.unavailable?.length ?? 0);
    observeHostRefusals(entry.session, result);
    reportRound(entry.session, Object.freeze({ seq, ok: true, control: summary(result?.control), mailbox: summary(result?.mailbox), mailboxHeld: entry.mailboxHeld, requests: requests(), error: null }));
    // The covered facts (and the verifying replay they start) follow the rounds already queued.
    mailboxCoverage.roundOk(Boolean(entry.next)); controlCoverage.roundOk(Boolean(entry.next));
    return result;
  }, error => {
    // A refused request names its scope and the host's code (`hostRefusal`), for callers
    // that must tell a definitive refusal (403 `participant_member_required`) from a transient one.
    const refusal = entry.refusal;
    if (refusal && error && typeof error === 'object' && error.status === refusal.status && !error.hostRefusal) {
      try { Object.defineProperty(error, 'hostRefusal', { value: refusal, enumerable: false }); } catch {}
    }
    // A round its holder ended by closing the link (a pause or release, HTTP_SYNC_CLOSED) says
    // nothing about the host: `closed` marks it.
    reportRound(entry.session, Object.freeze({ seq, ok: false, closed: entry.link.signal.aborted, control: null, mailbox: null, mailboxHeld: entry.mailboxHeld, requests: requests(), error: String(error?.code ?? error?.name ?? error?.message ?? error) }));
    throw error;
  }).finally(() => { if (entry.running === round) { entry.running = null; mailboxCoverage.endRound(); controlCoverage.endRound(); } });
  entry.running = round;
  return round;
}

/**
 * A round that includes every fact authored before this call. A round already running
 * may have read the session before those facts existed, so a caller arriving mid-round
 * gets one follow-up round after it (shared by all callers arriving meanwhile) instead of
 * waiting for the link's debounced background push.
 */
function synchronizeLink(entry, { critical = false } = {}) {
  if (!entry.running) return startRound(entry);
  // A critical caller (control, admissions) does not wait for the running round's mailbox.
  if (critical) return controlPass(entry);
  // A coverage set since the running round started: its mailbox reconcile need not wait for the
  // round's control scope (`coverMailbox` is followed by a synchronize once the hold lifts).
  entry.coverage.mailbox.startRound(); entry.coverage.control.startRound();
  entry.next ??= entry.running.catch(() => {}).then(() => { entry.next = null; return startRound(entry); });
  return entry.next;
}

// --- Viewer reads and archived history ---
/**
 * Whether this session reads its host as a viewer (`readiness.role`: a public log's reader that
 * does not write it) through the edge-cached history head instead of sync rounds. A fact it
 * authored that the host has not received yet (`hostPendingDelivery`) takes a sync round.
 */
function viewerReads(entry) {
  return typeof entry.peers?.fetchHistoryHead === 'function' && readinessOf(entry.session).value.role === 'viewer' &&
    hostPendingDelivery(entry.session) === 0;
}

const SEGMENT_FORMAT = 'tendril-history-segment/v1';
const MANIFEST_FORMAT = 'tendril-history-manifest/v1';
const metaField = (meta, key) => meta instanceof Map ? meta.get(key) : meta?.[key];

/** A history head (sync-v3 CBOR) for this session's log: `{ payload, meta, manifest }`, or null. */
function decodeHead(session, bytes) {
  const payload = decodeHttpSyncPayload(bytes);
  const meta = payload.meta ?? {};
  const manifestBytes = metaField(meta, 'manifest');
  if (!(manifestBytes instanceof Uint8Array) || metaField(meta, 'logId') !== session.logId) return null;
  const manifest = decodeRecord(manifestBytes);
  if (manifest?.format !== MANIFEST_FORMAT || manifest.logId !== session.logId || !Array.isArray(manifest.segments)) return null;
  return { payload, meta, manifest };
}

async function mergePublic(session, publicOps) {
  if (!publicOps.length) return;
  await session.mergeFacts({ publicOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] }, { source: HTTP_SYNC_SOURCE });
}

/** Merge one segment's items: public ops, or a private log's ciphertext envelopes. */
async function mergeSegment(session, kind, items) {
  if (kind !== 'envelopes') return mergePublic(session, items);
  if (!items.length) return;
  await session.mergeFacts({ publicOps: [], encryptedEnvelopes: items, casNodes: [], retentions: [], evidence: [] }, { source: HTTP_SYNC_SOURCE });
}

/**
 * The highest op sequence an adopted snapshot covers (segments through it are skipped). Decided
 * once per snapshot: when this session adopted the manifest's snapshot (`coverControl` was given
 * exactly the snapshot's covered op count), the manifest's `coversThroughSeq` applies, and stays
 * applied after the cover settles.
 */
async function coveredThrough(entry, manifest) {
  const cursor = entry.feed, snap = manifest.stateSnapshot;
  if (snap && typeof snap.outputRef === 'string' && Number.isSafeInteger(snap.coversThroughSeq) && cursor.skip?.ref !== snap.outputRef &&
      await coverSize(entry) === snap.bundle?.opCount) cursor.skip = { ref: snap.outputRef, through: snap.coversThroughSeq };
  return cursor.skip?.through ?? 0;
}

/**
 * How many ops the adopted snapshot covers: the link's live cover, else the session's persisted
 * adopted coverage (`adoptedCoverageRef`, one `chronolog-coverage/v1` blob read with
 * `readCoverageIds`), which survives a reload. Null when nothing is adopted.
 */
async function coverSize(entry) {
  const live = entry.coverage?.control?.ids;
  if (live?.size) return live.size;
  const ref = entry.session.adoptedCoverageRef;
  if (typeof ref !== 'string') return null;
  const cursor = entry.feed;
  if (cursor.coverage?.ref !== ref) {
    try {
      const { readCoverageIds } = await import('@chronolog/peer-session/kernel');
      cursor.coverage = { ref, size: (await readCoverageIds(entry.session.cas, ref)).length };
    } catch {
      return null;
    }
  }
  return cursor.coverage.size;
}

/**
 * Merge the manifest's segments of `kind` this session has not merged (each fetched once and
 * verified by hash and record), oldest first; `ops` segments an adopted snapshot covers are
 * skipped when `skipCovered`. The number of ops merged, or null when one could not be read.
 */
async function pullSegments(entry, manifest, kind, { skipCovered, signal }) {
  const { session, peers, feed: cursor } = entry;
  const through = skipCovered && kind === 'ops' ? await coveredThrough(entry, manifest) : 0;
  // Control segments a trusted bundle covers (`covered`) hold history this session never replays:
  // its control state rests on that bundle (`status.controlSnapshot`, or `status.snapshot` on a
  // public log). A provisional bundle's verifying replay, or a bundle a late earlier op displaced,
  // needs them.
  // Envelope segments a trusted state bundle covers are skipped the same way.
  const trusted = skipCovered && (kind === 'envelopes' ? session.status?.snapshot === 'trusted' : kind === 'control' &&
    (session.genesis?.privateLog ? session.status?.controlSnapshot === 'trusted' : session.status?.snapshot === 'trusted'));
  let pulled = 0;
  for (const segment of manifest.segments) {
    if (segment?.kind !== kind || cursor.segments.has(segment.hash)) continue;
    if (kind === 'ops' && segment.lastSeq <= through) continue;
    if (trusted && segment.covered === true) continue;
    const raw = await peers.fetchHistorySegment?.(segment.hash, { signal });
    if (!raw || raw.byteLength !== segment.bytes) return null;
    if (bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))) !== segment.hash) return null;
    const decoded = decodeRecord(raw);
    if (decoded?.format !== SEGMENT_FORMAT || decoded.logId !== session.logId || decoded.kind !== kind ||
        !Array.isArray(decoded.ops) || decoded.ops.length !== segment.count || decoded.ops.some(op => !(op instanceof Uint8Array))) return null;
    await mergeSegment(session, kind, decoded.ops);
    cursor.segments.add(segment.hash);
    pulled += decoded.ops.length;
  }
  return pulled;
}

/**
 * Archived history for a sync participant: the host lists archived public ops but serves them as
 * `unavailable` (they live in history segments), so when a round's meta names a manifest revision
 * this session has not pulled, it fetches the head and merges the segments it lacks. A snapshot's
 * covered segments are skipped unless the caller needs them (`skipCovered: false`: the verifying
 * backfill of a provisional snapshot).
 */
async function pullArchive(entry, meta, { skipCovered = true } = {}) {
  const { session, peers, feed: cursor } = entry;
  const revision = metaField(meta, 'historyRevision');
  if (typeof peers?.fetchHistoryHead !== 'function') return;
  // A bundle this session trusted may stop carrying its state (a late earlier op displaced it):
  // the covered control history is then needed although the manifest did not change.
  const trust = (session.genesis?.privateLog ? session.status?.controlSnapshot : session.status?.snapshot) ?? null;
  if (skipCovered && (typeof revision !== 'string' || (revision === cursor.history && trust === cursor.trust))) return;
  const signal = entry.link.signal;
  const head = await peers.fetchHistoryHead({ signal });
  const decoded = head?.bytes ? decodeHead(session, head.bytes) : null;
  if (!decoded) return;
  const control = await pullSegments(entry, decoded.manifest, 'control', { skipCovered, signal });
  // A private log's application history is ciphertext envelopes: only its readers fetch them, and
  // only once the mailbox is no longer held for a snapshot (else the next pull fetches them).
  const privateLog = session.genesis?.privateLog === true;
  const ops = control === null ? null : privateLog
    ? (!isReader(session) ? 0 : entry.holdMailbox?.() ? null : await pullSegments(entry, decoded.manifest, 'envelopes', { skipCovered, signal }))
    : await pullSegments(entry, decoded.manifest, 'ops', { skipCovered, signal });
  if (ops !== null && skipCovered) { cursor.history = decoded.manifest.revision; cursor.trust = trust; }
}

/**
 * A viewer's host read: the history head (manifest + tail, one edge-cached request), then the
 * segments it lists that this session has not merged (control first; op segments an adopted
 * snapshot covers are skipped) and the tail. The round result (`{ control: { converged, pulled,
 * meta }, mailbox: null }`), or null when the head cannot answer (the caller then runs an
 * ordinary sync round; a head whose tail did not fit says `more`). The one place a viewer's read
 * path lives: the wire format can change behind it.
 */
async function readViewerFeed(entry, counter) {
  const { session, peers, feed: cursor } = entry, signal = entry.link.signal;
  counter.requests++;
  const head = await peers.fetchHistoryHead({ ...(cursor.etag ? { ifNoneMatch: cursor.etag } : {}), signal });
  if (!head) return null;
  if (head.notModified) {
    if (head.etag) cursor.etag = head.etag;
    if (session.missingCasDependencies?.().length) return null;
    return { control: { converged: true, pulled: 0, ...(cursor.meta ? { meta: cursor.meta } : {}) }, mailbox: null };
  }
  const decoded = decodeHead(session, head.bytes);
  if (!decoded) return null;
  const { payload, meta, manifest } = decoded;
  const push = payload.push ?? [];
  const controlTail = Math.max(0, Math.min(push.length, Number(metaField(meta, 'controlTail')) || 0));
  let pulled = 0;
  const control = await pullSegments(entry, manifest, 'control', { skipCovered: true, signal });
  if (control === null) return null;
  await mergePublic(session, push.slice(0, controlTail).map(item => item.bytes));
  const ops = await pullSegments(entry, manifest, 'ops', { skipCovered: true, signal });
  if (ops === null) return null;
  await mergePublic(session, push.slice(controlTail).map(item => item.bytes));
  pulled += control + ops + push.length;
  cursor.history = manifest.revision;
  cursor.meta = { controlRevision: metaField(meta, 'controlRevision'), mailboxRevision: metaField(meta, 'mailboxRevision'), historyRevision: manifest.revision };
  // A tail that did not fit: an ordinary sync round reads the rest.
  if (payload.more) { cursor.etag = null; return null; }
  cursor.etag = head.etag ?? null;
  if (session.missingCasDependencies?.().length) return null;
  return { control: { converged: true, pulled, meta: cursor.meta }, mailbox: null };
}

/**
 * A round for every holder of this link: a viewer's feed read (`readViewerFeed`, falling back to
 * a sync round when the feed cannot answer), else a sync round (`synchronizeLink`).
 */
function synchronize(entry, options) {
  if (!viewerReads(entry)) return synchronizeLink(entry, options);
  if (entry.feedRound) return entry.feedRound;
  const counter = roundsOf(entry.session);
  const seq = ++counter.started;
  entry.feedRound = (async () => {
    const result = await readViewerFeed(entry, counter).catch(() => null);
    if (!result) return synchronizeLink(entry, options);
    reportRound(entry.session, Object.freeze({ seq, ok: true,
      control: { converged: result.control.converged, pulled: result.control.pulled, refused: 0, unavailable: 0 },
      mailbox: null, mailboxHeld: false, requests: Object.freeze({ control: counter.requests, mailbox: null }), error: null }));
    return result;
  })().finally(() => { entry.feedRound = null; });
  return entry.feedRound;
}
// --- end viewer reads and archived history ---

/**
 * Acquire this session's host sync link. `release()` closes it when the last
 * holder lets go. `holdMailbox`, when given, defers the encrypted mailbox scope
 * while it returns true (for example while a fetched snapshot waits for its key).
 */
export function acquireHostSync(session, peers, { holdMailbox } = {}) {
  let entry = links.get(session);
  if (!entry || entry.link.signal.aborted) {
    entry = createEntry(session, peers);
    links.set(session, entry);
  }
  entry.refs++;
  if (holdMailbox) entry.holdMailbox = holdMailbox;
  // Any holder's client can serve a viewer's reads (the session has one host).
  if (typeof peers?.fetchHistoryHead === 'function') entry.peers = peers;
  let released = false;
  const current = entry;
  return Object.freeze({
    get last() { return current.link.last; },
    get signal() { return current.link.signal; },
    /** CAS hashes the host refused on this link, with its reason (`quota`, `size`, ...). */
    get refusedCas() { return new Map(current.refusedCas); },
    /**
     * Envelope digests an adopted snapshot covers (its header's `envelopes.ids`). Until this
     * session holds them, rounds fetch only the envelopes the snapshot does not cover; one
     * background reconcile then fetches the covered ones.
     */
    coverMailbox(ids) { current.coverage.mailbox.cover(ids); },
    /**
     * Public op IDs an adopted public-log snapshot covers (its header's `ops.ids`). Rounds fetch
     * only public ops newer than the snapshot instead of re-downloading covered history.
     */
    coverControl(ids) { current.coverage.control.cover(ids); },
    /** The mailbox coverage state (`none`, `covered`, `backfilling`, `held`); diagnostics and tests. */
    get coverage() { return current.coverage.mailbox.state.phase; },
    /** The control coverage state; diagnostics and tests. */
    get controlCoverage() { return current.coverage.control.state.phase; },
    /**
     * Audit the adopted snapshot (`session.auditSnapshot()`): first fetch the facts it covers,
     * which rounds otherwise leave on the host while the snapshot is trusted, including every
     * archived history segment (covered ones too), so the audit replays complete history even
     * when no cover is pending (a trusted control bundle whose ops the host archived).
     */
    async audit() {
      await Promise.all([current.coverage.mailbox.audit(), current.coverage.control.audit()]);
      await pullArchive(current, null, { skipCovered: false }).catch(() => {});
      return current.session.auditSnapshot();
    },
    /** A round including every fact authored before the call; `{ critical: true }`: see `synchronize`. */
    synchronize: options => synchronize(current, options),
    release() {
      if (released) return;
      released = true;
      if (holdMailbox && current.holdMailbox === holdMailbox) current.holdMailbox = null;
      if (--current.refs > 0) return;
      current.stopStatus?.();
      current.stopFacts?.();
      current.stopAccess?.();
      current.link.close();
      if (links.get(session) === current) links.delete(session);
    },
  });
}

/**
 * One synchronization through the session's shared link (opened just for it when nothing holds
 * one). `{ critical: true }`: a caller that needs control now (admission) gets a control pass
 * instead of waiting for a running round.
 */
export async function synchronizeHost(session, peers, options) {
  const handle = acquireHostSync(session, peers);
  try { return await handle.synchronize(options); } finally { handle.release(); }
}

/** Host revisions a synchronization result reports, by scope (`control`, `mailbox`). */
export function syncRevisions(result) {
  const meta = result?.mailbox?.meta ?? result?.control?.meta;
  return {
    ...(typeof meta?.controlRevision === 'string' ? { control: meta.controlRevision } : {}),
    ...(typeof meta?.mailboxRevision === 'string' ? { mailbox: meta.mailboxRevision } : {}),
  };
}

/**
 * Fetch, while this device still waits for its admission and key, the mailbox envelopes a
 * prefetched snapshot does not cover (`covered`: its header's `envelopes.ids`), without merging
 * them: they stay ciphertext in the returned buffer until the caller merges them after it adopted
 * the snapshot. The host serves the mailbox to readers and to the page owner's account, so this
 * works for an attested device of the owner's account and fails (403) for anyone else, whose
 * envelopes then arrive with the first round after admission as usual. One reconcile, no retry.
 */
export async function prefetchMailbox(peers, { covered = [], signal } = {}) {
  const endpoint = peers?.syncEndpoint;
  if (typeof endpoint?.baseUrl !== 'string' || !endpoint.baseUrl) return null;
  const transport = endpoint.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const client = createHttpSyncClient(endpoint.baseUrl, { fetch: transport, maxPushBytesPerRequest: 2 * 1024 * 1024 });
  const ids = new FactIdSet();
  for (const id of covered) if (typeof id === 'string') ids.add(id);
  const envelopes = new Map(), casNodes = new Map();
  const startedAt = timelineNow();
  const result = await client.reconcile('mailbox', {
    ids,
    ...(signal ? { signal } : {}),
    // Nothing is offered: the covered ids are the snapshot's, not envelopes this device holds.
    getFacts: async () => [],
    onReceive: async (items, nodes) => {
      for (const item of items) envelopes.set(item.id, item.bytes);
      for (const node of nodes) casNodes.set(node.hash, { hash: node.hash, bytes: node.bytes, partition: 'public' });
      return items.map(item => item.id);
    },
  });
  measure('host-sync:mailbox-prefetch', startedAt, { pulled: envelopes.size, converged: result?.converged === true });
  return Object.freeze({
    envelopes: envelopes.size,
    /** Merge the buffered envelopes as host facts (after the snapshot was adopted). */
    async merge(session) {
      if (!envelopes.size) return;
      const startedMerge = timelineNow();
      await session.mergeFacts({ publicOps: [], evidence: [], retentions: [], encryptedEnvelopes: [...envelopes.values()], casNodes: [...casNodes.values()] },
        { source: HTTP_SYNC_SOURCE });
      measure('host-sync:mailbox-prefetch-merge', startedMerge, { envelopes: envelopes.size });
    },
  });
}
