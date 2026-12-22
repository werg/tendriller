// Building a workspace page that builds on other pages ("upstream": [ … ] in its tendril.json;
// docs/SELF_HOSTED_SOURCE.md "Building on other pages"). The page's folder and its repository hold
// only its own files; the builders read a folder composed here, `.tendriller/layers-<slug>-<hash>/`.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {import('@tendriller/core/source').SourceRepo} SourceRepo */
/** @typedef {import('@tendriller/core/source-upstreams').UpstreamEntry} UpstreamEntry */
/** @typedef {import('@tendriller/core/source-upstreams').SourceFile} SourceFile */
/** @typedef {import('@tendriller/core/source-upstreams').SourceFiles} SourceFiles */
/** A pin's files as cached on disk: `[path, mode, base64]`. @typedef {{ format: string, from: string, pin: string, tree: string, files: [string, string, string][] }} CachedUpstream */

const CACHE_FORMAT = 'tendriller-upstream-files/v1';
/** A composed folder no build used for this long is removed when the page is composed again. */
const STALE_MS = 24 * 60 * 60 * 1000;

/** Write through a rename, so a build beside this one never reads half a file or folder. @param {string} target @param {(scratch: string) => Promise<unknown>} write */
async function place(target, write) {
  const scratch = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await write(scratch);
    await rename(scratch, target);
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    // Another build placed the same content first
    if (!existsSync(target)) throw error;
  }
}

/**
 * Resolve a pinned upstream's files: from this workspace's cache, the page's own copy (`repo`, its
 * attached repository), or the upstream page itself, checked against the pin.
 * @param {Pick<Workspace, 'root'>} workspace @param {{ repo?: SourceRepo | null, signal?: AbortSignal }} from
 */
function pinnedFiles(workspace, { repo, signal }) {
  const cache = join(workspace.root, '.tendriller', 'upstreams');
  return async (/** @type {UpstreamEntry} */ entry) => {
    const path = join(cache, `${entry.pin}-${entry.tree.slice(-16)}.json`);
    const kept = /** @type {CachedUpstream | null} */ (await readFile(path, 'utf8').then(JSON.parse).catch(() => null));
    if (kept?.format === CACHE_FORMAT && kept.pin === entry.pin && kept.tree === entry.tree) {
      return new Map(kept.files.map(([name, mode, text]) => /** @type {const} */ ([name, { mode, bytes: new Uint8Array(Buffer.from(text, 'base64')) }])));
    }
    const { readUpstreamCopy, fetchPinnedSource } = await import('@tendriller/core/source-upstreams');
    const files = (repo ? await readUpstreamCopy(repo, entry).catch(error => { if (error.code === 'upstream_copy_missing') return null; throw error; }) : null)
      ?? (await fetchPinnedSource(entry, { signal })).files;
    await mkdir(cache, { recursive: true });
    await place(path, scratch => writeFile(scratch, JSON.stringify({ format: CACHE_FORMAT, from: entry.from, pin: entry.pin, tree: entry.tree,
      files: [...files].map(([name, file]) => [name, file.mode, Buffer.from(file.bytes).toString('base64')]) })));
    return files;
  };
}

const usesLayers = (/** @type {Uint8Array} */ bytes) => { try { return Array.isArray(JSON.parse(Buffer.from(bytes).toString('utf8')).upstream); } catch { return false; } };

/**
 * The composed folder of a page that builds on others, `{ directory, files, layers }` (`files`:
 * `Map<path, bytes>`), or null for any other page. `files` are the page's own at the commit being
 * built (default: what a commit of `pageDir` would hold).
 * @param {Pick<Workspace, 'root'>} workspace @param {string} slug @param {string} pageDir
 * @param {{ files?: ReadonlyMap<string, Uint8Array | SourceFile | { bytes: Uint8Array }>, repo?: SourceRepo | null, signal?: AbortSignal }} [options]
 */
export async function composeWorkspacePage(workspace, slug, pageDir, { files: given, repo, signal } = {}) {
  const manifest = given ? given.get('tendril.json') : await readFile(join(pageDir, 'tendril.json')).catch(() => null);
  if (!manifest || !usesLayers('bytes' in manifest ? manifest.bytes : manifest)) return null;
  let own = given;
  if (!own) {
    const { collectDirectorySourceFiles } = await import('./source-git.mjs');
    const { files, fileModes } = await collectDirectorySourceFiles(pageDir);
    own = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
  }
  const { composeLayers } = await import('@tendriller/core/source-upstreams');
  const composed = await composeLayers(new Map([...own].map(([path, file]) => /** @type {const} */ ([path, 'mode' in file ? file : { mode: '100644', bytes: 'bytes' in file ? file.bytes : file }]))), pinnedFiles(workspace, { repo, signal }));
  const hash = createHash('sha256');
  for (const [path, { bytes }] of composed.files) hash.update(`${path}\0${bytes.byteLength}\0`).update(bytes);
  // Beside pages/<slug>/ in depth, so `../../shared/` and node_modules/ resolve as they do from there
  const base = join(workspace.root, '.tendriller'), name = `layers-${slug}-${hash.digest('hex').slice(0, 16)}`, directory = join(base, name);
  await mkdir(base, { recursive: true });
  if (!existsSync(directory)) await place(directory, async scratch => {
    for (const [path, { bytes }] of composed.files) {
      await mkdir(dirname(join(scratch, path)), { recursive: true });
      await writeFile(join(scratch, path), bytes);
    }
  });
  const now = Date.now();
  await utimes(directory, now / 1000, now / 1000).catch(() => {});
  for (const other of await readdir(base)) {
    if (other === name || !other.startsWith(`layers-${slug}-`) || !/^[0-9a-f]{16}$/u.test(other.slice(`layers-${slug}-`.length))) continue;
    if (now - ((await stat(join(base, other)).catch(() => null))?.mtimeMs ?? now) > STALE_MS) await rm(join(base, other), { recursive: true, force: true });
  }
  return { directory, files: new Map([...composed.files].map(([path, { bytes }]) => /** @type {const} */ ([path, bytes]))), layers: composed.layers };
}

/**
 * Run a change of a page's upstreams from a workspace. The page's repository takes the commit; a plain
 * `pages/<slug>/` folder follows it, file by file where the folder still held what the commit replaced
 * (`folder.kept`: files left alone because they were edited there), so pushing the folder later does
 * not undo the update. A Git checkout follows with `git pull`.
 * @param {Parameters<typeof import('./source-git.mjs').commitDirectoryToSource>[0]} session @param {SourceRepo} repo @param {string} folder
 * @param {{ author: import('@chronolog/peer-session').GitIdentity | undefined, run: (context: { author: import('@chronolog/peer-session').GitIdentity | undefined }) => Promise<unknown>, followFolder?: boolean }} options
 * @returns {Promise<Record<string, unknown> & { next?: string, folder?: { updated: string[], kept?: string[], next?: string } }>}
 */
export async function changeUpstreams(session, repo, folder, { author, run, followFolder = true }) {
  const isFolder = followFolder && existsSync(join(folder, 'tendril.json')), checkout = existsSync(join(folder, '.git'));
  if (isFolder && !checkout && (!await repo.isInitialized() || !await repo.resolve(null, { peel: true }))) {
    // A page made from a folder that was never committed: its source starts as that folder
    const { commitDirectoryToSource } = await import('./source-git.mjs');
    await commitDirectoryToSource(session, folder, { author, message: 'Initial page source\n' });
  }
  /** @returns {Promise<{ commit: { sha: string } | null, files: ReadonlyMap<string, { bytes: Uint8Array }> }>} */
  const filesAt = async () => (await repo.isInitialized() && await repo.resolve(null, { peel: true })) ? repo.readAllFiles() : { commit: null, files: new Map() };
  const before = await filesAt();
  // Every upstream change answers with an object
  const result = /** @type {Record<string, unknown>} */ (await run({ author }));
  const after = await filesAt();
  if (!isFolder || before.commit?.sha === after.commit?.sha) return result;
  if (checkout) return { ...result, next: 'Run `git pull` in the page checkout to follow this commit.' };
  /** @type {string[]} */
  const updated = [], kept = [];
  const same = (/** @type {Uint8Array | null | undefined} */ a, /** @type {Uint8Array | null | undefined} */ b) => (a && b ? Buffer.compare(a, b) === 0 : !a && !b);
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const old = before.files.get(path)?.bytes, next = after.files.get(path)?.bytes;
    if (same(old, next)) continue;
    const full = join(folder, path), local = await readFile(full).catch(() => null);
    if (same(local, next)) continue;
    if (!same(local, old)) { kept.push(path); continue; }
    if (next) { await mkdir(dirname(full), { recursive: true }); await writeFile(full, next); } else await rm(full, { force: true });
    updated.push(path);
  }
  return { ...result, folder: { updated, ...(kept.length ? { kept, next: 'These files were edited in the folder since its last push. Merge the committed change into them before pushing the folder.' } : {}) } };
}
