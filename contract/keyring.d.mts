import type { SigningIdentity } from '@chronolog/peer-session';

/** `account`: service passkey broker; `page`: page-origin passkey. */
export type KeyringScope = 'account' | 'page' | 'recovery' | 'home';
export declare const KEYRING_SCOPES: readonly KeyringScope[];
export declare const KEYRING_SUBJECT: 'keyring';
export declare const KEYRING_LABEL: string;
export interface KeyringKeys {
  readonly publicKey: string;
  readonly identity: SigningIdentity;
  readonly wrapKey: { readonly publicKey: string; readonly privateKey: Uint8Array };
  /** Zero the ML-KEM-768 seed. */
  wipe(): void;
}
/** PRF input of a page-scope passkey: SHA-256("tendriller/keyring/v1" ‖ logId). */
export declare function keyringPrfSalt(logId: string): Promise<Uint8Array>;
/** Derive a keyring's ML-DSA-65 and ML-KEM-768 keys from its 32-byte secret and the log id. */
export declare function deriveKeyringKeys(secret: Uint8Array, logId: string): Promise<KeyringKeys>;
/** The raw seeds of a keyring's keys, for a page log identity; the caller zeroes both. */
export declare function deriveKeyringSeeds(secret: Uint8Array, logId: string): Promise<{ signingSeed: Uint8Array; wrapSeed: Uint8Array }>;
/** A Home recovery enrollment's id: SHA-256 of the recovery keyring's public key (64 hex). */
export declare function recoveryEnrollmentId(publicKeyHex: string): Promise<string>;
export declare function isKeyringMember(member: unknown): boolean;
export declare function keyringScopeOf(member: unknown): KeyringScope;
/** The reader-only member record an administrator admits for a keyring. */
export declare function keyringMemberRecord(keys: KeyringKeys, scope?: KeyringScope): {
  readonly publicKey: string; readonly wrapKey: string; readonly subject: 'keyring'; readonly label: string;
  readonly scopes: readonly string[]; readonly reader: true; readonly writer: false; readonly administrator: false; readonly publisher: false;
};
/** Open the keyring's lockboxes in every flat envelope group, checked against each epoch's `keyCommitment`. */
export declare function openKeyringBoxes(keysState: unknown, keys: KeyringKeys, logId: string, getCas?: (hash: string) => Promise<Uint8Array | null>): Promise<{ readonly group: string; readonly epoch: number; readonly key: Uint8Array }[]>;
/** Sign ordinary attested admission + key delivery; with observed, deviceSigner signs only its own key receipt after verified self-admission. Null opBytes means every epoch box already exists. */
export declare function signKeyringAdmission(options: {
  readonly logId: string;
  readonly keys: KeyringKeys;
  readonly keysState: unknown;
  /** Public CAS bytes by hash (CAS lockbox sets and grant nodes of large groups); null when not held. */
  readonly getCas?: (hash: string) => Promise<Uint8Array | null>;
  readonly attestation?: unknown;
  readonly observed?: { readonly source: string; readonly generation: string };
  /** Required with observed; its public key must equal device.publicKey. */
  readonly deviceSigner?: SigningIdentity;
  readonly device: { readonly publicKey: string; readonly wrapKey?: string; readonly label?: string; readonly subject?: string };
  readonly grant: { readonly reader: boolean; readonly writer: boolean; readonly administrator: boolean; readonly publisher: boolean; readonly scopes?: readonly string[] };
  readonly now?: number | bigint;
}): Promise<{ readonly opBytes: Uint8Array | null; readonly exposures: readonly { readonly kind: string; readonly payload: unknown; readonly data: unknown }[]; readonly keys: { readonly group: string; readonly epoch: number; readonly key: Uint8Array }[] }>;
