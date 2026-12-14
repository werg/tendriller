// A test's temporary directories, each removed when its test ends, whichever way it ends (passed,
// failed or timed out). A process killed outright leaves them behind: test runs go through
// scripts/private-tmp.mjs, which gives the run its own TMPDIR and fails on anything left in it.
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A fresh directory `<TMPDIR>/<prefix>XXXXXX` that the test context `t` removes when it ends. */
export async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** `tempDir`, synchronously. */
export function tempDirSync(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
