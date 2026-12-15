// Which of the repository's test files some CI job runs. A test that no job runs gives no evidence,
// however strict it is: scripts/test/test-inventory.test.mjs fails on any such file not listed in
// KNOWN_UNRUN, and on a listed file that is now run or gone, so the list only shrinks.
//
// A file counts as run when one of these names it:
// - a `node` suite's globs (scripts/test-cache/suites.mjs), which the test shards run;
// - the server suite's vitest include globs (server/vitest.public.config.ts);
// - the `testMatch` of a Playwright config that a runner names (scripts/test-browser.mjs, a workflow);
// - a test path or glob in a runner: a workflow's steps (not its `paths:` filters), a top-level
//   scripts/*.mjs, or a package.json script that one of those calls (relative to its package).
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { SUITES, suiteFiles } from '../test-cache/suites.mjs';

/**
 * Test files that no CI job runs yet, each waiting for a decision: run it in a job, or delete it.
 * Never add to this list to make the inventory test pass; run the file instead.
 */
export const KNOWN_UNRUN = [
  'runtime/test/slots-facets.spec.ts',
  'scripts/test/browser/branch-views.test.mjs',
  'scripts/test/browser/gui-runtime.test.mjs',
  'scripts/test/browser/names-ui.test.mjs',
  'scripts/test/browser/private-publication.test.mjs',
  'scripts/test/browser/sandbox-build-e2e.test.mjs',
  'scripts/test/browser/trusted-contacts.test.mjs',
  'scripts/test/browser/update-recovery.test.mjs',
  'tools/cli/test/integration/chronolog-os.test.mjs',
];

const TEST_FILES = ['*.test.mjs', '*.test.ts', '*.spec.ts', '*.spec.mjs'];
const TEST_TOKEN = /[\w./*!()|{},-]+\.(?:test|spec)\.(?:mjs|ts)/gu;
const RUNNER = /^(\.github\/workflows\/[^/]+\.ya?ml|scripts\/[^/]+\.mjs|package\.json|[^/]+\/package\.json)$/u;
const PLAYWRIGHT_CONFIG = /[\w./-]*playwright\.config\.ts/gu;

const tracked = (root, patterns) => execFileSync('git', ['ls-files', '-z', '--', ...patterns], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean);
const strings = text => [...(text ?? '').matchAll(/["']([^"']+)["']/gu)].map(match => match[1]);

/** A runner's text without what does not run tests: a workflow's `paths:` filters. */
function runnerText(root, file) {
  const text = readFileSync(join(root, file), 'utf8');
  if (!/\.ya?ml$/u.test(file)) return text;
  return text.split('\n').filter(line => !/^\s*paths(-ignore)?:/u.test(line) && !/^\s*-\s*['"][^'"]*['"]\s*$/u.test(line)).join('\n');
}

/**
 * Each runner's text: a workflow's steps and a top-level script whole; of a package.json, only
 * the scripts a workflow or a top-level script calls (`npm run <name>`, `npm test`), and those
 * these call in turn.
 */
function runnerTexts(root, runners) {
  const plain = runners.filter(file => !file.endsWith('package.json')).map(runner => ({ runner, text: runnerText(root, runner) }));
  const calls = text => [...text.matchAll(/npm\s+(?:run(?:-script)?\s+)?(?:-s\s+|--silent\s+)?([\w:.-]+)/gu)].map(match => match[1]);
  const packages = runners.filter(file => file.endsWith('package.json')).map(runner => ({ runner, scripts: JSON.parse(readFileSync(join(root, runner), 'utf8')).scripts ?? {} }));
  const called = new Set(plain.flatMap(({ text }) => calls(text)));
  for (let grown = true; grown;) {
    grown = false;
    for (const { scripts } of packages) for (const [name, command] of Object.entries(scripts)) {
      if (!called.has(name)) continue;
      for (const next of calls(command)) if (!called.has(next)) { called.add(next); grown = true; }
    }
  }
  return [...plain, ...packages.map(({ runner, scripts }) => ({ runner, text: Object.entries(scripts).filter(([name]) => called.has(name)).map(([, command]) => command).join('\n') }))];
}

/** The test files `config` (a Playwright config) runs, of `tests`. */
function playwrightFiles(root, config, tests) {
  const text = readFileSync(join(root, config), 'utf8');
  const dir = join(dirname(config), text.match(/testDir:\s*["']([^"']+)["']/u)?.[1] ?? '.');
  const listed = text.match(/testMatch:\s*(\[[^\]]*\]|["'][^"']+["'])/u)?.[1];
  const match = listed ? strings(listed) : null;
  const ignore = strings(text.match(/testIgnore:\s*(\[[^\]]*\]|["'][^"']+["'])/u)?.[1]);
  return tests.filter(file => {
    const rel = relative(dir, file);
    if (rel.startsWith('..')) return false;
    if (ignore.some(pattern => rel.split('/').some(part => pattern.includes(`/${part}/`)))) return false;
    const base = file.split('/').at(-1);
    return match === null ? /\.(?:spec|test)\.[mc]?[jt]s$/u.test(base) : match.some(pattern => pattern === base || pattern === rel);
  });
}

/** The repository's test files, and those of them some CI job runs. */
export function testInventory(root) {
  const tests = tracked(root, TEST_FILES).filter(file => !file.includes('node_modules/'));
  const run = new Set(SUITES.flatMap(suite => suiteFiles(root, suite)));
  const vitest = readFileSync(join(root, 'server/vitest.public.config.ts'), 'utf8').match(/workerTestConfig\([^,]+,\s*\[([^\]]*)\]/u);
  for (const pattern of strings(vitest?.[1])) for (const file of globSync(pattern, { cwd: join(root, 'server') })) run.add(`server/${file}`);
  const runners = tracked(root, ['.github/workflows', 'scripts', 'package.json', '*/package.json']).filter(file => RUNNER.test(file));
  for (const { runner, text } of runnerTexts(root, runners)) {
    const base = runner.endsWith('/package.json') ? dirname(runner) : '.';
    for (const token of text.match(TEST_TOKEN) ?? []) {
      for (const file of globSync(token, { cwd: join(root, base) })) run.add(base === '.' ? String(file) : `${base}/${file}`);
    }
    for (const config of text.match(PLAYWRIGHT_CONFIG) ?? []) {
      const path = base === '.' ? config : `${base}/${config}`;
      if (tests.length && globSync(path, { cwd: root }).length) for (const file of playwrightFiles(root, path, tests)) run.add(file);
    }
  }
  return { tests, run };
}
