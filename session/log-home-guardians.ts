// Trusted contacts for a Personal Home (docs/design/HOME_KEYRING.md "Trusted contacts").
//
// Home is every page's keyring, so recovering Home's role and keys restores the account's pages.
// The owner picks other Tendriller accounts as trusted contacts and how many must help (M of N);
// Home names their guardian keys on its own log (Chronolog's guardian recovery,
// session/log-recovery.ts). A device that lost everything asks, shows a six-digit code, and once a
// day has passed (while any live device of the account can cancel) M contacts approve from their
// own Homes; the device then takes Home's role and keys with nobody else online.
//
// Each account that agrees to be a contact has one guardian key, derived (Chronolog
// `deriveLogPrincipal`, info `tendriller/guardian/v1`) from a secret its own Home keeps as a
// reserved entry of its owner-only `access` directory, so it survives that account's own device
// changes. The host keeps the public halves per account (`_tendril/account/guardian-key`), the
// invitations and acceptances (`_tendril/account/guardians/*`), and lets a contact reach the Homes
// it guards (`_tendril/account/guarding/<home>/log/<method>`: read the log's authority and submit a
// `recovery_share` signed by its guardian key, only while that Home's log lists the key).
import { bytesToHex, deriveLogPrincipal, deviceSubjectOf, hexToBytes, principalOfSubject } from '@chronolog/peer-session';
import type { LogEntrance } from '@chronolog/peer-session/entrance';
import { connectLogService } from '@chronolog/peer-session/log-service';
import { recoveryStatus, setGuardians } from './log-recovery.ts';
import type { Caught, LogApplicationSession, LogPrincipalIdentity, OwnerAccess } from './log-primitives.ts';
import type { HomeLinks } from './log-home.ts';

/** What the host answers on each trusted-contact route (server/src/home-guardians.ts). */
export interface GuardianAnswers {
  'guardian-key': { readonly publicKeyHex?: string | null, readonly wrapKeyHex?: string | null };
  'guardians': GuardianOverview;
  'guardians/invite': { readonly contact: GuardianContact, readonly link: string };
  'guardians/remove': { readonly removed: true };
  'guardians/accept': { readonly accepted: true, readonly already?: true };
  'guardians/decline': { readonly declined: true };
  'guardians/leave': { readonly left: true };
}


/**
 * An invitation or a contact, as the host lists it to the Home's owner. Its keys are named once it
 * accepted and published them.
 */
export interface GuardianContact {
  readonly id: string;
  readonly label: string;
  readonly email: string | null;
  readonly state: 'invited' | 'accepted';
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly acceptedAt: number | null;
  readonly publicKeyHex?: string;
  readonly wrapKeyHex?: string;
}

/** A Home this account guards, as the host reads it (`logId` null: unreachable). */
export interface GuardedHome {
  readonly homeId: string;
  readonly owner: string | null;
  readonly acceptedAt: number;
  readonly logId: string | null;
  /** Whether its log names this contact. */
  readonly listed?: boolean;
  /** How many recovery requests its log holds. */
  readonly pending?: number | null;
}

export interface GuardianOverview {
  readonly contacts: readonly GuardianContact[];
  readonly incoming: readonly {
    readonly id: string;
    readonly from: string | null;
    readonly label: string;
    readonly createdAt: number;
    readonly expiresAt: number;
  }[];
  readonly guarding: readonly GuardedHome[];
  readonly key: { readonly publicKeyHex: string } | null;
}

export type HomeGuardianRoutes = ReturnType<typeof homeGuardianRoutes>;

/** The reserved `access` entry holding the guardian secret: its log id is SHA-256("tendriller/home-guardian/v1"). */
export const HOME_GUARDIAN_ENTRY = '36edb4ddf7fe57c6a3afebc49219e834fab2ac0b8650ed5388219a5b0b33de10';
export const HOME_GUARDIAN_PAGE = 'home-guardian';
/** The HKDF `info` of an account's guardian key. */
export const GUARDIAN_INFO = 'tendriller/guardian/v1';
const HOME_ID = /^[a-z2-7]{12}$/u;
const refused = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const wipe = (identity: LogPrincipalIdentity): void => {
  identity.signingSeed.fill(0);
  identity.wrapSecretKey.fill(0);
};

/**
 * The guardian identity a 32-byte secret (64 hex) derives; the caller wipes it.
 */
export function guardianIdentity(secretHex: string): LogPrincipalIdentity {
  const secret = hexToBytes(secretHex);
  try { return deriveLogPrincipal(secret, GUARDIAN_INFO); } finally { secret.fill(0); }
}

/**
 * The host's trusted-contact routes on Home's origin, as Home's Worker calls them:
 * `json(path, body?, method?)` reads (GET) or writes; `logUrl(homeId)` is a guarded Home's log for
 * `connectLogService`.
 */
export function homeGuardianRoutes(base: string | URL, fetcher: typeof globalThis.fetch = globalThis.fetch) {
  const doFetch = (input: string, init: RequestInit = {}) => fetcher(input, { credentials: 'same-origin', cache: 'no-store', ...init });
  const url = (path: string) => new URL(`_tendril/account/${path}`, base).href;
  return {
    fetch: doFetch,
    logUrl: (homeId: string): string => {
      if (!HOME_ID.test(homeId ?? '')) throw refused('HOME_GUARDIAN_HOME_INVALID', 'Unknown Home.');
      return url(`guarding/${homeId}/log`);
    },
    async json<K extends keyof GuardianAnswers>(
      path: K,
      body?: unknown,
      method: 'GET' | 'POST' | 'PUT' = body === undefined ? 'GET' : 'POST',
    ): Promise<GuardianAnswers[K]> {
      const response = await doFetch(
        url(path),
        body === undefined && method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) },
      );
      const data = await response.json().catch(() => ({})) as GuardianAnswers[K] & { error?: { message?: string; code?: string } };
      if (!response.ok) {
        throw Object.assign(new Error(data?.error?.message || `Trusted contacts failed (${response.status})`), { code: data?.error?.code ?? 'home_guardians' });
      }
      return data;
    },
  };
}

/**
 * Home's trusted-contact methods (`homeGuardians.*` as the owner, `homeGuardian.*` as a contact).
 * `links()` is Home's access directory, `accessHolder()` refuses unless this device holds it,
 * `route` is `homeGuardianRoutes(base)` (null: no host, everything refuses).
 */
export function homeGuardianExtensions(
  app: LogApplicationSession,
  {
    links,
    accessHolder,
    route,
  }: {
    links: () => HomeLinks;
    accessHolder: () => void;
    route: HomeGuardianRoutes | null;
  },
) {
  const requireRoute = (): HomeGuardianRoutes => {
    if (!route) throw refused('HOME_GUARDIANS_UNAVAILABLE', 'Trusted contacts are not available here.');
    return route;
  };
  /** This account's guardian identity: its secret made once in the access directory and its public keys published. */
  async function ownGuardian({ publish = false } = {}): Promise<LogPrincipalIdentity> {
    accessHolder();
    let entry = links()[HOME_GUARDIAN_ENTRY];
    if (!entry) {
      const origin = new URL(globalThis.location?.href ?? 'https://localhost').origin;
      const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      await (await app.write('access', 'link', { command: 'link', arguments: { logId: HOME_GUARDIAN_ENTRY, origin, pageId: HOME_GUARDIAN_PAGE, secret } })).materialized();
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

  // --- The Homes this account guards: each one's LogEntrance, opened as this account's guardian key ---
  const guarded = new Map<string, Promise<{ entrance: LogEntrance; identity: LogPrincipalIdentity; close: () => Promise<void> }>>();
  app.signal?.addEventListener('abort', () => {
    for (const open of guarded.values()) void open.then(g => g.close()).catch(() => {});
    guarded.clear();
  }, { once: true });

  function guardedEntrance({ homeId, logId }: Pick<GuardedHome, 'homeId' | 'logId'>) {
    const guardedRoute = requireRoute();
    if (!logId) throw refused('HOME_GUARDIAN_UNAVAILABLE', 'That Home cannot be reached right now. Try again later.');
    let open = guarded.get(homeId);
    if (!open) {
      open = (async () => {
        const [{ LogEntrance }, identity] = await Promise.all([
          import('@chronolog/peer-session/entrance'),
          ownGuardian(),
        ]);
        const host = connectLogService(guardedRoute.logUrl(homeId), { fetch: guardedRoute.fetch, signals: false });
        try {
          const entrance = new LogEntrance({ host, logId, identity, now: () => app.session.nowMs() });
          return { entrance, identity, close: async () => { wipe(identity); } };
        } catch (error) { wipe(identity); throw error; }
      })();
      open.catch(() => guarded.delete(homeId));
      guarded.set(homeId, open);
    }
    return open;
  }

  /** One guarded Home as this contact sees it via `LogEntrance.standing()`. */
  async function guardedView(home: GuardedHome) {
    if (!home.logId) return { ...home, listed: false, requests: [] };
    if (home.pending === 0) return { ...home, listed: home.listed === true, requests: [] };
    const { entrance } = await guardedEntrance(home);
    const { guards } = await entrance.standing();
    const listed = guards !== null;
    const requests = guards ? guards.requests.map(r => ({
      device: r.principalHex,
      label: r.label ?? null,
      requestedAtMs: r.requestedAtMs,
      readyAtMs: r.readyAtMs,
      shares: r.shares,
      threshold: r.threshold,
      answered: r.answered,
    })) : [];
    const threshold = guards?.requests[0]?.threshold;
    return { ...home, listed, ...(threshold !== undefined ? { threshold } : {}), requests };
  }

  const findGuarded = async (homeId: string): Promise<GuardedHome> => {
    const { guarding } = await requireRoute().json('guardians');
    const home = (guarding ?? []).find(h => h.homeId === homeId);
    if (!home) throw refused('HOME_GUARDIAN_NOT_CONTACT', 'You are not a trusted contact of that Home.');
    return home;
  };

  /** The accepted contacts with published keys, by contact id, from the host. */
  const acceptedContacts = async () =>
    (await requireRoute().json('guardians')).contacts
      .flatMap(({ publicKeyHex, wrapKeyHex, ...c }) => (c.state === 'accepted' && publicKeyHex && wrapKeyHex ? [{ ...c, publicKeyHex, wrapKeyHex }] : []));

  return {
    methods: {
      /**
       * Trusted contacts as the owner sees them: the host's invitations and contacts (each marked
       * `onLog` when Home's log names its key), Home's guardians and pending recovery requests, the
       * invitations addressed to this account and the Homes it guards (requests from their logs).
       */
      'homeGuardians.status': async ({ guarding = true }: { guarding?: boolean } = {}) => {
        const data = await requireRoute().json('guardians');
        const recovery = recoveryStatus(app);
        const onLog = new Set(recovery.guardians?.contacts.map(c => c.publicKey) ?? []);
        const contacts = (data.contacts ?? []).map(c => ({
          ...c,
          onLog: Boolean(c.publicKeyHex && onLog.has(principalOfSubject(deviceSubjectOf(c.publicKeyHex)))),
        }));
        const homes = guarding
          ? await Promise.all((data.guarding ?? []).map(home => guardedView(home).catch(error => ({ ...home, listed: null, requests: [], error: (error as Caught)?.code ?? 'unreachable' }))))
          : data.guarding ?? [];
        return { contacts, incoming: data.incoming ?? [], guarding: homes, recovery, helper: data.key ?? null };
      },
      /** Invite a contact (an email binds the invitation to that address); returns the link to share. */
      'homeGuardians.invite': async ({ email = null, label = '' }: { email?: string | null; label?: string } = {}) => {
        return requireRoute().json('guardians/invite', { ...(email ? { email } : {}), ...(label ? { label } : {}) });
      },
      /** Withdraw an invitation or drop a contact (Home's guardians change only with `homeGuardians.setup`). */
      'homeGuardians.remove': async (id: string) => { return requireRoute().json('guardians/remove', { id }); },
      /**
       * Name the accepted contacts `ids` (all accepted ones by default) as Home's guardians, any
       * `threshold` of them together (two of three by default), with `delayMs` (a day by default).
       * The recovered device gets this device's role (administrator for an owner) and the account.
       */
      'homeGuardians.setup': async ({ ids = null, threshold, delayMs }: { ids?: readonly string[] | null; threshold?: number; delayMs?: number } = {}) => {
        requireRoute();
        if (!app.can('govern')) throw refused('HOME_GUARDIANS_MANAGER', 'Use a Home device that can manage access.');
        const accepted = await acceptedContacts();
        const chosen = ids ? accepted.filter(c => ids.includes(c.id)) : accepted;
        if (chosen.length === 0) throw refused('RECOVERY_GUARDIANS_REQUIRED', 'Choose at least one trusted contact who has accepted.');
        return setGuardians(app, {
          guardians: chosen.map(c => ({ publicKeyHex: c.publicKeyHex, wrapKeyHex: c.wrapKeyHex, label: c.label || c.email?.split('@')[0] || 'Trusted contact' })),
          threshold: threshold ?? Math.min(2, chosen.length),
          ...(delayMs !== undefined ? { delayMs } : {}),
        });
      },
      /** Stop recovery through trusted contacts: the keyring leaves (Home's keys rotate). */
      'homeGuardians.clear': async () => {
        if (!app.can('govern')) throw refused('HOME_GUARDIANS_MANAGER', 'Use a Home device that can manage access.');
        await app.setGuardians(null);
        return recoveryStatus(app);
      },
      /** Cancel a recovery request: the defence against a request that is not the owner's (as `recovery.cancel`). */
      'homeGuardians.cancel': async (device: string) => { await app.cancelRecovery(device); return recoveryStatus(app); },
      /** Make (once) and publish this account's guardian key, so others can name it as a trusted contact. */
      'homeGuardian.ensure': async () => {
        requireRoute();
        const identity = await ownGuardian({ publish: true });
        try { return { publicKeyHex: identity.publicKeyHex }; } finally { wipe(identity); }
      },
      /** Agree to be a trusted contact (an invitation by `id`, or a link's `token`). */
      'homeGuardian.accept': async ({ id = null, token = null }: { id?: string | null; token?: string | null } = {}) => {
        const contacts = requireRoute();
        wipe(await ownGuardian({ publish: true }));
        return contacts.json('guardians/accept', { ...(id ? { id } : {}), ...(token ? { token } : {}) });
      },
      'homeGuardian.decline': async (id: string) => { return requireRoute().json('guardians/decline', { id }); },
      /** Stop guarding a Home (its owner sees the contact gone and chooses again). */
      'homeGuardian.leave': async (homeId: string) => { return requireRoute().json('guardians/leave', { homeId }); },
      /**
       * Approve a recovery request on a Home this account guards, after comparing its match code
       * with the person: reseal this account's share to the requesting device. Refused before the
       * Home's delay has passed (`AUTHORITY_RECOVERY_DELAY`).
       */
      'homeGuardian.approve': async (homeId: string, device: string, by: string | Parameters<LogEntrance['approveRecovery']>[1]) => {
        requireRoute();
        const { entrance } = await guardedEntrance(await findGuarded(homeId));
        const proof = typeof by === 'string' ? { code: by } : by;
        if (!proof || (!('code' in proof) && !('attempts' in proof))) {
          throw refused('RECOVERY_APPROVAL_PROOF_REQUIRED', 'Approve recovery with the device code or a compared recovery number.');
        }
        await entrance.approveRecovery(device, proof);
        return guardedView(await findGuarded(homeId));
      },
    },
    access: {
      'homeGuardians.status': 'read',
      'homeGuardians.invite': 'write',
      'homeGuardians.remove': 'write',
      'homeGuardians.setup': 'write',
      'homeGuardians.clear': 'write',
      'homeGuardians.cancel': 'write',
      'homeGuardian.ensure': 'write',
      'homeGuardian.accept': 'write',
      'homeGuardian.decline': 'write',
      'homeGuardian.leave': 'write',
      'homeGuardian.approve': 'write',
    } satisfies OwnerAccess,
  };
}
