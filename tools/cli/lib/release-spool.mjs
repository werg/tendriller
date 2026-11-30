// A page's content-addressed copy of the release files this workspace published without a live
// session (deploy before the agent program runs, `tendril page publish`). The agent program's
// release retainer (`attachReleaseRetainer`) moves them into its Chronolog CAS as pinned blobs,
// so the release stays recoverable from peers after the host prunes it.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SHA256 = /^[0-9a-f]{64}$/u;

/** The spool directory of a page (under its private `.tendriller` directory). */
export const releaseSpoolDirectory = pageDirectory => join(pageDirectory, 'release-blobs');

/** Copy every regular file under `outputDir` into the spool, by SHA-256 of its bytes. */
export async function spoolReleaseFiles(spoolDir, outputDir) {
  await mkdir(spoolDir, { recursive: true, mode: 0o700 });
  let written = 0;
  const visit = async dir => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) { await visit(path); continue; }
      if (!item.isFile()) continue;
      const bytes = await readFile(path);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const target = join(spoolDir, hash);
      if (existsSync(target)) continue;
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, bytes, { mode: 0o600 });
      await rename(temp, target);
      written++;
    }
  };
  await visit(outputDir);
  return { written };
}

/** The spool as an `attachReleaseRetainer` source. */
export function fileReleaseSpool(spoolDir) {
  return Object.freeze({
    async read(hash) {
      if (!SHA256.test(hash)) return null;
      try { return new Uint8Array(await readFile(join(spoolDir, hash))); } catch { return null; }
    },
    async remove(hash) {
      if (SHA256.test(hash)) await unlink(join(spoolDir, hash)).catch(() => {});
    },
  });
}
