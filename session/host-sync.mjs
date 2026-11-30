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
 * pushes operations also carries the public CAS subgraphs those operations name, and
 * whatever the host reports missing (`meta.casWant`). Each node is offered at most
 * once per link and nodes the host sent are never offered back.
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
import { connectHttpSync, encodeRecord, HTTP_SYNC_SOURCE, stageHttpSyncFacts } from '@chronolog/peer-session';
import { createHttpSyncClient, decodeHttpSyncPayload, encodeHttpSyncPayload, FactIdSet } from '@chronolog/peer-session/mirror';
import { measure, now as timelineNow } from './timeline.mjs';
import { readinessOf, reads } from './readiness.mjs';

/** Pushed CAS stays below the host's 4 MiB sync request bound. */
const REQUEST_BUDGET = 3.5 * 1024 * 1024;
const MAX_CAS_PER_REQUEST = 256;
const CAS_REF = /cas:sha256-([0-9a-f]{64})|[0-9a-f]{64}/gu;
// Only explicit `cas:sha256-` refs are pulled (a bare 64-hex string in an op is usually a key, not CAS).
const PULL_REF = /cas:sha256-([0-9a-f]{64})/gu;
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

// --- Snapshot coverage (`coverMailbox`) ---
/**
 * The coverage states: `none` (nothing covered), `covered` (rounds reconcile the mailbox as if
 * holding `ids`), `backfilling` (one background reconcile without the cover fetches the covered
 * envelopes; rounds still use the cover) and `held` (cover cleared). `ids` is the covered set
 * (its identity names one coverage).
 */
export const COVERAGE_NONE = Object.freeze({ phase: 'none' });
export const COVERAGE_HELD = Object.freeze({ phase: 'held' });
/**
 * The pure coverage transition: `(state, event) => { state, effects }`. Events:
 * - `{ type: 'cover', ids }`: an adopted snapshot's covered ids not held yet (empty: `none`).
 * - `{ type: 'round-ok', reader, queued }`: a round completed; a reader with no round queued
 *   after it starts the backfill (effect `backfill`).
 * - `{ type: 'backfill-done', ids, ok, reader, complete }`: the backfill of coverage `ids` ended;
 *   only a successful one by a reader after which every covered id is held (`complete`: the
 *   fast path's after-the-fact check, by count) clears the cover (`held`); anything else keeps it
 *   (`covered`) for a later round's backfill.
 * - `{ type: 'rejected' }`: the adopted snapshot was disproved; its cover goes (`none`) and a
 *   mailbox round fetches the history (effect `round`).
 * The cover is never dropped on a failure or while the device does not read.
 */
export function coverageTransition(state, event) {
  const stay = { state, effects: [] };
  const covering = state.phase === 'covered' || state.phase === 'backfilling';
  switch (event?.type) {
    case 'cover':
      return { state: event.ids?.size ? Object.freeze({ phase: 'covered', ids: event.ids }) : COVERAGE_NONE, effects: [] };
    case 'round-ok':
      if (state.phase !== 'covered' || event.queued || !event.reader) return stay;
      return { state: Object.freeze({ phase: 'backfilling', ids: state.ids }), effects: ['backfill'] };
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
 * The coverage of one link: the state, the running round's covered mailbox reconcile, and the
 * two mailbox clients (a round's, counted as round requests, and the background backfill's).
 */
function createCoverage(entry, roundClient, backfillClient) {
  let state = COVERAGE_NONE, round = null, incomplete = 0;
  const covers = () => state.phase === 'covered' || state.phase === 'backfilling';
  function dispatch(event) {
    const next = coverageTransition(state, event);
    state = next.state;
    for (const effect of next.effects) {
      if (effect === 'backfill') backfill(state.ids);
      else if (effect === 'round') void synchronize(entry).catch(() => {});
    }
  }
  /** One ordinary mailbox reconcile (without the cover) fetching the covered envelopes. */
  function backfill(ids) {
    void (async () => {
      if (entry.link.signal.aborted) return false;
      const held = new FactIdSet();
      for (const id of entry.session.factIds('private').ids('')) held.add(id);
      const startedAt = timelineNow();
      const result = await reconcileMailbox(entry, backfillClient, held);
      measure('host-sync:mailbox-backfill', startedAt, { pulled: result.pulled, converged: result.converged });
      return true;
    })().catch(() => false).then(ok => {
      // Every covered envelope is held now, or the cover stays for a later round's backfill. A
      // host that no longer holds some (trimmed for space: they come from peers or a checkpoint)
      // cannot complete it; after two incomplete backfills the cover goes anyway.
      const held = entry.session.factIds('private');
      let missing = 0;
      for (const id of ids) if (!held.has(id)) missing++;
      if (ok && missing) { incomplete++; measure('host-sync:mailbox-backfill-incomplete', timelineNow(), { missing, covered: ids.size, attempt: incomplete }); }
      dispatch({ type: 'backfill-done', ids, ok, reader: isReader(entry.session), complete: missing === 0 || incomplete >= 2 });
    });
  }
  /**
   * The mailbox scope of a round while the cover stands: reconciled from the held envelopes plus
   * the covered ones, so the host sends only what the snapshot does not cover. Null when nothing
   * is covered, the session reads no mailbox, or the scope is held.
   */
  function roundMailbox() {
    if (!covers() || entry.holdMailbox?.() || !isReader(entry.session)) return null;
    const ids = new FactIdSet();
    for (const id of entry.session.factIds('private').ids('')) ids.add(id);
    for (const id of state.ids) ids.add(id);
    const startedAt = timelineNow();
    const pass = reconcileMailbox(entry, roundClient, ids).then(result => {
      measure('host-sync:mailbox-covered', startedAt, { pulled: result.pulled, converged: result.converged });
      return result;
    });
    pass.catch(() => {});
    return pass;
  }
  return {
    get state() { return state; },
    covers,
    cover(ids) { incomplete = 0; dispatch({ type: 'cover', ids }); },
    /** Start the round's covered reconcile unless it already runs (a round, or a join mid-round). */
    startRound() { round ??= roundMailbox(); },
    /** The round's covered reconcile result (started now if the cover arrived mid-round), or null. */
    roundResult() { return round ??= roundMailbox(); },
    endRound() { round = null; },
    roundOk(queued) { dispatch({ type: 'round-ok', reader: isReader(entry.session), queued }); },
    rejected() { dispatch({ type: 'rejected' }); },
  };
}
// --- end snapshot coverage ---

const emptyReply = () => new Response(encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [] }).slice(), {
  status: 200, headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' },
});

function createEntry(session, endpoint, publicFeed) {
  if (typeof endpoint?.baseUrl !== 'string' || !endpoint.baseUrl) throw TypeError('The host peers client has no sync endpoint');
  const transport = endpoint.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const offered = new Set(), wanted = new Set();
  const entry = {
    refs: 0, holdMailbox: null, link: null, running: null, next: null, refusedCas: new Map(), session, mailboxHeld: false, refusal: null,
    // Per round: the request index of each scope's last request (`hostRequestsSent`).
    requests: { control: null, mailbox: null },
    // Snapshot coverage (`coverMailbox`, `coverControl`, `createCoverage`).
    coverage: null, controlCovered: null, stopStatus: null, publicFeed, feedRound: null,
  };
  const counter = roundsOf(session);
  const sent = scope => { counter.requests++; if (scope) entry.requests[scope] = counter.requests; };

  async function casFor(push, bodyBytes) {
    const roots = new Set([...wanted].filter(hash => !offered.has(hash)));
    for (const item of push) for (const hash of namedHashes(item.bytes)) if (!offered.has(hash)) roots.add(hash);
    if (!roots.size || typeof session.exportCasNodes !== 'function') return [];
    const nodes = await session.exportCasNodes([...roots], false, { subgraph: true, maxNodes: MAX_CAS_PER_REQUEST * 2 }).catch(() => []);
    const out = [];
    let bytes = bodyBytes;
    for (const node of nodes) {
      if (offered.has(node.hash) || node.partition === 'private' || out.some(n => n.hash === node.hash)) continue;
      if (out.length >= MAX_CAS_PER_REQUEST || bytes + node.bytes.byteLength > REQUEST_BUDGET) break;
      out.push({ hash: node.hash, bytes: node.bytes });
      bytes += node.bytes.byteLength + 80;
    }
    // A wanted hash this session does not hold cannot be supplied from here.
    const held = new Set(nodes.map(node => node.hash));
    for (const hash of wanted) if (!held.has(hash)) wanted.delete(hash);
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

  // `inRound`: a request of the link's round (counted in its `requests`, refusals noted); false
  // for a critical control pass beside a running round (`controlPass`).
  async function fetchWithCas(url, init = {}, inRound = true) {
    const scope = /\/sync\/(control|mailbox)$/u.exec(String(url))?.[1];
    if (scope === 'mailbox' && entry.holdMailbox?.()) { entry.mailboxHeld = true; return emptyReply(); }
    // A snapshot covers envelopes (private) or public ops (public) this session does not hold yet:
    // the round reconciles that scope with coverage instead of re-downloading covered history.
    if (scope === 'mailbox' && entry.coverage.covers()) return emptyReply();
    if (scope === 'control' && inRound && (entry.controlCovered?.size ||
        (!entry.running && entry.publicFeed?.enabled()))) return emptyReply();
    sent(inRound ? scope : null);
    const refusal = response => inRound ? noteRefusal(scope, response) : response;
    if (scope !== 'control' || !(init.body instanceof Uint8Array)) return refusal(await transport(url, init));
    const request = decodeHttpSyncPayload(init.body);
    const cas = await casFor(request.push, init.body.byteLength);
    const body = cas.length ? encodeHttpSyncPayload({ ...request, casPush: [...(request.casPush ?? []), ...cas] }).slice() : init.body;
    const response = await transport(url, { ...init, body });
    if (!response.ok) return refusal(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    for (const node of cas) { offered.add(node.hash); wanted.delete(node.hash); }
    try {
      const reply = decodeHttpSyncPayload(bytes);
      for (const node of reply.casPush ?? []) offered.add(node.hash);
      const want = reply.meta?.casWant;
      if (Array.isArray(want)) for (const hash of want) if (typeof hash === 'string' && !offered.has(hash)) wanted.add(hash);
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
      const casWant = list.slice(index, index + MAX_CAS_PER_REQUEST);
      const body = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [], casWant }).slice();
      const response = await transport(url, { ...init, body });
      if (!response.ok) return;
      const nodes = decodeHttpSyncPayload(new Uint8Array(await response.arrayBuffer())).casPush ?? [];
      if (!nodes.length) continue;
      for (const node of nodes) offered.add(node.hash);
      await session.mergeFacts({ publicOps: [], evidence: [], retentions: [], encryptedEnvelopes: [],
        casNodes: nodes.map(node => ({ hash: node.hash, bytes: node.bytes, partition: 'public' })) }, { source: HTTP_SYNC_SOURCE });
    }
  }

  entry.link = connectHttpSync(session, {
    baseUrl: endpoint.baseUrl,
    fetch: fetchWithCas,
    mode: 'always',
    intervalMs: 0,
    pushDelayMs: 250,
    // Leaves room for the CAS a request carries beside its facts.
    maxPushBytesPerRequest: 2 * 1024 * 1024,
  });
  entry.pendingCas = () => wanted.size > 0;
  // The mailbox reconciles that know a snapshot's coverage: a round's and the background
  // backfill outside rounds.
  const mailboxClient = inRound => createHttpSyncClient(endpoint.baseUrl, {
    fetch: async (url, init) => { sent(inRound ? 'mailbox' : null); return noteRefusal('mailbox', await transport(url, init)); },
    maxPushBytesPerRequest: 2 * 1024 * 1024,
  });
  entry.roundMailboxClient = mailboxClient(true);
  const backfillClient = mailboxClient(false);
  entry.coverage = createCoverage(entry, entry.roundMailboxClient, backfillClient);
  entry.controlClient = createHttpSyncClient(endpoint.baseUrl, {
    fetch: (url, init) => fetchWithCas(url, init, false),
    maxPushBytesPerRequest: 2 * 1024 * 1024,
  });
  // A change of this device's access (reader, writer, administrator, admitted or removed) may
  // make a fact the host refused (`auth`) acceptable, or an id it could not serve servable to it:
  // every client offers and asks for them again (the link does the same for its own client).
  const clients = [entry.roundMailboxClient, backfillClient, entry.controlClient];
  entry.resetRefusals = () => {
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
    if (fresh) {
      entry.coverage.rejected();
      if (entry.controlCovered?.size) {
        entry.controlCovered = null;
        void synchronize(entry, { critical: true }).catch(() => {});
      }
    }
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
 * Reconcile the mailbox scope from `ids` (a private copy); received envelopes merge once when it
 * ends. Own envelopes the host stored settle (`settleDelivered`, as the link's own rounds do), so a
 * later key rotation does not rewrap and push them again.
 */
async function reconcileMailbox(entry, client, ids) {
  const { session } = entry;
  const result = await client.reconcile('mailbox', {
    ids,
    signal: entry.link.signal,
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

/** The public control scope reconciled outside the link (`controlPass` or covered public snapshot round). */
async function reconcileControl(entry, casWant, coveredIds = entry.controlCovered) {
  const { session } = entry;
  const ids = new FactIdSet();
  for (const id of session.factIds('public').ids('')) ids.add(id);
  if (coveredIds) for (const id of coveredIds) ids.add(id);
  return entry.controlClient.reconcile('control', {
    ids,
    signal: entry.link.signal,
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
    let result = await reconcileControl(entry);
    const requested = new Set();
    for (let attempt = 0; attempt < 8 && !entry.link.signal.aborted; attempt++) {
      const missing = (entry.session.missingCasDependencies?.() ?? []).filter(hash => !requested.has(hash)).slice(0, 256);
      if (!missing.length) break;
      for (const hash of missing) requested.add(hash);
      result = await reconcileControl(entry, missing);
    }
    for (let i = 0; i < 3 && entry.pendingCas() && !entry.link.signal.aborted; i++) result = await reconcileControl(entry);
    measure('host-sync:control-pass', startedAt, { pulled: result.pulled, converged: result.converged });
    return Object.freeze({ control: result });
  })().finally(() => { if (entry.control === pass) entry.control = null; });
  pass.promise.catch(() => {});
  entry.control = pass;
  return pass.promise;
}

/** One round: synchronizes again (bounded) while the host still asks for CAS nodes this session holds. */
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
  // Runs beside the link's control scope; a coverage that arrives mid-round starts when its
  // holder synchronizes (`synchronize`), or after the link's scopes at the latest.
  entry.coverage.startRound();
  const round = (async () => {
    // Publish the round before sending, so it can use sync when the public feed falls back.
    await Promise.resolve();
    let result = await entry.link.synchronize();
    for (let i = 0; i < 3 && entry.pendingCas() && !entry.link.signal.aborted; i++) result = await entry.link.synchronize();
    if (entry.controlCovered?.size) {
      const control = await reconcileControl(entry, undefined, entry.controlCovered);
      result = { ...result, control };
      // If the snapshot is provisional (verify mode), backfill covered public ops in the background
      // after serving the delta so background settlement can verify them; trusted snapshots stay covered.
      if (!entry.controlBackfilling) {
        entry.controlBackfilling = true;
        const covered = entry.controlCovered;
        void reconcileControl(entry, undefined, null).then(() => {
          if (entry.controlCovered === covered) entry.controlCovered = null;
        }, () => {}).finally(() => { entry.controlBackfilling = false; });
      }
    }
    const mailbox = await entry.coverage.roundResult();
    if (mailbox) { entry.mailboxHeld = false; result = { ...result, mailbox }; }
    // Whether this round deferred the mailbox scope (`holdMailbox`): its holder may need another.
    return { ...result, mailboxHeld: entry.mailboxHeld };
  })().then(result => {
    observeHostStorage(entry.session, result?.mailbox?.meta, result?.mailbox?.unavailable?.length ?? 0);
    observeHostRefusals(entry.session, result);
    reportRound(entry.session, Object.freeze({ seq, ok: true, control: summary(result?.control), mailbox: summary(result?.mailbox), mailboxHeld: entry.mailboxHeld, requests: requests(), error: null }));
    // The covered envelopes (and the replay they start) follow the rounds already queued.
    entry.coverage.roundOk(Boolean(entry.next));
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
  }).finally(() => { if (entry.running === round) { entry.running = null; entry.coverage.endRound(); } });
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
  entry.coverage.startRound();
  entry.next ??= entry.running.catch(() => {}).then(() => { entry.next = null; return startRound(entry); });
  return entry.next;
}

/** A passive feed is a control read for every controller sharing this host link. */
function synchronize(entry, options) {
  const feed = entry.publicFeed;
  if (!feed?.enabled()) return synchronizeLink(entry, options);
  if (entry.feedRound) return entry.feedRound;
  const counter = roundsOf(entry.session);
  const seq = ++counter.started;
  const requests = Object.freeze({ control: ++counter.requests, mailbox: null });
  entry.feedRound = (async () => {
    const result = await feed.pull().catch(() => null);
    if (!result) return synchronizeLink(entry, options);
    reportRound(entry.session, Object.freeze({ seq, ok: true,
      control: { converged: result.control.converged, pulled: result.control.pulled, refused: 0, unavailable: 0 },
      mailbox: null, mailboxHeld: false, requests, error: null }));
    return result;
  })().finally(() => { entry.feedRound = null; });
  return entry.feedRound;
}

/**
 * Acquire this session's host sync link. `release()` closes it when the last
 * holder lets go. `holdMailbox`, when given, defers the encrypted mailbox scope
 * while it returns true (for example while a fetched snapshot waits for its key).
 */
export function acquireHostSync(session, peers, { holdMailbox, publicFeed } = {}) {
  let entry = links.get(session);
  if (!entry || entry.link.signal.aborted) {
    entry = createEntry(session, peers?.syncEndpoint, publicFeed);
    links.set(session, entry);
  }
  entry.refs++;
  if (holdMailbox) entry.holdMailbox = holdMailbox;
  if (publicFeed) entry.publicFeed = publicFeed;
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
    coverMailbox(ids) {
      const held = current.session.factIds('private');
      const cover = new Set();
      for (const id of ids) if (typeof id === 'string' && !held.has(id)) cover.add(id);
      current.coverage.cover(cover);
    },
    /**
     * Public op IDs an adopted public-log snapshot covers (its header's `ops.ids`). Rounds fetch
     * only public ops newer than the snapshot instead of re-downloading covered history.
     */
    coverControl(ids) {
      const held = current.session.factIds('public');
      const cover = new Set();
      for (const id of ids) if (typeof id === 'string' && !held.has(id)) cover.add(id);
      current.controlCovered = cover.size ? cover : null;
    },
    /** The coverage state (`none`, `covered`, `backfilling`, `held`); diagnostics and tests. */
    get coverage() { return current.coverage.state.phase; },
    /** A round including every fact authored before the call; `{ critical: true }`: see `synchronize`. */
    synchronize: options => synchronize(current, options),
    release() {
      if (released) return;
      released = true;
      if (holdMailbox && current.holdMailbox === holdMailbox) current.holdMailbox = null;
      if (publicFeed && current.publicFeed === publicFeed) current.publicFeed = null;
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
