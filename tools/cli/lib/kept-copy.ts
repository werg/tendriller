// The lasting copy of a workspace whose own disk goes away.
//
// A cloud session's container is reclaimed some time after the session goes idle, and with it the
// agent's keys. The folder that outlives it (Claude Duet's project folder, a network mount) usually
// cannot hold a live workspace: it gives every file mode 644 and has no sockets, so the agent program
// refuses to run there. So the workspace lives on the container's own disk, and this module keeps a
// copy of what cannot be made again in that folder: the agent's keys and token, the page records, the
// place read up to on each page, and the source. A page's log store is left out: the service has the
// log, and an agent with its keys reads it again when it opens the page.
//
// Several sessions may keep the same agent in one folder. Each remembers what it last read or wrote
// there (`.tendriller/agent/kept.json`), so a change made by one side only goes to the other, page
// registrations are joined, and a source file changed on both sides is left alone and reported.
//
// A lock in the folder may be seen late by the other machines (`withSharedLock`). So each page's
// registration is a file of its own in the copy, and two sessions that register pages at the same moment
// write different files. Its `tendriller.json` only repeats them; the next save puts right what a race left out.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { PageEntry, WorkspaceConfig } from './workspace.ts';
import { KEPT_FILE, SLUG, WORKSPACE_FILE, withWorkspaceConfigLock, workspacePaths } from './workspace.ts';

export interface SeenFile {
  sha256: string;
  size?: number;
  mtimeMs?: number;
}

/**
 * What a session last read from or wrote to the kept copy: file hashes, and the page registrations.
 * `config` is the hash of the `tendriller.json` that was last saved whole.
 */
export interface KeptLink {
  schemaVersion: 1;
  folder: string;
  files: Record<string, SeenFile>;
  pages: Record<string, PageEntry>;
  config?: string;
}

/** What one exchange with the kept copy did. */
export interface KeptResult {
  folder: string;
  read: number;
  written: number;
  conflicts: string[];
  skipped: string[];
}

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const SHARED_LOCK = '.kept-copy.lock';
const SHARED_LOCK_STALE_MS = 60_000;
const SHARED_LOCK_WAIT_MS = 30_000;
const LINK = ['.tendriller', 'agent', 'kept.json'];
const KEYS = new Set(['.tendriller/agent/signing-key.json', '.tendriller/agent/wrap-key.json', '.tendriller/agent/credential.json']);
// Of this machine only: the agent program's socket, locks and logs, stores the service holds too, launchers
// with this machine's paths, and tokens of other services, which `tendril connection pull` fetches again
const MACHINE = [
  /(?:^|\/)(?:node_modules|\.git)(?:\/|$)/u, /\.tmp$/u, /^\.kept-copy\.lock$/u,
  // The copy's own list of pages (`readRegistrations`)
  /^\.tendriller\/registrations(?:\/|$)/u,
  /^\.tendriller\/(?:bin|connections|sessions\/leases|agent\/owner)(?:\/|$)/u,
  /^\.tendriller\/agent\/(?:attach|daemon|health|kept)\.json$/u, /^\.tendriller\/agent\/spawn\.lock$/u,
  // A stay is held by a conversation on this machine
  /^\.tendriller\/agent\/listening\/[^/]*\.stay\.json$/u,
  /^\.tendriller\/.*\.(?:log|jsonl|sqlite(?:-[a-z]+)?)$/u,
];
const isPrivate = (path: string) => path.startsWith('.tendriller/');
const fail = (code: string, message: string) => Object.assign(Error(message), { code, exit: 64 });
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const at = (root: string, path: string) => join(root, ...path.split('/'));
const text = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException | null)?.code ?? '');

/** Returns null when absent. */
async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (missing(error)) return null; throw error; }
}

/** The folder with symlinks resolved as far as it exists, so one folder has one name. */
export function realFolder(path: string): string {
  const whole = resolve(path);
  for (let current = whole; ; current = dirname(current)) {
    if (existsSync(current)) return join(realpathSync(current), relative(current, whole));
    if (dirname(current) === current) return whole;
  }
}

export const isWithin = (folder: string, path: string) => {
  const from = realFolder(folder);
  const to = realFolder(path);
  return to === from || to.startsWith(from.endsWith(sep) ? from : from + sep);
};

/**
 * Whether files in this folder can be private to this user (mode 700 and 600), which the agent program
 * requires of its own. Many network mounts give every file the same mode.
 */
export async function holdsPrivateFiles(folder: string): Promise<boolean> {
  if (process.platform === 'win32') return true;
  let probe: string | undefined;
  try {
    await mkdir(folder, { recursive: true });
    probe = await mkdtemp(join(folder, '.private-'));
    await chmod(probe, 0o700);
    return ((await lstat(probe)).mode & 0o777) === 0o700;
  } catch { return false; }
  finally { if (probe) await rmdir(probe).catch(() => {}); }
}

/** Every file of a workspace (or of its copy) that is worth keeping, by its path with `/`. */
async function keepable(root: string): Promise<{ files: Map<string, { size: number; mtimeMs: number }>; skipped: string[] }> {
  const files = new Map<string, { size: number; mtimeMs: number }>();
  const skipped: string[] = [];
  const walk = async (prefix: string): Promise<void> => {
    const entries = await readdir(at(root, prefix || '.'), { withFileTypes: true }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (path === KEPT_FILE || MACHINE.some(pattern => pattern.test(path))) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const info = await lstat(at(root, path)).catch(() => null);
        if (!info) continue; // gone since the listing
        if (info.size > MAX_FILE_BYTES) skipped.push(path);
        else files.set(path, { size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  };
  await walk('');
  return { files, skipped };
}

/**
 * One file's bytes, with the size and time that belong to exactly them. A file that is being written while
 * this reads it gets no size and time, so the next exchange reads it again.
 */
async function readStable(root: string, path: string): Promise<{ bytes: Uint8Array; seen: SeenFile } | null> {
  try {
    const before = await lstat(at(root, path));
    const bytes = await readFile(at(root, path));
    const after = await lstat(at(root, path));
    const still = before.mtimeMs === after.mtimeMs && before.size === after.size && before.ino === after.ino && bytes.byteLength === after.size;
    return { bytes, seen: { sha256: sha256(bytes), ...(still ? { size: after.size, mtimeMs: after.mtimeMs } : {}) } };
  } catch (error) { if (missing(error)) return null; throw error; }
}

async function hashOf(root: string, path: string): Promise<string | null> {
  try { return sha256(await readFile(at(root, path))); }
  catch (error) { if (missing(error)) return null; throw error; }
}

/** Replace one file whole, private where the original is. */
async function place(root: string, path: string, bytes: Uint8Array | string): Promise<SeenFile> {
  const target = at(root, path);
  const hidden = isPrivate(path);
  const next = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await mkdir(dirname(target), { recursive: true, ...(hidden ? { mode: 0o700 } : {}) });
  try {
    await writeFile(next, bytes, { flag: 'wx', mode: hidden ? 0o600 : 0o644, flush: true });
    const { size, mtimeMs } = await lstat(next); // before the rename: someone may edit the file right after it
    await rename(next, target);
    return { sha256: sha256(bytes), size, mtimeMs };
  } finally { await rm(next, { force: true }).catch(() => {}); }
}

const untouched = (seen: SeenFile, now: { size: number; mtimeMs: number }) => seen.size === now.size && seen.mtimeMs === now.mtimeMs;

/** Whether everything here is in the copy already, as far as this machine can tell. */
async function allSaved(root: string, link: KeptLink): Promise<boolean> {
  const mine = (await readJson(join(root, WORKSPACE_FILE))) as WorkspaceConfig | null;
  if (!link.config || !mine || sha256(JSON.stringify(mine)) !== link.config) return false;
  // The copy may have been removed, or replaced by another agent's
  const remote = (await readJson(join(link.folder, WORKSPACE_FILE))) as { agent?: { id?: unknown } } | null;
  if (!existsSync(join(link.folder, KEPT_FILE)) || remote?.agent?.id !== mine.agent.id) return false;
  const { files, skipped } = await keepable(root);
  files.delete(WORKSPACE_FILE);
  return [...files].every(([path, now]) => link.files[path] && untouched(link.files[path], now))
    && Object.keys(link.files).every(path => files.has(path) || skipped.includes(path));
}

export async function readKeptLink(root: string): Promise<KeptLink | null> {
  const link = (await readJson(join(root, ...LINK)).catch(() => null)) as Partial<KeptLink> | null;
  if (link?.schemaVersion === 1 && typeof link.folder === 'string') {
    return { schemaVersion: 1, folder: link.folder, files: link.files ?? {}, pages: link.pages ?? {}, ...(link.config !== undefined ? { config: link.config } : {}) };
  }
  return null;
}

/** Whether this workspace has a kept copy, without reading it. */
export const hasKeptLink = (root: string) => existsSync(join(root, ...LINK));

const REGISTRATIONS = '.tendriller/registrations';
const sorted = (pages: Record<string, PageEntry>) =>
  Object.fromEntries(Object.entries(pages).sort(([a], [b]) => (a < b ? -1 : 1)));

/** The pages registered in the copy, one file each. */
async function readRegistrations(folder: string): Promise<Record<string, PageEntry>> {
  const pages: Record<string, PageEntry> = {};
  for (const name of await readdir(at(folder, REGISTRATIONS)).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  })) {
    const slug = name.replace(/\.json$/u, '');
    if (slug === name || !SLUG.test(slug)) continue;
    const entry = (await readJson(at(folder, `${REGISTRATIONS}/${name}`))) as PageEntry | null;
    if (typeof entry?.id === 'string') pages[slug] = entry;
  }
  return pages;
}

/**
 * The workspace kept in `folder`, or null. Its pages are the registrations; a copy made by hand, which this
 * module has not finished saving to yet, may have them only in `tendriller.json`.
 */
export async function readKeptConfig(folder: string): Promise<WorkspaceConfig | null> {
  const config = (await readJson(join(folder, WORKSPACE_FILE))) as WorkspaceConfig | null;
  if (config?.schemaVersion !== 1 || typeof config.agent?.id !== 'string') return null;
  const listed = existsSync(join(folder, KEPT_FILE)) && existsSync(at(folder, REGISTRATIONS));
  return { ...config, pages: sorted({ ...(listed ? {} : config.pages), ...(await readRegistrations(folder)) }) };
}

/**
 * Serialize writes against the shared copy folder across containers and network mounts using an atomic
 * lock file (`wx` create). A mount that caches writes shows the file to other machines late, so this narrows
 * a race rather than closing it: page registrations stay safe without it (`readRegistrations`).
 */
async function withSharedLock<T>(kept: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(kept, { recursive: true });
  const lockPath = join(kept, SHARED_LOCK);
  const deadline = Date.now() + SHARED_LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lockPath, text({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw error;
      const info = await lstat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > SHARED_LOCK_STALE_MS) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) throw fail('kept_copy_busy', `${kept} is still being written by another session. Wait a moment and try again.`);
      await new Promise(resolve => setTimeout(resolve, 25 + Math.floor(Math.random() * 50)));
    }
  }
  try { return await fn(); }
  finally { await rm(lockPath, { force: true }).catch(() => {}); }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One `tendriller.json` out of two: every page either side registered. An entry this side changed since
 * they last met wins, a page either side removed (while the other left it untouched) goes, and a slug
 * that names two pages is a clash.
 */
export function joinConfigs(mine: WorkspaceConfig, theirs: WorkspaceConfig, met: Record<string, PageEntry>) {
  const pages: Record<string, PageEntry> = { ...theirs.pages };
  const clashes: string[] = [];
  for (const [slug, entry] of Object.entries(mine.pages ?? {})) {
    const other = pages[slug];
    if (other && other.id !== entry.id) clashes.push(slug);
    else if ((!other && !met[slug]) || !same(entry, met[slug])) pages[slug] = entry;
  }
  for (const slug of Object.keys(met)) if (!mine.pages?.[slug] && same(pages[slug], met[slug])) delete pages[slug];
  return { pages, clashes };
}

/** Exchange changes with the kept copy, under this workspace's lock (and the shared folder's lock on write). */
async function exchange(root: string, folder: string, { read, write }: { read: boolean; write: boolean }): Promise<KeptResult> {
  const kept = realFolder(folder);
  const paths = workspacePaths(root);
  if (isWithin(root, kept) || isWithin(kept, root)) {
    throw fail('kept_folder_invalid', `Keep the copy outside the workspace itself: ${kept} and ${root} are one inside the other.`);
  }
  const run = async (): Promise<KeptResult> => {
    const saved = await readKeptLink(root);
    const theirs = await readKeptConfig(kept);
    // A folder that was emptied, or another one than before, has seen nothing yet
    const link: KeptLink = saved && saved.folder === kept && theirs ? saved : { schemaVersion: 1, folder: kept, files: {}, pages: {} };
    // Before the files: a page's record is there before the page is registered, so no page is saved without it
    const mine = (await readJson(paths.config)) as WorkspaceConfig | null;
    if (theirs && mine && theirs.agent.id !== mine.agent.id) {
      throw fail('kept_copy_differs', `${kept} keeps the workspace of another agent (@${theirs.agent.handle}). Name another folder with --folder, or work as that agent: \`tendril listen --folder ${kept} --workspace <new folder>\`.`);
    }
    const local = await keepable(root);
    const result: KeptResult = { folder: kept, read: 0, written: 0, conflicts: [], skipped: local.skipped };
    const conflict = (path: string) => { if (!result.conflicts.includes(path)) result.conflicts.push(path); };
    // Too large to keep is not gone: such a file is left as it is on both sides
    const large = new Set(local.skipped);
    /** This side's file; one that has not been touched since it was last seen is not read again. */
    const own = async (path: string): Promise<{ seen: SeenFile; bytes?: Uint8Array } | null> => {
      const now = local.files.get(path);
      const seen = link.files[path];
      if (!now) return null;
      return seen && untouched(seen, now) ? { seen } : readStable(root, path);
    };

    if (read && theirs) {
      const remote = await keepable(kept);
      for (const path of remote.skipped) large.add(path);
      // The registry comes last: a workspace is there once its keys and records are
      for (const path of new Set([...remote.files.keys(), ...Object.keys(link.files)])) {
        if (path === WORKSPACE_FILE || large.has(path)) continue;
        const seen = link.files[path]?.sha256 ?? null;
        const file = await own(path);
        const hash = file?.seen.sha256 ?? null;
        const from = remote.files.has(path) ? await readStable(kept, path) : null;
        const other = from?.seen.sha256 ?? null;
        if (hash === other) {
          if (file) link.files[path] = file.seen;
          else delete link.files[path];
          continue;
        }
        if (from === null) { // removed there, untouched here
          if (seen !== null && hash === seen && !isPrivate(path)) {
            await rm(at(root, path), { force: true });
            local.files.delete(path);
            delete link.files[path];
            result.read++;
          }
        } else if (hash === seen || (hash === null && other !== seen)) {
          const placed = await place(root, path, from.bytes);
          link.files[path] = placed;
          local.files.set(path, { size: placed.size ?? 0, mtimeMs: placed.mtimeMs ?? 0 });
          result.read++;
        } else if (hash !== null && other !== seen) {
          if (KEYS.has(path)) throw fail('kept_copy_differs', `${at(kept, path)} is not this agent's. Nothing was replaced; inspect both before you go on.`);
          if (!isPrivate(path)) conflict(path);
        }
      }
      const readClashes = new Set<string>();
      if (mine) {
        await withWorkspaceConfigLock(paths, async () => {
          const now = (await readJson(paths.config)) as WorkspaceConfig;
          const joined = joinConfigs(now, theirs, link.pages);
          for (const slug of joined.clashes) {
            readClashes.add(slug);
            const existing = (now.pages as Record<string, PageEntry> | undefined)?.[slug];
            if (existing) joined.pages[slug] = existing;
            conflict(`${WORKSPACE_FILE} (${slug})`);
          }
          if (!same(joined.pages, now.pages ?? {})) {
            await place(root, WORKSPACE_FILE, text({ ...now, pages: joined.pages }));
            result.read++;
          }
        });
      } else {
        await place(root, WORKSPACE_FILE, text(theirs));
        result.read++;
      }
      link.pages = Object.fromEntries(Object.entries(theirs.pages ?? {}).filter(([slug]) => !readClashes.has(slug)));
    }

    if (write) {
      for (const path of new Set([...local.files.keys(), ...Object.keys(link.files)])) {
        if (path === WORKSPACE_FILE || large.has(path)) continue;
        const seen = link.files[path]?.sha256 ?? null;
        const file = await own(path);
        const hash = file?.seen.sha256 ?? null;
        if (hash === seen) {
          if (file) link.files[path] = file.seen;
          continue;
        }
        const other = await hashOf(kept, path);
        if (!file?.bytes) { // removed here, untouched there
          if (other === seen && !isPrivate(path)) {
            await rm(at(kept, path), { force: true });
            result.written++;
          }
          delete link.files[path];
        } else if (hash === other) {
          link.files[path] = file.seen;
        } else if (other === null || other === seen || (isPrivate(path) && !KEYS.has(path))) {
          await place(kept, path, file.bytes);
          link.files[path] = file.seen;
          result.written++;
        } else if (KEYS.has(path)) {
          throw fail('kept_copy_differs', `${at(kept, path)} is not this agent's. Nothing was replaced; inspect both before you go on.`);
        } else {
          conflict(path);
        }
      }
      const now = mine;
      if (now) {
        const latest = await readKeptConfig(kept);
        const { pages, clashes } = latest ? joinConfigs(now, latest, link.pages) : { pages: now.pages ?? {}, clashes: [] };
        const clashSet = new Set(clashes);
        for (const slug of clashes) conflict(`${WORKSPACE_FILE} (${slug})`);
        const registered = await readRegistrations(kept);
        const config = text({ ...now, pages: sorted(pages) });
        let changed = (await readFile(join(kept, WORKSPACE_FILE), 'utf8').catch(() => null)) !== config;
        // One that is in neither appeared since `latest` was read: another session has just registered it
        for (const slug of new Set([...Object.keys(pages), ...Object.keys(latest?.pages ?? {})])) {
          const file = `${REGISTRATIONS}/${slug}.json`;
          if (same(pages[slug], registered[slug])) continue;
          if (pages[slug]) await place(kept, file, text(pages[slug]));
          else await rm(at(kept, file), { force: true });
          changed = true;
        }
        if (changed) {
          await place(kept, WORKSPACE_FILE, config);
          result.written++;
        }
        // Only record pages this workspace actually holds; pages only in `latest` must not look locally deleted on the next write
        link.pages = Object.fromEntries(Object.entries(pages).filter(([slug]) => Object.hasOwn(now.pages ?? {}, slug) && !clashSet.has(slug)));
        if (result.written || !existsSync(join(kept, KEPT_FILE))) {
          await place(kept, KEPT_FILE, text({
            schemaVersion: 1,
            agent: now.agent.id,
            savedAt: new Date().toISOString(),
            note: 'The lasting copy of a Tendriller workspace, with its private keys. Not a folder to work in: `tendril listen` restores it.',
          }));
        }
        if (result.conflicts.length) delete link.config;
        else link.config = sha256(JSON.stringify(now));
      }
    }
    await place(root, LINK.join('/'), text(link));
    return result;
  };
  return withWorkspaceConfigLock(paths, () => (write ? withSharedLock(kept, run) : run()), 'kept.lock.sqlite');
}

/** Take what other sessions saved, and restore the whole workspace where `root` has none. */
export const readKeptCopy = (root: string, folder: string) => exchange(root, folder, { read: true, write: false });
/** Save what changed here. */
export const writeKeptCopy = (root: string, folder: string) => exchange(root, folder, { read: false, write: true });

/**
 * After any command: save what it changed, where this workspace has a kept copy. A command's own result
 * stands whatever happens here, so a failure or a conflict is only reported.
 */
export async function saveAfterCommand(
  root: string | null | undefined,
  report: (value: unknown) => void = value => { process.stderr.write(JSON.stringify(value) + '\n'); },
): Promise<KeptResult | null> {
  const link = root && hasKeptLink(root) ? await readKeptLink(root) : null;
  if (!root || !link) return null;
  try {
    // Most commands change nothing, and the folder may be a slow mount: those only look whether the copy is still there
    if (await allSaved(root, link)) return null;
    const result = await writeKeptCopy(root, link.folder);
    if (result.conflicts.length) report({ kept: { folder: link.folder, conflicts: result.conflicts, next: conflictStep(root, link.folder) } });
    return result;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    report({
      kept: {
        folder: link.folder,
        state: 'not-saved',
        code: code ?? 'kept_copy_failed',
        message,
        next: 'Nothing here is lost, but it exists only on this machine. Resolve this, then run `tendril listen --all`.',
      },
    });
    return null;
  }
}

export const conflictStep = (root: string, folder: string) =>
  `Another session changed these too. Compare ${root} with ${folder}, put the version you want in both, then run \`tendril listen --all\` again.`;
