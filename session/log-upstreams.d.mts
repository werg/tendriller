import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { OwnerExtensions } from './log-admission.mjs';

export interface UpstreamReach {
  /** The sandbox and builtins this device runs programs in; default: the runtime's own. */
  readonly sandbox?: unknown;
  readonly builtins?: unknown;
  /** How it reaches other pages (default: `fetch`). */
  readonly fetch?: typeof fetch;
}
/** `upstreams.list`, `files`, `add`, `update`, `remove` (contract/source-tools.mjs arguments) and `upstreams.start`. */
export declare function upstreamExtensions(app: LogApplicationSession, reach?: UpstreamReach): OwnerExtensions;
