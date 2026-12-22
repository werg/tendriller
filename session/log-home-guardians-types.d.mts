// GuardianAnswers of session/log-home-guardians.mjs, which exports it under the same name: a type-only file, as its names are quoted.
import type { GuardianContact, GuardianOverview } from './log-home-guardians.mjs';

/** What the host answers on each trusted-contact route (server/src/home-guardians.ts). */
export interface GuardianAnswers {
  'guardian-key': { readonly publicKeyHex?: string | null, readonly wrapKeyHex?: string | null };
  'guardians': GuardianOverview;
  'guardians/invite': { readonly contact: GuardianContact, readonly link: string };
  'guardians/remove': { readonly removed: true };
  'guardians/accept': { readonly accepted: true, readonly already?: true };
  'guardians/decline': { readonly declined: true };
  'guardians/leave': { readonly left: true };
}
