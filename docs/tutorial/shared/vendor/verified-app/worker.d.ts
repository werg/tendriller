import type { LogApplicationSession } from '@chronolog/peer-session/log-service'
/** `verified` in a page's configuration: the app's module in Lean, its topic or ledger flag, and the release topic. */
export interface Verified {
  readonly module: string
  readonly topic?: string
  readonly ledger?: boolean
  readonly releases: string
}
/** All that the tab may call, and what it is told. */
export function verifiedApp(context: { readonly app: LogApplicationSession }, verified: Verified, world?: unknown): Promise<{
  readonly methods: Readonly<Record<string, (...args: never[]) => unknown>>
  subscribe(tell: (message: unknown) => void): () => void
  close(): void
}>
export function serveGuardPort(port: MessagePort, guard: unknown): () => void
export function createAppWorkerHost(port: MessagePort): unknown
export function localVerified(verified: { readonly code: string }, load: (code: string) => Promise<unknown>): unknown
