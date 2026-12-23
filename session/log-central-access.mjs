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

import { admitKeyringAs } from '@chronolog/peer-session';
import { evaluateLogAuthority, groupAdmits, sealGroupLockbox } from '@chronolog/peer-session/log-service';
import { confirmMemberKeys, settingUpKeyring } from './log-member-keys.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('@chronolog/peer-session/log-service').AuthorityAssertion} AuthorityAssertion */
/** @typedef {Parameters<import('@chronolog/peer-session/log-service').LogServiceApi['openLog']>[0]} OpenLogParams */
/** @typedef {{ readonly keyring?: string, readonly wrapKey?: string }} CentralAccessOffer The public keys of the keyring the host keeps for the page. */
/**
 * What the host's central access route answers.
 * @typedef {object} CentralAccessStatus
 * @property {CentralAccessOffer | null} [offer]
 */
/** @typedef {(method?: 'GET' | 'PUT' | 'DELETE') => Promise<CentralAccessStatus>} CentralAccessRoute */

/** The scope the central access keyring is admitted under (`keyring:central` names it). */
export const CENTRAL_KEYRING_SCOPE = 'central';
export const CENTRAL_KEYRING_ROLE = 'courier';
const KEY = /^[0-9a-f]{3904}$/u;
const WRAP_KEY = /^[0-9a-f]{2368}$/u;

/**
 * The central-access keyrings on the log (one at most, unless the host replaced it).
 * @param {LogApplicationSession} app
 */
export const centralKeyrings = app => app.keyrings({ scope: CENTRAL_KEYRING_SCOPE });

/** Whether the host offers a keyring. @param {CentralAccessOffer | null | undefined} offer @returns {offer is Required<CentralAccessOffer>} */
const offered = offer => KEY.test(offer?.keyring ?? '') && WRAP_KEY.test(offer?.wrapKey ?? '');

/**
 * Central access for a log that is being made: what its first fact says of the host's keyring, and
 * the page's keys sealed to it, for the request that opens the log. The host then holds the keys as
 * soon as the page exists, whatever becomes of the device that made it.
 * @param {CentralAccessOffer | null | undefined} offer The host's `centralAccess`
 * @param {readonly { readonly group: string, readonly key: Uint8Array }[]} keys The first key of each of the log's groups
 */
export function firstCentralAccess(offer, keys) {
  if (!keys.length || !offered(offer)) return { assertions: [], lockboxes: async () => [] };
  const { keyring, wrapKey } = offer;
  return {
    /** @type {AuthorityAssertion[]} */
    assertions: [...admitKeyringAs(keyring, CENTRAL_KEYRING_ROLE, CENTRAL_KEYRING_SCOPE), { relation: 'member_wrap_key', principalHex: keyring, wrapKeyHex: wrapKey }],
    /** Of the groups whose policy admits the keyring. @param {OpenLogParams} params */
    lockboxes: ({ genesis, facts }) => {
      const { registers } = evaluateLogAuthority(genesis, facts ?? []);
      return Promise.all(keys.filter(k => groupAdmits(genesis, registers, k.group, keyring)).map(k => sealGroupLockbox({
        logId: genesis.logId, group: k.group, epoch: 1, epochKey: k.key, recipientPublicKeyHex: keyring,
        recipientWrapPublicKey: Uint8Array.from(wrapKey.match(/../gu) ?? [], b => parseInt(b, 16)),
      })));
    },
  };
}

/**
 * The host took these lockboxes in the request that made the log. The session asks once, before the
 * page opens, which keys the host holds: that question is answered here, and every later one asked.
 * @param {{ lockboxPresence: import('@chronolog/peer-session/log-service').LogServiceApi['lockboxPresence'] }} host
 * @param {readonly Awaited<ReturnType<typeof sealGroupLockbox>>[]} lockboxes
 */
export async function answerFirstPresence(host, lockboxes) {
  const digest = async (/** @type {string} */ hex) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(hex))), b => b.toString(16).padStart(2, '0')).join('');
  const stored = new Set(await Promise.all(lockboxes.map(async l => `${l.group}@${l.epoch}:${await digest(l.recipientHex)}`)));
  const ask = host.lockboxPresence.bind(host);
  host.lockboxPresence = async (logId, request) => {
    host.lockboxPresence = ask;
    const { epochs } = request.body;
    return epochs.every(e => e.recipients.every(r => stored.has(`${e.group}@${e.epoch}:${r}`))) ? epochs.map(e => e.recipients) : ask(logId, request);
  };
}

/**
 * Keep the log's central-access keyring in step with what the host offers, as a device that may
 * admit on a private page. `offer` is the host's `centralAccess`: `{ keyring, wrapKey }` admits that
 * keyring (and retires any other), `null` (turned off, paranoid, public) removes every central
 * keyring, `undefined` (the host said nothing) changes nothing. Each removal rotates the page keys.
 * Returns `{ admitted, removed }`, or null when this device cannot act.
 * @param {LogApplicationSession} app
 * @param {CentralAccessOffer | null | undefined} offer
 * @returns {Promise<{ admitted: boolean, removed: string[] } | null>}
 */
export async function syncCentralAccess(app, offer) {
  if (offer === undefined || !app.isMember() || !app.can('admit')) return null;
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups?.size) return null;
  const current = centralKeyrings(app);
  const { keyring = '', wrapKey = '' } = offer ?? {};
  const valid = offered(offer) && app.admissionMode !== 'approval';
  let admitted = false;
  if (valid && !current.some(m => m.principalHex === keyring)) {
    await app.admitMember({ principalHex: keyring, role: CENTRAL_KEYRING_ROLE, keyringScope: CENTRAL_KEYRING_SCOPE, wrapKeyHex: wrapKey });
    // Seal it the keys now, as admitted: the host holds this keyring's secret and keys new devices
    // with it, so it must hold the page keys before any other device of the page is online
    await confirmMemberKeys(app, keyring).catch(() => {});
    admitted = true;
  }
  const removed = [];
  for (const m of current) {
    if (valid && m.principalHex === keyring) continue;
    await app.removeMember(m.principalHex);
    removed.push(m.principalHex);
  }
  return { admitted, removed };
}

/**
 * The host's central access route for a page (`GET|PUT|DELETE …/log/central-access`).
 * @param {string | URL} url
 * @param {typeof globalThis.fetch} [fetcher]
 * @returns {CentralAccessRoute}
 */
export function centralAccessRoute(url, fetcher = globalThis.fetch) {
  return async method => {
    const response = await fetcher(url, {
      method: method ?? 'GET', credentials: 'same-origin', cache: 'no-store',
      ...(method === 'PUT' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(data?.error?.message || `Central access failed (${response.status})`), { code: data?.error?.code ?? 'central_access' });
    return data;
  };
}

/**
 * Turn central access on or off for a page, as a device (or Home's keyring) that administers its
 * log: on asks the host for a keyring and admits it; off has the host forget its secret first,
 * then removes the keyring from the log (rotating the page keys). Returns the host's status.
 * @param {LogApplicationSession} app
 * @param {CentralAccessRoute} route
 * @param {boolean} on
 */
export async function setCentralAccess(app, route, on) {
  if (on) {
    const { offer } = await route('PUT');
    const keyring = offer?.keyring ?? '';
    if (KEY.test(keyring) && app.can('admit') && app.admissionMode !== 'approval') {
      // On only once the host holds the keyring's keys: admitted (or already on the log from an
      // earlier attempt that stopped part way), its lockboxes delivered and checked
      await settingUpKeyring(app, keyring, async () => {
        await syncCentralAccess(app, offer);
        if (centralKeyrings(app).some(m => m.principalHex === keyring)) await confirmMemberKeys(app, keyring);
      });
    } else await syncCentralAccess(app, offer ?? null);
  } else {
    await route('DELETE');
    await syncCentralAccess(app, null);
  }
  return route();
}
