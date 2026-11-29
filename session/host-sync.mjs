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
 */
import { connectHttpSync, HTTP_SYNC_SOURCE } from '@chronolog/peer-session';
import { createHttpSyncClient, decodeHttpSyncPayload, encodeHttpSyncPayload, FactIdSet } from '@chronolog/peer-session/mirror';
import { measure, now as timelineNow } from './timeline.mjs';

/** Pushed CAS stays below the host's 4 MiB sync request bound. */
const REQUEST_BUDGET = 3.5 * 1024 * 1024;
const MAX_CAS_PER_REQUEST = 256;
const CAS_REF = /cas:sha256-([0-9a-f]{64})|[0-9a-f]{64}/gu;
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

/** Host rounds started for `session` so far (round `seq` values are 1-based and increasing). */
/**
 * The host's mailbox storage as the last mailbox reply described it, published as the session's
 * `hostStorage` status extension: `{ state: 'trimmed', trimmed, bytes, maxBytes, items, maxItems }`
 * once the host evicted envelopes for space (it keeps only recent history; older history comes
 * from a checkpoint or peers), absent otherwise. Set only when the trimmed count changes, so an
 * idle page publishes nothing.
 */
const hostStorageSeen = new WeakMap();
function observeHostStorage(session, meta) {
  if (!meta || typeof meta !== 'object' || typeof session.setStatusExtension !== 'function') return;
  const field = key => Number((meta instanceof Map ? meta.get(key) : meta[key]) ?? NaN);
  const trimmed = field('mailboxTrimmed');
  if (!Number.isFinite(trimmed) || hostStorageSeen.get(session) === trimmed) return;
  hostStorageSeen.set(session, trimmed);
  const value = trimmed > 0
    ? { state: 'trimmed', trimmed, bytes: field('mailboxBytes') || 0, maxBytes: field('mailboxMaxBytes') || 0,
      items: field('mailboxItems') || 0, maxItems: field('mailboxMaxItems') || 0 }
    : undefined;
  try { session.setStatusExtension('hostStorage', value); } catch {}
}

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
 * `control` / `mailbox` are `{ converged, pulled }` (mailbox null when the round ran no
 * mailbox scope); `mailboxHeld` is true when the mailbox scope was deferred during the round;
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

const emptyReply = () => new Response(encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [] }).slice(), {
  status: 200, headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' },
});

function createEntry(session, endpoint) {
  if (typeof endpoint?.baseUrl !== 'string' || !endpoint.baseUrl) throw TypeError('The host peers client has no sync endpoint');
  const transport = endpoint.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const offered = new Set(), wanted = new Set();
  const entry = {
    refs: 0, holdMailbox: null, link: null, running: null, next: null, refusedCas: new Map(), session, mailboxHeld: false, refusal: null,
    // Per round: the request index of each scope's last request (`hostRequestsSent`).
    requests: { control: null, mailbox: null },
    // Snapshot coverage (`coverMailbox`): the covered envelope digests not held yet, the
    // reconcile of the running round that uses them, and the background fetch of the covered ones.
    cover: null, roundCovered: null, backfill: null, coveredClient: null, backfillClient: null,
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

  async function fetchWithCas(url, init = {}) {
    const scope = /\/sync\/(control|mailbox)$/u.exec(String(url))?.[1];
    if (scope === 'mailbox' && entry.holdMailbox?.()) { entry.mailboxHeld = true; return emptyReply(); }
    // A snapshot covers envelopes this session does not hold yet: the round reconciles the
    // mailbox with that coverage instead (`coveredMailbox`).
    if (scope === 'mailbox' && entry.cover) return emptyReply();
    sent(scope);
    if (scope !== 'control' || !(init.body instanceof Uint8Array)) return noteRefusal(scope, await transport(url, init));
    const request = decodeHttpSyncPayload(init.body);
    const cas = await casFor(request.push, init.body.byteLength);
    const body = cas.length ? encodeHttpSyncPayload({ ...request, casPush: [...(request.casPush ?? []), ...cas] }).slice() : init.body;
    const response = await transport(url, { ...init, body });
    if (!response.ok) return noteRefusal(scope, response);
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
    } catch {}
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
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
  // The mailbox reconciles that know a snapshot's coverage: a round's (`coveredMailbox`) and the
  // background one outside rounds (`startBackfill`).
  const mailboxClient = inRound => createHttpSyncClient(endpoint.baseUrl, {
    fetch: async (url, init) => { sent(inRound ? 'mailbox' : null); return noteRefusal('mailbox', await transport(url, init)); },
    maxPushBytesPerRequest: 2 * 1024 * 1024,
  });
  entry.coveredClient = mailboxClient(true);
  entry.backfillClient = mailboxClient(false);
  setDelivery(session, entry.link.pendingDelivery ?? 0);
  entry.link.onPendingDelivery?.(count => setDelivery(session, count));
  return entry;
}

const isReader = session => {
  try { return session.genesis?.privateLog === true && session.isReader(session.device.identity.publicKey); } catch { return false; }
};

/** Reconcile the mailbox scope from `ids` (a private copy); received envelopes merge like the link's. */
function reconcileMailbox(entry, client, ids) {
  const { session } = entry;
  return client.reconcile('mailbox', {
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
    onReceive: async (items, casNodes) => {
      try {
        await session.mergeFacts({
          publicOps: [], evidence: [], retentions: [], encryptedEnvelopes: items.map(item => item.bytes),
          casNodes: casNodes.map(node => ({ hash: node.hash, bytes: node.bytes, partition: 'public' })),
        }, { source: HTTP_SYNC_SOURCE });
      } catch { /* reported below by what the session now holds */ }
      const held = session.factIds('private');
      return items.filter(item => held.has(item.id)).map(item => item.id);
    },
  });
}

/**
 * The mailbox scope of a round while a snapshot's coverage is not held yet: reconciled from the
 * held envelopes plus the covered ones, so the host sends only what the snapshot does not cover.
 * Null when there is no coverage, the session reads no mailbox, or the scope is held.
 */
function coveredMailbox(entry) {
  if (!entry.cover || entry.holdMailbox?.() || !isReader(entry.session)) return null;
  const ids = new FactIdSet();
  for (const id of entry.session.factIds('private').ids('')) ids.add(id);
  for (const id of entry.cover) ids.add(id);
  const startedAt = timelineNow();
  return reconcileMailbox(entry, entry.coveredClient, ids).then(result => {
    measure('host-sync:mailbox-covered', startedAt, { pulled: result.pulled, converged: result.converged });
    return result;
  });
}

/**
 * Fetch the envelopes a snapshot covers (its verifying replay needs them) by one ordinary mailbox
 * reconcile. The coverage ends when it completes; a failed one is retried after a later round.
 */
function startBackfill(entry) {
  if (!entry.cover || entry.backfill || entry.link.signal.aborted) return;
  const cover = entry.cover;
  entry.backfill = (async () => {
    if (isReader(entry.session)) {
      const ids = new FactIdSet();
      for (const id of entry.session.factIds('private').ids('')) ids.add(id);
      const startedAt = timelineNow();
      const result = await reconcileMailbox(entry, entry.backfillClient, ids);
      measure('host-sync:mailbox-backfill', startedAt, { pulled: result.pulled, converged: result.converged });
    }
    if (entry.cover === cover) entry.cover = null;
  })().catch(() => {}).finally(() => { entry.backfill = null; });
}

/** One round: synchronizes again (bounded) while the host still asks for CAS nodes this session holds. */
function startRound(entry) {
  const counter = roundsOf(entry.session);
  const seq = ++counter.started;
  entry.mailboxHeld = false;
  entry.refusal = null;
  entry.requests = { control: null, mailbox: null };
  const summary = scope => scope ? { converged: scope.converged === true, pulled: scope.pulled ?? 0 } : null;
  const requests = () => Object.freeze({ ...entry.requests });
  // Runs beside the link's control scope; a coverage that arrives mid-round starts when its
  // holder synchronizes (`synchronize`), or after the link's scopes at the latest.
  entry.roundCovered = coveredMailbox(entry);
  const round = (async () => {
    let result = await entry.link.synchronize();
    for (let i = 0; i < 3 && entry.pendingCas() && !entry.link.signal.aborted; i++) result = await entry.link.synchronize();
    const mailbox = await (entry.roundCovered ??= coveredMailbox(entry));
    if (mailbox) { entry.mailboxHeld = false; result = { ...result, mailbox }; }
    return result;
  })().then(result => {
    observeHostStorage(entry.session, result?.mailbox?.meta);
    reportRound(entry.session, Object.freeze({ seq, ok: true, control: summary(result?.control), mailbox: summary(result?.mailbox), mailboxHeld: entry.mailboxHeld, requests: requests(), error: null }));
    // The covered envelopes (and the replay they start) follow the rounds already queued.
    if (!entry.next) startBackfill(entry);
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
  }).finally(() => { if (entry.running === round) { entry.running = null; entry.roundCovered = null; } });
  entry.roundCovered?.catch(() => {});
  entry.running = round;
  return round;
}

/**
 * A round that includes every fact authored before this call. A round already running
 * may have read the session before those facts existed, so a caller arriving mid-round
 * gets one follow-up round after it (shared by all callers arriving meanwhile) instead of
 * waiting for the link's debounced background push.
 */
function synchronize(entry) {
  if (!entry.running) return startRound(entry);
  // A coverage set since the running round started: its mailbox reconcile need not wait for the
  // round's control scope (`coverMailbox` is followed by a synchronize once the hold lifts).
  if (!entry.roundCovered) { entry.roundCovered = coveredMailbox(entry); entry.roundCovered?.catch(() => {}); }
  entry.next ??= entry.running.catch(() => {}).then(() => { entry.next = null; return startRound(entry); });
  return entry.next;
}

/**
 * Acquire this session's host sync link. `release()` closes it when the last
 * holder lets go. `holdMailbox`, when given, defers the encrypted mailbox scope
 * while it returns true (for example while a fetched snapshot waits for its key).
 */
export function acquireHostSync(session, peers, { holdMailbox } = {}) {
  let entry = links.get(session);
  if (!entry || entry.link.signal.aborted) {
    entry = createEntry(session, peers?.syncEndpoint);
    links.set(session, entry);
  }
  entry.refs++;
  if (holdMailbox) entry.holdMailbox = holdMailbox;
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
      current.cover = cover.size ? cover : null;
    },
    synchronize: () => synchronize(current),
    release() {
      if (released) return;
      released = true;
      if (holdMailbox && current.holdMailbox === holdMailbox) current.holdMailbox = null;
      if (--current.refs > 0) return;
      current.link.close();
      if (links.get(session) === current) links.delete(session);
    },
  });
}

/** One synchronization through the session's shared link (opened just for it when nothing holds one). */
export async function synchronizeHost(session, peers) {
  const handle = acquireHostSync(session, peers);
  try { return await handle.synchronize(); } finally { handle.release(); }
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
