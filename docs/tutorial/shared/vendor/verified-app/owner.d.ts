import type { UiTheme } from './tab.js'
import type { Verified } from './worker.js'
export interface Files { readonly rules: string; readonly spec: Uint8Array; readonly release: Uint8Array; /** lean-program.wasm */ readonly checker: Uint8Array; /** ledger.wasm, for an app with money. */ readonly ledger?: Uint8Array }
export interface Told {
  /** For `log.bind`. */
  readonly bind: { readonly sources: Readonly<Record<string, string>>; readonly packages: readonly { readonly specifier: string; readonly ref: string; readonly nodes: readonly { readonly hash: string; readonly bytes: Uint8Array }[] }[]; readonly topics: Readonly<Record<string, { readonly module: string; readonly config: unknown }>> }
  /** The command that hands the release in, once these are bound. */
  readonly release: { readonly topic: string; readonly command: 'release'; readonly input: { readonly release: string } }
}
/** The ledger's topics, for a page with a `currency`: a log gives them a domain and its fuel as it begins, and never after. */
export const ledgerTopics: Readonly<Record<string, { readonly module: null; readonly domain: string; readonly factFuel: number }>>
/** Throws if the theme can't be read. */
export function tell(verified: Verified & { readonly theme?: UiTheme }, files: Files): Promise<Told>
