// No kind of page loads more than before: log only, Space only, both (scripts/bench/page-sizes.ts).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PAGE_KINDS, pageSizes } from '../bench/page-sizes.ts';

interface SizeLimit {
  files: number;
  bytes: number;
}

interface BudgetsFile {
  pageSizes: Record<string, SizeLimit> & { aSpaceAdds: number };
}

const { pageSizes: limits } = JSON.parse(readFileSync(new URL('../bench/budgets.json', import.meta.url), 'utf8')) as BudgetsFile;

test('every kind of page stays within its size', () => {
  const sizes = pageSizes(fileURLToPath(new URL('../../', import.meta.url)));
  assert.deepEqual(Object.keys(sizes), Object.keys(PAGE_KINDS));
  for (const [kind, { files, bytes }] of Object.entries(sizes)) {
    const limit = limits[kind];
    assert.ok(files <= limit.files && bytes <= limit.bytes, `${kind}: ${files} files, ${bytes} bytes; at most ${limit.files} and ${limit.bytes}. `
      + 'Load what only some pages need when it is used, or from a file of its own.');
  }
  // A Space costs a page that has its log only what the Space itself needs
  assert.ok(sizes['log and Space'].bytes - sizes['log only'].bytes <= limits.aSpaceAdds, `a Space adds ${sizes['log and Space'].bytes - sizes['log only'].bytes} bytes`);
});
