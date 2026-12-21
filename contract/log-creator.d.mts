import type { LogPrincipalIdentity } from '@chronolog/peer-session';
/** `createLog` options naming `creator` and, when it signs in as one, its account (`genesis.creatorAccountId`). */
export declare function creatorOptions(creator: LogPrincipalIdentity, accountId?: string | null): { readonly creator: LogPrincipalIdentity };
