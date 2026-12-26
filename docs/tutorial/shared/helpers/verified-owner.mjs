// For the program that publishes a verified page (docs/VERIFIED_PAGES.md): what the page's log is told.
import { readFile } from 'node:fs/promises';
import { defineApplication, defineQuery } from '@chronolog/peer-session/browser';
import { tell } from '../vendor/verified-app/owner.js';

/** @typedef {import('../vendor/verified-app/tab.js').UiTheme} Theme */
/** @param {Parameters<typeof tell>[0]} verified @param {Omit<Parameters<typeof tell>[1], 'checker'>} files */
export const tellVerified = async (verified, files) => tell(verified, { ...files, checker: await readFile(new URL('../vendor/verified-app/lean-program.wasm', import.meta.url)) });

/**
 * What such a page has in place of a `domain.mjs`. Agents can read what the app stands at, and write nothing, as nobody does but by the app.
 * Its topics get their programs when the app is released.
 * @param {Parameters<typeof tell>[0]} verified
 */
export const verifiedDomain = ({ module, topic, releases }) => ({
  definition: defineApplication({ id: 'verified-page', version: '1', commands: {}, queries: {
    state: defineQuery({ description: `What the app ${module} of this page stands at.`, input: { type: 'null' }, topic, query: 'state' }),
    release: defineQuery({ description: 'Which release of the app this page runs, and who handed it in.', input: { type: 'null' }, topic: releases, query: 'release' }),
  } }),
  topics: { [topic]: { module: null }, [releases]: { module: null } },
});
