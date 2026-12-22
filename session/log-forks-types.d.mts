// The types of session/log-forks.mjs, which exports each of them under the same name.
import type { DomainLogGenesis, LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { KeyEnvelope } from '../contract/key-envelope.mjs';
import type { CapturedRelease } from '../contract/private-publication.mjs';
import type { WireContracts } from './browser-forks.mjs';
import type { KeyGroupPolicy } from './log-groups.mjs';

/** A topic's program and configuration as a copy binds it again. */
export interface ForkBinding {
  readonly domain: string;
  readonly module: string;
  readonly exportName: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly builtins: Readonly<Record<string, string>>;
  readonly interpreter?: string;
  readonly initialState?: unknown;
  readonly config?: unknown;
}

/** A SQLite topic's database as its schema and rows; `rebuild` names the external-content virtual tables. */
export interface DatabaseDump {
  readonly schema: readonly string[];
  readonly tables: readonly { readonly name: string; readonly columns: readonly string[]; readonly rows: readonly (readonly unknown[])[] }[];
  readonly rebuild: readonly string[];
}

/** The `seed` command one topic starts with: its state, or its database and the rest of its state. */
export type ForkTopicSeed =
  | { readonly command: 'seed'; readonly kind: 'json'; readonly state: unknown }
  | ({ readonly command: 'seed'; readonly kind: 'sql'; readonly rest: Readonly<Record<string, unknown>> } & DatabaseDump);

/** A domain of a private page's layout: the page's own (`page`), or a declared group's with its policy. */
export interface ForkLayoutDomain {
  readonly domain: string;
  readonly isDefaultDomain: boolean;
  readonly topics: readonly string[];
  readonly page?: true;
  readonly policy?: KeyGroupPolicy;
}

/** A private page's domains, bindings and program sources (by hash), for a copy that knows no topics. */
export interface ForkLayout {
  readonly domains: readonly ForkLayoutDomain[];
  readonly bindings: Readonly<Record<string, ForkBinding>>;
  readonly modules: Readonly<Record<string, Uint8Array | { readonly bytes: Uint8Array; readonly links: readonly string[] }>>;
}

/** A place in a log's family commands: per public domain, the last final one taken. */
export type FamilyPlace = import('./log-public-reader.mjs').FamilyPlace;

/** What a copy of a page starts with: one seed command per topic the source device could read. */
export interface ForkSeed {
  readonly v: 1;
  readonly parentLogId: string;
  readonly familyRootLogId: string;
  /** Where the parent's family commands stood when it was copied: a copy that follows takes what comes after. */
  readonly familyPlace: FamilyPlace;
  readonly starter: 'state' | 'clean';
  readonly seeds: Readonly<Record<string, ForkTopicSeed>>;
  /** Topics of key groups the source device does not hold: they start empty. */
  readonly skipped: readonly string[];
  /** A private page's app, opened here and sealed again by the copy's owner. */
  readonly releases?: readonly CapturedRelease[];
  readonly layout?: ForkLayout;
  readonly parentUrl?: string;
  readonly publicCasRoots?: readonly string[];
  readonly publicBindings?: Readonly<Record<string, ForkBinding>>;
  /** Public content the parent's host does not hold yet (deflated bodies). */
  readonly inlineCas?: readonly { readonly hash: string; readonly bytes: Uint8Array }[];
  readonly publicAccess?: { readonly openRead?: boolean; readonly anyoneWrites?: boolean };
}

/** A seed kept on the device until every topic is seeded, with what is done. */
export type PendingForkSeed = Omit<ForkSeed, 'releases'> & {
  releases?: readonly CapturedRelease[];
  done?: readonly string[];
  publicAccessApplied?: boolean;
};

export interface SealedForkSeed {
  readonly v: 1;
  readonly key: KeyEnvelope;
  readonly iv: string;
  readonly ct: Uint8Array;
}

/** What opening a sealed seed needs of a device's log identity. */
export interface ForkIdentity {
  readonly publicKeyHex: string;
  readonly wrapPublicKey: Uint8Array;
  readonly wrapSecretKey: Uint8Array;
}

export interface CaptureForkOptions {
  readonly starter?: 'state' | 'clean';
  readonly parentUrl?: string | null;
  readonly publicWrite?: boolean;
  /** Anyone reads the copy (implied by `publicWrite`): what only a key group reads stays out of it. */
  readonly publicCopy?: boolean;
  readonly cleanWindows?: boolean;
  readonly desktopMeta?: object | null;
  /** States to copy in place of the log's, by topic. */
  readonly topicOverrides?: Readonly<Record<string, unknown>> | null;
}

/** A binding of the copy's own app, as `bindTopics` takes it. */
export type TopicBindParams = Parameters<LogApplicationSession['session']['bindTopics']>[0][number];

export interface SeedForkOptions {
  readonly contentImports: (cas: LogApplicationSession['cas'], imports: Record<string, string>) => Promise<Record<string, string>>;
  readonly parentUrl?: string | null;
  readonly fetch?: typeof fetch;
  /** Bind the parent's programs from the sources the seed carries (a device with no topics of its own). */
  readonly bindLayout?: boolean;
  readonly targetBindings?: readonly TopicBindParams[] | null;
}

export interface PublicAccessOptions {
  readonly openRead?: boolean;
  readonly anyoneWrites?: boolean;
  readonly domains?: readonly { readonly domain: string; readonly privacy?: Partial<DomainLogGenesis['domains'][number]['privacy']> }[];
  readonly existingRoles?: readonly { readonly name: string }[] | null;
  readonly existingGrants?: readonly { readonly subject: string; readonly role: string; readonly target: string }[] | null;
  readonly includeDeciderGrant?: boolean;
}

/** One imported family command: `ok` only when this page keeps it; a refusal carries its code (`QUOTA`, `UNAUTHORIZED`, ...). */
export type FamilyImportResult = Awaited<ReturnType<LogApplicationSession['importFamilyFacts']>>[number];

export interface FollowRound {
  readonly following: boolean;
  readonly reason?: string;
  readonly imported: number;
  readonly refused: number;
  readonly codes?: Readonly<Record<string, number>>;
}
export interface ParentFollower {
  follow(): Promise<FollowRound>;
  close(): Promise<void>;
}

/** The parent a copy follows; `keepParentWriters` admits its writers here. */
export type FollowedParent = { readonly parentUrl: string; readonly parentLogId: string; readonly keepParentWriters?: boolean };

/** What the forks code reads of a page's `configuration.json`. */
export interface ForkConfiguration {
  readonly page_url?: string;
  readonly privateLog?: boolean;
  readonly applicationId?: string;
  readonly forkHandoff?: WireContracts['pageForkHandoff'] | null;
  readonly forkReceiverPresent?: boolean;
}

/** A target device's request for a copy (`page.branch.prepare`). */
export interface ForkPrepareRequest {
  readonly requestId: string;
  readonly publicKey: string;
  readonly wrapKey: string;
  readonly mode?: string;
  readonly starter?: 'state' | 'clean' | 'follow';
  readonly publicWrite?: boolean;
  readonly publicRead?: boolean;
  readonly cleanWindows?: boolean;
  readonly carryPrivateState?: boolean;
  readonly desktopMeta?: object | null;
}
export interface PreparedFork {
  readonly sealed: SealedForkSeed;
  readonly skipped: readonly string[];
  readonly parentLogId: string;
  readonly familyPlace: FamilyPlace;
}
