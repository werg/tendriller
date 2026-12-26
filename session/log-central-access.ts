// Central access on a private page log (docs/design/HOME_KEYRING.md, "Central access").
//
// The host keeps a keyring secret for each private page log and offers the keyring's public keys
// to the page's owner (`centralAccess` in `_tendril/log/page`, or `PUT log/central-access`). The
// device that makes the log admits it as a courier in the log's first fact and seals it the first
// keys in the same request (`firstCentralAccess`); turned on later, an administrator's device
// admits it, its wrap key in the same fact (`keyring:central`). Members seal it every epoch's keys;
// the host then seals the current keys to each new device of a signed-in account, with nothing else
// online. Paranoid (approval) pages keep no keyrings. Turning it off removes the keyring (rotating
// the page keys) and makes the host forget the secret.

import { admitKeyringAs, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import type { LogServiceApi, sealGroupLockbox } from '@chronolog/peer-session/log-service';
import type { LogApplicationSession } from './log-primitives.ts';
import { confirmMemberKeys, settingUpKeyring } from './log-member-keys.ts';
import type { FirstKeyring } from './log-member-keys.ts';

/** The public keys of the keyring the host keeps for the page; `untilLinked`: only until the owner's Home opens the page. */
export interface CentralAccessOffer {
  readonly keyring?: string;
  readonly wrapKey?: string;
  readonly untilLinked?: boolean;
}

/** What the host's central access route answers. */
export interface CentralAccessStatus {
  offer?: CentralAccessOffer | null;
  state?: 'on' | 'off' | 'unavailable';
}

export type CentralAccessRoute = (method?: 'GET' | 'PUT' | 'DELETE') => Promise<CentralAccessStatus>;

/** The scope the central access keyring is admitted under (`keyring:central` names it). */
export const CENTRAL_KEYRING_SCOPE = 'central';
export const CENTRAL_KEYRING_ROLE = 'courier';
const KEY = /^[0-9a-f]{3904}$/u;
const WRAP_KEY = /^[0-9a-f]{2368}$/u;

/** The central-access keyrings on the log (one at most, unless the host replaced it). */
export const centralKeyrings = (app: LogApplicationSession) => app.keyrings({ scope: CENTRAL_KEYRING_SCOPE });

/** Whether the host offers a keyring. */
const offered = (
  offer: CentralAccessOffer | null | undefined,
): offer is { readonly keyring: string; readonly wrapKey: string; readonly untilLinked?: boolean } =>
  KEY.test(offer?.keyring ?? '') && WRAP_KEY.test(offer?.wrapKey ?? '');

/**
 * The host's keyring for a log that is being made, on it from its first entry (null: the host
 * offers none). It gets the page's keys in the request that makes the log (`firstLockboxes`).
 */
export function firstCentralAccess(offer: CentralAccessOffer | null | undefined): FirstKeyring | null {
  if (!offered(offer)) return null;
  const { keyring, wrapKey } = offer;
  const principalHex = principalOfSubject(deviceSubjectOf(keyring));
  return {
    keyring,
    wrapKey,
    assertions: [
      ...admitKeyringAs(principalHex, CENTRAL_KEYRING_ROLE, CENTRAL_KEYRING_SCOPE),
      { relation: 'member_wrap_key', principalHex, wrapKeyHex: wrapKey },
    ],
  };
}

/**
 * The host took these lockboxes in the request that made the log. The session asks once, before the
 * page opens, which keys the host holds: that question is answered here, and every later one asked.
 */
export async function answerFirstPresence(
  host: { lockboxPresence: LogServiceApi['lockboxPresence'] },
  lockboxes: readonly Awaited<ReturnType<typeof sealGroupLockbox>>[],
): Promise<void> {
  const stored = new Set(lockboxes.map(l => `${l.group}@${l.epoch}:${principalOfSubject(deviceSubjectOf(l.recipientHex))}`));
  const ask = host.lockboxPresence.bind(host);
  host.lockboxPresence = async (logId, request) => {
    host.lockboxPresence = ask;
    const { epochs } = request.body;
    return epochs.every(e => e.recipients.every(r => stored.has(`${e.group}@${e.epoch}:${r}`)))
      ? epochs.map(e => e.recipients)
      : ask(logId, request);
  };
}

/**
 * Keep the log's central-access keyring in step with what the host offers, as a device that may
 * admit on a private page. `offer` is the host's `centralAccess`: `{ keyring, wrapKey }` admits that
 * keyring (and retires any other), `null` (turned off, paranoid, public) removes every central
 * keyring, `undefined` (the host said nothing) changes nothing. Each removal rotates the page keys.
 * Returns `{ admitted, removed }`, or null when this device cannot act.
 */
export async function syncCentralAccess(
  app: LogApplicationSession,
  offer: CentralAccessOffer | null | undefined,
): Promise<{ admitted: boolean; removed: string[] } | null> {
  if (offer === undefined || !app.isMember() || !app.can('admit')) return null;
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups?.size) return null;
  const current = centralKeyrings(app);
  const { keyring = '', wrapKey = '' } = offer ?? {};
  const valid = offered(offer) && app.admissionMode !== 'approval';
  const keyringId = valid ? principalOfSubject(deviceSubjectOf(keyring)) : '';
  let admitted = false;
  if (valid && !current.some(m => m.principalHex === keyringId)) {
    await app.admitMember({ principalHex: keyring, role: CENTRAL_KEYRING_ROLE, keyringScope: CENTRAL_KEYRING_SCOPE, wrapKeyHex: wrapKey });
    // Seal it the keys now, as admitted: the host holds this keyring's secret and keys new devices
    // with it, so it must hold the page keys before any other device of the page is online
    await confirmMemberKeys(app, keyringId).catch(() => {});
    admitted = true;
  }
  const removed: string[] = [];
  for (const m of current) {
    if (valid && m.principalHex === keyringId) continue;
    await app.removeDevice(m.principalHex);
    removed.push(m.principalHex);
  }
  return { admitted, removed };
}

/**
 * The host's central access route for a page (`GET|PUT|DELETE …/log/central-access`).
 */
export function centralAccessRoute(url: string | URL, fetcher: typeof globalThis.fetch = globalThis.fetch): CentralAccessRoute {
  return async method => {
    const response = await fetcher(url, {
      method: method ?? 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      ...(method === 'PUT' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
    });
    const data = await response.json().catch(() => ({})) as CentralAccessStatus & { error?: { message?: string; code?: string } };
    if (!response.ok) {
      throw Object.assign(Error(data?.error?.message || `Central access failed (${response.status})`), { code: data?.error?.code ?? 'central_access' });
    }
    return data;
  };
}

/**
 * Turn central access on or off for a page, as a device (or Home's keyring) that administers its
 * log: on asks the host for a keyring and admits it; off has the host forget its secret first,
 * then removes the keyring from the log (rotating the page keys). Returns the host's status.
 */
export async function setCentralAccess(
  app: LogApplicationSession,
  route: CentralAccessRoute,
  on: boolean,
): Promise<CentralAccessStatus> {
  if (on) {
    const { offer } = await route('PUT');
    const keyring = offer?.keyring ?? '';
    if (KEY.test(keyring) && app.can('admit') && app.admissionMode !== 'approval') {
      const keyringId = principalOfSubject(deviceSubjectOf(keyring));
      // On only once the host holds the keyring's keys: admitted (or already on the log from an
      // earlier attempt that stopped part way), its lockboxes delivered and checked
      await settingUpKeyring(app, keyringId, async () => {
        await syncCentralAccess(app, offer);
        if (centralKeyrings(app).some(m => m.principalHex === keyringId)) await confirmMemberKeys(app, keyringId);
      });
    } else await syncCentralAccess(app, offer ?? null);
  } else {
    await route('DELETE');
    await syncCentralAccess(app, null);
  }
  return route();
}
