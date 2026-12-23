// HomePageAnswers of session/log-home.mjs, which exports it under the same name: a type-only file, as its names are quoted.
import type { JoinAttestation } from '@chronolog/peer-session/log-service';
import type { HomeSeal, PageAccessSummary } from './log-home.mjs';
import type { HomeSealAnswer } from './log-home-keyring.mjs';

/** What the host answers on each route of an account's page Home reads. */
export interface HomePageAnswers {
  'access': PageAccessSummary;
  'home-seal': { readonly seal: HomeSeal | null } & HomeSealAnswer;
  'hold-devices': { readonly held: readonly string[], readonly access: PageAccessSummary };
  'attest': JoinAttestation;
  'invite-email': { readonly link: string };
}
