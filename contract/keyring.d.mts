import type { LogPrincipalIdentity } from '@chronolog/peer-session';
export type KeyringScope = 'account' | 'page' | 'recovery' | 'home';
export declare const KEYRING_SUBJECT: 'keyring';
export declare const KEYRING_LABEL: string;
/** The HKDF `info` every keyring derives under (`tendriller/keyring/v1`), salted with its log id. */
export declare const KEYRING_INFO: string;
/** A keyring's log identity on a log (Chronolog `deriveLogPrincipal`); the caller wipes its secret keys. */
export declare function keyringIdentity(secret: Uint8Array, logId: string, options?: { accountId?: string }): LogPrincipalIdentity;
/** A scope name (`account` by default); throws `KEYRING_SCOPE_INVALID` for any other. */
export declare function keyringScope(value?: unknown): KeyringScope;
/** A Home recovery enrollment's id: SHA-256 of the recovery keyring's public key (64 hex). */
export declare function recoveryEnrollmentId(publicKeyHex: string): Promise<string>;
