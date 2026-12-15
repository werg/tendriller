// The host's one copy of each publication file (docs/design/SHARED_OS_IMAGE.md#publication-files).
//
// Pages of one host publish many identical files (a template's bundles, its games and media): R2
// holds each once, under `shared/files/v1/<sha256>`, written only after the bytes were checked
// against the hash. A page that publishes a file the host already holds sends nothing: its
// `log/assets` probe takes a reference and answers the file as held. The page keeps its own
// `stored_files` row (counted against its storage and its account as before, and collected with
// its versions), and a row in D1 `shared_file_refs`; the bytes are deleted when the last page lets
// go. D1 orders a page taking a reference against the last page letting go: a reference is taken
// only of a file that is not being deleted, and a file is marked for deletion only while no page
// refers to it.
//
// Pages stored their files under `t/<page>/files/<sha256>` before: a read falls back to that copy.
import type { Env } from './env';
import { HttpError } from './http';
import { immutableObject } from './immutable-cache';

export const sharedFileKey = (hash: string): string => `shared/files/v1/${hash}`;
/** Where a page kept its own copy of a file before files were shared. */
export const pageFileKey = (tid: string, hash: string): string => `t/${tid}/files/${hash}`;

/** A file the host holds, ready to share. */
export interface SharedFile { readonly hash: string; readonly size: number; readonly riskScore: number }

/** D1 binds at most 100 parameters a statement. */
const IN_CHUNK = 90;
/** An unreferenced file younger than this is left to its writer (it may be between steps). */
export const SHARED_FILE_GRACE_MS = 60 * 60_000;

/** Which of `hashes` the host holds whole, with their sizes and screening scores. */
export async function heldSharedFiles(env: Env, hashes: readonly string[]): Promise<Map<string, SharedFile>> {
  const held = new Map<string, SharedFile>();
  const unique = [...new Set(hashes)];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const part = unique.slice(i, i + IN_CHUNK);
    const rows = await env.ACCOUNTS.prepare(`SELECT hash, size, risk_score FROM shared_files WHERE state = 'ready' AND hash IN (${part.map(() => '?').join(',')})`)
      .bind(...part).all<{ hash: string; size: number; risk_score: number }>();
    for (const row of rows.results) held.set(row.hash, { hash: row.hash, size: row.size, riskScore: row.risk_score });
  }
  return held;
}

/**
 * Take `tid`'s reference to `file`. `ready`: the host holds the bytes. `writing`: the caller stores
 * them under `sharedFileKey`, then calls `sharedFileStored`. `absent` (only with `onlyHeld`): the
 * host does not hold them, and no reference was taken. `busy`: they are being deleted; ask again.
 */
export async function takeSharedFile(env: Env, tid: string, file: SharedFile, { onlyHeld = false, now = Date.now() } = {}): Promise<'ready' | 'writing' | 'absent' | 'busy'> {
  const statements = [
    ...(onlyHeld ? [] : [env.ACCOUNTS.prepare(`INSERT OR IGNORE INTO shared_files (hash, size, risk_score, state, created_at) VALUES (?, ?, ?, 'writing', ?)`)
      .bind(file.hash, file.size, file.riskScore, now)]),
    env.ACCOUNTS.prepare(`INSERT OR IGNORE INTO shared_file_refs (hash, page_id) SELECT ?, ? WHERE EXISTS
      (SELECT 1 FROM shared_files WHERE hash = ? AND ${onlyHeld ? "state = 'ready'" : "state != 'deleting'"})`).bind(file.hash, tid, file.hash),
    env.ACCOUNTS.prepare(`SELECT f.size, f.state, EXISTS (SELECT 1 FROM shared_file_refs r WHERE r.hash = f.hash AND r.page_id = ?) AS referenced
      FROM shared_files f WHERE f.hash = ?`).bind(tid, file.hash),
  ];
  const results = await env.ACCOUNTS.batch(statements);
  const row = (results.at(-1)!.results as { size: number; state: string; referenced: number }[])[0];
  if (row === undefined || !row.referenced) return !onlyHeld && row?.state === 'deleting' ? 'busy' : 'absent';
  if (row.size !== file.size) {
    await releaseSharedFile(env, tid, file.hash);
    throw new HttpError(422, 'digest_size_mismatch', 'Stored content has a different size');
  }
  return row.state === 'ready' ? 'ready' : 'writing';
}

/** The bytes of `hash` are stored under `sharedFileKey`: other pages may take them. */
export async function sharedFileStored(env: Env, hash: string): Promise<void> {
  await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'ready' WHERE hash = ? AND state = 'writing'`).bind(hash).run();
}

/** Let go of `tid`'s reference to `hash`; the bytes are deleted when no page refers to them. */
export async function releaseSharedFile(env: Env, tid: string, hash: string): Promise<void> {
  await env.ACCOUNTS.prepare('DELETE FROM shared_file_refs WHERE hash = ? AND page_id = ?').bind(hash, tid).run();
  await collectSharedFile(env, hash);
}

/**
 * Delete `hash`'s bytes if no page refers to them: marked first, so no page takes them meanwhile;
 * a deletion that fails stays marked and the next sweep finishes it. Returns whether it deleted.
 */
async function collectSharedFile(env: Env, hash: string, { resume = false } = {}): Promise<boolean> {
  const marked = await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'deleting' WHERE hash = ? AND state != 'deleting'
    AND NOT EXISTS (SELECT 1 FROM shared_file_refs WHERE hash = ?) RETURNING hash`).bind(hash, hash).all();
  if (marked.results.length === 0 && !resume) return false;
  await env.FILES.delete(sharedFileKey(hash));
  await env.ACCOUNTS.prepare(`DELETE FROM shared_files WHERE hash = ? AND state = 'deleting'`).bind(hash).run();
  return true;
}

/** A deleted page's references, all let go of. */
export async function releasePageFiles(env: Env, tid: string): Promise<void> {
  for (;;) {
    const rows = await env.ACCOUNTS.prepare('SELECT hash FROM shared_file_refs WHERE page_id = ? LIMIT 500').bind(tid).all<{ hash: string }>();
    if (rows.results.length === 0) return;
    for (const { hash } of rows.results) await releaseSharedFile(env, tid, hash);
  }
}

/**
 * Scheduled: finish deletions that were interrupted, and delete files no page refers to that a
 * page left behind (a writer that stopped between steps). At most `limit` files a run.
 */
export async function sweepSharedFiles(env: Env, { now = Date.now(), limit = 200 } = {}): Promise<{ deleted: number }> {
  const rows = await env.ACCOUNTS.prepare(`SELECT hash, state FROM shared_files f WHERE created_at < ? AND (state = 'deleting'
    OR NOT EXISTS (SELECT 1 FROM shared_file_refs r WHERE r.hash = f.hash)) LIMIT ?`).bind(now - SHARED_FILE_GRACE_MS, limit).all<{ hash: string; state: string }>();
  let deleted = 0;
  for (const { hash, state } of rows.results) if (await collectSharedFile(env, hash, { resume: state === 'deleting' })) deleted++;
  return { deleted };
}

/** A page's stored file: the host's shared copy, or the page's own from before files were shared. */
export async function storedFileObject(env: Env, tid: string, hash: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
  return (await env.FILES.get(sharedFileKey(hash), options)) ?? env.FILES.get(pageFileKey(tid, hash), options);
}

/** `immutableObject` of a page's stored file, read as `storedFileObject` reads it. */
export async function storedFileImmutable(env: Env, tid: string, hash: string, options: Parameters<typeof immutableObject>[2] = {}): Promise<Response | null> {
  return (await immutableObject(env, sharedFileKey(hash), options)) ?? immutableObject(env, pageFileKey(tid, hash), options);
}
