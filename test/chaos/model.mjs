// The chaos model: what the harness believes about the world (which actors are
// running/online, which tabs exist where) and what it expects (submitted notes,
// published UI versions). Structural state depends only on action parameters, so
// a seed always yields the same action sequence; execution results only refine
// expectations (for example whether a browser save produced an operation).

/** What later actions add to the model: forks and their notes (forks-actions), the MCP client (hosted-actions).
 * @typedef {{ forks?: { slug: string, parent: string, mode: string, step: number }[], forkNotes?: Record<string, { token: string, text: string, operationId: string, status: string }[]>, mcp?: { slug: string, connected: boolean } }} Later */
/**
 * @param {{ pages?: string[], browsers?: number, maxTabsPerProfile?: number, network?: boolean, hostRestart?: boolean,
 *   accounts?: boolean, shaping?: boolean, skew?: boolean, media?: string[], open?: string[] }} [options]
 * @returns the model
 */
export function createModel({ pages, browsers = 3, maxTabsPerProfile = 3, network = false, hostRestart = true,
  accounts = false, shaping = false, skew = false, media = [], open = [] } = {}) {
  if (!Array.isArray(pages) || !pages.length) throw Error('The chaos model needs at least one page slug');
  const model = {
    // `media`: slugs of the fixture's call pages (not notes pages; only media actions use them).
    config: { pages: [...pages], browsers, maxTabsPerProfile, network, hostRestart, accounts, shaping, skew, media: [...media], open: [...open] },
    agent: 'running', // running | paused | stopped
    host: 'running',
    network: null, // null | 'udp-blocked' | 'impaired'
    shaping: null, // null | the active front-Worker shaping kind (net.shape)
    agentSkewMs: 0,
    // { id, account, open, online, enrolled: [slug], pending: [slug], revoked: [slug], tabs: [{ id, slug, draft }] }
    // `enrolled`: pages where this profile's device is a member; `pending`: signed in but
    // waiting for approval; `revoked`: removed from the page (its tab may still be open).
    profiles: [],
    removals: [], // { profile, slug, step }
    // Call participation (media actions). A profile's `call` is its one call tab:
    // { tab, slug, joined, camera, mic, screen, rtc: 'direct' | 'blocked' } or null; `callMember`
    // means its device was admitted on the call page, `callRevoked` that it was removed there.
    // `departures`: participants that stopped being in the call ({ profile, slug, step, how }).
    departures: [],
    counters: { profile: 0, tab: 0, note: 0 },
    published: Object.fromEntries(pages.map(slug => [slug, 1])), // planned version per page
    confirmedPublication: Object.fromEntries(pages.map(slug => [slug, 1])), // versions the publisher confirmed
    notes: Object.fromEntries(pages.map(slug => [slug, []])),
    // Open-write page state (open-actions.mjs): anonymous visitors, its notes and history closes.
    ...(open.length ? { open: { visitors: [], notes: Object.fromEntries(open.map(slug => [slug, []])), closes: [] } } : {}),
    step: 0,
  };
  return /** @type {typeof model & Later} */ (model);
}

export const cloneModel = model => structuredClone(model);

export const profileById = (model, id) => model.profiles.find(profile => profile.id === id);
export const openProfiles = model => model.profiles.filter(profile => profile.open);
export const accountOf = profile => profile?.account ?? 'owner';
export const isOwnerProfile = profile => accountOf(profile) === 'owner';
/** Tabs of open profiles on pages the profile was removed from: [{ profile, tab }]. */
export const revokedTabs = model => openProfiles(model).flatMap(profile => profile.tabs
  .filter(tab => tab.slug && (profile.revoked ?? []).includes(tab.slug)).map(tab => ({ profile, tab })));
/** Tabs of open profiles still waiting for approval on their page: [{ profile, tab }]. */
export const pendingTabs = model => openProfiles(model).flatMap(profile => profile.tabs
  .filter(tab => tab.slug && (profile.pending ?? []).includes(tab.slug)).map(tab => ({ profile, tab })));
export const tabById = (model, profileId, tabId) => profileById(model, profileId)?.tabs.find(tab => tab.id === tabId);

/** Tabs that show an application page of an open profile: [{ profile, tab }]. */
export function liveTabs(model) {
  return openProfiles(model).flatMap(profile => profile.tabs
    .filter(tab => tab.slug && profile.enrolled.includes(tab.slug)).map(tab => ({ profile, tab })));
}

export const allocate = (model, kind, prefix) => `${prefix}${model.counters[kind]}`;
/** Effects call this so replayed parameters keep counters ahead of every used id. */
export function bump(model, kind, id) {
  const n = Number(/(\d+)$/.exec(String(id))?.[1]);
  if (Number.isSafeInteger(n)) model.counters[kind] = Math.max(model.counters[kind], n + 1);
}

/**
 * Every note the model requires to converge on `slug` (saved = a signed attempt
 * was confirmed). A browser attempt lives in that profile's local journal for
 * the page's origin; it can only be delivered while the profile has a tab open
 * on that page. Unless it was already seen applied (`applied(note)`), such a
 * *parked* note is not required until a tab of its profile shows the page again.
 */
export function requiredNotes(model, slug, /** @type {(note: { token?: string, operationId?: string }) => boolean} */ applied = () => false) {
  return model.notes[slug].filter(note => note.status === 'saved'
    && (note.origin !== 'browser' || applied(note) || hasLiveTab(model, note.profile, slug)));
}
export const parkedNotes = (model, slug, /** @type {(note: { token?: string, operationId?: string }) => boolean} */ applied = () => false) => model.notes[slug].filter(note => note.status === 'saved'
  && note.origin === 'browser' && !applied(note) && !hasLiveTab(model, note.profile, slug));
export const hasLiveTab = (model, profileId, slug) => liveTabs(model).some(({ profile, tab }) => profile.id === profileId && tab.slug === slug);
export const allNotes = model => Object.entries(model.notes).flatMap(([slug, notes]) => notes.map(note => ({ ...note, slug })));

/** Profiles whose call tab is open (profile open): [{ profile, call }]. */
export const callTabs = model => openProfiles(model).filter(profile => profile.call).map(profile => ({ profile, call: profile.call }));
/** Joined participants of a call page that were not removed from it. */
export const joinedParticipants = (model, slug) => callTabs(model)
  .filter(({ profile, call }) => call.slug === slug && call.joined && !profile.callRevoked).map(({ profile }) => profile);
/** Display name a chaos participant joins with (tile labels identify participants by it). */
export const participantName = profileId => `chaos-${profileId}`;
