import type { ApplicationSession, AdmissionScheduleEntry, SigningIdentity, CreateLogGenesisOptions, ApplicationOwnerExtensions } from '@chronolog/peer-session';
import type { PageAuthorityConfig, PageBlueprint, PageFuelMode } from '../contract/blueprint-codec.mjs';
import type { CreatedPageGenesis, OwnerGrant, PrivateReducerSeed } from './admission.d.mts';
export { BLUEPRINT_FORMAT, validatePageBlueprint, type PageBlueprint, type PageBlueprintSchema } from '../contract/blueprint-codec.mjs';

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
