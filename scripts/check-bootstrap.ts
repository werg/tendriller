// Fails when the committed scripts/tendriller-bootstrap.mjs is not exactly what scripts/build-bootstrap.ts generates from its inputs
// (scripts/bootstrap/main.ts and the contract modules it bundles). The artifact build regenerates the file, so a stale copy silently
// dirties the tree and breaks the clean-checkout requirement of a release; this catches it where the change is made.
// Run before the build (which rewrites the file): `npm run check` does.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildBootstrap } from './build-bootstrap.ts';

const root = resolve(import.meta.dirname, '..');

export function bootstrapIsCurrent(): boolean {
  const generated = buildBootstrap({ check: true }).outputFiles?.[0]?.text;
  if (typeof generated !== 'string') throw Error('The bootstrap generator produced no output.');
  return generated === readFileSync(resolve(root, 'scripts/tendriller-bootstrap.mjs'), 'utf8');
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  if (!bootstrapIsCurrent()) {
    console.error('scripts/tendriller-bootstrap.mjs is stale: its inputs (scripts/bootstrap/main.ts or a contract module it bundles) changed without regenerating it.\nRun `node scripts/build-bootstrap.ts` and commit the result.');
    process.exit(1);
  }
  console.log('scripts/tendriller-bootstrap.mjs is current.');
}
