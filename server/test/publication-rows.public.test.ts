// What a publication of the largest size costs the page object's storage: the publisher's requests
// go through in one go, under the storage budgets, and each release after the retained ones reads a
// handful of rows for each file, not a table for each file.
import { expect, it } from 'vitest';
import { preparePublication } from '../../session/publication.mjs';
import { usageSample } from '../src/do-quotas';
import { MAX_FILES_PER_VERSION } from '../src/limits';
import { api, create, inDO, type Handle } from './helpers';

const release = (n: number, files: number) => preparePublication([
  { path: 'index.html', bytes: new TextEncoder().encode(`<!doctype html><title>${n}</title>`) },
  ...Array.from({ length: files - 1 }, (_, i) => ({ path: `app/f${i}.js`, bytes: new TextEncoder().encode(`export default '${n}:${i}';`) })),
]);

/** The requests a granted agent publishes a release with. */
async function publish(h: Handle, prepared: Awaited<ReturnType<typeof preparePublication>>) {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await api(h, method, path, body);
    expect(res.status, `${method} ${path}: ${await res.clone().text()}`).toBe(200);
    return res.json() as Promise<{ missing?: string[] }>;
  };
  await call('GET', 'log/page');
  await call('POST', 'log/assets', { have: prepared.assets.map((a: { hash: string }) => a.hash) });
  const types = new Map(prepared.files.map((f: { hash: string; type: string }) => [f.hash, f.type]));
  for (let i = 0; i < prepared.assets.length; i += 20) {
    await call('POST', 'log/assets', { assets: prepared.assets.slice(i, i + 20).map((a: { hash: string }) => ({ ...a, type: types.get(a.hash) })) });
  }
  await call('POST', 'log/bootstrap-release', { entry: 'index.html', treeRoot: prepared.treeRoot, files: prepared.files });
}

/** Publishes `releases` releases of `files` files, every file new in each, and returns each one's rows. */
async function publishReleases(releases: number, files: number) {
  // The account's daily allowance is a plan quota, not the page's storage budget under test
  Object.assign(usageSample, { rowsRead: Infinity, rowsWritten: Infinity, requests: Infinity, random: () => 1 });
  const h = await create(), spent: { read: number; written: number }[] = [];
  for (let n = 0; n < releases; n++) {
    const prepared = await release(n, files);
    const before = await inDO(h.id, t => ({ read: t.db.rowsRead, written: t.db.rowsWritten }));
    await publish(h, prepared);
    spent.push(await inDO(h.id, t => ({ read: t.db.rowsRead - before.read, written: t.db.rowsWritten - before.written })));
  }
  console.info(`Publication rows, ${files} files`, spent);
  return spent;
}

it('publishes a release of the largest size in one go', async () => {
  await publishReleases(1, MAX_FILES_PER_VERSION);
}, 600_000);

it('reads and writes a few rows a file, also when a release removes the oldest one', async () => {
  const files = 300;
  // The fourth and fifth releases each prune a retained one and delete its files
  for (const { read, written } of await publishReleases(5, files)) {
    expect(read).toBeLessThan(files * 20);
    expect(written).toBeLessThan(files * 15);
  }
}, 600_000);
