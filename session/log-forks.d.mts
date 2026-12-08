import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

export declare const FORK_SEED_MODULE: 'tendriller/fork-seed';
export declare const FORK_SEED_SOURCE: string;
export declare const FORK_TOPIC_MAX_BYTES: number;
export declare const FORK_MAX_BYTES: number;
/** What a copy of a page starts with: one seed command per topic the source device could read. */
export interface ForkSeed {
  readonly v: 1;
  readonly parentLogId: string;
  readonly starter: 'state' | 'clean';
  readonly seeds: Readonly<Record<string, unknown>>;
  /** Topics of key groups the source device does not hold: they start empty. */
  readonly skipped: readonly string[];
}
export interface SealedForkSeed { readonly v: 1; readonly key: unknown; readonly iv: string; readonly ct: Uint8Array }
type LogIdentity = { readonly publicKeyHex: string; readonly wrapPublicKey: Uint8Array; readonly wrapSecretKey: Uint8Array };
export declare function captureForkSeed(app: LogApplicationSession, options?: { readonly starter?: 'state' | 'clean'; readonly sqliteDriver?: unknown }): Promise<ForkSeed>;
export declare function sealForkSeed(seed: ForkSeed, wrapKeyHex: string, context: string): Promise<SealedForkSeed>;
export declare function openForkSeed(sealed: SealedForkSeed, identity: LogIdentity, context: string): Promise<ForkSeed>;
export declare function seedForkLog(app: LogApplicationSession, store: unknown, seed: ForkSeed | null, options: { readonly contentImports: (cas: unknown, imports: Record<string, string>) => Promise<Record<string, string>> }): Promise<{ readonly seeded: readonly string[]; readonly finish?: () => Promise<void> }>;
export declare function forkExtensions(app: LogApplicationSession, options?: { readonly configuration?: unknown; readonly sqliteDriver?: unknown }): {
  readonly methods: Record<string, (...args: any[]) => unknown>;
  readonly access: Record<string, 'read' | 'write'>;
};
