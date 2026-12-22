import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

export declare const FORK_SEED_MODULE: 'tendriller/fork-seed';
export declare const FORK_SEED_SOURCE: string;
export declare const FORK_TOPIC_MAX_BYTES: number;
export declare const FORK_MAX_BYTES: number;
export declare const FORK_MAX_CAS_NODES: number;
export declare const FORK_MAX_CAS_BYTES: number;
export declare function pullPublicCasFromParent(app: LogApplicationSession, options: {
  readonly parentUrl: string; readonly parentLogId: string; readonly roots: readonly string[]; readonly fetch?: typeof fetch;
}): Promise<void>;
/** What a copy of a page starts with: one seed command per topic the source device could read. */
export interface ForkSeed {
  readonly v: 1;
  readonly parentLogId: string;
  readonly familyRootLogId: string;
  /** Where the parent's family commands stood when it was copied: a copy that follows takes what comes after. */
  readonly familyPlace: FamilyPlace;
  readonly starter: 'state' | 'clean';
  readonly seeds: Readonly<Record<string, unknown>>;
  /** Topics of key groups the source device does not hold: they start empty. */
  readonly skipped: readonly string[];
  readonly parentUrl?: string;
  readonly publicCasRoots?: readonly string[];
  readonly publicBindings?: Readonly<Record<string, {
    readonly domain: string;
    readonly module: string;
    readonly exportName: string;
    readonly imports: Readonly<Record<string, string>>;
    readonly builtins: Readonly<Record<string, string>>;
    readonly config?: unknown;
  }>>;
}
/** A place in a log's family commands: per public domain, the last settled one taken. */
export type FamilyPlace = Readonly<Record<string, { readonly receivedAtMs: number; readonly factId: string }>>;
export interface SealedForkSeed { readonly v: 1; readonly key: unknown; readonly iv: string; readonly ct: Uint8Array }
type LogIdentity = { readonly publicKeyHex: string; readonly wrapPublicKey: Uint8Array; readonly wrapSecretKey: Uint8Array };
export declare function captureForkSeed(app: LogApplicationSession, options?: { readonly starter?: 'state' | 'clean'; readonly parentUrl?: string | null }): Promise<ForkSeed>;
export declare function sealForkSeed(seed: ForkSeed, wrapKeyHex: string, context: string): Promise<SealedForkSeed>;
export declare function openForkSeed(sealed: SealedForkSeed, identity: LogIdentity, context: string): Promise<ForkSeed>;
export declare function seedForkLog(app: LogApplicationSession, store: unknown, seed: ForkSeed | null, options: {
  readonly contentImports: (cas: unknown, imports: Record<string, string>) => Promise<Record<string, string>>;
  readonly parentUrl?: string | null;
  readonly fetch?: typeof fetch;
  /** Bind the parent's programs from the sources the seed carries (a device with no topics of its own). */
  readonly bindLayout?: boolean;
  readonly targetBindings?: readonly any[] | null;
}): Promise<{ readonly seeded: readonly string[]; readonly finish?: () => Promise<void> }>;
export declare function familyPlace(app: LogApplicationSession): FamilyPlace;
/** The genesis `origin` of a copy made from `seed`: its parent and fork family. */
export declare function forkOrigin(seed: ForkSeed): Promise<{ readonly parentLogId: string; readonly familyRootLogId?: string; readonly parentThroughMs: 0; readonly bootstrapDerivationHash: string; readonly forkMode: 'clean-fork' }>;
export type FamilyImportResult = { readonly factId: string; readonly ok: true; readonly known: boolean; readonly importId?: string } | { readonly factId: string; readonly ok: false; readonly code: string; readonly reason: string };
/** Admit another family page's signed commands as imports dated now (never refused as late); `admitAuthors` first admits each author this page does not let write. `ok` only for a command this page keeps; a refusal carries its code (`QUOTA`, `UNAUTHORIZED`, ...). */
export declare function importFamily(app: LogApplicationSession, facts: readonly unknown[], options?: { readonly admitAuthors?: boolean }): Promise<readonly FamilyImportResult[]>;
export declare function keepFollowPlace(store: unknown, logId: string, familyPlace: FamilyPlace): Promise<void>;
export interface FollowRound { readonly following: boolean; readonly reason?: string; readonly imported: number; readonly refused: number; readonly codes?: Readonly<Record<string, number>> }
export interface ParentFollower { follow(): Promise<FollowRound>; close(): Promise<void> }
/** Follow a public parent by reading its page log (`openPublicLog`) and importing its later family commands. */
export declare function parentFollower(app: LogApplicationSession, options: {
  readonly handoff: { readonly parentUrl: string; readonly parentLogId: string; readonly keepParentWriters?: boolean };
  readonly store: unknown;
  readonly fetch?: typeof fetch;
}): ParentFollower;
export declare function forkExtensions(app: LogApplicationSession, options?: { readonly configuration?: unknown; readonly store?: unknown; readonly fetch?: typeof fetch;
  /** Exports the private topics a copy carries (`fork.prepare`); without it a copy takes none. */
  readonly exportPrivateTopics?: unknown }): {
  readonly methods: Record<string, (...args: any[]) => unknown>;
  readonly access: Record<string, 'read' | 'write' | 'admin'>;
  /** Set on a copy that follows its parent (`forkHandoff.mode` 'open'), given the device's store. */
  readonly follower: ParentFollower | null;
};
export declare function receiveForkSeed(options: {
  readonly configuration: {
    readonly applicationId: string;
    readonly forkHandoff?: { readonly requestId: string; readonly sourceOrigin: string; readonly parentLogId: string; readonly mode: 'closed' | 'open'; readonly label: string; readonly starter: 'clean' | 'state' | 'follow' };
    readonly forkReceiverPresent?: boolean;
  };
  readonly identity: LogIdentity;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<ForkSeed>;
export declare function layoutDomains(layout: any, options: { readonly group: string; readonly newGroup: () => string; readonly privateLog?: boolean }): { readonly domains: any[]; readonly policies: { readonly group: string; readonly policy: any }[] };
export declare function publicAccessAssertions(options?: {
  readonly openRead?: boolean; readonly anyoneWrites?: boolean; readonly domains?: readonly any[];
  readonly existingRoles?: readonly any[] | null; readonly existingGrants?: readonly any[] | null; readonly includeDeciderGrant?: boolean;
}): any[];
