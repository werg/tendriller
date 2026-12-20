// A page's releases on its log: each branch's `release` register (Chronolog's authority, settled
// by the page's log service) names its files' content hashes, sizes and types, its HTML entry and
// its `chronolog-tree/v1` root. The host stores the files' bytes ahead of the release (`assets`),
// and serves each branch's current release once it settles (`servePageLogReleases`, run after
// every authority fact). Before the page has a log, a granted agent publishes a bootstrap
// release the host serves until the log names one (a browser-first page's first deploy).
import { cachedAccountEntitlements } from './billing/entitlements';
import { DEFAULT_BRANCH } from './branch-delivery';
import { createVersion, enforceVersionRetention, storeContent, takeHeldContent, type VersionFile } from './files';
import { markPublicFiles, type FilePrincipal } from './shared-files';
import { HttpError, json, readJson } from './http';
import { sha256Hex } from './ids';
import { notifyPublicationWatchers } from './publication-watch';
import { setVersionTreeRoot } from './release-tree';
import { RESOURCE_LIMITS } from '../../contract/limits.mjs';
import type { Tendril } from './tendril';

/** Asset bytes one request may carry (base64 in JSON); a larger release sends several. */
export const LOG_ASSET_REQUEST_BYTES = 8 * 1024 * 1024;
const RELEASE_KEY = (branch: string) => `log_release:${branch}`;
/** A branch's bootstrap release (served before the page had a log, until the log names one). */
const BOOTSTRAP_KEY = (branch: string) => `log_bootstrap:${branch}`;
const RELEASES_DIRTY = 'log_releases_dirty';
const HASH = /^[0-9a-f]{64}$/u;
const TREE_ROOT = /^cas:sha256-[0-9a-f]{64}$/u;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;

/** The registers of the page log's authority that decide what the host serves. */
interface AuthorityView {
  readonly releases: ReadonlyMap<string, unknown>;
  readonly routes: ReadonlyMap<string, string>;
}

interface ReleaseLike {
  readonly treeRoot: string;
  readonly entry: string;
  readonly files: Readonly<Record<string, { readonly hash: string; readonly size: number; readonly type: string }>>;
  readonly author?: string;
}

function storedReady(t: Tendril, hash: string, size: number): boolean {
  const stored = t.db.one<{ size: number; status: string }>('SELECT size,status FROM stored_files WHERE hash=?', hash);
  return stored?.status === 'ready' && stored.size === size;
}

function base64Bytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || value.length > Math.ceil(LOG_ASSET_REQUEST_BYTES / 3) * 4) throw new HttpError(413, 'release_assets_too_large');
  let binary: string;
  try { binary = atob(value); } catch { throw new HttpError(400, 'release_assets_invalid', 'Expected base64 bytes'); }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * `POST …/log/assets`: `{ have: [hash] }` answers which are missing, after taking those the host
 * holds that `principal` may take without sending them (shared-files.ts: public files, and those
 * its own references hold; any other file is missing whether the host holds it or not);
 * `{ assets: [{ hash, bytes, type }] }` stores them (each checked against its sha256). Only a
 * principal that may publish to the page calls it (the page owner, or a granted agent with
 * `publication:write`).
 */
export async function handleLogAssets(t: Tendril, req: Request, principal: FilePrincipal): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson<{ have?: unknown; assets?: unknown }>(req, Math.ceil(LOG_ASSET_REQUEST_BYTES / 3) * 4 + 64 * 1024);
  if (Array.isArray(body.have)) {
    if (body.have.length > RESOURCE_LIMITS.files_per_publication) throw new HttpError(400, 'release_assets_invalid', 'Too many hashes');
    // A file the host holds that this caller may take is taken from there (shared-files.ts): not sent again
    const owner = t.db.get<string | null>('owner_account', null);
    const pageLimit = owner ? (await cachedAccountEntitlements(t.env, owner).catch(() => null))?.quotas.pageStorageBytes : undefined;
    const missing = await takeHeldContent(t, body.have.filter((h): h is string => typeof h === 'string' && HASH.test(h)), { pageLimit, principal });
    return json({ missing });
  }
  if (!Array.isArray(body.assets)) throw new HttpError(400, 'release_assets_invalid', 'Send { have } or { assets }');
  const owner = t.db.get<string | null>('owner_account', null);
  const pageLimit = owner ? (await cachedAccountEntitlements(t.env, owner).catch(() => null))?.quotas.pageStorageBytes : undefined;
  let total = 0;
  const decoded: Array<{ readonly hash: string; readonly buffer: ArrayBuffer; readonly type: string }> = [];
  for (const raw of body.assets) {
    const asset = raw as { hash?: unknown; bytes?: unknown; type?: unknown } | null;
    if (!asset || typeof asset.hash !== 'string' || !HASH.test(asset.hash) || typeof asset.type !== 'string' || asset.type.length > 256) {
      throw new HttpError(400, 'release_assets_invalid', 'Each asset is { hash, bytes, type }');
    }
    const bytes = base64Bytes(asset.bytes);
    total += bytes.byteLength;
    if (total > LOG_ASSET_REQUEST_BYTES) throw new HttpError(413, 'release_assets_too_large');
    if (await sha256Hex(bytes) !== asset.hash) throw new HttpError(400, 'release_assets_invalid', 'Asset content does not match its hash');
    decoded.push({ hash: asset.hash, buffer: bytes.buffer as ArrayBuffer, type: asset.type });
  }
  // Store with bounded concurrency (Cloudflare Workers' 6-connection outgoing pool) so multi-chunk
  // releases never stall behind serial R2 HEAD/PUT + quota RPC round-trips.
  const CONCURRENCY = 6;
  let stored = 0;
  let nextIndex = 0;
  let firstError: unknown = null;
  const worker = async () => {
    while (firstError === null) {
      const idx = nextIndex++;
      if (idx >= decoded.length) return;
      const item = decoded[idx]!;
      try {
        await storeContent(t, item.buffer, item.type, { pageLimit, principal });
        stored += 1;
      } catch (err) {
        if (firstError === null) firstError = err;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, decoded.length) }, () => worker()));
  if (firstError !== null) throw firstError;
  return json({ stored });
}

function releaseFiles(t: Tendril, release: ReleaseLike): Map<string, VersionFile> | null {
  const files = new Map<string, VersionFile>();
  for (const [path, f] of Object.entries(release.files)) {
    if (!storedReady(t, f.hash, f.size)) return null;
    files.set(path, { path, hash: f.hash, size: f.size, type: f.type });
  }
  return files;
}

async function serveRelease(t: Tendril, branch: string, release: ReleaseLike, by: string | null, isDefault: boolean, key = RELEASE_KEY(branch)): Promise<number | null> {
  const files = releaseFiles(t, release);
  if (files === null) return null;
  let served: number | null = null;
  await createVersion(t, files, null, by, {
    entry: release.entry,
    branch,
    isDefault,
    beforeCommit: async () => {},
    commit(version) {
      served = version;
      setVersionTreeRoot(t, version, release.treeRoot);
      t.db.set(key, { treeRoot: release.treeRoot, version });
      t.db.run(
        `INSERT INTO branch_versions(branch, version, op_id, finalized) VALUES(?, ?, ?, 1)
         ON CONFLICT(branch) DO UPDATE SET version = excluded.version, op_id = excluded.op_id, finalized = 1`,
        branch, version, release.treeRoot,
      );
    },
  });
  return served;
}

/** The log service settled an authority fact: serve what changed in its releases (now, or at the next request). */
export function noteLogAuthorityChange(t: Tendril, before: AuthorityView, after: AuthorityView): void {
  const released = before.releases.size !== after.releases.size || [...after.releases].some(([branch, r]) => before.releases.get(branch) !== r);
  if (released || before.routes.get('default') !== after.routes.get('default')) t.db.set(RELEASES_DIRTY, true);
}

/**
 * Serve each branch's current release from the page log's registers: a new tree becomes a version
 * (once its files are stored); a withdrawn release stops being served. The selected version is the
 * default branch's (`defaultBranch`: the log's `default` route), wherever that route points now.
 * A release anyone may read (`openBranch`: the page's readers are open and the branch reads as the
 * page does) that screening does not restrict makes its files public (shared-files.ts).
 */
export async function servePageLogReleases(
  t: Tendril,
  releases: ReadonlyMap<string, ReleaseLike>,
  defaultBranch: string,
  openBranch: (branch: string) => boolean = () => false,
): Promise<{ served: number; waiting: string[] }> {
  if (!t.db.get<boolean>(RELEASES_DIRTY, false)) return { served: 0, waiting: [] };
  let served = 0;
  const waiting: string[] = [];
  for (const [branch, release] of releases) {
    if (t.db.get<{ treeRoot: string } | null>(RELEASE_KEY(branch), null)?.treeRoot === release.treeRoot) continue;
    const version = await serveRelease(t, branch, release, release.author ? `pk:${release.author.slice(0, 16)}` : null, branch === defaultBranch);
    if (version === null) { waiting.push(branch); continue; }
    served += 1;
    if (openBranch(branch) && (t.db.one<{ risk_score: number }>('SELECT risk_score FROM versions WHERE version = ?', version)?.risk_score ?? 0) < 5)
      await markPublicFiles(t.env, Object.values(release.files).map(file => file.hash));
  }
  let removedBranch = false;
  for (const row of t.db.all<{ k: string }>("SELECT k FROM meta WHERE k LIKE 'log_release:%'")) {
    const branch = row.k.slice('log_release:'.length);
    if (releases.has(branch)) continue;
    t.db.del(row.k);
    // The branch's bootstrap release, if it had one, is served again
    const bootstrap = t.db.get<{ treeRoot: string; version: number } | null>(BOOTSTRAP_KEY(branch), null);
    if (bootstrap) {
      t.db.run('UPDATE branch_versions SET version = ?, op_id = ? WHERE branch = ?', bootstrap.version, bootstrap.treeRoot, branch);
      if (branch === defaultBranch) t.db.set('current', bootstrap.version);
    } else {
      t.db.run('DELETE FROM branch_versions WHERE branch = ?', branch);
      if (branch === defaultBranch) t.db.set('current', 0);
    }
    removedBranch = true;
    served += 1;
  }
  if (removedBranch) {
    await enforceVersionRetention(t).catch(() => {});
  }
  // A `default` route that moved selects its branch's served release
  const selected = t.db.one<{ version: number }>('SELECT version FROM branch_versions WHERE branch = ?', defaultBranch)?.version ?? 0;
  const moved = selected > 0 && t.db.get<number>('current', 0) !== selected;
  if (moved) t.db.set('current', selected);
  if (waiting.length === 0) t.db.del(RELEASES_DIRTY);
  if (served > 0 || moved) {
    notifyPublicationWatchers(t);
  }
  return { served, waiting };
}

/**
 * `POST …/log/bootstrap-release` by a granted agent before the page has a log: `{ branch?, entry,
 * files: [{ path, hash, size, type }], treeRoot }`, every file already stored. The host serves it
 * until the page's log names a release for the branch.
 */
export async function handleBootstrapRelease(t: Tendril, req: Request, by: string, hasLog: boolean): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  if (hasLog) throw new HttpError(409, 'page_log_exists', 'This page has a log: publish the release on it');
  const body = await readJson<{ branch?: unknown; entry?: unknown; files?: unknown; treeRoot?: unknown }>(req, 4 * 1024 * 1024);
  const branch = body.branch === undefined ? DEFAULT_BRANCH : body.branch;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) throw new HttpError(400, 'release_invalid', 'Bad branch');
  if (typeof body.treeRoot !== 'string' || !TREE_ROOT.test(body.treeRoot)) throw new HttpError(400, 'release_invalid', 'A release names its chronolog-tree/v1 treeRoot');
  if (typeof body.entry !== 'string' || !Array.isArray(body.files) || body.files.length > RESOURCE_LIMITS.files_per_publication) {
    throw new HttpError(400, 'release_invalid', 'A release is { entry, files, treeRoot }');
  }
  const files: Record<string, { hash: string; size: number; type: string }> = {};
  for (const raw of body.files) {
    const f = raw as { path?: unknown; hash?: unknown; size?: unknown; type?: unknown } | null;
    if (!f || typeof f.path !== 'string' || typeof f.hash !== 'string' || !HASH.test(f.hash) || typeof f.size !== 'number' || typeof f.type !== 'string') {
      throw new HttpError(400, 'release_invalid', 'Each file is { path, hash, size, type }');
    }
    files[f.path] = { hash: f.hash, size: f.size, type: f.type };
  }
  const release = { treeRoot: body.treeRoot, entry: body.entry, files };
  const kept = t.db.get<{ treeRoot: string; version: number } | null>(BOOTSTRAP_KEY(branch), null);
  if (kept?.treeRoot === release.treeRoot) return json({ branch, treeRoot: release.treeRoot, version: kept.version, served: true });
  const version = await serveRelease(t, branch, release, by, branch === DEFAULT_BRANCH, BOOTSTRAP_KEY(branch));
  if (version === null) throw new HttpError(409, 'release_content_missing', 'Upload every file (log/assets) before the release');
  notifyPublicationWatchers(t);
  return json({ branch, treeRoot: release.treeRoot, version, served: true });
}

/** The release each branch serves now, from the log (or the bootstrap release before it has one). */
export function servedLogReleases(t: Tendril): Record<string, { treeRoot: string; version: number }> {
  const out: Record<string, { treeRoot: string; version: number }> = {};
  for (const row of t.db.all<{ k: string }>("SELECT k FROM meta WHERE k LIKE 'log_release:%'")) {
    const value = t.db.get<{ treeRoot: string; version: number } | null>(row.k, null);
    if (value) out[row.k.slice('log_release:'.length)] = value;
  }
  return out;
}
