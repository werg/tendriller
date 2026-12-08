// Home as the source of truth for who holds access to its linked pages (docs/design/HOME_KEYRING.md,
// "Access through Home").
//
// Home publishes a Chronolog delegation view (`chronolog-delegation-view/v1`, `delegation`) of its
// people's accounts: one entry `account:<accountId>` with the role its Home role maps to on pages
// (`PAGE_ROLE_OF`). Each linked page log imports Home's view under the alias `home` and delegates to
// it (`delegate`, up to `admin` by default), so a device of a listed account joins the page with the
// role Home gives it, verified by the page's own log against Home's sequencer signature, and loses it
// once a later cut leaves the account out. The page's own removals still win (`revoke_device`).
//
// A following page has no default join role (`default_join_role` null): a signed-in device holds a
// role only from Home's list, its account's own role on the page (the owner, agents), an
// organization group rule or its own approval. So when Home drops an account its devices hold
// nothing on the page, checked by the page's log, with no host stopgap; an account Home does not
// list waits as a join request. Approvals of a listed account's devices inherit (`approveJoin(key,
// 'inherit')`), so their role keeps following Home's list.
//
// Who moves a page to Home's latest cut: the host, as the page's central-access keyring, right after
// Home publishes (server/src/home-delegation.ts), and any member device of the page as it opens
// (`followHomeDelegation`): on paranoid pages, or with central access off, that is the only way.
import { connectLogService, parseDelegationViewEntries } from '@chronolog/peer-session/log-service';

/** The alias a page log imports Home's delegation view under. */
export const HOME_DELEGATION_ALIAS = 'home';
/** The view Home publishes its people's page roles as. */
export const HOME_DELEGATION_VIEW = 'delegation';
/** The highest role a page lets Home give, unless the owner caps it lower. */
export const HOME_DELEGATION_MAX_ROLE = 'admin';
/**
 * The role a person holds on each linked page, from their role on Home. A delegation never gives
 * `owner`: the owner's account is an administrator on its pages through Home (its page devices that
 * created the page stay owners there).
 */
export const PAGE_ROLE_OF = Object.freeze({ owner: 'admin', admin: 'admin', writer: 'writer', reader: 'reader' });
/** Entries one delegation view holds at most (Chronolog's `MAX_DELEGATION_GRANTS`). */
export const MAX_HOME_GRANTS = 256;
const ROLE_RANK = { admin: 3, 'key-courier': 2, writer: 1, reader: 0 };
const DELEGABLE = new Set(Object.keys(ROLE_RANK));
const refused = (code, message) => Object.assign(new Error(message), { code });

/**
 * The grants of Home's view, from Home's roster (`homeRoster`): one per person's account, with the
 * role it maps to on pages. Keyrings, agents and devices without an account are left out (a page
 * device has its own key on each page origin, so an account is what a page can recognize). Beyond
 * `MAX_HOME_GRANTS` the strongest roles are kept.
 */
export function homeDelegationGrants(roster) {
  const grants = (roster?.accounts ?? []).flatMap(a => (a.accountId && DELEGABLE.has(a.pageRole) ? [{ accountId: a.accountId, role: a.pageRole }] : []));
  grants.sort((a, b) => (ROLE_RANK[b.role] - ROLE_RANK[a.role]) || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  return grants.slice(0, MAX_HOME_GRANTS).sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
}

// --- Reading a published cut (Chronolog's `parseDelegationViewEntries` checks each entry is canonical) ---

/** The grants of an exported cut (`readExportedView`), in key order: `{ accountId | deviceHex, role, expiresAtMs? }`. */
export function cutGrants(cut) {
  try {
    return parseDelegationViewEntries(cut?.entries ?? []);
  } catch (error) {
    throw refused('HOME_DELEGATION_VIEW_INVALID', `Home's view holds an entry that is not a delegation grant (${String(error?.message ?? error).slice(0, 120)}).`);
  }
}

const grantKey = g => (g.accountId !== undefined ? `account:${g.accountId}` : g.deviceHex);
const sameGrants = (a, b) => JSON.stringify(a.map(g => [grantKey(g), g.role, g.expiresAtMs ?? null]).sort())
  === JSON.stringify(b.map(g => [grantKey(g), g.role, g.expiresAtMs ?? null]).sort());

/** Home's latest published cut of its view (`{ height, grants, statement }`), or null before its first. */
export async function readHomeDelegation(host, homeLogId) {
  try {
    const cut = await host.readExportedView(homeLogId, HOME_DELEGATION_VIEW);
    return { height: cut.height, cutTimeMs: cut.statement?.time ?? null, grants: cutGrants(cut), raw: cut };
  } catch (error) {
    if (/EXPORT_VIEW_NOT_FOUND/u.test(String(error?.message ?? error))) return null;
    throw error;
  }
}

// --- Home's side ---

/**
 * Publish Home's view when it differs from the last cut (needs `bind` on Home: an owner's or
 * administrator's device). Returns `{ published, height }`; `height` is null before the first cut.
 */
export async function publishHomeDelegation(app, grants) {
  if (!app.can('bind')) return { published: false, height: null };
  const host = app.session.host;
  const current = await readHomeDelegation(host, app.logId);
  if (current && sameGrants(current.grants, grants)) return { published: false, height: current.height };
  const view = await app.publishDelegationView(grants, { viewName: HOME_DELEGATION_VIEW });
  return { published: true, height: view.height };
}

/**
 * Keep Home's view in step with its roster while Home runs: after each change of Home's log, the
 * grants `grantsOf()` computes are published if they changed (a short delay folds a burst of
 * changes into one cut). Returns `{ flush, stop }`; `flush()` publishes now.
 */
export function watchHomeDelegation(app, grantsOf, { delayMs = 500, onError = () => {} } = {}) {
  let timer = null, last = null, running = Promise.resolve(), stopped = false;
  const flush = () => {
    running = running.then(async () => {
      if (stopped || !app.can('bind')) return null;
      const grants = grantsOf();
      // null: the list is not known yet (an organization Home before the host's roster answered)
      if (grants === null) return null;
      const key = JSON.stringify(grants);
      if (key === last) return null;
      const outcome = await publishHomeDelegation(app, grants);
      last = key;
      return outcome;
    }).catch(error => { onError(error); return null; });
    return running;
  };
  const schedule = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; void flush(); }, delayMs);
    timer.unref?.();
  };
  const stopChange = app.onChange(schedule);
  const stopStatus = app.onStatus(schedule);
  schedule();
  const stop = () => { stopped = true; clearTimeout(timer); stopChange(); stopStatus(); };
  app.signal?.addEventListener('abort', stop, { once: true });
  return { flush, stop };
}

// --- The page's side ---

/** A page's route to its owner's Home log (`_tendril/log/home/*` on the page origin): `genesisOf`, `readExportedView`, `takeoversOf`. */
export function homeDelegationSource(base, fetcher = globalThis.fetch) {
  return connectLogService(new URL('_tendril/log/home', base).href, { fetch: (input, init = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init }), webSocket: false });
}

/** The page's delegation to Home, as `app.delegations()` lists it, or null. */
export function homeDelegationOf(app, homeLogId = null) {
  const d = app.delegations?.().find(x => x.alias === HOME_DELEGATION_ALIAS) ?? null;
  return d && (homeLogId === null || d.sourceLogId === homeLogId) ? d : null;
}

/** The import the page declared under Home's alias (followed or not), or null. */
const declaredImport = app => app.session.authority?.latest().registers.imports.get(HOME_DELEGATION_ALIAS) ?? null;

/** Whether the page follows Home, and as of which cut: what Home's access sheet shows. */
export function homeFollowing(app) {
  const d = homeDelegationOf(app);
  const declared = declaredImport(app);
  return d
    ? { following: true, homeLogId: d.sourceLogId, maxRole: d.maxRole, height: d.height, cutTimeMs: d.cutTimeMs || null, grants: d.grants.length }
    : { following: false, homeLogId: declared?.sourceLogId ?? null };
}

/**
 * Let Home's list give roles on this page (an administrator's device, or Home's keyring): import
 * Home's view under `home` (declared once; a replaced Home is imported afresh) and delegate to it
 * up to `maxRole`. A page whose owner turned following off (the import declared, no delegation)
 * stays off unless `force`. `source` reaches Home's log service (`homeDelegationSource`). Returns
 * `{ following, height }`, `{ pending: true }` before Home published its view, or null when this
 * device cannot act.
 */
export async function delegateToHome(app, { homeLogId, source, maxRole = HOME_DELEGATION_MAX_ROLE, force = false }) {
  if (typeof homeLogId !== 'string' || !/^[0-9a-f]{64}$/u.test(homeLogId) || !source || homeLogId === app.logId) return null;
  if (!app.isMember?.() || !app.can('admin')) return null;
  const declared = declaredImport(app);
  const current = homeDelegationOf(app);
  if (current?.sourceLogId === homeLogId && (current.maxRole === maxRole || !force)) {
    // A page that followed Home before it lost its default join role loses it now (no pins: an
    // account it would keep is one Home dropped)
    await dropDefaultJoinRole(app, { keep: false });
    return { following: true, height: current.height };
  }
  if (declared?.sourceLogId === homeLogId && !current && !force) return { following: false, off: true };
  const cut = await readHomeDelegation(source, homeLogId);
  if (cut === null) return { pending: true };
  // Another Home's delegation ends first: an import is never re-pointed while it gives roles
  if (current && current.sourceLogId !== homeLogId) await app.setDelegation(HOME_DELEGATION_ALIAS, null);
  const sameSource = declared?.sourceLogId === homeLogId;
  const imported = sameSource && declared.height >= cut.height
    ? { height: declared.height }
    : await app.importView({ alias: HOME_DELEGATION_ALIAS, sourceHost: replay(source, cut.raw), ...(sameSource ? {} : { sourceLogId: homeLogId, viewName: HOME_DELEGATION_VIEW }) });
  // No staleness bound: Home publishes only when its list changes, so an old cut is a current one
  await app.setDelegation(HOME_DELEGATION_ALIAS, maxRole);
  // Home's list decides from now on: a sign-in nothing names waits for approval. Devices already
  // here through the default keep it as the page's own grant (`keep`), so turning following on
  // takes nobody's access away; Home's list decides for the accounts it names.
  await dropDefaultJoinRole(app, { keep: !current || current.sourceLogId !== homeLogId });
  return { following: true, height: imported.height };
}

/** A person's account (not a keyring, an agent or a hosted MCP connection). */
export const PERSON_ACCOUNT = accountId => typeof accountId === 'string' && accountId !== '' && !/^(keyring|agent|mcp):/u.test(accountId);

/**
 * The page's devices that hold their role only through the default join role: a signed-in device
 * of an account the page names no other way (no account role, not listed by a delegation, no
 * organization group, not admitted with a role of its own). Keyrings, agents and hosted accounts
 * have roles of their own.
 */
function defaultRoleMembers(app) {
  const regs = app.session.authority?.latest().registers;
  const role = app.defaultJoinRole;
  if (!regs || role === null) return [];
  const listed = new Set(app.delegations?.().flatMap(d => d.grants.map(g => g.accountId).filter(Boolean)) ?? []);
  return app.members().filter(m => regs.settledJoins.has(m.principalHex) && !regs.roles.has(m.principalHex)
    && m.principalHex !== app.genesis.creatorPublicKeyHex && PERSON_ACCOUNT(m.accountId)
    && !regs.accountRoles.has(m.accountId) && !listed.has(m.accountId) && !(regs.joinGroups?.get(m.principalHex)?.length))
    .map(m => ({ principalHex: m.principalHex, accountId: m.accountId, role }));
}

/** Set the page's default join role to none, first admitting `keep`'s default-role devices with that role. */
async function dropDefaultJoinRole(app, { keep }) {
  if (app.defaultJoinRole === null || !app.can('admin')) return;
  if (keep) for (const m of defaultRoleMembers(app)) await app.admitMember(m);
  await app.setDefaultJoinRole(null);
}

/**
 * Stop letting Home's list give roles here (the import stays declared, so the page stays off).
 * The page's default join role comes back (the genesis's: Tendriller pages set no other), so
 * signed-in devices of accounts the page names no other way hold a role again; devices of accounts
 * Home's list took out while the page followed it are removed first, so what Home took away stays
 * away (their accounts may ask to join again). Then signed-in devices Home's list gave a role keep
 * one through the default.
 */
export async function stopFollowingHome(app) {
  if (!homeDelegationOf(app)) return { following: false };
  if (app.defaultJoinRole === null && app.genesis.defaultSelfAdmitRole) {
    const regs = app.session.authority?.latest().registers;
    const members = new Set(app.members().map(m => m.principalHex));
    for (const [principalHex, accountId] of regs?.settledJoins ?? []) {
      if (members.has(principalHex) || regs.revoked.has(principalHex) || !PERSON_ACCOUNT(accountId) || principalHex === app.genesis.creatorPublicKeyHex) continue;
      await app.removeMember(principalHex);
    }
    await app.setDefaultJoinRole(app.genesis.defaultSelfAdmitRole);
  }
  await app.setDelegation(HOME_DELEGATION_ALIAS, null);
  return { following: false };
}

/** Whether the page follows Home and Home's current cut lists `accountId`. */
export function homeListsAccount(app, accountId) {
  const d = homeDelegationOf(app);
  return Boolean(d && typeof accountId === 'string' && d.grants.some(g => g.accountId === accountId));
}

/**
 * The role to approve a waiting device with when none is chosen: on a page that follows Home, a
 * device of an account Home lists inherits (`'inherit'`: its role keeps following Home's list);
 * otherwise the role its request names (its invite's or its account's), else `fallback` (a device
 * nothing names would otherwise hold no role at all).
 */
export function approvalRole(app, request, fallback = 'writer') {
  if (request?.accountId && homeListsAccount(app, request.accountId)) return 'inherit';
  return request?.role ?? fallback;
}

/**
 * Move this page's Home delegation to Home's latest cut, as any member device (it only relays what
 * Home's sequencer signed). Nothing is written while the page is already at that cut. Returns
 * `{ height, moved }`, or null when the page does not follow Home.
 */
export async function followHomeDelegation(app, source) {
  const d = homeDelegationOf(app);
  if (!d || !app.isMember?.()) return null;
  const raw = await source.readExportedView(d.sourceLogId, HOME_DELEGATION_VIEW);
  if (raw.height <= d.height) return { height: d.height, moved: false };
  const moved = await app.importView({ alias: HOME_DELEGATION_ALIAS, sourceHost: replay(source, raw) });
  return { height: moved.height, moved: true };
}

/** A source answering the first unpinned `readExportedView` with `raw` (already read), then going to the host. */
function replay(source, raw) {
  let pending = raw;
  return new Proxy(source, {
    get(target, prop) {
      if (prop !== 'readExportedView') return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop];
      return async (logId, view, atHeight) => {
        if (pending && (atHeight === undefined || atHeight === pending.height)) { const r = pending; pending = null; return r; }
        return target.readExportedView(logId, view, atHeight);
      };
    },
  });
}
