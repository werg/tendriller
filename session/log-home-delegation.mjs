// Home as the source of truth for who holds access to its linked pages (docs/design/HOME_KEYRING.md,
// "Access through Home").
//
// Home publishes a Chronolog delegation view (`chronolog-delegation-view/v1`, `delegation`) of the
// people its own log names: one entry `account:<accountId>` with the role its Home role maps to on
// pages (`PAGE_ROLE_OF`). Each linked page log imports Home's view under the alias `home` and
// delegates to it (`delegate`, up to `admin` by default), so a device of a listed account joins the
// page with the role Home gives it, verified by the page's own log against Home's sequencer
// signature, and loses it once a later cut leaves the account out. The page's own removals still win
// (`revoke_device`).
//
// An organization's Home and the team's pages also follow the team's roster: a log the host keeps
// per team (server/src/team-roster.ts), whose view (`roster`) the host publishes whenever the roster
// changes. They import it under `roster` and delegate to it the same way (`delegateToRoster`), so a
// member who leaves the team loses its roles with the next cut, which the host relays at once.
//
// A following page grants `@signed-in` nothing: a signed-in device holds a
// role only from Home's list, its account's own grant on the page (the owner, agents), an
// organization group rule or its own approval. So when Home drops an account its devices hold
// nothing on the page, checked by the page's log, with no host stopgap; an account Home does not
// list waits as a join request. Approvals of a listed account's devices inherit (`approveJoin(key,
// 'inherit')`), so their role keeps following Home's list.
//
// Who moves a page to the latest cut: the host, as the page's central-access keyring, right after a
// cut is published (server/src/home-delegation.ts), and any member device of the page as it opens
// (`followHomeDelegation`): on paranoid pages, or with central access off, that is the only way.
import { connectLogService, delegationViewRoot, parseDelegationViewEntries } from '@chronolog/peer-session/log-service';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import { PAGE, SIGNED_IN, accountRoleOf, grantsTo, registersOf, setGrant, signedInRoleOf } from './log-grants.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/** @typedef {import('@chronolog/peer-session/log-service').LogServiceApi} LogServiceApi */
/** @typedef {import('@chronolog/peer-session/log-service').DelegationGrant} DelegationGrant */
/** @typedef {Awaited<ReturnType<LogServiceApi['readExportedView']>>} ExportedViewPage */
/** @typedef {Pick<LogServiceApi, 'readExportedView'>} DelegationReader What reading a published cut needs of a log service. */
/** @typedef {'home' | 'roster'} FollowedAlias The imports a page follows: Home's list and its team's roster. */
/** @typedef {{ readonly cutTimeMs: number, readonly grants: DelegationGrant[] }} DelegationCut */
/** @typedef {{ readonly published: boolean, readonly cutTimeMs: number | null }} DelegationPublication */
/**
 * What setting a page to follow a source did: `pending` before the source published its view, `off`
 * when the page's owner turned following off.
 * @typedef {{ readonly following?: boolean, readonly cutTimeMs?: number, readonly pending?: true, readonly off?: true }} DelegationOutcome
 */
/**
 * @typedef {object} DelegateOptions
 * @property {LogServiceApi | null} [source] The route to the source's log.
 * @property {string} [maxRole] The highest role its list may give here.
 * @property {boolean} [force] Follow again though the page's owner turned following off.
 */

/** The alias a page log imports Home's delegation view under. */
export const HOME_DELEGATION_ALIAS = 'home';
/** The view Home publishes its people's page roles as. */
export const HOME_DELEGATION_VIEW = 'delegation';
/** The alias a team's Home and pages import the team's roster view under (server/src/team-roster.ts). */
export const ROSTER_DELEGATION_ALIAS = 'roster';
/** The view the host publishes a team's roster as. */
export const ROSTER_DELEGATION_VIEW = 'roster';
/** The highest role a log lets the team's roster give, unless capped lower. */
export const ROSTER_DELEGATION_MAX_ROLE = 'admin';
/** The highest role a page lets Home give, unless the owner caps it lower. */
export const HOME_DELEGATION_MAX_ROLE = 'admin';
/**
 * The two sources a page follows: Home's own list and its team's roster.
 * @type {Readonly<Record<FollowedAlias, { readonly view: string, readonly max: string }>>}
 */
const FOLLOWED = Object.freeze({
  [HOME_DELEGATION_ALIAS]: { view: HOME_DELEGATION_VIEW, max: HOME_DELEGATION_MAX_ROLE },
  [ROSTER_DELEGATION_ALIAS]: { view: ROSTER_DELEGATION_VIEW, max: ROSTER_DELEGATION_MAX_ROLE },
});
/**
 * The role a person holds on each linked page, from their role on Home. A delegation never gives
 * `owner`: the owner's account is an administrator on its pages through Home (its page devices that
 * created the page stay owners there).
 * @type {Readonly<Record<string, string>>}
 */
export const PAGE_ROLE_OF = Object.freeze({ owner: 'admin', admin: 'admin', writer: 'writer', reader: 'reader' });
/** @type {FollowedAlias[]} */
const FOLLOWED_ALIASES = [HOME_DELEGATION_ALIAS, ROSTER_DELEGATION_ALIAS];
/** Entries one delegation view holds at most (Chronolog's `MAX_DELEGATION_GRANTS`). */
export const MAX_HOME_GRANTS = 100_000;
/** @type {Record<string, number>} */
const ROLE_RANK = { admin: 3, 'courier': 2, writer: 1, reader: 0 };
const DELEGABLE = new Set(Object.keys(ROLE_RANK));
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });

/**
 * The grants of Home's view, from Home's roster (`homeRoster`): one per person's account that
 * Home's own log names (not one the team's roster alone gives a role on Home), with the role it
 * maps to on pages. Keyrings, agents and devices without an account are left out (a page device
 * has its own key on each page origin, so an account is what a page can recognize). Beyond
 * `MAX_HOME_GRANTS` the strongest roles are kept.
 * @param {{ readonly accounts?: readonly import('./log-home.mjs').HomeRosterAccount[] } | null | undefined} roster
 */
export function homeDelegationGrants(roster) {
  const grants = (roster?.accounts ?? []).flatMap(a => (a.accountId && a.source === 'home' && a.pageRole !== null && DELEGABLE.has(a.pageRole) ? [{ accountId: a.accountId, role: a.pageRole }] : []));
  grants.sort((a, b) => (ROLE_RANK[b.role] - ROLE_RANK[a.role]) || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  return grants.slice(0, MAX_HOME_GRANTS).sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
}

// --- Reading a published cut (Chronolog's `parseDelegationViewEntries` checks each entry is canonical) ---

/**
 * The grants of an exported cut (`readExportedView`), in key order: `{ accountId | deviceHex, role, expiresAtMs? }`.
 * @param {Partial<Pick<ExportedViewPage, 'entries'>> | null | undefined} cut
 */
export function cutGrants(cut) {
  try {
    // A removal (`value` null) is refused with everything else that is not a grant
    return parseDelegationViewEntries(/** @type {Parameters<typeof parseDelegationViewEntries>[0]} */ (cut?.entries ?? []));
  } catch (caught) {
    const error = /** @type {Caught} */ (caught);
    throw refused('HOME_DELEGATION_VIEW_INVALID', `A delegation view holds an entry that is not a delegation grant (${String(error?.message ?? error).slice(0, 120)}).`);
  }
}

const grantKey = (/** @type {DelegationGrant} */ g) => (g.accountId !== undefined ? `account:${g.accountId}` : g.deviceHex);
const hexOf = (/** @type {ArrayBuffer} */ bytes) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const sameGrant = (/** @type {DelegationGrant} */ a, /** @type {DelegationGrant} */ b) => a.role === b.role && (a.expiresAtMs ?? null) === (b.expiresAtMs ?? null);
const messageOf = (/** @type {unknown} */ error) => String(/** @type {Caught} */ (error)?.message ?? error);
const notFound = (/** @type {unknown} */ error) => /EXPORT_VIEW_NOT_FOUND/u.test(messageOf(error));

/**
 * Every page of a view's cut (the latest, or with `since` what changed since that cutTimeMs: `value` null is a removal).
 * @param {DelegationReader} host
 * @param {string} logId
 * @param {string} view
 * @param {{ since?: number }} [options]
 */
async function readPages(host, logId, view, { since } = {}) {
  const extra = since !== undefined ? { since } : {};
  let page = await host.readExportedView(logId, view, extra);
  const first = page, entries = [];
  for (;;) {
    entries.push(...page.entries);
    if (page.next === null) return { cut: first, entries };
    page = await host.readExportedView(logId, view, { ...extra, cutTimeMs: first.cutTimeMs, after: page.next });
  }
}

/**
 * The latest published cut (`{ cutTimeMs, grants }`) of a log's delegation view, read whole; null before its first.
 * @param {DelegationReader} host @param {string} logId @param {string} view
 * @returns {Promise<DelegationCut | null>}
 */
async function readCut(host, logId, view) {
  try {
    const { cut, entries } = await readPages(host, logId, view);
    return { cutTimeMs: cut.cutTimeMs, grants: cutGrants({ entries }) };
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

/**
 * The cutTimeMs of a log's latest cut of its delegation view (one entry read), or null before its first.
 * @param {DelegationReader} host @param {string} logId @param {string} view
 */
async function cutTime(host, logId, view) {
  try {
    return (await host.readExportedView(logId, view, { limit: 1 })).cutTimeMs;
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

/**
 * Home's latest published cut of its view (`{ cutTimeMs, grants }`), or null before its first.
 * @param {DelegationReader} host @param {string} homeLogId
 */
export function readHomeDelegation(host, homeLogId) {
  return readCut(host, homeLogId, HOME_DELEGATION_VIEW);
}

/**
 * The cutTimeMs of Home's latest cut, or null before its first.
 * @param {DelegationReader} host @param {string} homeLogId
 */
export function homeDelegationCutTime(host, homeLogId) {
  return cutTime(host, homeLogId, HOME_DELEGATION_VIEW);
}

// --- Home's side ---

/** @typedef {{ readonly changed: boolean, readonly signers: readonly string[] }} HomeSigners */
/**
 * Whether this device may sign Home's list: an owner's. Pages take the list from nobody else, so what
 * an administrator changes on Home reaches the pages once an owner's device has Home open.
 * @param {LogApplicationSession} app
 */
export const signsHomeList = app => app.can('bind') && app.members().some(m => m.principalHex === app.publicKeyHex && m.role === 'owner');
/**
 * Bring the keys Home's list may be signed with up to date with Home's log. Publishing does so by
 * itself; this is for when nothing is published: a new owner's device joined, or one is about to leave
 * (`without`). Nothing happens when they are right.
 * @param {LogApplicationSession} app @param {{ readonly without?: string, readonly signer?: LogPrincipalIdentity }} [change] `signer`: a recovery code that may sign, where no signing device is left.
 * @returns {Promise<HomeSigners | null>}
 */
export async function updateHomeSigners(app, change = {}) {
  // Chronolog's name for it (0.3.7): the one place it stands
  const call = /** @type {{ updateViewSigners?: (view: string, change: object) => Promise<HomeSigners> }} */ (/** @type {unknown} */ (app)).updateViewSigners;
  return call && app.session.host && signsHomeList(app) ? call.call(app, HOME_DELEGATION_VIEW, change) : null;
}

/** @typedef {{ readonly cutTimeMs: number, readonly grants: Map<string, DelegationGrant> }} KnownCut */
/**
 * Home's view as this device last published or read it, per session: `{ cutTimeMs, grants: Map<key, grant> }`.
 * @type {WeakMap<LogApplicationSession, KnownCut>}
 */
const known = new WeakMap();

/**
 * Home's latest cut as `{ cutTimeMs, grants }` (a map by grant key): what this device knew, brought up
 * to date with what changed since (another Home device may have published), else read whole.
 * @param {LogApplicationSession} app @param {DelegationReader} host
 * @returns {Promise<KnownCut | null>}
 */
async function latestCut(app, host) {
  const held = known.get(app);
  if (held) {
    try {
      const { cut, entries } = await readPages(host, app.logId, HOME_DELEGATION_VIEW, { since: held.cutTimeMs });
      const grants = new Map(held.grants);
      for (const e of entries) {
        if (e.value === null) grants.delete(new TextDecoder().decode(e.key));
        else for (const g of cutGrants({ entries: [e] })) grants.set(grantKey(g), g);
      }
      return { cutTimeMs: cut.cutTimeMs, grants };
    } catch (error) {
      // The held cut is no longer served: read the latest whole
      if (!/EXPORT_VIEW_TIME_NOT_FOUND/u.test(messageOf(error))) throw error;
    }
  }
  const cut = await readCut(host, app.logId, HOME_DELEGATION_VIEW);
  return cut && { cutTimeMs: cut.cutTimeMs, grants: new Map(cut.grants.map(g => [grantKey(g), g])) };
}

/**
 * Publish Home's view when it differs from the last cut (an owner's device does, `signsHomeList`): only what changed (`{ set, removed }`), so Home and every page that
 * follows it do work in proportion to the change, not to Home's list. Returns `{ published, cutTimeMs }`;
 * `cutTimeMs` is null before the first cut.
 * @param {LogApplicationSession} app @param {readonly DelegationGrant[]} grants
 * @returns {Promise<DelegationPublication>}
 */
export async function publishHomeDelegation(app, grants) {
  const host = app.session.host;
  if (!host || !signsHomeList(app)) return { published: false, cutTimeMs: null };
  const current = await latestCut(app, host);
  const wanted = new Map(grants.map(g => [grantKey(g), g]));
  const set = grants.filter(g => { const had = current?.grants.get(grantKey(g)); return !had || !sameGrant(had, g); });
  const removed = current ? [...current.grants.keys()].filter(key => !wanted.has(key)) : [];
  if (current && set.length === 0 && removed.length === 0) {
    known.set(app, current);
    return { published: false, cutTimeMs: current.cutTimeMs };
  }
  let view = await app.publishDelegationView(current ? { set, removed } : grants, { viewName: HOME_DELEGATION_VIEW });
  // Another Home device published in between: its cut plus these changes may differ, so the whole list goes out
  if (current && view.viewRoot !== delegationViewRoot(HOME_DELEGATION_VIEW, grants)) view = await app.publishDelegationView(grants, { viewName: HOME_DELEGATION_VIEW });
  known.set(app, { cutTimeMs: view.cutTimeMs, grants: wanted });
  return { published: true, cutTimeMs: view.cutTimeMs };
}

/** @typedef {{ readonly get: () => Promise<string | null>, readonly set: (value: string) => Promise<unknown> }} DeviceNote A short text this device keeps. */
/** @typedef {{ readonly code: string | null, readonly message: string }} HomeListFailure */
/** How long after Home is ready its list is looked at: what a person waits for goes first. */
const HOME_LIST_IDLE_MS = 2_000;

/**
 * Keep Home's view in step with its roster while Home runs, from a device that may sign it: after each
 * change of Home's log, the grants `grantsOf()` computes are published if they changed (a short delay
 * folds a burst of changes into one cut), and its signers follow the owners' devices. The first look
 * waits until Home is `ready` and idle, and asks the host nothing when `kept` says this device last
 * left the list as it is now. Returns `{ flush, failure, onFailure, stop }`; `flush()` publishes now,
 * `failure()` is why the last try did not work (null once one did; `onFailure` hears of each change):
 * pages then keep the list they have.
 * @param {LogApplicationSession} app
 * @param {() => DelegationGrant[]} grantsOf
 * @param {{ delayMs?: number, idleMs?: number, ready?: Promise<unknown>, kept?: DeviceNote | null }} [options]
 */
export function watchHomeDelegation(app, grantsOf, { delayMs = 500, idleMs = HOME_LIST_IDLE_MS, ready = Promise.resolve(), kept = null } = {}) {
  let /** @type {ReturnType<typeof setTimeout> | undefined} */ timer, /** @type {string | null} */ last = null, /** @type {string | null} */ signers = null, /** @type {HomeListFailure | null} */ failed = null, stopped = false, looked = false;
  let /** @type {Promise<DelegationPublication | null>} */ running = Promise.resolve(null);
  /** @type {Set<(failure: HomeListFailure | null) => void>} */
  const listeners = new Set();
  const tell = (/** @type {HomeListFailure | null} */ next) => {
    if (next?.code === failed?.code && next?.message === failed?.message) return;
    failed = next;
    for (const listener of listeners) listener(next);
  };
  const flush = () => {
    running = running.then(async () => {
      if (stopped || !signsHomeList(app)) return null;
      const grants = grantsOf(), list = JSON.stringify(grants);
      const owners = JSON.stringify(app.members().flatMap(m => (m.role === 'owner' && app.can('bind', m.principalHex) ? [m.principalHex] : [])).sort());
      const digest = kept ? hexOf(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${owners} ${list}`))) : null;
      if (last === null && kept && await kept.get().catch(() => null) === digest) { last = list; signers = owners; }
      if (list === last && owners === signers) { tell(null); return null; }
      if (owners !== signers) { await updateHomeSigners(app); signers = owners; }
      const outcome = list === last ? null : await publishHomeDelegation(app, grants);
      last = list; tell(null);
      if (kept && digest) await kept.set(digest).catch(() => {});
      return outcome;
    }).catch(error => { tell({ code: /** @type {Caught} */ (error)?.code ?? null, message: messageOf(error) }); return null; });
    return running;
  };
  const schedule = (/** @type {number} */ ms) => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; void flush(); }, ms);
    /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (timer)).unref?.();
  };
  const changed = () => { if (looked) schedule(delayMs); };
  const stopChange = app.onChange(changed), stopStatus = app.onStatus(changed);
  void ready.catch(() => {}).then(() => { looked = true; schedule(idleMs); });
  const stop = () => { stopped = true; clearTimeout(timer); stopChange(); stopStatus(); };
  app.signal?.addEventListener('abort', stop, { once: true });
  return { flush, failure: () => failed, onFailure(/** @type {(failure: HomeListFailure | null) => void} */ listener) { listeners.add(listener); return () => { listeners.delete(listener); }; }, stop };
}

// --- The page's side ---

/**
 * A page's route to a log it follows through its host: `_tendril/log/home/*` (its Home) or `_tendril/log/roster/*` (its team's roster).
 * @param {string | URL} base @param {FollowedAlias} route @param {typeof fetch} fetcher
 */
function delegationSource(base, route, fetcher) {
  return connectLogService(new URL(`_tendril/log/${route}`, base).href, { fetch: (input, init = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init }), signals: false });
}
/**
 * A page's route to its owner's Home log (`_tendril/log/home/*` on the page origin): `genesisOf`, `readExportedView`.
 * @param {string | URL} base
 */
export function homeDelegationSource(base, fetcher = globalThis.fetch) {
  return delegationSource(base, 'home', fetcher);
}
/**
 * A page's (or a team Home's) route to its team's roster log (`_tendril/log/roster/*`): the same three methods.
 * @param {string | URL} base
 */
export function rosterDelegationSource(base, fetcher = globalThis.fetch) {
  return delegationSource(base, 'roster', fetcher);
}

/** The page's delegation under `alias`, as `app.delegations()` lists it, or null. */
const delegationOf = (/** @type {LogApplicationSession} */ app, /** @type {FollowedAlias} */ alias, /** @type {string | null} */ sourceLogId = null) => {
  const d = app.delegations?.().find(x => x.alias === alias) ?? null;
  return d && (sourceLogId === null || d.sourceLogId === sourceLogId) ? d : null;
};
/**
 * The page's delegation to Home, or null.
 * @param {LogApplicationSession} app @param {string | null} [homeLogId]
 */
export function homeDelegationOf(app, homeLogId = null) {
  return delegationOf(app, HOME_DELEGATION_ALIAS, homeLogId);
}
/**
 * The log's delegation to its team's roster, or null.
 * @param {LogApplicationSession} app @param {string | null} [rosterLogId]
 */
export function rosterDelegationOf(app, rosterLogId = null) {
  return delegationOf(app, ROSTER_DELEGATION_ALIAS, rosterLogId);
}

/** The import the page declared under `alias` (followed or not), or null. */
const declaredImport = (/** @type {LogApplicationSession} */ app, /** @type {FollowedAlias} */ alias) => app.session.authority?.latest().registers.imports.get(alias) ?? null;

/**
 * Whether the page follows Home (and its team's roster), and as of which cut: what Home's access sheet shows.
 * @param {LogApplicationSession} app
 */
export function homeFollowing(app) {
  const d = homeDelegationOf(app);
  const r = rosterDelegationOf(app);
  const roster = r ? { rosterLogId: r.sourceLogId, maxRole: r.max, cutTimeMs: r.cutTimeMs, grants: r.grants.length } : null;
  return d
    ? { following: true, homeLogId: d.sourceLogId, maxRole: d.max, cutTimeMs: d.cutTimeMs, grants: d.grants.length, roster }
    : { following: false, homeLogId: declaredImport(app, HOME_DELEGATION_ALIAS)?.sourceLogId ?? null, roster };
}

/**
 * Let a source's list give roles on this log (an administrator's device, or Home's keyring): import
 * its view under `alias` (declared once; a replaced source is imported afresh) and delegate to it up
 * to `maxRole`. A log whose owner turned following off (the import declared, no delegation) stays
 * off unless `force`. Returns `{ following, cutTimeMs }`, `{ pending: true }` before the source
 * published its view, or null when this device cannot act.
 * @param {LogApplicationSession} app
 * @param {FollowedAlias} alias
 * @param {DelegateOptions & { sourceLogId?: string | null }} options
 * @returns {Promise<DelegationOutcome | null>}
 */
async function delegateTo(app, alias, { sourceLogId, source, maxRole = FOLLOWED[alias].max, force = false }) {
  if (typeof sourceLogId !== 'string' || !/^[0-9a-f]{64}$/u.test(sourceLogId) || !source || sourceLogId === app.logId) return null;
  if (!app.isMember?.() || !app.can('admin')) return null;
  const declared = declaredImport(app, alias);
  const current = delegationOf(app, alias);
  if (current?.sourceLogId === sourceLogId && (current.max === maxRole || !force)) {
    // A log that followed before it lost its `@signed-in` grant loses it now (no pins: an account
    // it would keep is one the source dropped)
    await dropSignedInGrant(app, { keep: false });
    return { following: true, cutTimeMs: current.cutTimeMs };
  }
  if (declared?.sourceLogId === sourceLogId && !current && !force) return { following: false, off: true };
  const cutTimeMs = await cutTime(source, sourceLogId, FOLLOWED[alias].view);
  if (cutTimeMs === null) return { pending: true };
  // Another source's delegation ends first: an import is never re-pointed while it gives roles
  if (current && current.sourceLogId !== sourceLogId) await app.setDelegation(alias, null);
  const sameSource = declared?.sourceLogId === sourceLogId;
  const imported = sameSource && declared.cutTimeMs >= cutTimeMs
    ? { cutTimeMs: declared.cutTimeMs }
    : await app.importView({ alias, sourceHost: source, ...(sameSource ? {} : { sourceLogId, viewName: FOLLOWED[alias].view }) });
  // No staleness bound: a source publishes only when its list changes, so an old cut is a current one.
  // A role above `maxRole` gives `maxRole` (Chronolog drops an entry `max` does not dominate)
  await app.setDelegation(alias, maxRole, { map: cappedRoles(maxRole) });
  // The source's list decides from now on: a sign-in nothing names waits for approval. Devices
  // already here through the default keep it as the log's own grant (`keep`), so turning following
  // on takes nobody's access away; the list decides for the accounts it names.
  await dropSignedInGrant(app, { keep: !current || current.sourceLogId !== sourceLogId });
  return { following: true, cutTimeMs: imported.cutTimeMs };
}

// Source roles from strongest to weakest, as a delegation maps them
const CAPPED_ORDER = ['owner', 'admin', 'writer', 'reader'];
/**
 * Each source role mapped to itself, or to `max` when stronger.
 * @param {string} max
 */
function cappedRoles(max) {
  const cap = CAPPED_ORDER.indexOf(max);
  return Object.fromEntries(CAPPED_ORDER.map((role, i) => [role, cap >= 0 && i < cap ? max : role]));
}

/**
 * Follow Home's list (`home`): `delegateTo` Home's log (`homeLogId`), read through `source` (`homeDelegationSource`).
 * @param {LogApplicationSession} app
 * @param {DelegateOptions & { homeLogId?: string | null }} options
 */
export function delegateToHome(app, { homeLogId, ...options }) {
  return delegateTo(app, HOME_DELEGATION_ALIAS, { sourceLogId: homeLogId, ...options });
}

/**
 * Follow the team's roster (`roster`): `delegateTo` the roster log (`rosterLogId`), read through `source` (`rosterDelegationSource`).
 * @param {LogApplicationSession} app
 * @param {DelegateOptions & { rosterLogId?: string | null }} options
 */
export function delegateToRoster(app, { rosterLogId, ...options }) {
  return delegateTo(app, ROSTER_DELEGATION_ALIAS, { sourceLogId: rosterLogId, ...options });
}

/**
 * A person's account (not a keyring, an agent or a hosted MCP connection).
 * @param {string | null | undefined} accountId
 */
export const PERSON_ACCOUNT = accountId => typeof accountId === 'string' && accountId !== '' && !/^(keyring|agent|mcp):/u.test(accountId);

/**
 * The page's devices that hold their role only through the page's `@signed-in` grant: a signed-in
 * device of an account the page names no other way (no account grant, not listed by a delegation,
 * no organization group, no grant of its own). Keyrings, agents and hosted accounts have grants of
 * their own.
 * @param {LogApplicationSession} app
 */
function signedInMembers(app) {
  const regs = registersOf(app);
  const role = signedInRoleOf(regs);
  if (!regs || role === null) return [];
  const listed = new Set(app.delegations?.().flatMap(d => d.grants.map(g => g.accountId).filter(Boolean)) ?? []);
  return app.members().filter(m => regs.settledJoins.has(m.principalHex) && grantsTo(regs, deviceSubjectOf(m.principalHex)).length === 0
    && m.principalHex !== app.genesis.creatorPublicKeyHex && PERSON_ACCOUNT(m.accountId)
    && accountRoleOf(regs, m.accountId) === null && !listed.has(m.accountId) && !(regs.joinGroups?.get(m.principalHex)?.length))
    .map(m => ({ principalHex: m.principalHex, accountId: m.accountId, role }));
}

/**
 * Take the page's `@signed-in` grant away, first granting `keep`'s devices that held their role through it that role.
 * @param {LogApplicationSession} app @param {{ readonly keep: boolean }} options
 */
async function dropSignedInGrant(app, { keep }) {
  if (signedInRoleOf(registersOf(app)) === null || !app.can('admin')) return;
  if (keep) for (const m of signedInMembers(app)) await app.grant({ subject: m.principalHex, role: m.role, target: PAGE });
  await setGrant(app, SIGNED_IN, null);
}

/**
 * Stop letting Home's list (and the team's roster, which a page follows through its team's Home)
 * give roles here (the imports stay declared, so the page stays off). The page's `@signed-in` grant
 * comes back (the genesis's: Tendriller pages set no other), so signed-in devices of accounts the
 * page names no other way hold a role again; devices of accounts the lists took out while the page
 * followed them are removed first, so what they took away stays away (their accounts may ask to
 * join again). Then signed-in devices the lists gave a role keep one through that grant.
 * @param {LogApplicationSession} app
 */
export async function stopFollowingHome(app) {
  const followed = FOLLOWED_ALIASES.filter(alias => delegationOf(app, alias));
  if (!followed.length) return { following: false };
  const genesisRole = app.genesis.grants.find(g => g.subject === SIGNED_IN && g.target === PAGE)?.role ?? null;
  if (signedInRoleOf(registersOf(app)) === null && genesisRole !== null) {
    const regs = registersOf(app);
    const members = new Set(app.members().map(m => m.principalHex));
    for (const [principalHex, accountId] of regs?.settledJoins ?? []) {
      if (members.has(principalHex) || regs?.revoked.has(principalHex) || !PERSON_ACCOUNT(accountId) || principalHex === app.genesis.creatorPublicKeyHex) continue;
      await app.removeMember(principalHex);
    }
    await setGrant(app, SIGNED_IN, genesisRole);
  }
  for (const alias of followed) await app.setDelegation(alias, null);
  return { following: false };
}

/**
 * Whether the page follows Home or its team's roster and a current cut lists `accountId`.
 * @param {LogApplicationSession} app @param {string | null | undefined} accountId
 */
export function homeListsAccount(app, accountId) {
  return typeof accountId === 'string' && FOLLOWED_ALIASES.some(alias => delegationOf(app, alias)?.grants.some(g => g.accountId === accountId));
}

/**
 * The role to approve a waiting device with when none is chosen: on a page that follows Home (or
 * its team's roster), a device of an account a list names inherits (`'inherit'`: its role keeps
 * following the list); otherwise the role its request names (its invite's or its account's), else
 * `fallback` (a device nothing names would otherwise hold no role at all).
 * @param {LogApplicationSession} app
 * @param {{ readonly accountId?: string | null, readonly role?: string | null } | null | undefined} request
 * @param {string} [fallback]
 */
export function approvalRole(app, request, fallback = 'writer') {
  // A device of an account Home lists, or the page grants a role: it holds what its account holds
  if (request?.accountId && (homeListsAccount(app, request.accountId) || accountRoleOf(registersOf(app), request.accountId) !== null)) return 'inherit';
  return request?.role ?? fallback;
}

/**
 * Move this log's delegation `alias` to its source's latest cut, as any member device (it only
 * relays what the source's sequencer signed). One entry is read to learn the latest cutTimeMs, and
 * nothing is written while the log is already at that cut; a move reads and writes only what
 * changed since the cut the log holds. Returns `{ cutTimeMs, moved }`, or null when the log does not
 * follow that source.
 * @param {LogApplicationSession} app @param {FollowedAlias} alias @param {LogServiceApi} source
 */
async function followDelegation(app, alias, source) {
  const d = delegationOf(app, alias);
  if (!d || !app.isMember?.()) return null;
  const cutTimeMs = await cutTime(source, d.sourceLogId, FOLLOWED[alias].view);
  if (cutTimeMs === null || cutTimeMs <= d.cutTimeMs) return { cutTimeMs: d.cutTimeMs, moved: false };
  const moved = await app.importView({ alias, sourceHost: source });
  return { cutTimeMs: moved.cutTimeMs, moved: true };
}

/**
 * Move this page's Home delegation to Home's latest cut (`source`: `homeDelegationSource`).
 * @param {LogApplicationSession} app @param {LogServiceApi} source
 */
export function followHomeDelegation(app, source) {
  return followDelegation(app, HOME_DELEGATION_ALIAS, source);
}

/**
 * Move this log's roster delegation to the roster's latest cut (`source`: `rosterDelegationSource`).
 * @param {LogApplicationSession} app @param {LogServiceApi} source
 */
export function followRosterDelegation(app, source) {
  return followDelegation(app, ROSTER_DELEGATION_ALIAS, source);
}
