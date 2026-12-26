import type { Verified, World } from './worker.js'
export type Role = 'administrator' | 'writer' | 'reader'
/** Who is on the page and who may join, as the page keeps them. Each way of changing it rejects with why not, or gives a text if something of it is not as asked. */
export interface Members {
  /** All others that this person can act on, by their account. */
  people(): readonly { readonly who: string; readonly name: string; readonly role: Role }[]
  remove(who: string): Promise<unknown>
  setRole(who: string, role: Role): Promise<unknown>
  /** Those that somebody can still join with. `until`: when it ends. */
  invitations(): readonly { readonly id: string; readonly role: Role; readonly uses: number; readonly used: number; readonly until: number }[]
  /** `link`: what it is joined with. Only this device ever has it. */
  invite(asked: { readonly role: Role; readonly uses: number; readonly days: number }): Promise<{ readonly id: string; readonly link: string }>
  withdraw(id: string): Promise<unknown>
}
/** What an app with money is about: the page's ledger, who is paid at which passkey, and what the owner does: begin it, say who is here and who may join, and let new versions of the app in. */
export function moneyWorld(verified: Verified & { readonly currency: string }, members: Members): World
