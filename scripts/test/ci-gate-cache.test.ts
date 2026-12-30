import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkVerdict, hashGateInputs, writeVerdict } from '../ci-gate-cache.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

function scaffold(dir: string): void {
  for (const rel of [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'contract/a.ts',
    'sdk/a.ts',
    'kit/a.ts',
    'server/src/index.ts',
    'tools/cli/index.ts',
    'docs/tutorial/shared/a.ts',
    'docs/tutorial/templates/desktop/page.ts',
    'scripts/review/access.ts',
    'scripts/bench/gate.ts',
    'scripts/test-browser.ts',
    'scripts/test-sea.ts',
    'scripts/ci-gate-cache.ts',
    '.github/workflows/service.yml',
  ]) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, `// ${rel}\n`);
  }
}

test('ci-gate-cache: unrelated edits (scripts/review) keep browser/sea/self-host keys stable', () => {
  const dir = ownedTempDir('tendriller-ci-gate-cache-');
  try {
    scaffold(dir);
    const before = {
      sea: hashGateInputs('sea', { base: dir, extra: { node: '24' } }).digest,
      selfHost: hashGateInputs('self-host', { base: dir }).digest,
      browser1: hashGateInputs('browser-1', { base: dir, extra: { playwright: 'v1.65.0' } }).digest,
      perf: hashGateInputs('performance', { base: dir }).digest,
    };

    // Editing review qualification script must not invalidate pre-staging gates
    writeFileSync(join(dir, 'scripts/review/access.ts'), '// updated review script\n');
    assert.equal(hashGateInputs('sea', { base: dir, extra: { node: '24' } }).digest, before.sea);
    assert.equal(hashGateInputs('self-host', { base: dir }).digest, before.selfHost);
    assert.equal(hashGateInputs('browser-1', { base: dir, extra: { playwright: 'v1.65.0' } }).digest, before.browser1);
    assert.equal(hashGateInputs('performance', { base: dir }).digest, before.perf);

    // Editing server code invalidates self-host and browser-1, but NOT sea
    writeFileSync(join(dir, 'server/src/index.ts'), '// changed server\n');
    assert.equal(hashGateInputs('sea', { base: dir, extra: { node: '24' } }).digest, before.sea);
    assert.notEqual(hashGateInputs('self-host', { base: dir }).digest, before.selfHost);
    assert.notEqual(hashGateInputs('browser-1', { base: dir, extra: { playwright: 'v1.65.0' } }).digest, before.browser1);

    // Editing extra pin (e.g. Playwright image) invalidates browser-1
    const afterServer = hashGateInputs('browser-1', { base: dir, extra: { playwright: 'v1.65.0' } }).digest;
    assert.notEqual(hashGateInputs('browser-1', { base: dir, extra: { playwright: 'v1.66.0' } }).digest, afterServer);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ci-gate-cache: verdict round-trip honors digest, expiry, and full-run bypass', () => {
  const dir = ownedTempDir('tendriller-ci-gate-verdict-');
  try {
    scaffold(dir);
    const verdictPath = join(dir, 'verdict.json');
    const t0 = new Date('2026-12-30T12:00:00Z');
    assert.equal(checkVerdict('sea', verdictPath, { base: dir, full: false, nowMs: t0.getTime() }).hit, false);

    writeVerdict('sea', verdictPath, { base: dir, commit: 'abcdef1234567890', now: t0 });
    const hit = checkVerdict('sea', verdictPath, { base: dir, full: false, nowMs: t0.getTime() + 60_000 });
    assert.equal(hit.hit, true);
    assert.match(hit.reason, /abcdef123456/);

    // Full run always misses
    assert.equal(checkVerdict('sea', verdictPath, { base: dir, full: true, nowMs: t0.getTime() + 60_000 }).hit, false);

    // Older than maxAgeDays misses
    assert.equal(checkVerdict('sea', verdictPath, { base: dir, full: false, maxAgeDays: 7, nowMs: t0.getTime() + 8 * 86_400_000 }).hit, false);

    // Mutating an input misses
    writeFileSync(join(dir, 'tools/cli/index.ts'), '// changed cli\n');
    assert.equal(checkVerdict('sea', verdictPath, { base: dir, full: false, nowMs: t0.getTime() + 60_000 }).hit, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
