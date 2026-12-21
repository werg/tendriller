// The host's one copy of each publication file (docs/design/SHARED_OS_IMAGE.md#publication-files).
//
// Pages of one host publish many identical files (a template's bundles, its games and media): R2
// holds each once, under `shared/files/v1/<sha256>`, written only after the bytes were checked
// against the hash. The page keeps its own `stored_files` row (counted against its storage and its
// account as before, and collected with its versions), and a row in D1 `shared_file_refs`; the
// bytes are deleted when the last page lets go. D1 orders a page taking a reference against the
// last page letting go: a reference is taken only of a file that is not being deleted, and a file
// is marked for deletion only while no page refers to it.
//
// A probe never tells a page what another account's private pages hold. A page's `log/assets`
// probe takes the host's copy without the bytes only of a file its caller can already read by
// construction (`adoptable`): one a page published openly (`public`), or one a reference of the
// caller's own holds (the caller's account sent or took it for one of its pages, and that
// reference keeps the copy alive whatever other pages do). Every other file is answered missing
// whether the host holds it or not, and its upload writes the bytes either way: the host still
// keeps one copy, and only the upload's bandwidth is spent.
//
// Pages stored their files under `t/<page>/files/<sha256>` before: a read falls back to that copy.
import type { Env } from './env';
import { HttpError } from './http';
import { immutableObject } from './immutable-cache';

export const sharedFileKey = (hash: string): string => `shared/files/v1/${hash}`;
/** Where a page kept its own copy of a file before files were shared. */
export const pageFileKey = (tid: string, hash: string): string => `t/${tid}/files/${hash}`;

/** A file the host holds, ready to share. */
export interface SharedFile {
  readonly hash: string;
  readonly size: number;
  readonly riskScore: number;
  /** True when the host itself ships this immutable asset (`principal LIKE 'service:%'`). */
  readonly serviceManaged?: boolean;
}

/** D1 binds at most 100 parameters a statement. */
const IN_CHUNK = 90;
/** An unreferenced file younger than this is left to its writer (it may be between steps). */
export const SHARED_FILE_GRACE_MS = 60 * 60_000;

/**
 * Who sent or took a file for a page: its account (`acct:<id>`), or an agent no account has
 * claimed (`agent:<id>`), or the service's shipped Home modules (`service:home`).
 * `null` (a fork's copy or personalized host files) adopts only public files.
 */
export type FilePrincipal = string | null;
export const accountPrincipal = (accountId: string): string => `acct:${accountId}`;
/** True for immutable assets shipped by the host itself (e.g. `service:home`), exempt from user storage quotas. */
export const isServicePrincipal = (principal: FilePrincipal): boolean =>
  typeof principal === 'string' && principal.startsWith('service:');

/**
 * A file `principal` may take without sending it: held by a reference of its own, or public while
 * it still is. `public` records that an open release once named it; whether that still makes it
 * public is read live: a page that holds it is still active, not held (taken down) and publicly
 * readable, and screening did not flag it (risk 5 and up, as versions are). A page made private, a
 * page taken down or a flagged file stops lending its bytes; anyone else sends them instead.
 */
const ADOPTABLE = `f.state = 'ready' AND (
  (f.public = 1 AND f.risk_score < 5 AND EXISTS (SELECT 1 FROM shared_file_refs p JOIN tendrils t ON t.id = p.page_id
    WHERE p.hash = f.hash AND t.state = 'active' AND t.held = 0 AND t.open_readers = 1))
  OR EXISTS (SELECT 1 FROM shared_file_refs o WHERE o.hash = f.hash AND o.principal = ?))`;

/**
 * Which of `hashes` `principal` may take from the host without sending them (`ADOPTABLE`), with
 * their sizes and screening scores. A file another account's private page holds is not among them.
 */
export async function adoptableSharedFiles(env: Env, hashes: readonly string[], principal: FilePrincipal): Promise<Map<string, SharedFile>> {
  const held = new Map<string, SharedFile>();
  const unique = [...new Set(hashes)];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const part = unique.slice(i, i + IN_CHUNK);
    const rows = await env.ACCOUNTS.prepare(`SELECT f.hash, f.size, f.risk_score,
        EXISTS (SELECT 1 FROM shared_file_refs s WHERE s.hash = f.hash AND s.principal LIKE 'service:%') AS service_managed
      FROM shared_files f WHERE ${ADOPTABLE} AND f.hash IN (${part.map(() => '?').join(',')})`)
      .bind(principal ?? '', ...part).all<{ hash: string; size: number; risk_score: number; service_managed: number }>();
    for (const row of rows.results) {
      held.set(row.hash, {
        hash: row.hash,
        size: row.size,
        riskScore: row.risk_score,
        ...(row.service_managed ? { serviceManaged: true } : {}),
      });
    }
  }
  return held;
}

/**
 * Take `tid`'s reference to each of `files` for `principal`, to store their bytes: one D1 batch
 * (one transaction) per `IN_CHUNK` files records each file the host does not hold yet as being
 * written, takes the reference to each that is not being deleted, and reads back each one's state.
 * `ready`: the host holds the bytes. `writing`: the caller stores them under `sharedFileKey`, then
 * calls `sharedFilesStored`. `busy`: they are being deleted, no reference was taken; ask again.
 * A file whose host copy has another size is let go of and listed apart (`mismatched`).
 */
export async function takeSharedFiles(env: Env, tid: string, files: readonly SharedFile[],
  { principal = null, now = Date.now() }: { principal?: FilePrincipal; now?: number } = {}):
  Promise<{ states: Map<string, 'ready' | 'writing' | 'busy'>; mismatched: string[] }> {
  const states = new Map<string, 'ready' | 'writing' | 'busy'>();
  const mismatched: string[] = [];
  const unique = [...new Map(files.map(file => [file.hash, file])).values()];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const part = unique.slice(i, i + IN_CHUNK);
    const results = await env.ACCOUNTS.batch([
      ...part.flatMap(file => [
        env.ACCOUNTS.prepare(`INSERT OR IGNORE INTO shared_files (hash, size, risk_score, state, created_at) VALUES (?, ?, ?, 'writing', ?)`)
          .bind(file.hash, file.size, file.riskScore, now),
        env.ACCOUNTS.prepare(`INSERT OR IGNORE INTO shared_file_refs (hash, page_id, principal) SELECT ?, ?, ? WHERE EXISTS
            (SELECT 1 FROM shared_files WHERE hash = ? AND state != 'deleting')`).bind(file.hash, tid, principal, file.hash),
      ]),
      env.ACCOUNTS.prepare(`SELECT f.hash, f.size, f.state, EXISTS (SELECT 1 FROM shared_file_refs r WHERE r.hash = f.hash AND r.page_id = ?) AS referenced
        FROM shared_files f WHERE f.hash IN (${part.map(() => '?').join(',')})`).bind(tid, ...part.map(file => file.hash)),
    ]);
    const rows = new Map((results.at(-1)!.results as { hash: string; size: number; state: string; referenced: number }[]).map(row => [row.hash, row]));
    for (const file of part) {
      const row = rows.get(file.hash);
      // Only a copy being deleted refuses the reference (any other was inserted above)
      if (row === undefined || !row.referenced) states.set(file.hash, 'busy');
      else if (row.size !== file.size) mismatched.push(file.hash);
      else states.set(file.hash, row.state === 'ready' ? 'ready' : 'writing');
    }
  }
  for (const hash of mismatched) await releaseSharedFile(env, tid, hash);
  return { states, mismatched };
}

/**
 * Take `tid`'s reference to each of `files` without their bytes: one D1 batch (one transaction)
 * per `IN_CHUNK` files takes the reference to each that `principal` may adopt (`ADOPTABLE`,
 * checked in the same statement) and reads back each one's state. Returns each hash's state
 * ('absent': not taken, as `principal` may not take it unsent or the host does not hold it) and,
 * apart, the files whose host copy has another size than given (their reference is let go of).
 */
export async function takeHeldSharedFiles(env: Env, tid: string, files: readonly SharedFile[], principal: FilePrincipal):
  Promise<{ states: Map<string, 'ready' | 'writing' | 'absent'>; mismatched: string[] }> {
  const states = new Map<string, 'ready' | 'writing' | 'absent'>();
  const mismatched: string[] = [];
  for (let i = 0; i < files.length; i += IN_CHUNK) {
    const part = files.slice(i, i + IN_CHUNK);
    const results = await env.ACCOUNTS.batch([
      ...part.map(file => env.ACCOUNTS.prepare(`INSERT OR IGNORE INTO shared_file_refs (hash, page_id, principal) SELECT ?, ?, ? WHERE EXISTS
          (SELECT 1 FROM shared_files f WHERE f.hash = ? AND ${ADOPTABLE})`).bind(file.hash, tid, principal, file.hash, principal ?? '')),
      env.ACCOUNTS.prepare(`SELECT f.hash, f.size, f.state FROM shared_files f WHERE f.hash IN (${part.map(() => '?').join(',')})
        AND EXISTS (SELECT 1 FROM shared_file_refs r WHERE r.hash = f.hash AND r.page_id = ?)`).bind(...part.map(file => file.hash), tid),
    ]);
    const rows = new Map((results.at(-1)!.results as { hash: string; size: number; state: string }[]).map(row => [row.hash, row]));
    for (const file of part) {
      const row = rows.get(file.hash);
      if (row === undefined) states.set(file.hash, 'absent');
      else if (row.size !== file.size) mismatched.push(file.hash);
      else states.set(file.hash, row.state === 'ready' ? 'ready' : 'writing');
    }
  }
  for (const hash of mismatched) await releaseSharedFile(env, tid, hash);
  return { states, mismatched };
}

/**
 * Files a page published openly (a release anyone may read): any page may take them without
 * sending them while a publicly readable, active page still holds them (`ADOPTABLE`). Never
 * unset: what was public stays known; whether it still is, is read at adoption.
 */
export async function markPublicFiles(env: Env, hashes: readonly string[]): Promise<void> {
  const unique = [...new Set(hashes)];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const part = unique.slice(i, i + IN_CHUNK);
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET public = 1 WHERE public = 0 AND hash IN (${part.map(() => '?').join(',')})`).bind(...part).run();
  }
}

/** The bytes of each of `hashes` are stored under `sharedFileKey`: other pages may take them. One D1 call per `IN_CHUNK`. */
export async function sharedFilesStored(env: Env, hashes: readonly string[]): Promise<void> {
  const unique = [...new Set(hashes)];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const part = unique.slice(i, i + IN_CHUNK);
    await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'ready' WHERE state = 'writing' AND hash IN (${part.map(() => '?').join(',')})`).bind(...part).run();
  }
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
    const released = await env.ACCOUNTS.prepare(`DELETE FROM shared_file_refs WHERE page_id = ?
      AND hash IN (SELECT hash FROM shared_file_refs WHERE page_id = ? LIMIT ?)
      RETURNING hash`).bind(tid, tid, IN_CHUNK).all<{ hash: string }>();
    if (!released.results.length) return;
    // A concurrent adoption before the mark keeps the file. Once marked,
    // takeSharedFiles refuses it and the sweep can finish an interrupted delete.
    const hashes = released.results.map(row => row.hash);
    const marked = await env.ACCOUNTS.prepare(`UPDATE shared_files SET state = 'deleting'
      WHERE hash IN (${hashes.map(() => '?').join(',')}) AND state != 'deleting'
      AND NOT EXISTS (SELECT 1 FROM shared_file_refs r WHERE r.hash = shared_files.hash)
      RETURNING hash`).bind(...hashes).all<{ hash: string }>();
    if (!marked.results.length) continue;
    const deleting = marked.results.map(row => row.hash);
    await env.FILES.delete(deleting.map(sharedFileKey));
    await env.ACCOUNTS.prepare(`DELETE FROM shared_files WHERE state = 'deleting'
      AND hash IN (${deleting.map(() => '?').join(',')})`).bind(...deleting).run();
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

/**
 * `immutableObject` of a page's stored file, read as `storedFileObject` reads it. Its edge cache
 * entry is the page's own (as when each page kept its own copy), so a read is no probe of what
 * other pages read; only an open publication's (`sharedPublicContent`) is shared by hash.
 */
export async function storedFileImmutable(env: Env, tid: string, hash: string, options: Parameters<typeof immutableObject>[2] = {}): Promise<Response | null> {
  return (await immutableObject(env, sharedFileKey(hash), { ...options, cacheScope: pageFileKey(tid, hash) })) ?? immutableObject(env, pageFileKey(tid, hash), options);
}
