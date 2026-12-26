import type { Verified, World } from './worker.js'
/** Who can be removed from the page, by their account, and how. It rejects with why not. */
export interface Members {
  removable(): readonly { readonly who: string; readonly name: string }[]
  remove(who: string): Promise<unknown>
}
/** What an app with money is about: the page's ledger, who is paid at which passkey, and what the owner does: begin it, and remove people. */
export function moneyWorld(verified: Verified & { readonly currency: string }, members: Members): World
