import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { OwnerExtensions } from './log-admission.mjs';

export interface UpstreamReach {
  /** Makes the sandbox one upstream's log runs in (closing that log disposes it: never the page's own), and its builtins; default: the runtime's own. */
  readonly sandbox?: () => import('@chronolog/peer-session/log-service').QuickJsSandbox;
  readonly builtins?: unknown;
  /** How it reaches other pages (default: `fetch`). */
  readonly fetch?: typeof fetch;
}
/** `upstreams.list`, `files`, `add`, `update`, `remove` (contract/source-tools.mjs arguments) and `upstreams.start`. */
export declare function upstreamExtensions(app: LogApplicationSession, reach?: UpstreamReach): OwnerExtensions;
