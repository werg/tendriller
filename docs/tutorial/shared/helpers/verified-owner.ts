// For the program that publishes a verified page (docs/VERIFIED_PAGES.md): what the page's log is told.
import { readFile } from 'node:fs/promises';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { defineApplication, defineQuery } from '@chronolog/peer-session/browser';
import { moneySettings, tell } from '../vendor/verified-app/owner.js';

export type { UiTheme as Theme } from '../vendor/verified-app/tab.js';

const ours = (name: string) => readFile(new URL(`../vendor/verified-app/${name}`, import.meta.url));

const nullQueryInput = { type: 'null' } as const satisfies ApplicationInputSchema;

/** State snapshot returned by a verified page's `state` query. */
export type VerifiedPageStateResult = unknown;

/** Release metadata returned by a verified page's `release` query. */
export interface VerifiedPageReleaseResult {
  readonly [key: string]: unknown;
}

export const tellVerified = async (
  verified: Parameters<typeof tell>[0],
  files: Omit<Parameters<typeof tell>[1], 'checker' | 'second' | 'ledger'>,
) => tell(verified, {
  ...files,
  checker: await ours('lean-program.wasm'),
  second: await ours('lean-second.wasm'),
  ...(verified.currency === undefined ? {} : { ledger: { rules: await ours('rules.wasm'), book: await ours('book.wasm'), accounts: await ours('account.wasm') } }),
});

// The ledger's topic, ordered as the rest of the page's log. The root allows as much work as it needs without saying so
const ledgerTopics = () => ({ ledger: { module: null, settings: moneySettings(undefined).ledger! } });

/**
 * What such a page has in place of a `domain.mjs`. Agents can read what the app stands at, and write nothing, as nobody does but by the app.
 * Its topics get their programs when the app is released.
 */
export const verifiedDomain = ({ module, topic, releases, currency }: Parameters<typeof tell>[0]) => ({
  definition: defineApplication({
    id: 'verified-page',
    version: '1',
    commands: {},
    queries: {
      state: defineQuery<typeof nullQueryInput, VerifiedPageStateResult>({ description: `What the app ${module} of this page stands at.`, input: nullQueryInput, topic, query: 'state' }),
      release: defineQuery<typeof nullQueryInput, VerifiedPageReleaseResult | null>({ description: 'Which release of the app this page runs, and who handed it in.', input: nullQueryInput, topic: releases, query: 'release' }),
    },
  }),
  topics: { [topic]: { module: null }, [releases]: { module: null }, ...(currency === undefined ? {} : ledgerTopics()) },
});
