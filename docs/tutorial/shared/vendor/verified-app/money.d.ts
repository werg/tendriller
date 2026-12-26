import type { Members, Verified, World } from './worker.js'
export type { Members, Role } from './worker.js'
/** What an app with money is about: the page's ledger, who is paid at which passkey, and what the owner does: begin it, say who is here and who may join, and let new versions of the app in. */
export function moneyWorld(verified: Verified & { readonly currency: string }, members: Members): World
