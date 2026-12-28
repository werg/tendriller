// Zero-dependency Chronolog log helpers shared by Worker/session modules so they never pull the
// full `@chronolog/peer-session` root barrel (and its eager materializer/kernel/WASM chunks) into
// the Worker's initial static module graph.

import type { QuorumRequiredError } from '@chronolog/peer-session';
import type {
  DomainLogGenesis,
  LogApplicationSession,
  LogOwnerAccess,
  LogPrincipalIdentity,
} from '@chronolog/peer-session/log-service';
import { bytesToHex, hexToBytes as decodeHex } from '../contract/codec.ts';
import type { Caught } from '../contract/index-types.d.mts';

export type { DomainLogGenesis, LogApplicationSession, LogPrincipalIdentity, Caught };

/** Which attachments may call each owner method. */
export type OwnerAccess = Readonly<Record<string, LogOwnerAccess>>;
export type SignedFact = Parameters<LogApplicationSession['importFamilyFacts']>[0][number];
/** The authority registers a session folded. */
export type AuthorityRegisters = ReturnType<NonNullable<LogApplicationSession['session']['authority']>['latest']>['registers'];
export const ANYONE = '@anyone';
export const PAGE = 'page';
export const SIGNED_IN = '@signed-in';

export const accountSubject = (accountId: string): string => `acct:${accountId}`;

/**
 * The label of a domain's content: `public`, or the key group it is sealed to.
 */
export function domainLabel(
  record: { readonly privacy?: { readonly content?: 'public' | { readonly group: string } } } | undefined,
): string | undefined {
  if (record === undefined) return undefined;
  const content = record.privacy?.content;
  return content === 'public' ? 'public' : content?.group;
}

export function isQuorumRequired(err: unknown): err is QuorumRequiredError {
  return err instanceof Error && (err as Error & { code?: string }).code === 'AUTHORITY_QUORUM_REQUIRED';
}

export { bytesToHex };

export function hexToBytes(hex: string): Uint8Array {
  try {
    return decodeHex(hex);
  } catch {
    throw new Error('INVALID_HEX');
  }
}
