// HomePageAnswers of session/log-home.mjs, which exports it under the same name: a type-only file, as its names are quoted.
import type { HomeSeal, PageAccessSummary } from './log-home.mjs';

/** What the host answers on each route of an account's page Home reads. */
export interface HomePageAnswers {
  'access': PageAccessSummary;
  'home-seal': { readonly seal: HomeSeal | null };
  'invite-email': { readonly link: string };
}
