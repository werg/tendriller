import type { Verified, World } from './worker.js'
/** What an app with money is about: the page's ledger, who is paid at which passkey, and the owner's beginning of it. */
export function moneyWorld(verified: Verified & { readonly currency: string }): World
