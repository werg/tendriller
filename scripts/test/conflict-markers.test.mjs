import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { conflictMarkers, trackedConflictMarkers } from '../check-conflict-markers.mjs';

const HUNK = 'const a = 1;\n<<<<<<< HEAD\nconst b = 2;\n=======\nconst b = 3;\n>>>>>>> 1234abc (other)\nconst c = 4;\n';

test('a conflict hunk is refused in code and in Markdown, and a bare separator outside Markdown', () => {
  assert.deepEqual(conflictMarkers('scripts/x.mjs', HUNK).map(m => m.line), [2, 4, 6]);
  assert.deepEqual(conflictMarkers('docs/X.md', HUNK).map(m => m.line), [2, 6]);
  assert.deepEqual(conflictMarkers('server/src/x.ts', 'a\r\n=======\r\nb\r\n'), [{ path: 'server/src/x.ts', line: 2, text: '=======' }]);
});

test('a Markdown heading underlined with =======, lookalikes, vendored trees and generated files pass', () => {
  assert.deepEqual(conflictMarkers('docs/X.md', 'Title\n=======\n\ntext\n'), []);
  assert.deepEqual(conflictMarkers('scripts/x.mjs', '========\n  <<<<<<< not a marker\n// >>>>>>> nor this\n<<<<<<<\n'), []);
  assert.deepEqual(conflictMarkers('vendor/chronolog/x.mjs', HUNK), []);
  assert.deepEqual(conflictMarkers('server/src/schema.generated.ts', HUNK), []);
});

test('the tracked text files of a checkout are searched, binary and untracked files skipped, and this checkout has none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'conflict-markers-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    writeFileSync(join(dir, 'ok.md'), 'Title\n=======\n');
    writeFileSync(join(dir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(HUNK)]));
    writeFileSync(join(dir, 'untracked.mjs'), HUNK);
    git('add', 'ok.md', 'blob.bin');
    assert.deepEqual(trackedConflictMarkers(dir), []);
    writeFileSync(join(dir, 'bad.mjs'), HUNK);
    git('add', 'bad.mjs');
    assert.deepEqual(trackedConflictMarkers(dir).map(m => `${m.path}:${m.line}`), ['bad.mjs:2', 'bad.mjs:4', 'bad.mjs:6']);
    // The command (what check:build runs) fails, naming each line
    let failure;
    try { execFileSync(process.execPath, [resolve(import.meta.dirname, '../check-conflict-markers.mjs'), dir], { stdio: 'pipe' }); } catch (error) { failure = error; }
    assert.equal(failure?.status, 1);
    assert.match(String(failure.stderr), /bad\.mjs:2: conflict marker "<<<<<<< HEAD"[^]*bad\.mjs:6:[^]*3 conflict marker line\(s\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(trackedConflictMarkers(resolve(import.meta.dirname, '../..')), []);
});
