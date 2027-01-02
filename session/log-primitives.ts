// Zero-dependency Chronolog log helpers shared by Worker/session modules so they never pull the
// full `@chronolog/peer-session` root barrel (and its eager materializer/kernel/WASM chunks) into
// the Worker's initial static module graph.

import { ROOT } from '../contract/topic-readers.ts';
import type {
  DomainLogGenesis,
  LogApplicationSession,
  LogOwnerAccess,
  LogPrincipalIdentity,
  RuleAsksError,
} from '@chronolog/peer-session/log-service';
import { bytesToHex, hexToBytes as decodeHex } from '../contract/codec.ts';
import type { Caught } from '../contract/index-types.d.mts';

/** A domain of a log as it stands (`LogSession.domains`). */
export type DomainRecord = LogApplicationSession['session']['domains'][number];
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
  record: { readonly privacy?: Partial<DomainRecord['privacy']> } | undefined,
): string | undefined {
  if (record === undefined) return undefined;
  const content = record.privacy?.content;
  return content === 'public' ? 'public' : content?.group;
}

export { allPublic, publicParts, readersOf, ROOT, somePublic } from '../contract/topic-readers.ts';

/** The log's declared key groups as they stand (`tendril.json` "groups"): each is the topic of its label and all below it. */
export function groupDomains(session: LogApplicationSession['session']): { readonly label: string; readonly group: string }[] {
  const page = domainLabel(session.domains.find(d => d.domain === ROOT));
  return session.domains.flatMap(d => {
    const group = domainLabel(d);
    return d.domain === ROOT || group === undefined || group === 'public' || group === page ? [] : [{ label: d.domain, group }];
  });
}

/** The topics with a program that are in the domain beginning at `domain`. */
export const topicsIn = (session: LogApplicationSession['session'], domain: string): string[] =>
  [...session.authority?.latest().registers.bindings.keys() ?? []].filter(topic => session.domainOf(topic) === domain).sort();

/** Whether `err` is a change that a rule of the log asks the agreement of others for (Chronolog's `asksRules`). */
export function asksRules(err: unknown): err is RuleAsksError {
  return err instanceof Error && (err as Error & { code?: string }).code === 'AUTHORITY_RULE_ASKS';
}

export { bytesToHex };

export function hexToBytes(hex: string): Uint8Array {
  try {
    return decodeHex(hex);
  } catch {
    throw new Error('INVALID_HEX');
  }
}
