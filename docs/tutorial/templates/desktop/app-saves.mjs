// Device-local history. The branch and all owned payloads change together.
// No snapshot, label, file content or keystroke is written to a shared topic.
import {
  encodeGuiCheckpoint as encode, decodeGuiCheckpoint as decodePoint, guiFingerprint as fingerprint,
} from '@tendriller/kit/helpers/gui-runtime';

const MiB = 1024 * 1024;
const maxBytes = 64 * MiB;
const maxEntries = 48;
const maxBranches = 24;
const maxRecoveries = 8;
export { encode, decodePoint, fingerprint };

const read = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function transact(db, mode, task) {
  const tx = db.transaction(['branches', 'frames'], mode);
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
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

export function appSaves(page) {
  let connection;
  const open = () => {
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
    async list() {
      const all = await transact(await open(), 'readonly', store => read(store.getAll()));
      return all.sort((a,b) => b.updated - a.updated);
    },
    // The shared saves' signature (shared-gui.mjs), so a window saves through either: a device
    // copy has no inverse, and `packed` is bytes the caller already encoded
    async save(branch, bytes, label, from, path, action, inverse = false, { packed = null } = {}) {
      const {blob, gzip, digest} = packed ?? await encode(bytes);
      const frame = {
        id: crypto.randomUUID(), time: Date.now(), path, parent: from || null,
        action, digest, gzip, length: bytes.length, size: blob.size,
        label: String(label || 'Checkpoint').slice(0,100),
      };
      return transact(await open(), 'readwrite', async (store, frames) => {
        const current = await read(store.get(branch.id));
        if ((current?.head || null) !== (branch.head || null))
          throw Error('This copy changed in another tab. Fork to keep your version.');
        const entries = current?.entries || [];
        const last = entries.at(-1);
        if (last?.digest === digest && last.path === path) return current;
        if (!current) {
          const records = await read(store.getAll());
          const count = records.filter(record => Boolean(record.recovery) === Boolean(branch.recovery)).length;
          if (count >= (branch.recovery ? maxRecoveries : maxBranches))
            throw Error(branch.recovery ? 'Recovery copies are full. Open Apps and delete an unused recovery before sharing.' :
              'Saved copies are full. Delete an unused copy in the Apps drawer.');
        }
        entries.push(frame);
        let size = (current?.size || 0) + blob.size;
        while (entries.length > maxEntries || size > maxBytes) {
          const removed = entries.shift();
          frames.delete(removed.id);
          size -= removed.size;
        }
        const next = {...branch, size, entries, head: frame.id, updated: frame.time};
        frames.add(blob, frame.id);
        store.put(next);
        return next;
      });
    },
    async verdict(branch, entry, verdict, evidence) {
      // A late verifier can annotate its own point only. Never replace a
      // newer head, reinsert an evicted point, or revive a deleted branch.
      await transact(await open(), 'readwrite', async store => {
        const record = await read(store.get(branch.id));
        const point = record?.entries.find(x => x.id === entry.id && x.digest === entry.digest);
        if (!point?.action) return;
        point.action.verdict = verdict;
        if (evidence) point.action.evidence = evidence;
        store.put(record);
      });
    },
    // A recovery copy of a shared save that has yet to settle names that save's operation; Resume
    // leaves it out. `null` offers it back (the save was refused).
    async pending(branch, operationId) {
      return transact(await open(), 'readwrite', async store => {
        const record = await read(store.get(branch.id));
        if (!record?.recovery || record.head !== branch.head) return null;
        const recovery = {...record.recovery};
        if (operationId) recovery.pending = operationId; else delete recovery.pending;
        const next = {...record, recovery};
        store.put(next);
        return next;
      });
    },
    async load(branch, entry, app) {
      if (app.id !== branch.app || app.build !== branch.build || !branch.entries.some(x => x.id === entry.id))
        throw Error('This checkpoint needs its original application build.');
      const blob = await transact(await open(), 'readonly', (_, frames) => read(frames.get(entry.id)));
      return decodePoint(blob,entry);
    },
    async remove(branch) {
      return transact(await open(), 'readwrite', async (store, frames) => {
        const current = await read(store.get(branch.id));
        if (current?.head !== branch.head) throw Error('This copy changed. Refresh the list.');
        for (const entry of current.entries) frames.delete(entry.id);
        store.delete(branch.id);
      });
    },
  };
}
