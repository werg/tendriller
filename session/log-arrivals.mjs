// Devices of a person's own account that joined while this device was away: which they are, how and
// when they got in, and which of them the person has already seen here. What was seen is kept in this
// device's own store, so nobody else, the host included, can mark a device as seen. On Home a device
// the person confirmed on another of their devices counts too: that confirmation is a write on
// Home's log, and it counts only if a device this one already trusts signed it.
import { assertionOf, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { inviteOfKeyring } from './log-invite-keyring.mjs';
import { registersOf } from './log-grants.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('@chronolog/peer-session').BytesStore} BytesStore */
/**
 * How a device got in: it signed in with its account, came with a keyring (the recovery code, Home,
 * a passkey, an invite link, the key the host keeps) or the trusted contacts, or a member's device
 * let it in (`by`).
 * @typedef {'account' | 'recovery' | 'home' | 'passkey' | 'invite' | 'central' | 'contacts' | 'device'} ArrivalWay
 */
/** @typedef {{ readonly way: ArrivalWay, readonly by?: string, readonly atMs: number | null }} Arrival */
/** @typedef {{ readonly known: readonly string[], readonly first: readonly string[] }} SeenDevices `first`: the devices found when this device opened the page for the first time, until the person has gone through them. Devices by the hash of their key. */

/** Normalize either a 64-hex PrincipalId or a raw ML-DSA-65 publicKeyHex to its 64-hex PrincipalId. */
const idOf = (/** @type {string} */ key) => principalOfSubject(deviceSubjectOf(key));
const seenKey = (/** @type {string} */ logId) => `tendriller/seen-devices/${logId}`;

/**
 * How and when each of `wanted` got in. A device whose joining lies before the checkpoint this
 * device started from is left out: the facts are not here.
 * @param {LogApplicationSession} app @param {ReadonlySet<string>} wanted
 * @returns {ReadonlyMap<string, Arrival>}
 */
export function arrivalsOf(app, wanted) {
  /** @type {Map<string, Arrival>} */
  const found = new Map();
  const authority = app.session.authority;
  if (!wanted.size || !authority) return found;
  /** @type {Map<string, string>} */
  const scopes = new Map(registersOf(app)?.keyringScopes ?? []);
  const contacts = app.guardians?.keyringHex ? idOf(app.guardians.keyringHex) : null;
  /** @type {{ readonly device: string, readonly signer: string, readonly relation: string, readonly atMs: number | null }[]} */
  const joins = [];
  for (const entry of authority.entries().values()) {
    const signer = entry.by;
    for (const statement of entry.says) {
      const a = assertionOf(statement);
      if (a?.relation === 'admit' && a.keyringScope !== undefined) scopes.set(a.principalHex, a.keyringScope);
      const device = a?.relation === 'join' || a?.relation === 'redeem' ? signer
        : a?.relation === 'admit' || a?.relation === 'approve_join' || a?.relation === 'recover' ? a.principalHex : null;
      if (a && device !== null && wanted.has(device)) joins.push({ device, signer, relation: a.relation, atMs: entry.head.at });
    }
  }
  const wayOf = (/** @type {typeof joins[number]} */ { signer, relation }) => {
    if (relation === 'recover' || signer === contacts) return { way: /** @type {const} */ ('contacts') };
    if (relation === 'redeem') return { way: /** @type {const} */ ('invite') };
    if (relation === 'join') return { way: /** @type {const} */ ('account') };
    const scope = scopes.get(signer);
    if (scope === undefined) return { way: /** @type {const} */ ('device'), by: signer };
    return { way: /** @type {ArrivalWay} */ (inviteOfKeyring(scope) !== null ? 'invite' : scope === 'recovery' || scope === 'home' || scope === 'central' ? scope : 'passkey') };
  };
  // The last one counts: a device may have been removed and come back
  joins.sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
  for (const join of joins) found.set(join.device, { ...wayOf(join), atMs: join.atMs });
  return found;
}

/**
 * Which devices the person has seen on this device.
 * @param {LogApplicationSession} app
 * @param {{ readonly store: Pick<BytesStore, 'get' | 'put'>, readonly home?: boolean }} options `home`: this is the person's Home, whose log holds the confirmations made on their other devices
 */
export function seenDevices(app, { store, home = false }) {
  const key = seenKey(app.logId);
  const read = async () => {
    const bytes = await store.get(key);
    return bytes ? /** @type {SeenDevices} */ (JSON.parse(new TextDecoder().decode(bytes))) : null;
  };
  /** @type {Promise<SeenDevices | null>} */
  let kept = read();
  kept.catch(() => {});
  const change = (/** @type {(seen: SeenDevices | null) => SeenDevices} */ next) => {
    // From the store, not from memory: another tab's worker may have written since
    const written = kept.catch(() => null).then(read).then(async before => {
      const value = next(before);
      await store.put(key, new TextEncoder().encode(JSON.stringify(value)));
      return value;
    });
    kept = written;
    written.catch(() => { kept = read(); kept.catch(() => {}); });
    return written;
  };
  /** Home's log, by the device that signed each confirmation. */
  const confirmedOnHome = () => (home ? /** @type {{ confirmed?: Readonly<Record<string, readonly string[]>> } | undefined} */ (app.topic('homeAccess'))?.confirmed ?? {} : {});
  return {
    /** What the person's devices confirmed on Home: with it, `unseen` may answer differently. */
    confirmed: confirmedOnHome,
    /**
     * The devices among `own` (the account's, without this one) the person has not seen here: `news`
     * joined since; `first` is what there was at the very first opening. `atOpening`: whom this
     * device found on the page as it opened. One that joined between that and this look is news.
     * @param {readonly string[]} own @param {ReadonlySet<string>} atOpening
     */
    async unseen(own, atOpening) {
      const ids = own.map(idOf), there = own.filter(key => atOpening.has(key)).map(idOf);
      const seen = await kept ?? await change(before => before ?? { known: there, first: there });
      const first = new Set(seen.first);
      // Those the person went through on this device, then those a trusted one confirmed on Home
      const trusted = new Set([/** @type {string} */ (idOf(app.publicKeyHex)), ...seen.known.filter(k => !first.has(k))]);
      const confirmed = new Map(Object.entries(confirmedOnHome()).map(([author, devices]) => [/** @type {string} */ (idOf(author)), devices.map(d => /** @type {string} */ (idOf(d)))]));
      for (const signer of trusted) for (const device of confirmed.get(signer) ?? []) trusted.add(device); // a Set visits what is added on the way
      const open = own.map((key, i) => ({ key, id: /** @type {string} */ (ids[i]) })).filter(d => !trusted.has(d.id));
      return { news: open.filter(d => !first.has(d.id)).map(d => d.key), first: open.filter(d => first.has(d.id)).map(d => d.key) };
    },
    /** The person knows these devices: keep that here, and on Home for their other devices. @param {readonly string[]} devices */
    async confirm(devices) {
      const now = new Set(devices.map(d => /** @type {string} */ (idOf(d))));
      await change(before => ({ known: [...new Set([...before?.known ?? [], ...now])], first: (before?.first ?? []).filter(k => !now.has(k)) }));
      const group = home ? app.groupOfTopic('homeAccess') : null;
      if (group === null || !app.holdsGroup(group) || !app.can('write')) return;
      await (await app.write('homeAccess', 'confirm', { command: 'confirm', arguments: { devices: [...now] } })).materialized();
    },
  };
}
