import type {
  ApplicationSession,
  SignedTeamAuthorityGrant,
  SignedTeamAuthorityRevocation,
  TeamAuthorityChain,
  TeamAuthorityGrantPayload,
  TeamAuthorityPolicy,
  TeamAuthorityRevocationPayload,
  TeamAuthorityVerificationResult,
  TeamCustomPredicateSpec,
  TeamRoleMappingRule,
} from '@chronolog/peer-session/browser';

export {
  createTeamAuthorityGrant,
  endorseTeamAuthorityGrant,
  evaluateTeamAccessPolicy,
  revokeTeamAuthorityGrant,
  teamAuthorityGrantId,
  verifyTeamAuthorityChain,
} from '@chronolog/peer-session/browser';

export type {
  SignedTeamAuthorityGrant,
  SignedTeamAuthorityRevocation,
  TeamAuthorityChain,
  TeamAuthorityGrantPayload,
  TeamAuthorityPolicy,
  TeamAuthorityRevocationPayload,
  TeamAuthorityVerificationResult,
  TeamCustomPredicateSpec,
  TeamRoleMappingRule,
};

export declare function createTeamAuthorityBridge(
  session: ApplicationSession | null,
  options: {
    readonly teamLogId: string;
    readonly targetLogId: string;
    readonly teamHomeUrl?: string | null;
    readonly rules?: readonly TeamRoleMappingRule[];
    readonly paranoid?: boolean;
    readonly pollIntervalMs?: number;
    readonly fetcher?: typeof fetch;
    readonly evaluatePredicate?: (predicate: TeamCustomPredicateSpec, context: { readonly teamLogId: string; readonly targetLogId: string; readonly devicePublicKey: string }) => Promise<boolean> | boolean;
    readonly onUpdate?: (state: unknown) => void;
  },
): {
  readonly mode: 'hint-driven' | 'poll';
  readonly sourceId: string;
  readonly teamLogId: string;
  readonly targetLogId: string;
  readonly verifyMemberChain: (
    chain: TeamAuthorityChain,
    options?: { readonly devicePublicKey?: string; readonly requiredCapability?: string; readonly nowMs?: number },
  ) => Promise<{
    readonly verification: TeamAuthorityVerificationResult;
    readonly access: { readonly admitted: boolean; readonly reader: boolean; readonly writer: boolean; readonly publisher: boolean; readonly administrator: boolean; readonly scopes: readonly string[] };
  }>;
  readonly checkNow: () => Promise<void>;
  readonly snapshot: () => unknown;
  readonly stop: () => void;
};
