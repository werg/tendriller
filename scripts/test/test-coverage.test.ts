// A test file nobody runs reads as coverage and gives none: every tracked one must belong to a runner.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import test from 'node:test';
import { allUnits } from '../test-cache/suites.ts';

const root = resolve(import.meta.dirname, '../..');
const tracked = (...patterns: string[]): string[] =>
  execFileSync('git', ['ls-files', '-z', '--', ...patterns], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

/** Suites outside `npm run check`'s node units, each by the directory its runner globs. */
const RUNNERS = [
  /^collaboration\/test\/native[^/]*\.test\.ts$/, // test:collaboration:native
  /^scripts\/test\/browser\/[^/]+\.test\.ts$/, // scripts/test-browser.ts and the Desktop matrix
  /^scripts\/test\/sea\/[^/]+\.test\.ts$/, // test:sea
  /^server\/test\/[^/]+\.test\.ts$/, // server/vitest.public.config.ts
];

test('every test file belongs to a runner', () => {
  const units = new Set(allUnits(root).map(unit => unit.file));
  const orphans = tracked('*.test.ts', '*.test.mjs', '*.test.js')
    .filter(file => !units.has(file) && !RUNNERS.some(runner => runner.test(file)));
  assert.deepEqual(orphans, []);
});

test('every Playwright spec is named by a config beside or above it', () => {
  const configs = tracked('*playwright.config.ts').map(file => ({ dir: posix.dirname(file), text: readFileSync(resolve(root, file), 'utf8') }));
  const orphans = tracked('*.spec.ts').filter(file => !configs.some(config =>
    file.startsWith(config.dir + '/') && new RegExp(`["']${posix.basename(file).replaceAll('.', '\\.')}["']`).test(config.text)));
  assert.deepEqual(orphans, []);
});
