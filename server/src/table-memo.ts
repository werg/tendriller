/**
 * Values derived from one storage table, kept exact without rescanning it.
 *
 * The platform bills every SQLite row a query scans. A derived value (a row count, the live
 * bytes of a quota, an id set) recomputed by scanning its table costs O(table) rows each time,
 * which turns a cheap idle sync, or one stored op, into a read of the whole history. A memo
 * here is tagged with the table's write generation (`Db.generation`): it is served while the
 * generation is unchanged, and a synchronous writer that knows the exact effect of its own
 * writes advances it across them (`advanceTableMemo`). Any other write, a rollback or an object
 * restart changes the generation, and the value is computed once more from the table.
 */
import type { Tendril } from './tendril';

interface Memo { generation: string; value: unknown }

const memos = new WeakMap<Tendril, Map<string, Memo>>();
const MAX_MEMOS = 512;

function memosOf(t: Tendril): Map<string, Memo> {
  let map = memos.get(t);
  if (!map) memos.set(t, map = new Map());
  return map;
}

/** `compute()` from `table`, reused until the table's write generation changes. */
export function tableMemo<T>(t: Tendril, table: string, name: string, compute: () => T): T {
  const map = memosOf(t), key = `${table}\u0000${name}`, generation = t.db.generation(table);
  const hit = map.get(key);
  if (hit && hit.generation === generation) return hit.value as T;
  const value = compute();
  if (!map.has(key) && map.size >= MAX_MEMOS) map.delete(map.keys().next().value!);
  map.set(key, { generation, value });
  return value;
}

/** The memo's value if it is still exact at `generation` (captured before the caller's writes). */
export function peekTableMemo<T>(t: Tendril, table: string, name: string, generation: string): T | undefined {
  const hit = memosOf(t).get(`${table}\u0000${name}`);
  return hit && hit.generation === generation ? hit.value as T : undefined;
}

/**
 * Carry a memo across the caller's own writes: `before` is the table's generation captured
 * before them, `writes` the number of row-writing statements the caller issued to the table
 * since, and `update` applies exactly their effect. Only when the memo was exact at `before`
 * and the generation moved by exactly `writes` (no other write intervened) is it re-tagged with
 * the current generation; otherwise it is left to be recomputed.
 */
export function advanceTableMemo<T>(t: Tendril, table: string, name: string, before: string, writes: number, update: (value: T) => T): void {
  const map = memosOf(t), key = `${table}\u0000${name}`;
  const hit = map.get(key);
  if (!hit || hit.generation !== before) return;
  const [epoch, count] = before.split(':');
  const now = t.db.generation(table);
  if (now !== `${epoch}:${Number(count) + writes}`) return;
  map.set(key, { generation: now, value: update(hit.value as T) });
}
