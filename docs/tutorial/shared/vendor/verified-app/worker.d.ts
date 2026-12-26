import type { LogApplicationSession } from '@chronolog/peer-session/log-service'
/** `verified` in a page's configuration: the app's module in Lean, its topic, and the topic of its releases. */
export interface Verified { readonly module: string; readonly topic: string; readonly releases: string }
export interface WorkerContext { readonly app: LogApplicationSession }
/** All that the tab may call, and what it is told (the app itself runs in a Worker apart from this one). */
export function verifiedApp(context: WorkerContext, verified: Verified): Promise<{
  readonly methods: Readonly<Record<string, (...args: never[]) => unknown>>
  subscribe(tell: (message: unknown) => void): () => void
  close(): void
}>
