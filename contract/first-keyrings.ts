// The keyrings a page log starts with, whoever makes it (an owner's browser, an agent program, or the
// host for a hosted MCP connection): the host's central access and the owner's Home. They are on
// the log from its first fact and get the page's keys in the request that makes it, so the page never
// exists without a way in for the owner's other devices.
import { admitKeyringAs, preloadMLDSA65, preloadRights, preloadStateTree, principalOfSubject } from '@chronolog/peer-session';
import { deviceSubjectOf, evaluateLogAuthority, groupAdmits, sealGroupLockbox } from '@chronolog/peer-session/log-service';
import type { AuthorityAssertion, LogPrincipalIdentity, LogServiceApi } from '@chronolog/peer-session/log-service';
import type { LogEntry } from '@chronolog/peer-session';
import { bytesToHex } from './codec.ts';
import { sealKeyBytes } from './key-envelope.ts';
import type { KeyEnvelope } from './key-envelope.ts';
import { HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, homeInboxId, keyringIdentity } from './keyring.ts';

type OpenLogParams = Parameters<LogServiceApi['openLog']>[0];
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../gu) ?? [], b => parseInt(b, 16));

/** A keyring that is on a log from its first entry: its public keys, and what admits it there. */
export interface FirstKeyring {
  readonly keyring: string;
  readonly wrapKey: string;
  readonly assertions: readonly AuthorityAssertion[];
}

/**
 * For the request that makes a log: the first keys of its groups, sealed to a keyring that is on it
 * from its first entry, of each group whose policy admits it. The page then never exists without a
 * way in for the owner's other devices, whatever becomes of the one that made it.
 */
export async function firstLockboxes(
  { genesis, entries }: { readonly genesis: OpenLogParams['genesis']; readonly entries?: readonly LogEntry[] },
  keyrings: readonly FirstKeyring[],
  keys: readonly { readonly group: string; readonly key: Uint8Array }[],
) {
  if (!keyrings.length) return [];
  await Promise.all([preloadMLDSA65(), preloadStateTree(), preloadRights()]);
  const { registers } = evaluateLogAuthority(genesis, entries ?? []);
  return Promise.all(keyrings.flatMap(({ keyring, wrapKey }) => {
    const id = principalOfSubject(deviceSubjectOf(keyring));
    return keys.filter(k => groupAdmits(genesis, registers, k.group, id)).map(k => sealGroupLockbox({
      logId: genesis.logId, group: k.group, epochKey: k.key, recipientHex: id, recipientWrapPublicKey: hexBytes(wrapKey),
    }));
  }));
}

/** The public keys of the keyring the host keeps for the page; `untilLinked`: only until the owner's Home opens the page. */
export interface CentralAccessOffer {
  readonly keyring?: string;
  readonly wrapKey?: string;
  readonly untilLinked?: boolean;
}

/** The scope the central access keyring is admitted under (`keyring:central` names it). */
export const CENTRAL_KEYRING_SCOPE = 'central';
export const CENTRAL_KEYRING_ROLE = 'courier';
export const KEY = /^[0-9a-f]{3904}$/u;
export const WRAP_KEY = /^[0-9a-f]{2368}$/u;

/** Whether the host offers a keyring. */
export const offered = (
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

export interface HomeSealRef {
  readonly keyring: string;
  readonly inbox: string;
}

export interface HomeSeal extends HomeSealRef {
  readonly box: KeyEnvelope;
}

export const HOME_SEAL_DOMAIN = 'tendriller/home-keyring/v1';

export const sealContext = (logId: string, keyringHex: string): string => JSON.stringify([logId, keyringHex]);
/** A keyring's secret, sealed to Home's inbox key for the host to keep. */
export const sealHomeKeyring = (homeInbox: string, secret: Uint8Array, logId: string, keyringHex: string): Promise<KeyEnvelope> =>
  sealKeyBytes(homeInbox, secret, HOME_SEAL_DOMAIN, sealContext(logId, keyringHex));

/**
 * A keyring's log identity from its secret on this log; the caller wipes it.
 */
export async function homeKeyringIdentity(secret: Uint8Array, logId: string): Promise<LogPrincipalIdentity> {
  return keyringIdentity(secret, logId);
}
export const wipeKeyring = (keyring: LogPrincipalIdentity): void => {
  keyring.signingSeed.fill(0);
  keyring.wrapSecretKey.fill(0);
};

/**
 * Home's keyring for a log that is being made, on it from its first entry, with the seal the host
 * keeps beside the log (null: Home has published no inbox key). It gets the page's keys in the
 * request that makes the log (`firstLockboxes`), which carries the seal too: Home opens the page
 * from its first moment.
 */
export async function firstHomeKeyring(
  homeInbox: string | null | undefined,
  logId: string,
): Promise<(FirstKeyring & { readonly seal: HomeSeal }) | null> {
  if (typeof homeInbox !== 'string' || !WRAP_KEY.test(homeInbox)) return null;
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let identity: LogPrincipalIdentity | undefined;
  try {
    identity = await homeKeyringIdentity(secret, logId);
    const keyring = identity.publicKeyHex;
    const wrapKey = bytesToHex(identity.wrapPublicKey);
    const [inbox, box] = await Promise.all([
      homeInboxId(homeInbox),
      sealHomeKeyring(homeInbox, secret, logId, keyring),
    ]);
    const principalHex = principalOfSubject(deviceSubjectOf(keyring));
    return {
      keyring,
      wrapKey,
      seal: { keyring, inbox, box },
      assertions: [
        ...admitKeyringAs(principalHex, HOME_KEYRING_ROLE, HOME_KEYRING_SCOPE, false),
        { relation: 'member_wrap_key', principalHex, wrapKeyHex: wrapKey },
      ],
    };
  } finally {
    secret.fill(0);
    if (identity) wipeKeyring(identity);
  }
}

