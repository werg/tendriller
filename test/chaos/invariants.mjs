// Pure invariant checks over observations. An observation of a view is
// { kind: 'agent' | 'tab', id, slug, rows: [{ text, operationId, author }] }.
// Tab rows carry the 12-character author prefix the notes template renders.
import { tokenOf } from './text.mjs';

export const INVARIANTS = Object.freeze({
  'unique-operation-ids': 'No operation ID appears twice in one view.',
  'single-application-per-intent': 'A submitted note (token) appears at most once per view.',
  'known-authors': 'Every row is authored by the agent device or an enrolled browser device.',
  'author-matches-submitter': 'The agent query attributes each note to the device that submitted it.',
  'agent-restarts': 'The agent program restarts and reopens every page after any stop (SIGTERM or SIGKILL).',
  'agent-stays-up': 'The agent program never exits unless the harness stops it (faults, restarts and peers coming and going included).',
  'history-current': 'A tab awaiting admission never reports history `current`; at heal (host reachable, writes quiet) every admitted tab reaches `current` within the deadline.',
  'removal-wipes-device': 'A device removed from a page ends, in every open tab of that page, with no chronolog IndexedDB databases, no saved releases (non-empty Cache Storage), no app localStorage and no Service Worker for the page.',
  'no-false-empty': 'A tab never shows the empty state while the page held a live note before its last navigation (it shows why the list is empty instead: joining, syncing, offline).',
  'page-isolation': 'A note submitted to one page never appears in another page.',
  'text-integrity': 'A note row carries exactly the text that was saved (unicode round trip).',
  'applied-never-disappears': 'An operation once seen in the agent query stays in later agent queries.',
  'no-page-errors': 'No uncaught page errors or unhandled rejections in any tab.',
  'draft-survives-reload': 'Typed draft text survives a reload of the same tab.',
  'converges': 'At a heal phase every saved note reaches the agent query and every open tab before the deadline.',
  'not-stuck-connecting': 'At a heal phase every open tab is locally ready with a current snapshot, and each profile has a tab connected to a peer on every page it shows, before the deadline.',
  'persists-across-reload': 'At a heal phase every saved note is still shown after reloading each tab.',
  'live-update': 'At a heal phase every tab without a typed draft runs the latest confirmed UI publication.',
  'injected-fault': 'Test-only: a deliberately injected failure used to demonstrate shrinking.',
  'revoked-writes-refused': 'A save by a removed device, made after its removal (beyond clock skew and a delivery margin), appears in no member view.',
  'revoked-cannot-read': 'A removed device never shows notes other participants saved after its removal (beyond clock skew and a delivery margin).',
  'stranger-never-admitted': 'A signed-in account nobody approved never becomes a member and never authors a row.',
  'removed-stays-removed': 'A removed device does not reappear in the member list.',
  'admission-completes': 'At a heal phase every approved guest device has been admitted.',
  'invite-admits': 'A device presenting a valid on-log invite for its account is admitted by an online member without anyone approving it (checked without traffic shaping).',
  'same-snapshot': 'At a heal phase every member tab of a page renders the same materialized snapshot digest.',
});

/** The 12-hex snapshot digest a tab renders (`local snapshot <digest>`), or null. */
export const snapshotDigest = text => /local snapshot ([0-9a-f]{12})/.exec(text ?? '')?.[1] ?? null;

/**
 * Removal checks over one view. `notes` maps token -> model note ({ slug, profile, origin, status, at }),
 * `removals` is [{ profile, slug, device, at, marginMs }]. `viewer` is the profile id of a
 * revoked tab being checked, or null for member views (agent query and member tabs).
 */
export function checkRevocation(view, { notes, removals, viewer = null }) {
  const out = [];
  const removalOf = (profile, slug) => removals.find(item => item.profile === profile && item.slug === slug);
  for (const row of view.rows) {
    const note = notes.get(tokenOf(row.text ?? ''));
    if (!note || note.slug !== view.slug) continue;
    if (viewer === null) {
      if (note.status !== 'revoked') continue;
      const removal = removalOf(note.profile, view.slug);
      if (removal && Number.isFinite(note.at) && note.at > removal.at + removal.marginMs)
        out.push({ invariant: 'revoked-writes-refused', view: view.id, slug: view.slug, token: tokenOf(row.text), device: removal.device,
          savedAfterRemovalMs: note.at - removal.at });
    } else {
      const removal = removalOf(viewer, view.slug);
      if (!removal || note.profile === viewer || !Number.isFinite(note.at)) continue;
      if (note.at > removal.at + removal.marginMs)
        out.push({ invariant: 'revoked-cannot-read', view: view.id, slug: view.slug, token: tokenOf(row.text), device: removal.device,
          savedAfterRemovalMs: note.at - removal.at, origin: note.origin });
    }
  }
  return out;
}

/** Membership checks over one page's `page devices` state. */
export function checkMembership(slug, state, { strangerDevices, removals }) {
  const out = [];
  const members = new Set((state?.members ?? []).map(item => item.publicKey));
  for (const key of strangerDevices) if (members.has(key)) out.push({ invariant: 'stranger-never-admitted', slug, device: key });
  for (const removal of removals) if (removal.slug === slug && members.has(removal.device)) out.push({ invariant: 'removed-stays-removed', slug, device: removal.device, removedAtStep: removal.step });
  return out;
}

/** Tabs of one page whose rendered snapshot digest differs from the majority: { digests, outliers }. */
export function compareSnapshots(observations) {
  const counts = new Map();
  for (const { digest } of observations) if (digest) counts.set(digest, (counts.get(digest) ?? 0) + 1);
  const majority = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { digests: Object.fromEntries(counts), majority, outliers: observations.filter(item => item.digest !== majority) };
}

const authorMatches = (author, known, prefixOnly) => prefixOnly
  ? [...known].some(device => device.startsWith(author))
  : known.has(author);

/**
 * Check one view. `expected` maps token -> { slug, text } for every note the
 * model knows (saved or uncertain); `knownDevices` is a Set of full device keys.
 */
export function checkViewSafety(view, { expected, knownDevices }) {
  const violations = [];
  const seenOps = new Map(), seenTokens = new Map();
  for (const row of view.rows) {
    if (row.operationId) {
      if (seenOps.has(row.operationId)) violations.push({ invariant: 'unique-operation-ids', view: view.id, slug: view.slug, operationId: row.operationId });
      seenOps.set(row.operationId, row);
    }
    if (row.author && knownDevices.size && !authorMatches(row.author, knownDevices, view.kind === 'tab'))
      violations.push({ invariant: 'known-authors', view: view.id, slug: view.slug, author: row.author, operationId: row.operationId });
    const token = tokenOf(row.text ?? '');
    if (!token) continue;
    if (seenTokens.has(token)) violations.push({ invariant: 'single-application-per-intent', view: view.id, slug: view.slug, token,
      operationIds: [seenTokens.get(token).operationId, row.operationId] });
    seenTokens.set(token, row);
    const known = expected.get(token);
    if (!known) continue;
    if (known.slug !== view.slug) violations.push({ invariant: 'page-isolation', view: view.id, slug: view.slug, token, belongsTo: known.slug });
    else if (known.text !== undefined && known.text !== row.text)
      violations.push({ invariant: 'text-integrity', view: view.id, slug: view.slug, token,
        expectedLength: known.text.length, actualLength: row.text.length, expected: known.text.slice(0, 120), actual: row.text.slice(0, 120) });
  }
  return violations;
}

/** Tracks agent-query operation IDs per page; reports any that later vanish. */
export function createAppliedTracker() {
  const seen = new Map(); // slug -> Map(operationId -> first step)
  return {
    observe(slug, rows, step) {
      const known = seen.get(slug) ?? new Map();
      seen.set(slug, known);
      const present = new Set(rows.map(row => row.operationId));
      const violations = [...known].filter(([id]) => !present.has(id))
        .map(([operationId, since]) => ({ invariant: 'applied-never-disappears', slug, operationId, firstSeenStep: since, step }));
      for (const id of present) if (!known.has(id)) known.set(id, step);
      return violations;
    },
    size(slug) { return seen.get(slug)?.size ?? 0; },
    has(slug, operationId) { return Boolean(seen.get(slug)?.has(operationId)); },
  };
}

/**
 * Which required tokens a view still lacks. `required` is [{ token, operationId? }].
 * Returns the missing tokens (empty when converged).
 */
export function missingFrom(view, required) {
  const tokens = new Set(view.rows.map(row => tokenOf(row.text ?? '')).filter(Boolean));
  return required.filter(note => !tokens.has(note.token)).map(note => note.token);
}

/** Group page-error/console messages into hard failures vs allowlisted/benign. */
export function classifyMessages(messages, allowlist = DEFAULT_CONSOLE_ALLOWLIST) {
  const out = { failures: [], allowlisted: [], other: [] };
  for (const message of messages) {
    const allowed = allowlist.find(rule => rule.pattern.test(message.text));
    if (allowed) out.allowlisted.push({ ...message, rule: allowed.reason });
    else if (message.type === 'pageerror') out.failures.push(message);
    else out.other.push(message);
  }
  return out;
}

// Known benign browser messages under deliberate chaos (offline, killed agent,
// closed tabs). Each entry needs a reason; keep it narrow.
export const DEFAULT_CONSOLE_ALLOWLIST = Object.freeze([
  { pattern: /Failed to load resource: net::ERR_INTERNET_DISCONNECTED/, reason: 'context.setOffline(true) blocks fetches' },
  { pattern: /net::ERR_(INTERNET_DISCONNECTED|CONNECTION_REFUSED|CONNECTION_RESET|NETWORK_CHANGED|ABORTED|EMPTY_RESPONSE)/, reason: 'deliberate offline/host restart' },
  { pattern: /WebSocket connection to .* failed/, reason: 'host restart or offline closes control sockets' },
  { pattern: /Failed to load resource: the server responded with a status of 50[234]/, reason: 'host restart window' },
  { pattern: /The service worker navigation preload request was cancelled/, reason: 'reload during navigation preload' },
]);

/** Test-only synthetic failures, used to demonstrate --shrink. Never a product signal. */
export const INJECTED_FAULTS = Object.freeze({
  // Fails at a heal if a profile went offline and later had a draft reloaded.
  'offline-then-draft': entries => {
    const offline = new Set();
    for (const entry of entries) {
      if (entry.status !== 'ok') continue;
      if (entry.name === 'browser.offline') offline.add(entry.params.profile);
      if (entry.name === 'browser.draftReload' && offline.has(entry.params.profile))
        return { detail: `profile ${entry.params.profile} reloaded a draft after going offline`, entry: entry.index };
    }
    return null;
  },
});

/** The page's first-sync history as the template's `#empty[data-state]` encodes it (always set, hidden or not). */
export const HISTORY_BY_EMPTY_STATE = Object.freeze({ empty: 'current', joining: 'awaiting-admission', syncing: 'catching-up', unknown: 'unknown' });

/**
 * no-false-empty: `state` from readTabState, `rows` the tab's live rows, `heldSince` when the
 * page first had a live note applied (ms, or null), `loadedAt` the tab's last main-frame
 * navigation. A margin covers the note still travelling to the host.
 */
export function checkFalseEmpty({ id, slug, state, rows, heldSince, loadedAt, marginMs = 10_000 }) {
  if (!state?.emptyShown || rows.length > 0 || heldSince == null || loadedAt == null) return [];
  if (heldSince + marginMs > loadedAt) return [];
  return [{ invariant: 'no-false-empty', tab: id, slug, history: state.history, heldSince, loadedAt }];
}

/** history-current, safety half: a tab still awaiting admission never claims `current`. */
export function checkHistoryWhilePending({ id, slug, state }) {
  return state?.history === 'current' ? [{ invariant: 'history-current', tab: id, slug, pending: true, history: state.history }] : [];
}

/** Local data a removed device still holds for a page's origin (readLocalData); empty means wiped. */
export function leftoverLocalData(data) {
  if (!data || data.error) return null;
  const leftover = {
    databases: (data.databases ?? []).filter(name => /^chronolog/i.test(name)),
    caches: data.caches ?? [],
    localStorage: (data.localStorage ?? []).filter(key => /^(chronolog:|tendril:)/.test(key) && !key.startsWith('tendril:storage-notice:') && key !== 'tendril:local-removed'),
    serviceWorkers: data.serviceWorkers ?? 0,
  };
  return leftover.databases.length || leftover.caches.length || leftover.localStorage.length || leftover.serviceWorkers ? leftover : {};
}
