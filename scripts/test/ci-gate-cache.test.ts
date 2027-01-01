import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkVerdict, GATES, hashGateInputs, writeVerdict } from '../ci-gate-cache.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

function write(dir: string, rel: string, text = `// ${rel}\n`): void {
  const full = join(dir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, text);
}

function scaffold(dir: string): void {
  git(dir, 'init', '--quiet');
  for (const rel of [
    'package.json',
    'session/a.ts',
    'runtime/src/a.ts',
    'server/src/index.ts',
    'tools/cli/index.ts',
    'scripts/review/access.ts',
    'scripts/bench/gate.ts',
    '.github/workflows/service.yml',
  ]) write(dir, rel);
  git(dir, 'add', '--all');
}

const digests = (dir: string) => Object.fromEntries(Object.keys(GATES).map(gate => [gate, hashGateInputs(gate, { base: dir }).digest]));
const changed = (before: Record<string, string>, after: Record<string, string>) => Object.keys(before).filter(gate => before[gate] !== after[gate]).sort();

function withScaffold(run: (dir: string) => void): void {
  const dir = ownedTempDir('tendriller-ci-gate-');
  try { scaffold(dir); run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('ci-gate-cache: every tracked file is an input unless a gate excludes it by name', () => withScaffold(dir => {
  const every = Object.keys(GATES).sort();
  const edit = (rel: string): string[] => {
    const before = digests(dir);
    write(dir, rel, `// edited ${Math.random()}\n`);
    return changed(before, digests(dir));
  };
  for (const rel of ['session/a.ts', 'runtime/src/a.ts', 'tools/cli/index.ts', '.github/workflows/service.yml', 'package.json']) {
    assert.deepEqual(edit(rel), every, rel);
  }
  assert.deepEqual(edit('scripts/review/access.ts'), []);
  assert.deepEqual(edit('scripts/bench/gate.ts'), ['performance']);
  assert.deepEqual(edit('server/src/index.ts'), every.filter(gate => gate !== 'sea'));

  // A directory nobody listed is an input as soon as it is tracked.
  const before = digests(dir);
  write(dir, 'newpackage/a.ts');
  git(dir, 'add', '--all');
  assert.deepEqual(changed(before, digests(dir)), every);
}));

test('ci-gate-cache: what a job builds or fetches does not change the digest it checked', () => withScaffold(dir => {
  const before = digests(dir);
  for (const rel of ['server/src/runtime-release.json', 'test/artifacts/external/os.tgz', 'dist/manifest.json']) write(dir, rel);
  assert.deepEqual(changed(before, digests(dir)), []);
}));

test('ci-gate-cache: verdict round-trip honors digest, Node version, expiry and full-run bypass', () => withScaffold(dir => {
  const verdictPath = join(dir, '.cache/verdict.json');
  const t0 = new Date('2026-12-30T12:00:00Z');
  const at = { base: dir, full: false, nowMs: t0.getTime() + 60_000 };
  assert.equal(checkVerdict('sea', verdictPath, at).hit, false);

  writeVerdict('sea', verdictPath, { base: dir, commit: 'abcdef1234567890', now: t0 });
  const hit = checkVerdict('sea', verdictPath, at);
  assert.equal(hit.hit, true);
  assert.match(hit.reason, /abcdef123456/);
  assert.equal(checkVerdict('self-host', verdictPath, at).hit, false, 'a verdict stands for its own gate only');
  assert.notEqual(hashGateInputs('sea', { base: dir, nodeVersion: 'v24.0.0' }).digest, hashGateInputs('sea', { base: dir, nodeVersion: 'v24.0.1' }).digest);

  assert.equal(checkVerdict('sea', verdictPath, { ...at, full: true }).hit, false);
  assert.equal(checkVerdict('sea', verdictPath, { ...at, maxAgeDays: 7, nowMs: t0.getTime() + 8 * 86_400_000 }).hit, false);

  write(dir, 'tools/cli/index.ts', '// changed cli\n');
  assert.equal(checkVerdict('sea', verdictPath, at).hit, false);
}));
