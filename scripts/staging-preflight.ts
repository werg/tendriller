import { resolve } from 'node:path';
import { preflightReviewSource, reviewSource } from './review/preflight.ts';

export const STAGING_ORIGIN = 'https://staging.tendriller.dev';

export interface PreflightStagingOptions {
  root?: string;
  source?: ReturnType<typeof reviewSource>;
  fetch?: typeof globalThis.fetch;
}

/** Read-only source/readiness admission before any staging fixture or account is provisioned. */
export function preflightStaging({ root = resolve(import.meta.dirname, '..'), source, fetch }: PreflightStagingOptions = {}): ReturnType<typeof preflightReviewSource> {
  return preflightReviewSource(STAGING_ORIGIN, source ?? reviewSource(root), { fetch });
}
