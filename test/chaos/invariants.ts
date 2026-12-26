// Pure invariant checks over observations. An observation of a view is
// { kind: 'agent' | 'tab', id, slug, rows: [{ text, operationId, author }] }.
// Tab rows carry the 12-character author prefix the notes template renders.
import { tokenOf } from './text.ts';
import { HISTORY_INVARIANTS } from './history-actions.ts';
import { OPEN_INVARIANTS } from './open-actions.ts';
import { HOSTED_INVARIANTS } from './hosted-actions.ts';
import { FORK_INVARIANTS } from './forks-actions.ts';
import { UNIFIED_INVARIANTS } from './unified-actions.ts';

export interface ViewRow {
  text?: string;
  operationId?: string | null;
  author?: string | null;
}

export interface ViewObservation {
  kind: 'agent' | 'tab';
  id: string;
  slug: string;
  rows: ViewRow[];
}

export interface Violation {
  invariant: string;
  [key: string]: unknown;
}

export interface ConsoleMessageRecord {
  type: string;
  text: string;
  [key: string]: unknown;
}

export interface CallTileView {
  self?: boolean;
  name: string;
  label?: string;
  muted?: boolean;
  relay?: boolean;
  framesRendered: number;
  decodedDelta: number;
  audioPacketsDelta: number;
  audioEnergyDelta: number;
  liveVideo: number;
  width: number;
  luminance: number | null;
}

export interface CallTabView {
  error?: string;
  joined?: boolean;
  lobby?: unknown;
  relayPill?: string | boolean | null;
  tiles: CallTileView[];
}

export interface CallExpectedView {
  name?: string;
  joined?: boolean;
  revoked?: boolean;
  rtc?: 'direct' | 'blocked';
  others: Array<{ name: string; rtc: 'direct' | 'blocked'; camera: boolean; mic: boolean; screen: boolean }>;
  gone: string[];
  removedNames?: string[];
}

export const INVARIANTS = Object.freeze({
  'unique-operation-ids': 'No operation ID appears twice in one view.',
  'action-exercised': 'An action that ran in a run did its real work at least once (e.g. reducer.slow submitted a call to an installed slow reducer), so a preset cannot pass vacuously when its setup always fails.',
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
  'not-stuck-connecting': 'At a heal phase every open tab is locally ready with a current snapshot and connected to a peer, before the deadline (every tab networks for itself).',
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
  'responsive-during-long-reducer': 'While every device replays an operation whose single reducer call runs for seconds, each open tab answers a read and stores a save within 5 s, keeps its peer connection, and the agent program answers its attach CLI within 10 s.',
  // Media (call page; media and features presets).
  'call-join': 'An admitted participant who clicks "Join call" is in the call within 30 s.',
  'call-stays-joined': 'At a heal phase a participant who joined and did not leave, reload, close or get removed is still in the call (faults recovered).',
  'participants-visible': 'At a heal phase every joined participant shows exactly one tile for every other joined participant (and none for itself besides "You").',
  'media-flows': 'At a heal phase, between every pair of joined participants with direct links, each one renders the other\'s video (frames of the tile\'s own stream drawn) and receives its audio packets, before the deadline.',
  'camera-state-shown': 'A participant\'s camera state is what others see: a picture while the camera is on, black while it is off.',
  'mute-state-shown': 'Every other participant\'s tile says "Muted" exactly when that participant\'s microphone is off.',
  'muted-is-silent': 'No audio energy arrives from a muted participant.',
  'screen-share-delivered': 'While a participant shares the screen every direct peer receives a second live video track from it; after it stops, only the camera track stays live.',
  'relay-honest': 'A participant whose tab cannot open direct WebRTC is shown by everyone (and shows everyone) as "Relay (no video)" with the relay notice, never as a silent frozen tile.',
  'left-disappears': 'A participant who left, reloaded, closed the tab or was removed is gone from every grid: within 15 s of clicking Leave, and by the heal deadline otherwise.',
  'viewer-never-writes': 'A note saved on a device invited with the read-only role never appears in the agent query or any tab (its own included, once healed).',
  'viewer-reads': 'A device invited with the read-only role is admitted by an online member and, at heal, shows every saved note like any member.',
  'removed-cannot-join': 'A device removed from the call page shows in nobody\'s grid, renders nobody\'s media, and is not a member of the page.',
  ...HISTORY_INVARIANTS,
  ...OPEN_INVARIANTS,
  ...HOSTED_INVARIANTS,
  ...FORK_INVARIANTS,
  ...UNIFIED_INVARIANTS,
});

/** Mean luminance (0..255) above which a rendered video tile shows a picture, and below which it is black. */
export const PICTURE_LUMINANCE = 12, BLACK_LUMINANCE = 6;

/**
 * Media checks over one round of call-tab observations. Returns violations (empty: converged).
 */
export function checkCallViews(
  expected: Record<string, CallExpectedView>,
  views: Record<string, CallTabView | undefined>,
): Violation[] {
  const out: Violation[] = [];
  for (const [observer, want] of Object.entries(expected)) {
    const view = views[observer];
    if (!view || view.error) { out.push({ invariant: want.revoked ? 'removed-cannot-join' : 'call-stays-joined', observer, error: view?.error ?? 'no observation' }); continue; }
    const remote = view.tiles.filter(tile => !tile.self);
    if (want.revoked) {
      const rendering = remote.filter(tile => tile.framesRendered > 0 || tile.audioEnergyDelta > 0 || tile.decodedDelta > 0);
      if (view.joined || rendering.length) out.push({ invariant: 'removed-cannot-join', observer, joined: view.joined, rendering: rendering.map(tile => tile.name) });
      continue;
    }
    if (want.joined && !view.joined) { out.push({ invariant: 'call-stays-joined', observer, lobby: view.lobby }); continue; }
    if (!want.joined) continue;
    const byName = Object.groupBy(remote, tile => tile.name);
    const selfTiles = view.tiles.filter(tile => tile.self).length;
    if (selfTiles !== 1) out.push({ invariant: 'participants-visible', observer, detail: `${selfTiles} own tiles` });
    for (const [name, tiles] of Object.entries(byName)) if (tiles && tiles.length > 1) out.push({ invariant: 'participants-visible', observer, name, detail: `${tiles.length} tiles` });
    // Seeing yourself as another participant (an echo of your own presence) is a wrong grid.
    if (want.name && byName[want.name]?.[0]) out.push({ invariant: 'participants-visible', observer, name: want.name, detail: 'own participant shown as a remote tile', label: byName[want.name]![0].label });
    for (const name of want.gone) if (byName[name]?.[0]) out.push({ invariant: want.removedNames?.includes(name) ? 'removed-cannot-join' : 'left-disappears', observer, name, label: byName[name]![0].label });
    for (const other of want.others) {
      const tile = byName[other.name]?.[0];
      if (!tile) { out.push({ invariant: 'participants-visible', observer, name: other.name, detail: 'no tile', shown: remote.map(item => item.label) }); continue; }
      if (tile.muted !== !other.mic) out.push({ invariant: 'mute-state-shown', observer, name: other.name, mic: other.mic, label: tile.label });
      const direct = want.rtc === 'direct' && other.rtc === 'direct';
      if (!direct) {
        if (!tile.relay || !view.relayPill) out.push({ invariant: 'relay-honest', observer, name: other.name, label: tile.label, relayPill: view.relayPill, observerRtc: want.rtc, peerRtc: other.rtc });
        continue;
      }
      if (tile.relay) { out.push({ invariant: 'media-flows', observer, name: other.name, detail: 'shown as relay between two direct-capable tabs', label: tile.label }); continue; }
      const stats = { framesRendered: tile.framesRendered, decodedDelta: tile.decodedDelta, audioPacketsDelta: tile.audioPacketsDelta, liveVideo: tile.liveVideo, width: tile.width, luminance: tile.luminance };
      if (!(tile.framesRendered > 0) || !(tile.width > 0) || !(tile.audioPacketsDelta > 0)) { out.push({ invariant: 'media-flows', observer, name: other.name, ...stats }); continue; }
      if (other.camera && !(tile.luminance !== null && tile.luminance >= PICTURE_LUMINANCE)) out.push({ invariant: 'camera-state-shown', observer, name: other.name, camera: true, ...stats });
      if (!other.camera && !(tile.luminance !== null && tile.luminance <= BLACK_LUMINANCE)) out.push({ invariant: 'camera-state-shown', observer, name: other.name, camera: false, ...stats });
      if (!other.mic && tile.audioEnergyDelta > 1e-6) out.push({ invariant: 'muted-is-silent', observer, name: other.name, audioEnergyDelta: tile.audioEnergyDelta });
      if (other.screen ? !(tile.liveVideo >= 2) : tile.liveVideo > 1) out.push({ invariant: 'screen-share-delivered', observer, name: other.name, screen: other.screen, liveVideo: tile.liveVideo });
    }
  }
  return out;
}

/** The 12-hex snapshot digest a tab renders (`local snapshot <digest>`), or null. */
export const snapshotDigest = (text: string | null | undefined): string | null => /local snapshot ([0-9a-f]{12})/.exec(text ?? '')?.[1] ?? null;

/**
 * Removal checks over one view. `notes` maps token -> model note ({ slug, profile, origin, status, at }),
 * `removals` is [{ profile, slug, device, at, marginMs }]. `viewer` is the profile id of a
 * revoked tab being checked, or null for member views (agent query and member tabs).
 */
export function checkRevocation(
  view: ViewObservation,
  {
    notes,
    removals,
    viewer = null,
  }: {
    notes: Map<string, { slug?: string; profile?: string; origin?: string; status?: string; at?: number }>;
    removals: Array<{ profile: string; slug: string; device: string; at: number; marginMs: number }>;
    viewer?: string | null;
  },
): Violation[] {
  const out: Violation[] = [];
  const removalOf = (profile: string | undefined, slug: string) => removals.find(item => item.profile === profile && item.slug === slug);
  for (const row of view.rows) {
    const token = tokenOf(row.text ?? '');
    const note = token ? notes.get(token) : undefined;
    if (!note || note.slug !== view.slug) continue;
    if (viewer === null) {
      if (note.status !== 'revoked') continue;
      const removal = removalOf(note.profile, view.slug);
      if (removal && Number.isFinite(note.at) && note.at! > removal.at + removal.marginMs)
        out.push({ invariant: 'revoked-writes-refused', view: view.id, slug: view.slug, token, device: removal.device,
          savedAfterRemovalMs: note.at! - removal.at });
    } else {
      const removal = removalOf(viewer, view.slug);
      if (!removal || note.profile === viewer || !Number.isFinite(note.at)) continue;
      if (note.at! > removal.at + removal.marginMs)
        out.push({ invariant: 'revoked-cannot-read', view: view.id, slug: view.slug, token, device: removal.device,
          savedAfterRemovalMs: note.at! - removal.at, origin: note.origin });
    }
  }
  return out;
}

/** Membership checks over one page's `page devices` state. */
export function checkMembership(
  slug: string,
  state: { members?: Array<{ publicKey?: string }> } | null | undefined,
  { strangerDevices, removals }: { strangerDevices: Iterable<string>; removals: Array<{ slug: string; device: string; step?: number }> },
): Violation[] {
  const out: Violation[] = [];
  const members = new Set((state?.members ?? []).map(item => item.publicKey));
  for (const key of strangerDevices) if (members.has(key)) out.push({ invariant: 'stranger-never-admitted', slug, device: key });
  for (const removal of removals) if (removal.slug === slug && members.has(removal.device)) out.push({ invariant: 'removed-stays-removed', slug, device: removal.device, removedAtStep: removal.step });
  return out;
}

/** Tabs of one page whose rendered snapshot digest differs from the majority: { digests, outliers }. */
export function compareSnapshots<T extends { digest: string | null }>(observations: T[]) {
  const counts = new Map<string, number>();
  for (const { digest } of observations) if (digest) counts.set(digest, (counts.get(digest) ?? 0) + 1);
  const majority = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { digests: Object.fromEntries(counts), majority, outliers: observations.filter(item => item.digest !== majority) };
}

const authorMatches = (author: string, known: Set<string>, prefixOnly: boolean): boolean => prefixOnly
  ? [...known].some(device => device.startsWith(author))
  : known.has(author);

/**
 * Check one view. `expected` maps token -> { slug, text } for every note the
 * model knows (saved or uncertain); `knownDevices` is a Set of full device keys.
 */
export function checkViewSafety(
  view: ViewObservation,
  { expected, knownDevices }: { expected: Map<string, { slug?: string; text?: string }>; knownDevices: Set<string> },
): Violation[] {
  const violations: Violation[] = [];
  const seenOps = new Map<string, ViewRow>(), seenTokens = new Map<string, ViewRow>();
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
      operationIds: [seenTokens.get(token)!.operationId, row.operationId] });
    seenTokens.set(token, row);
    const known = expected.get(token);
    if (!known) continue;
    if (known.slug !== view.slug) violations.push({ invariant: 'page-isolation', view: view.id, slug: view.slug, token, belongsTo: known.slug });
    else if (known.text !== undefined && known.text !== row.text)
      violations.push({ invariant: 'text-integrity', view: view.id, slug: view.slug, token,
        expectedLength: known.text.length, actualLength: (row.text ?? '').length, expected: known.text.slice(0, 120), actual: (row.text ?? '').slice(0, 120) });
  }
  return violations;
}

/** Tracks agent-query operation IDs per page; reports any that later vanish. */
export function createAppliedTracker() {
  const seen = new Map<string, Map<string, number>>(); // slug -> Map(operationId -> first step)
  return {
    observe(slug: string, rows: ViewRow[], step: number): Violation[] {
      const known = seen.get(slug) ?? new Map<string, number>();
      seen.set(slug, known);
      const present = new Set(rows.map(row => row.operationId).filter((id): id is string => Boolean(id)));
      const violations: Violation[] = [...known].filter(([id]) => !present.has(id))
        .map(([operationId, since]) => ({ invariant: 'applied-never-disappears', slug, operationId, firstSeenStep: since, step }));
      for (const id of present) if (!known.has(id)) known.set(id, step);
      return violations;
    },
    size(slug: string): number { return seen.get(slug)?.size ?? 0; },
    has(slug: string, operationId: string): boolean { return Boolean(seen.get(slug)?.has(operationId)); },
  };
}

/**
 * Which required tokens a view still lacks. `required` is [{ token, operationId? }].
 * Returns the missing tokens (empty when converged).
 */
export function missingFrom(view: ViewObservation, required: Array<{ token: string; operationId?: string | null }>): string[] {
  const tokens = new Set(view.rows.map(row => tokenOf(row.text ?? '')).filter((t): t is string => Boolean(t)));
  return required.filter(note => !tokens.has(note.token)).map(note => note.token);
}

/** Group page-error/console messages into hard failures vs allowlisted/benign. */
export function classifyMessages(
  messages: ConsoleMessageRecord[],
  allowlist: readonly { pattern: RegExp; reason: string }[] = DEFAULT_CONSOLE_ALLOWLIST,
) {
  const out: {
    failures: ConsoleMessageRecord[];
    allowlisted: Array<ConsoleMessageRecord & { rule: string }>;
    other: ConsoleMessageRecord[];
  } = { failures: [], allowlisted: [], other: [] };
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
  'offline-then-draft': (entries: Array<{ status?: string; name: string; params: Record<string, unknown>; index?: number }>) => {
    const offline = new Set<unknown>();
    for (const entry of entries) {
      if (entry.status !== 'ok') continue;
      if (entry.name === 'browser.offline') offline.add(entry.params.profile);
      if (entry.name === 'browser.draftReload' && offline.has(entry.params.profile))
        return { detail: `profile ${String(entry.params.profile)} reloaded a draft after going offline`, entry: entry.index };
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
export function checkFalseEmpty({
  id,
  slug,
  state,
  rows,
  heldSince,
  loadedAt,
  marginMs = 10_000,
}: {
  id: string;
  slug: string;
  state: { emptyShown?: boolean; history?: string | null } | null | undefined;
  rows: ViewRow[];
  heldSince: number | null | undefined;
  loadedAt: number | null | undefined;
  marginMs?: number;
}): Violation[] {
  if (!state?.emptyShown || rows.length > 0 || heldSince == null || loadedAt == null) return [];
  if (heldSince + marginMs > loadedAt) return [];
  return [{ invariant: 'no-false-empty', tab: id, slug, history: state.history, heldSince, loadedAt }];
}

/** history-current, safety half: a tab still awaiting admission never claims `current`. */
export function checkHistoryWhilePending({
  id,
  slug,
  state,
}: {
  id: string;
  slug: string;
  state: { history?: string | null } | null | undefined;
}): Violation[] {
  return state?.history === 'current' ? [{ invariant: 'history-current', tab: id, slug, pending: true, history: state.history }] : [];
}

/** Local data a removed device still holds for a page's origin (readLocalData); empty means wiped. */
export interface LeftoverLocalData {
  databases?: string[];
  caches?: string[];
  localStorage?: string[];
  serviceWorkers?: number;
}

export function leftoverLocalData(data: { error?: unknown; databases?: string[]; caches?: string[]; localStorage?: string[]; serviceWorkers?: number } | null | undefined): LeftoverLocalData | null {
  if (!data || data.error) return null;
  const leftover = {
    databases: (data.databases ?? []).filter(name => /^chronolog/i.test(name)),
    caches: data.caches ?? [],
    localStorage: (data.localStorage ?? []).filter(key => /^(chronolog:|tendril:)/.test(key) && !key.startsWith('tendril:storage-notice:') && key !== 'tendril:local-removed'),
    serviceWorkers: data.serviceWorkers ?? 0,
  };
  return leftover.databases.length || leftover.caches.length || leftover.localStorage.length || leftover.serviceWorkers ? leftover : {};
}

/** viewer-never-writes over one view: rows whose token belongs to a read-only member's attempt (`notes`: token -> model note). */
export function checkViewerWrites(
  view: ViewObservation,
  notes: Map<string, { status?: string; slug?: string; token?: string; profile?: string }>,
): Violation[] {
  return view.rows.flatMap(row => {
    const token = tokenOf(row.text ?? '');
    const note = token ? notes.get(token) : undefined;
    return note?.status === 'viewer' && note.slug === view.slug
      ? [{ invariant: 'viewer-never-writes', view: view.id, slug: view.slug, token: note.token, viewer: note.profile, operationId: row.operationId ?? null }] : [];
  });
}

/**
 * What counts as an action having done its real work (`action-exercised`). A preset whose key
 * action errors or no-ops every time would otherwise pass with action errors only.
 */
export const EXERCISED = Object.freeze({
  'reducer.slow': (result: Record<string, unknown> | null | undefined) => result?.installed === true && result?.submitted === true,
  'mcp.write': (result: Record<string, unknown> | null | undefined) => Boolean(result?.operationId) && !result?.error,
  'mcp.read': (result: Record<string, unknown> | null | undefined) => !result?.error,
  'source.publish': (result: Record<string, unknown> | null | undefined) => typeof result?.treeRoot === 'string',
  'fork.create': (result: Record<string, unknown> | null | undefined) => typeof result?.slug === 'string',
  'log.reconcile': (result: Record<string, unknown> | null | undefined) => result?.status === 200 && result?.tier === 'worker',
  'log.epochRewrap': (result: Record<string, unknown> | null | undefined) => Number(result?.rewrapped) >= 1 && result?.converged === true,
  'branch.encryptedSwitch': (result: Record<string, unknown> | null | undefined) => result?.restoredHash === true,
} as Record<string, (result: Record<string, unknown> | null | undefined) => boolean>);

/** action-exercised over a run's entries: each listed action that ran (not skipped) did its work at least once. */
export function checkExercised(entries: Array<{ name: string; status?: string; result?: Record<string, unknown> | null; error?: string }>): Violation[] {
  const ran = Object.groupBy(entries.filter(entry => EXERCISED[entry.name] && (entry.status === 'ok' || entry.status === 'error')), entry => entry.name);
  return Object.entries(ran).flatMap(([name, list]) => {
    const items = list ?? [];
    return items.some(entry => entry.status === 'ok' && EXERCISED[name](entry.result)) ? [] : [{
      invariant: 'action-exercised',
      exercised: name,
      attempts: items.length,
      errors: items.filter(entry => entry.status === 'error').length,
      first: items[0]?.error?.split('\n')[0]?.slice(0, 300) ?? JSON.stringify(items[0]?.result ?? null).slice(0, 300),
    }];
  });
}
