import type { ConsensusContract } from '@chronolog/peer-session/settlement';
import type { LogGenesis, CreateLogGenesisOptions, RuntimeManifest, SessionCasNode } from '@chronolog/peer-session';

export declare const BLUEPRINT_FORMAT: 'tendriller-page-blueprint/v2';
export declare const BLUEPRINT_CAS_LIMITS: Readonly<{ maxNodes: number; maxBytes: number }>;
export declare const BLUEPRINT_IMPORT_BODY_BYTES: number;

/** Deterministic execution budget policies. */
export type PageFuelMode = 'metered' | 'trusted';

export type PageAuthorityConfig =
  | { readonly mode: 'attested' }
  | { readonly mode: 'multisig'; readonly signers?: readonly string[]; readonly threshold?: number }
  | { readonly mode: 'open'; readonly openRead?: boolean; readonly openWrite?: boolean };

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

export declare function bytesToBase64(bytes: Uint8Array): string;

export declare function validatePageBlueprint(blueprint: unknown): {
  readonly moduleBytesByHash: Map<string, Uint8Array>;
  readonly casNodes: readonly SessionCasNode[];
};

export declare function assertPageBlueprintScope(blueprint: PageBlueprint, privateLog?: boolean): void;
