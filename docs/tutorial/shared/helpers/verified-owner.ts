// For the program that publishes a verified page (docs/VERIFIED_PAGES.md): what the page's log is told.
import { readFile } from 'node:fs/promises';
import { defineApplication, defineQuery } from '@chronolog/peer-session/browser';
import { ledgerTopics, tell } from '../vendor/verified-app/owner.js';

export type { UiTheme as Theme } from '../vendor/verified-app/tab.js';

const ours = (name: string) => readFile(new URL(`../vendor/verified-app/${name}`, import.meta.url));

export const tellVerified = async (
  verified: Parameters<typeof tell>[0],
  files: Omit<Parameters<typeof tell>[1], 'checker' | 'ledger'>,
) => tell(verified, {
  ...files,
  checker: await ours('lean-program.wasm'),
  ...(verified.currency === undefined ? {} : { ledger: { program: await ours('ledger.wasm'), accounts: await ours('account.wasm') } }),
});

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
      state: defineQuery({ description: `What the app ${module} of this page stands at.`, input: { type: 'null' }, topic, query: 'state' }),
      release: defineQuery({ description: 'Which release of the app this page runs, and who handed it in.', input: { type: 'null' }, topic: releases, query: 'release' }),
    },
  }),
  topics: { [topic]: { module: null }, [releases]: { module: null }, ...(currency === undefined ? {} : ledgerTopics) },
});
