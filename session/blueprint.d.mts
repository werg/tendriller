import type { ConsensusContract } from '@chronolog/peer-session/settlement';
import type { ApplicationSession, AdmissionScheduleEntry, SigningIdentity, LogGenesis, CreateLogGenesisOptions, SessionCasNode, RuntimeManifest, ApplicationOwnerExtensions } from '@chronolog/peer-session';
import type { CreatedPageGenesis, OwnerGrant, PageAuthorityConfig, PageFuelMode, PrivateReducerSeed } from './admission.d.mts';

export declare const BLUEPRINT_FORMAT: 'tendriller-page-blueprint/v2';

export interface PageBlueprintSchema {
  readonly topic: string;
  readonly statements: readonly string[];
  readonly policies: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly allowUserDdl: boolean;
}

export interface PageBlueprint {
  readonly format: typeof BLUEPRINT_FORMAT;
  readonly createdAt: string;
  readonly meta: {
    readonly title: string;
    readonly description: string;
    readonly privateLog: boolean;
    readonly authorityHint: PageAuthorityConfig;
  };
  readonly interpretation: NonNullable<LogGenesis['interpretation']>;
  readonly executionEnvironment?: LogGenesis['executionEnvironment'];
  readonly seals?: {readonly reducers: readonly string[]; readonly paths: readonly {readonly topic: '$reducers'; readonly path: 'runtime'; readonly mode: 'frozen'}[]};
  /** Source policy only. Import creates a new owner at epoch zero and inherits no settlement evidence. */
  readonly consensus?: ConsensusContract;
  readonly limits: LogGenesis['limits'];
  readonly fuel: PageFuelMode;
  readonly reducers: {
    readonly runtime: RuntimeManifest;
    readonly imports: Readonly<Record<string, string>>;
    readonly topics: NonNullable<CreateLogGenesisOptions['topics']>;
    readonly privateTopics: readonly string[];
    readonly privateImports: readonly string[];
    readonly casModules: readonly { readonly hash: string; readonly bytesBase64: string; readonly partition: 'public' | 'private' }[];
  };
  readonly schemas: readonly PageBlueprintSchema[];
  readonly publication: {
    readonly entry: string;
    readonly files: readonly { readonly path: string; readonly hash: string; readonly size: number; readonly type: string }[];
  } | null;
}

export declare function exportPageBlueprint(
  session: ApplicationSession | { readonly extensions: { call(name: string, args: readonly unknown[], options?: { readonly timeoutMs?: number }): Promise<unknown> } },
  options?: {
    readonly title?: string;
    readonly description?: string;
    readonly includeSchema?: boolean;
    readonly includePublication?: boolean;
    /** Intentionally share hidden source/configuration. These can contain secrets; data and keys remain excluded. */
    readonly includePrivatePrograms?: boolean;
    readonly wasmModule?: WebAssembly.Module;
  },
): Promise<PageBlueprint>;

export declare function validatePageBlueprint(blueprint: unknown): {
  readonly moduleBytesByHash: Map<string, Uint8Array>;
  readonly casNodes: readonly SessionCasNode[];
};

export type BlueprintMigration = { readonly topic: string; readonly input: Record<string, unknown> };

export declare function preparePageBlueprint(blueprint: PageBlueprint, options?: {
  readonly privateLog?: boolean;
  readonly authority?: PageAuthorityConfig;
  readonly consensus?: CreateLogGenesisOptions['consensus'] | null;
}): {
  readonly options: Required<Pick<CreateLogGenesisOptions, 'privateLog' | 'interpretation' | 'runtime' | 'limits' | 'bundle' | 'topics'>> & {
    readonly consensus?: CreateLogGenesisOptions['consensus'];
    readonly executionEnvironment?: CreateLogGenesisOptions['executionEnvironment'];
    readonly seals?: CreateLogGenesisOptions['seals'];
    readonly fuel: PageFuelMode;
    readonly authority?: PageAuthorityConfig;
    readonly privateReducerSeed?: PrivateReducerSeed;
  };
  readonly initialMigrations: readonly BlueprintMigration[];
};

export declare function createGenesisFromBlueprint(options: {
  readonly blueprint: PageBlueprint;
  readonly identity: SigningIdentity;
  readonly wrapKey: string;
  readonly hostKey?: string;
  readonly accounts?: readonly string[];
  readonly ownerGrant?: OwnerGrant | 'reader' | 'writer' | 'admin';
  readonly authority?: PageAuthorityConfig;
  readonly consensus?: CreateLogGenesisOptions['consensus'] | null;
  readonly admission?: null;
  readonly privateLog?: boolean;
  readonly admissionSchedule?: readonly AdmissionScheduleEntry[];
  readonly seals?: CreateLogGenesisOptions['seals'];
  readonly fuel?: PageFuelMode;
}): Promise<CreatedPageGenesis & {
  readonly initialMigrations: readonly BlueprintMigration[];
}>;

export declare function createBlueprintOwnerExtensions(session: ApplicationSession, options?: { readonly wasmModule?: WebAssembly.Module }): ApplicationOwnerExtensions;
