// Download progress (templates/desktop/download-progress.mjs): a fraction only from sizes the
// server stated for every part, never an estimate.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { downloadProgress, formatSize } from '../../docs/tutorial/templates/desktop/download-progress.mjs';

test('Freedoom\'s parts add up to a fraction once every part has said its size', () => {
  const tally = downloadProgress({ files: 3 });
  assert.equal(tally.read().text, 'Downloading…');
  tally.update('freedoom', 88, 88);
  let p = tally.update('freedoom-0', 1_000_000, 3_145_727);
  assert.equal(p.fraction, null, 'a part that has not started yet leaves the size unknown');
  assert.equal(p.text, 'Downloading · 1.0 MB so far');
  p = tally.update('freedoom-1', 500_000, 2_233_759);
  assert.equal(p.total, 88 + 3_145_727 + 2_233_759);
  assert.equal(p.text, 'Downloading 1.5 MB of 5.4 MB · 27%');
  tally.update('freedoom-0', 3_145_727, 3_145_727);
  p = tally.update('freedoom-1', 2_233_759, 2_233_759);
  assert.deepEqual([p.fraction, p.text], [1, 'Downloaded 5.4 MB']);
});

test('a missing or compressed length shows only what arrived', () => {
  const tally = downloadProgress({ files: 2 });
  tally.update('a', 2000, NaN);
  assert.equal(tally.update('b', 1000, 4000).fraction, null, 'no length for one part: no fraction');
  const gz = downloadProgress({ files: 1 });
  // A gzip response decodes to more bytes than its content-length
  assert.deepEqual([gz.update('a', 9000, 3000).fraction, gz.read().text], [null, 'Downloading · 9 KB so far'], 'decoded bytes against an encoded length claim nothing');
  assert.equal(formatSize(24_300_000), '24 MB');
  assert.equal(formatSize(400), '1 KB');
});
