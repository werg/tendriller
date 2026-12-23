// Trusted contacts for a Personal Home (docs/design/HOME_KEYRING.md "Trusted contacts").
//
// Home is every page's keyring, so recovering Home's role and keys restores the account's pages.
// The owner picks other Tendriller accounts as trusted contacts and how many must help (M of N);
// Home names their guardian keys on its own log (Chronolog's guardian recovery,
// session/log-recovery.mjs). A device that lost everything asks, shows a six-digit code, and once a
// day has passed (while any live device of the account can cancel) M contacts approve from their
// own Homes; the device then takes Home's role and keys with nobody else online.
//
// Each account that agrees to be a contact has one guardian key, derived (Chronolog
// `deriveLogPrincipal`, info `tendriller/guardian/v1`) from a secret its own Home keeps as a
// reserved entry of its owner-only `homeAccess` directory, so it survives that account's own device
// changes. The host keeps the public halves per account (`_tendril/account/guardian-key`), the
// invitations and acceptances (`_tendril/account/guardians/*`), and lets a contact reach the Homes
// it guards (`_tendril/account/guarding/<home>/log/<method>`: read the log's authority and submit a
// `recovery_share` signed by its guardian key, only while that Home's log lists the key).
import { bytesToHex, deriveLogPrincipal, hexToBytes } from '@chronolog/peer-session';
import { LogApplicationSession, MemoryBytesStore, connectLogService } from '@chronolog/peer-session/log-service';
import { recoveryStatus, setGuardians } from './log-recovery.mjs';


/** @typedef {import('./log-primitives.mjs').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {import('./log-primitives.mjs').OwnerAccess} OwnerAccess */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/**
 * An invitation or a contact, as the host lists it to the Home's owner. Its keys are named once it
 * accepted and published them.
 * @typedef {object} GuardianContact
 * @property {string} id
 * @property {string} label
 * @property {string | null} email
 * @property {'invited' | 'accepted'} state
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {number | null} acceptedAt
 * @property {string} [publicKeyHex]
 * @property {string} [wrapKeyHex]
 */
/**
 * A Home this account guards, as the host reads it (`logId` null: unreachable).
 * @typedef {object} GuardedHome
 * @property {string} homeId
 * @property {string | null} owner
 * @property {number} acceptedAt
 * @property {string | null} logId
 * @property {boolean} [listed] Whether its log names this contact.
 * @property {number | null} [pending] How many recovery requests its log holds.
 */
/**
 * @typedef {object} GuardianOverview
 * @property {readonly GuardianContact[]} contacts
 * @property {readonly { readonly id: string, readonly from: string | null, readonly label: string, readonly createdAt: number, readonly expiresAt: number }[]} incoming
 * @property {readonly GuardedHome[]} guarding
 * @property {{ readonly publicKeyHex: string } | null} key
 */
/** @typedef {import('./log-home-guardians-types.mjs').GuardianAnswers} GuardianAnswers */
/** @typedef {ReturnType<typeof homeGuardianRoutes>} HomeGuardianRoutes */

/** The reserved `homeAccess` entry holding the guardian secret: its log id is SHA-256("tendriller/home-guardian/v1"). */
export const HOME_GUARDIAN_ENTRY = '36edb4ddf7fe57c6a3afebc49219e834fab2ac0b8650ed5388219a5b0b33de10';
export const HOME_GUARDIAN_PAGE = 'home-guardian';
/** The HKDF `info` of an account's guardian key. */
export const GUARDIAN_INFO = 'tendriller/guardian/v1';
const HOME_ID = /^[a-z2-7]{12}$/u;
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const wipe = (/** @type {LogPrincipalIdentity} */ identity) => { identity.signingSeed.fill(0); identity.wrapSecretKey.fill(0); };

/**
 * The guardian identity a 32-byte secret (64 hex) derives; the caller wipes it.
 * @param {string} secretHex
 */
export function guardianIdentity(secretHex) {
  const secret = hexToBytes(secretHex);
  try { return deriveLogPrincipal(secret, GUARDIAN_INFO); } finally { secret.fill(0); }
}

/**
 * The host's trusted-contact routes on Home's origin, as Home's Worker calls them:
 * `json(path, body?, method?)` reads (GET) or writes; `logUrl(homeId)` is a guarded Home's log for
 * `connectLogService`.
 * @param {string | URL} base
 */
export function homeGuardianRoutes(base, fetcher = globalThis.fetch) {
  const doFetch = (/** @type {string} */ input, /** @type {RequestInit} */ init = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init });
  const url = (/** @type {string} */ path) => new URL(`_tendril/account/${path}`, base).href;
  return {
    fetch: doFetch,
    logUrl: (/** @type {string} */ homeId) => {
      if (!HOME_ID.test(homeId ?? '')) throw refused('HOME_GUARDIAN_HOME_INVALID', 'Unknown Home.');
      return url(`guarding/${homeId}/log`);
    },
    /**
     * @template {keyof GuardianAnswers} K
     * @param {K} path @param {unknown} [body] @param {'GET' | 'POST' | 'PUT'} [method]
     * @returns {Promise<GuardianAnswers[K]>}
     */
    async json(path, body, method = body === undefined ? 'GET' : 'POST') {
      const response = await doFetch(url(path), body === undefined && method === 'GET' ? {} : {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(data?.error?.message || `Trusted contacts failed (${response.status})`), { code: data?.error?.code ?? 'home_guardians' });
      return data;
    },
  };
}

/**
 * Home's trusted-contact methods (`homeGuardians.*` as the owner, `homeGuardian.*` as a contact).
 * `links()` is Home's access directory, `accessHolder()` refuses unless this device holds it,
 * `route` is `homeGuardianRoutes(base)` (null: no host, everything refuses).
 * @param {LogApplicationSession} app
 * @param {{ links: () => import('./log-home.mjs').HomeLinks, accessHolder: () => void, route: HomeGuardianRoutes | null, sandbox?: () => NonNullable<import('@chronolog/peer-session/log-service').OpenLogApplicationOptions['sandbox']> }} options
 */
export function homeGuardianExtensions(app, { links, accessHolder, route, sandbox }) {
  const requireRoute = () => {
    if (!route) throw refused('HOME_GUARDIANS_UNAVAILABLE', 'Trusted contacts are not available here.');
    return route;
  };
  /** This account's guardian identity: its secret made once in the access directory and its public keys published. */
  async function ownGuardian({ publish = false } = {}) {
    accessHolder();
    let entry = links()[HOME_GUARDIAN_ENTRY];
    if (!entry) {
      const origin = new URL(globalThis.location?.href ?? 'https://localhost').origin;
      const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId: HOME_GUARDIAN_ENTRY, origin, pageId: HOME_GUARDIAN_PAGE, secret } })).materialized();
      entry = links()[HOME_GUARDIAN_ENTRY];
      if (!entry) throw refused('HOME_GUARDIAN_UNAVAILABLE', 'Home could not keep your trusted-contact key.');
    }
    const identity = guardianIdentity(entry.secret);
    if (publish && route) {
      const published = await route.json('guardian-key').catch(() => null);
      const wrapKeyHex = bytesToHex(identity.wrapPublicKey);
      if (published?.publicKeyHex !== identity.publicKeyHex || published?.wrapKeyHex !== wrapKeyHex) {
        await route.json('guardian-key', { publicKeyHex: identity.publicKeyHex, wrapKeyHex }, 'PUT');
      }
    }
    return identity;
  }

  // --- The Homes this account guards: each one's log, opened as this account's guardian key ---
  /** @type {Map<string, Promise<{ session: LogApplicationSession, identity: LogPrincipalIdentity, close: () => Promise<void> }>>} */
  const guarded = new Map();
  app.signal?.addEventListener('abort', () => { for (const open of guarded.values()) void open.then(g => g.close()).catch(() => {}); guarded.clear(); }, { once: true });
  function guardedSession(/** @type {Pick<GuardedHome, 'homeId' | 'logId'>} */ { homeId, logId }) {
    const guardedRoute = requireRoute();
    if (!logId) throw refused('HOME_GUARDIAN_UNAVAILABLE', 'That Home cannot be reached right now. Try again later.');
    let open = guarded.get(homeId);
    if (!open) {
      open = (async () => {
        const identity = await ownGuardian();
        const host = connectLogService(guardedRoute.logUrl(homeId), { fetch: guardedRoute.fetch, signals: false });
        try {
          // On this device's clock (the Home session's): the approval's author time is what the
          // recovery delay is measured against
          const session = await LogApplicationSession.open({ genesis: await host.genesisOf(logId), identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, now: () => app.session.nowMs(), ...(sandbox ? { sandbox: sandbox() } : {}) });
          return { session, identity, close: async () => { await session.close().catch(() => {}); wipe(identity); } };
        } catch (error) { wipe(identity); throw error; }
      })();
      open.catch(() => guarded.delete(homeId));
      guarded.set(homeId, open);
    }
    return open;
  }
  /**
   * One guarded Home as this contact sees it on its log (verified by its own session, not the
   * host's word). The host names the Homes with a pending recovery request (`pending`); only those
   * are opened, so a contact of many Homes lists them in one request. A Home without one shows
   * whether its log names this contact as the host read it: nothing there to approve.
   * @param {GuardedHome} home
   */
  async function guardedView(home) {
    if (!home.logId) return { ...home, listed: false, requests: [] };
    if (home.pending === 0) return { ...home, listed: home.listed === true, requests: [] };
    const { session, identity } = await guardedSession(home);
    await session.sync().catch(() => {});
    const regs = session.session.authority?.latest().registers;
    const g = session.guardians;
    const listed = Boolean(g?.guardians.some(x => x.principalHex === identity.publicKeyHex));
    const requests = listed ? session.recoveryRequests().map(r => ({
      device: r.principalHex, label: r.label ?? null, matchCode: r.matchCode, requestedAtMs: r.requestedAtMs, readyAtMs: r.readyAtMs,
      shares: r.shares, threshold: r.threshold,
      answered: Object.hasOwn(regs?.recoveryRequests?.get(r.principalHex)?.shares ?? {}, identity.publicKeyHex),
    })) : [];
    return { ...home, listed, ...(g ? { threshold: g.threshold, delayMs: g.delayMs } : {}), requests };
  }
  const findGuarded = async (/** @type {string} */ homeId) => {
    const { guarding } = await requireRoute().json('guardians');
    const home = (guarding ?? []).find(h => h.homeId === homeId);
    if (!home) throw refused('HOME_GUARDIAN_NOT_CONTACT', 'You are not a trusted contact of that Home.');
    return home;
  };

  /** The accepted contacts with published keys, by contact id, from the host. */
  const acceptedContacts = async () => (await requireRoute().json('guardians')).contacts
    .flatMap(({ publicKeyHex, wrapKeyHex, ...c }) => (c.state === 'accepted' && publicKeyHex && wrapKeyHex ? [{ ...c, publicKeyHex, wrapKeyHex }] : []));

  return {
    methods: {
      /**
       * Trusted contacts as the owner sees them: the host's invitations and contacts (each marked
       * `onLog` when Home's log names its key), Home's guardians and pending recovery requests, the
       * invitations addressed to this account and the Homes it guards (requests from their logs).
       */
      'homeGuardians.status': async ({ guarding = true } = {}) => {
        const data = await requireRoute().json('guardians');
        const recovery = recoveryStatus(app);
        const onLog = new Set(recovery.guardians?.contacts.map(c => c.publicKey) ?? []);
        const contacts = (data.contacts ?? []).map(c => ({ ...c, onLog: Boolean(c.publicKeyHex && onLog.has(c.publicKeyHex)) }));
        const homes = guarding ? await Promise.all((data.guarding ?? []).map(home => guardedView(home).catch(error => ({ ...home, listed: null, requests: [], error: /** @type {Caught} */ (error)?.code ?? 'unreachable' })))) : data.guarding ?? [];
        return { contacts, incoming: data.incoming ?? [], guarding: homes, recovery, helper: data.key ?? null };
      },
      /** Invite a contact (an email binds the invitation to that address); returns the link to share. */
      'homeGuardians.invite': async (/** @type {{ email?: string | null, label?: string }} */ { email = null, label = '' } = {}) => {
        return requireRoute().json('guardians/invite', { ...(email ? { email } : {}), ...(label ? { label } : {}) });
      },
      /** Withdraw an invitation or drop a contact (Home's guardians change only with `homeGuardians.setup`). */
      'homeGuardians.remove': async (/** @type {string} */ id) => { return requireRoute().json('guardians/remove', { id }); },
      /**
       * Name the accepted contacts `ids` (all accepted ones by default) as Home's guardians, any
       * `threshold` of them together (two of three by default), with `delayMs` (a day by default).
       * The recovered device gets this device's role (administrator for an owner) and the account.
       * @param {{ ids?: readonly string[] | null, threshold?: number, delayMs?: number }} [options]
       */
      'homeGuardians.setup': async ({ ids = null, threshold, delayMs } = {}) => {
        requireRoute();
        if (!app.can('admin')) throw refused('HOME_GUARDIANS_MANAGER', 'Use a Home device that can manage access.');
        const accepted = await acceptedContacts();
        const chosen = ids ? accepted.filter(c => ids.includes(c.id)) : accepted;
        if (chosen.length === 0) throw refused('RECOVERY_GUARDIANS_REQUIRED', 'Choose at least one trusted contact who has accepted.');
        return setGuardians(app, {
          guardians: chosen.map(c => ({ publicKeyHex: c.publicKeyHex, wrapKeyHex: c.wrapKeyHex, label: c.label || c.email?.split('@')[0] || 'Trusted contact' })),
          threshold: threshold ?? Math.min(2, chosen.length), ...(delayMs !== undefined ? { delayMs } : {}),
        });
      },
      /** Stop recovery through trusted contacts: the keyring leaves (Home's keys rotate). */
      'homeGuardians.clear': async () => {
        if (!app.can('admin')) throw refused('HOME_GUARDIANS_MANAGER', 'Use a Home device that can manage access.');
        await app.setGuardians(null);
        return recoveryStatus(app);
      },
      /** Cancel a recovery request: the defence against a request that is not the owner's (as `recovery.cancel`). */
      'homeGuardians.cancel': async (/** @type {string} */ device) => { await app.cancelRecovery(device); return recoveryStatus(app); },
      /** Make (once) and publish this account's guardian key, so others can name it as a trusted contact. */
      'homeGuardian.ensure': async () => {
        requireRoute();
        const identity = await ownGuardian({ publish: true });
        try { return { publicKeyHex: identity.publicKeyHex }; } finally { wipe(identity); }
      },
      /** Agree to be a trusted contact (an invitation by `id`, or a link's `token`). */
      'homeGuardian.accept': async (/** @type {{ id?: string | null, token?: string | null }} */ { id = null, token = null } = {}) => {
        const contacts = requireRoute();
        wipe(await ownGuardian({ publish: true }));
        return contacts.json('guardians/accept', { ...(id ? { id } : {}), ...(token ? { token } : {}) });
      },
      'homeGuardian.decline': async (/** @type {string} */ id) => { return requireRoute().json('guardians/decline', { id }); },
      /** Stop guarding a Home (its owner sees the contact gone and chooses again). */
      'homeGuardian.leave': async (/** @type {string} */ homeId) => { return requireRoute().json('guardians/leave', { homeId }); },
      /**
       * Approve a recovery request on a Home this account guards, after comparing its match code
       * with the person: reseal this account's share to the requesting device. Refused before the
       * Home's delay has passed (`AUTHORITY_RECOVERY_DELAY`).
       */
      'homeGuardian.approve': async (/** @type {string} */ homeId, /** @type {string} */ device) => {
        requireRoute();
        const { session, identity } = await guardedSession(await findGuarded(homeId));
        await session.approveRecovery(device, identity);
        return guardedView(await findGuarded(homeId));
      },
    },
    access: /** @type {OwnerAccess} */ ({
      'homeGuardians.status': 'read', 'homeGuardians.invite': 'write', 'homeGuardians.remove': 'write', 'homeGuardians.setup': 'write',
      'homeGuardians.clear': 'write', 'homeGuardians.cancel': 'write',
      'homeGuardian.ensure': 'write', 'homeGuardian.accept': 'write', 'homeGuardian.decline': 'write', 'homeGuardian.leave': 'write', 'homeGuardian.approve': 'write',
    }),
  };
}
