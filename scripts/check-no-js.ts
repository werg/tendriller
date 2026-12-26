#!/usr/bin/env node
// Guardrail: fail if any non-glue JavaScript file (.js/.mjs/.cjs/.jsx) exists in the repository.
// Every authored module must be TypeScript (.ts/.mts). Only explicitly justified generated,
// Emscripten, prebuilt-vendor, or GitHub-Action-runtime glue files belong in the allowlist below.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');

/** Explicit allowlist of non-authored / runtime-constrained JS glue files (exact repo-relative paths). */
export const ALLOWED_JS_FILES: ReadonlyMap<string, string> = new Map([
  ['.github/scripts/branch-preview.cjs', 'GitHub Actions actions/github-script CommonJS helper'],
  ['docs/tutorial/templates/desktop/doom-engine.mjs', 'Emscripten-generated Freedoom engine output (typed in doom-engine.d.mts)'],
  ['scripts/tendriller-bootstrap.mjs', 'Generated standalone bootstrap artifact (built from scripts/bootstrap/*.ts)'],
  ['tools/sea/launcher.cjs', 'Node Single Executable Application (SEA) CommonJS entrypoint glue'],
  ['docs/tutorial/templates/verified-board/verified/rules.mjs', 'Lean-compiled verified-app reducer'],
  ['docs/tutorial/templates/verified-money/verified/rules.mjs', 'Lean-compiled verified-app reducer'],
  ['test/e2e/fixtures/verified-stars/verified/rules.mjs', 'Lean-compiled verified-app reducer fixture'],
]);

/** Explicit allowlist of prebuilt vendor directories containing compiled third-party JS chunks. */
export const ALLOWED_JS_PREFIXES: readonly { readonly prefix: string; readonly reason: string }[] = [
  { prefix: 'docs/tutorial/shared/vendor/namlu-money/', reason: 'Prebuilt Namlu money browser/worker bundle' },
  { prefix: 'docs/tutorial/shared/vendor/verified-app/', reason: 'Prebuilt chronolog-ledger verified-app esbuild chunks' },
];

export function isAllowedJs(file: string): boolean {
  if (ALLOWED_JS_FILES.has(file)) return true;
  return ALLOWED_JS_PREFIXES.some(({ prefix }) => file.startsWith(prefix));
}

export function findDisallowedJs(repoRoot = root): string[] {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.js', '*.mjs', '*.cjs', '*.jsx'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean);
  return files.filter(file => existsSync(join(repoRoot, file)) && !isAllowedJs(file)).sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const disallowed = findDisallowedJs(root);
  if (disallowed.length > 0) {
    console.error(
      `Disallowed JavaScript files found (${disallowed.length}). Author all code in TypeScript (.ts), or justify genuine glue in scripts/check-no-js.ts:\n` +
        disallowed.map(f => `  ${f}`).join('\n'),
    );
    process.exit(1);
  }
  console.log('No-JS guardrail passed (0 disallowed JS files).');
}
