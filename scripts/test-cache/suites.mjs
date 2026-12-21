// The Node test suites of `npm run check`, as the runner (scripts/test-cache/run.mjs) runs them.
//
// Each `node` suite is one `node --test` invocation under `scripts/private-tmp.mjs --strict`, with
// the same flags and files the npm scripts used before the cache existed. `command` suites are run
// as a whole under scripts/private-tmp.mjs and never cached: the Worker suite runs in workerd and
// the consumer check installs archives with npm, neither of which the tracer can follow.
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SUITES = [
  { name: 'ci-main', script: 'test:ci', cwd: '.', flags: ['--test-concurrency=1', '--test-timeout=120000'],
    files: ['scripts/test/!(project-hub-chaos|agentic-dx-integration).test.mjs', 'test/chaos/*.test.mjs'], defaultSeconds: 3 },
  { name: 'ci-agentic', script: 'test:ci', cwd: '.', flags: ['--test-timeout=300000'], files: ['scripts/test/agentic-dx-integration.test.mjs'], defaultSeconds: 70 },
  { name: 'ci-hub-chaos', script: 'test:ci', cwd: '.', flags: ['--test-timeout=240000'], files: ['scripts/test/project-hub-chaos.test.mjs'], defaultSeconds: 80 },
  { name: 'contract', script: 'test:contract', cwd: '.', flags: ['--test-timeout=120000'], files: ['contract/test/*.test.mjs'], defaultSeconds: 1 },
  { name: 'collaboration', script: 'test:collaboration', cwd: '.', flags: ['--test-timeout=120000'], files: ['collaboration/test/!(native*).test.mjs'], defaultSeconds: 1 },
  { name: 'runtime-unit', script: 'test:runtime-unit', cwd: '.', flags: ['--test-concurrency=1', '--test-timeout=120000'], files: ['runtime/test/*.test.mjs'], defaultSeconds: 1 },
  { name: 'server', script: 'test:server', command: ['node_modules/.bin/vitest', 'run', '--config', 'server/vitest.public.config.ts'], shardFlag: n => `--shard=${n}`, defaultSeconds: 280 },
  { name: 'consumer', script: 'test:consumer', command: ['node', 'scripts/test-consumer.mjs'], defaultSeconds: 10 },
  { name: 'tools', script: 'test:tools', cwd: 'tools', flags: ['--test-timeout=180000'], files: ['cli/test/*.test.mjs', 'preview/test/*.test.mjs', 'test/*.test.mjs'], defaultSeconds: 2.5 },
];

// Never reused, whatever their inputs: these exercise timing, randomness or real browsers.
export const NEVER_CACHED = [/(^|\/)test\/chaos\//, /chaos/, /browser/, /(^|[/.-])e2e([/.-]|$)/, /(^|[/.-])(perf|bench)([/.-]|$)/];
export const OPT_OUT = /^\s*\/\/\s*test-cache:\s*never\b/m;

export const suiteByName = name => SUITES.find(suite => suite.name === name);

/** The repository-relative test files of a `node` suite, sorted as `node --test` would run them. */
export function suiteFiles(root, suite) {
  if (!suite.files) return [];
  const cwd = join(root, suite.cwd);
  const found = new Set();
  for (const pattern of suite.files) for (const file of globSync(pattern, { cwd })) found.add(String(file));
  return [...found].sort().map(file => (suite.cwd === '.' ? file : `${suite.cwd}/${file}`));
}

/** Why a file is never cached, or null. */
export function neverCached(root, file) {
  const pattern = NEVER_CACHED.find(expression => expression.test(file));
  if (pattern) return `denylisted (${pattern.source})`;
  try {
    if (OPT_OUT.test(readFileSync(join(root, file), 'utf8'))) return 'opted out with `// test-cache: never`';
  } catch {}
  return null;
}

/**
 * Every unit the check runs: one per test file of each `node` suite, one per part of each
 * `command` suite (`parts` splits a suite that supports sharding, such as vitest).
 */
export function allUnits(root, { serverParts = 1 } = {}) {
  const units = [];
  for (const suite of SUITES) {
    if (suite.command) {
      const parts = suite.shardFlag ? (suite.name === 'server' ? serverParts : 1) : 1;
      for (let part = 1; part <= parts; part++) units.push({ id: parts > 1 ? `${suite.name}#${part}/${parts}` : suite.name, suite: suite.name, part: parts > 1 ? `${part}/${parts}` : null });
    } else {
      for (const file of suiteFiles(root, suite)) units.push({ id: `${suite.name}:${file}`, suite: suite.name, file });
    }
  }
  return units;
}
