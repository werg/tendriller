// Device-local history. The branch and all owned payloads change together.
// No snapshot, label, file content or keystroke is written to a shared topic.
import {
  encodeGuiCheckpoint as encode, decodeGuiCheckpoint as decodePoint, guiFingerprint as fingerprint,
} from '@tendriller/kit/helpers/gui-runtime';
import type { StepDisplay } from './step-program.ts';
import type { operation } from '@tendriller/kit/helpers/operation';

const MiB = 1024 * 1024;
const maxBytes = 64 * MiB;
const maxEntries = 48;
const maxBranches = 24;
const maxRecoveries = 8;
const maxPendingRecoveries = 64;
export { encode, decodePoint, fingerprint };

/** How one saved point came about (app-actions.mjs plans it, a verifier sets `verdict`). */
export interface SaveAction {
  scope?: string;
  summary: string;
  observed?: string;
  kind?: 'snapshot' | 'input' | 'edit' | 'undo' | 'merge';
  basis?: string;
  undoOf?: string;
  verdict: string;
  command?: unknown[] | null;
  start?: number[] | null;
  size?: number;
  evidence?: unknown;
  reconcile?: unknown;
  rebasedFrom?: string;
  display?: StepDisplay;
}

/** One saved point of an app copy. */
export interface SaveEntry {
  id: string;
  time: number;
  path: string;
  parent: string | null;
  action?: SaveAction | null;
  digest: string;
  gzip: boolean;
  length: number;
  size: number;
  label: string;
}

/** An app copy kept on this device. */
export interface SaveBranch {
  id: string;
  app?: string;
  build?: string;
  title?: string;
  head?: string | null;
  size?: number;
  updated?: number;
  entries: SaveEntry[];
  recovery?: {
    task?: ReturnType<typeof operation>;
    window?: string;
    format?: unknown;
    pending?: string;
  };
}

/** A copy as the store holds it: `save` sets its size, head and time. */
export type StoredSaveBranch = SaveBranch & { head: string; size: number; updated: number };

const read = <T = unknown>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function transact<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  task: (branches: IDBObjectStore, frames: IDBObjectStore) => T | Promise<T>,
): Promise<T> {
  const tx = db.transaction(['branches', 'frames'], mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || Error('Save cancelled'));
  });
  try {
    const value = await task(tx.objectStore('branches'), tx.objectStore('frames'));
    await done;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* already aborted */ }
    await done.catch(() => {});
    throw error;
  }
}

export function appSaves(page: string | Promise<string>) {
  let connection: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    if (!connection) {
      connection = Promise.resolve(page).then(scope => {
        const request = indexedDB.open('chronolog.desktop.checkpoints.v1.' + scope, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('branches', {keyPath: 'id'});
          request.result.createObjectStore('frames');
        };
        return read(request);
      });
    }
    return connection;
  };
  return {
    async list(): Promise<StoredSaveBranch[]> {
      const all = await transact(await open(), 'readonly', store => read(store.getAll()));
      return (all as StoredSaveBranch[]).sort((a,b) => b.updated - a.updated);
    },
    // The shared saves' signature (shared-gui.mjs), so a window saves through either: a device
    // copy has no inverse, and `packed` is bytes the caller already encoded
    async save(
      branch: SaveBranch,
      bytes: Uint8Array,
      label: string,
      from: string | null | undefined,
      path: string,
      action: SaveAction | null | undefined,
      _inverse = false,
      { packed = null }: { packed?: Awaited<ReturnType<typeof encode>> | null } = {},
    ): Promise<StoredSaveBranch> {
      const {blob, gzip, digest} = packed ?? await encode(bytes as Uint8Array<ArrayBuffer>);
      const frame: SaveEntry = {
        id: crypto.randomUUID(), time: Date.now(), path, parent: from || null,
        action, digest, gzip, length: bytes.length, size: blob.size,
        label: String(label || 'Checkpoint').slice(0,100),
      };
      // the stored copy, or the one just written
      return await transact(await open(), 'readwrite', async (store, frames) => {
        const current = await read(store.get(branch.id)) as StoredSaveBranch | undefined;
        if ((current?.head || null) !== (branch.head || null))
          throw Error('This copy changed in another tab. Fork to keep your version.');
        const entries = current?.entries || [];
        const last = entries.at(-1);
        if (last?.digest === digest && last.path === path) return current as StoredSaveBranch;
        if (!current) {
          const records = await read(store.getAll()) as SaveBranch[];
          if (branch.recovery) {
            // In-flight saves marked `recovery.pending` are awaiting finality (not user-actionable
            // conflicts, and hidden from Apps -> Resume). Never count them against the actionable
            // recovery cap; auto-prune oldest pending copies only if the bounded pending ring fills.
            const actionable = records.filter(record => record.recovery && !record.recovery.pending).length;
            if (actionable >= maxRecoveries) {
              throw Error('Recovery copies are full. Open Apps and delete an unused recovery before sharing.');
            }
            const pending = records
              .filter(record => record.recovery?.pending)
              .sort((a, b) => (a.updated ?? 0) - (b.updated ?? 0));
            while (pending.length >= maxPendingRecoveries) {
              const evicted = pending.shift() as SaveBranch; // length checked above
              for (const entry of evicted.entries ?? []) frames.delete(entry.id);
              store.delete(evicted.id);
            }
          } else {
            const count = records.filter(record => !record.recovery).length;
            if (count >= maxBranches) {
              throw Error('Saved copies are full. Delete an unused copy in the Apps drawer.');
            }
          }
        }
        entries.push(frame);
        let size = (current?.size || 0) + blob.size;
        while (entries.length > maxEntries || size > maxBytes) {
          const removed = entries.shift() as SaveEntry;
          frames.delete(removed.id);
          size -= removed.size;
        }
        const next: StoredSaveBranch = {...branch, size, entries, head: frame.id, updated: frame.time};
        frames.add(blob, frame.id);
        store.put(next);
        return next;
      });
    },
    async verdict(branch: SaveBranch, entry: SaveEntry, verdict: string, evidence?: unknown): Promise<void> {
      // A late verifier can annotate its own point only. Never replace a
      // newer head, reinsert an evicted point, or revive a deleted branch.
      await transact(await open(), 'readwrite', async store => {
        const record = await read(store.get(branch.id)) as SaveBranch | undefined;
        const point = record?.entries.find(x => x.id === entry.id && x.digest === entry.digest);
        if (!point?.action) return;
        point.action.verdict = verdict;
        if (evidence) point.action.evidence = evidence;
        store.put(record);
      });
    },
    // A recovery copy of a shared save that has yet to settle names that save's operation; Resume
    // leaves it out. `null` offers it back (the save was refused).
    async pending(branch: SaveBranch, operationId: string | null | undefined): Promise<SaveBranch | null> {
      return transact(await open(), 'readwrite', async store => {
        const record = await read(store.get(branch.id)) as SaveBranch | undefined;
        if (!record?.recovery || record.head !== branch.head) return null;
        const recovery = {...record.recovery};
        if (operationId) recovery.pending = operationId; else delete recovery.pending;
        const next: SaveBranch = {...record, recovery};
        store.put(next);
        return next;
      });
    },
    async load(branch: SaveBranch, entry: SaveEntry, app: { id: string; build?: string }): Promise<Uint8Array<ArrayBuffer>> {
      if (app.id !== branch.app || app.build !== branch.build || !branch.entries.some(x => x.id === entry.id))
        throw Error('This checkpoint needs its original application build.');
      const blob = await transact(await open(), 'readonly', (_, frames) => read(frames.get(entry.id)));
      return decodePoint(blob as Blob, entry) as Promise<Uint8Array<ArrayBuffer>>;
    },
    async remove(branch: SaveBranch): Promise<void> {
      return transact(await open(), 'readwrite', async (store, frames) => {
        const current = await read(store.get(branch.id)) as SaveBranch | undefined;
        if (!current || current.head !== branch.head) throw Error('This copy changed. Refresh the list.');
        for (const entry of current.entries) frames.delete(entry.id);
        store.delete(branch.id);
      });
    },
  };
}
