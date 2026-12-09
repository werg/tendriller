export type KeyringScope = 'account' | 'page' | 'recovery' | 'home';
export declare const KEYRING_SUBJECT: 'keyring';
export declare const KEYRING_LABEL: string;
/** The raw seeds of a keyring's keys, for a page log identity; the caller zeroes both. */
export declare function deriveKeyringSeeds(secret: Uint8Array, logId: string): Promise<{ signingSeed: Uint8Array; wrapSeed: Uint8Array }>;
/** A scope name (`account` by default); throws `KEYRING_SCOPE_INVALID` for any other. */
export declare function keyringScope(value?: unknown): KeyringScope;
/** A Home recovery enrollment's id: SHA-256 of the recovery keyring's public key (64 hex). */
export declare function recoveryEnrollmentId(publicKeyHex: string): Promise<string>;
