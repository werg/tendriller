import type { LogApplicationSession } from '@chronolog/peer-session/log-service'
/** `verified` in a page's configuration: the app's module in Lean, the topic that has its rules, and the one that takes its releases. */
export interface Verified { readonly module: string; readonly topic: string; readonly releases: string }
/** All that the tab may call, and what it is told. */
export function verifiedApp(context: { readonly app: LogApplicationSession }, verified: Verified): Promise<{
  readonly methods: Readonly<Record<string, (...args: never[]) => unknown>>
  subscribe(tell: (message: unknown) => void): () => void
  close(): void
}>
