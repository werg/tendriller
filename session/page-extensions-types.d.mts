// Canonical RPC table for page owner `extensions.call(name, args)` methods served by page Workers
// and native owners (`serveLogApplication`), derived directly from the owner extension providers so
// parameter tuples and return types stay in lockstep with their implementations without duplicating
// domain types.

import type { ApplicationDefinition } from '@chronolog/peer-session';
import type { stopExtensions } from '../contract/page-stops.ts';
import type { privateReleaseExtensions } from '../contract/private-publication.ts';
import type {
  admissionExtensions,
  contentExtensions,
  groupExtensions,
  pageOwnerExtensions,
} from './log-admission.ts';
import type { bindingExtensions } from './log-bindings.ts';
import type { builtinExtensions } from './log-builtins.ts';
import type { forkExtensions } from './log-forks.ts';
import type { governanceExtensions } from './log-governance.ts';
import type { homeExtensions } from './log-home.ts';
import type { nameExtensions } from './log-names.ts';
import type { logPeerExtensions } from './log-peers.ts';
import type { recoveryExtensions } from './log-recovery.ts';
import type { refusalExtensions } from './log-refusals.ts';
import type { shownExtensions } from './log-shown.ts';
import type { sourceExtensions } from './log-source.ts';
import type { upstreamExtensions } from './log-upstreams.ts';
import type { branchExtensions } from './publication.ts';

type RpcEntry<F extends (...args: never[]) => unknown> = {
  readonly args: Readonly<Parameters<F>>;
  readonly result: Awaited<ReturnType<F>>;
};

type RpcMap<M> = {
  readonly [K in keyof M]: M[K] extends (...args: never[]) => unknown ? RpcEntry<M[K]> : never;
};

type CheckpointMethods = Pick<
  ReturnType<typeof pageOwnerExtensions>['methods'],
  'log.checkpoint' | 'log.checkpointStatus' | 'log.perfCounters'
>;

type HomeOnlyMethods = Omit<
  ReturnType<typeof homeExtensions>['methods'],
  'recovery.setup' | 'recovery.clear' | 'recovery.complete'
>;

/** Page owner OS helper RPCs served by `servePageWorker` (`docs/tutorial/shared/helpers/page-worker.ts`). */
export interface OsPageExtensionMethods {
  readonly 'os.prefetchShell': {
    readonly args: readonly [
      options?: {
        readonly osTopic?: string;
        readonly vfsTopic?: string;
        readonly driveDirs?: readonly string[];
        readonly warmWorker?: boolean;
      },
    ];
    readonly result: unknown;
  };
  readonly 'os.prefetchProcess': {
    readonly args: readonly [request: Readonly<Record<string, unknown>>];
    readonly result: unknown;
  };
  readonly 'os.installWasiTool': {
    readonly args: readonly [
      request?: {
        readonly name?: string;
        readonly operationId?: string;
        readonly bytes?: Uint8Array;
        readonly description?: string;
        readonly osTopic?: string;
        readonly domain?: string;
        readonly [key: string]: unknown;
      },
    ];
    readonly result: { readonly name: string; readonly ref: string; readonly [key: string]: unknown };
  };
}

/**
 * Canonical map of all page owner `extensions.call(name, args)` RPC methods:
 * `privatePub.*`, `admission.*`, `releases.notices`, `governance.*`, `groups.*`, `branches.*`,
 * `forks.*`, `page.*`, `source.*`, `list.*`, `upstreams.*`, `peers.*`, `log.*`, `app.definition`,
 * `content.*`, `recovery.*`, `builtins.*`, `shown.*`, `refusals.*`, `name.*`, `hostKeys.*`,
 * `home*.*`, and `os.*`.
 */
export type PageExtensionMethods =
  & RpcMap<ReturnType<typeof privateReleaseExtensions>['methods']>
  & RpcMap<ReturnType<typeof admissionExtensions>['methods']>
  & RpcMap<ReturnType<typeof governanceExtensions>['methods']>
  & RpcMap<ReturnType<typeof bindingExtensions>['methods']>
  & RpcMap<CheckpointMethods>
  & RpcMap<ReturnType<typeof groupExtensions>['methods']>
  & RpcMap<ReturnType<typeof sourceExtensions>['methods']>
  & RpcMap<ReturnType<typeof upstreamExtensions>['methods']>
  & RpcMap<ReturnType<typeof contentExtensions>['methods']>
  & RpcMap<ReturnType<typeof recoveryExtensions>['methods']>
  & RpcMap<ReturnType<typeof nameExtensions>['methods']>
  & RpcMap<ReturnType<typeof refusalExtensions>['methods']>
  & RpcMap<ReturnType<typeof shownExtensions>['methods']>
  & RpcMap<ReturnType<typeof stopExtensions>['methods']>
  & RpcMap<Required<ReturnType<typeof builtinExtensions>['methods']>>
  & RpcMap<ReturnType<typeof forkExtensions>['methods']>
  & RpcMap<ReturnType<typeof logPeerExtensions>['methods']>
  & RpcMap<ReturnType<typeof branchExtensions>['methods']>
  & RpcMap<HomeOnlyMethods>
  & OsPageExtensionMethods
  & {
    readonly 'app.definition': {
      readonly args: readonly [];
      readonly result: ApplicationDefinition | null;
    };
  };

/**
 * Strongly-typed page owner extension client: known RPC names check argument tuples and infer
 * exact return types from `PageExtensionMethods`, while custom/dynamic names remain callable via
 * the generic fallback overload (also keeping structural compatibility with
 * `RemoteLogApplication['extensions']`).
 */
export interface TypedPageExtensions {
  call<K extends keyof PageExtensionMethods>(
    name: K,
    args?: PageExtensionMethods[K]['args'],
  ): Promise<PageExtensionMethods[K]['result']>;
  call<R = unknown>(name: string & {}, args?: readonly unknown[]): Promise<R>;
  subscribe?(listener: (message: unknown) => void): () => void;
}
