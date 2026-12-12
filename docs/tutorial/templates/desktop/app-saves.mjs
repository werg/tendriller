// Device-local history. The branch and all owned payloads change together.
// No snapshot, label, file content or keystroke is written to a shared topic.
const MiB = 1024 * 1024;
const maxFrame = 32 * MiB;
const maxBytes = 64 * MiB;
const maxEntries = 48;
const maxBranches = 24;
const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');

export async function fingerprint(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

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

async function encode(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > maxFrame)
    throw Error('Unsupported checkpoint size.');
  const digest = await fingerprint(bytes);
  const raw = new Blob([bytes]);
  if (bytes.length > 4096 && globalThis.CompressionStream) {
    const compressed = await new Response(raw.stream().pipeThrough(new CompressionStream('gzip'))).blob();
    if (compressed.size < raw.size * .95) return {digest, blob: compressed, gzip: true};
  }
  return {digest, blob: raw, gzip: false};
}

export function appSaves(page) {
  let connection;
  const open = () => {
    if (!connection) {
      const request = indexedDB.open('chronolog.desktop.checkpoints.v1.' + page, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('branches', {keyPath: 'id'});
        request.result.createObjectStore('frames');
      };
      connection = read(request);
    }
    return connection;
  };
  return {
    async list() {
      const all = await transact(await open(), 'readonly', store => read(store.getAll()));
      return all.sort((a,b) => b.updated - a.updated);
    },
    async save(branch, bytes, label, from, path) {
      const {blob, gzip, digest} = await encode(bytes);
      const frame = {
        id: crypto.randomUUID(), time: Date.now(), path, parent: from || null,
        digest, gzip, length: bytes.length, size: blob.size,
        label: String(label || 'Checkpoint').slice(0,100),
      };
      return transact(await open(), 'readwrite', async (store, frames) => {
        const current = await read(store.get(branch.id));
        if ((current?.head || null) !== (branch.head || null))
          throw Error('This copy changed in another tab. Fork to keep your version.');
        const entries = current?.entries || [];
        const last = entries.at(-1);
        if (last?.digest === digest && last.path === path) return current;
        if (!current && await read(store.count()) >= maxBranches)
          throw Error('Saved copies are full. Delete an unused copy in the Apps drawer.');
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
    async load(branch, entry, app) {
      if (app.id !== branch.app || app.build !== branch.build || !branch.entries.some(x => x.id === entry.id))
        throw Error('This checkpoint needs its original application build.');
      const blob = await transact(await open(), 'readonly', (_, frames) => read(frames.get(entry.id)));
      if (!blob || blob.size !== entry.size || entry.length > maxFrame)
        throw Error('Checkpoint data is missing.');
      const stream = entry.gzip ? blob.stream().pipeThrough(new DecompressionStream('gzip')) : blob.stream();
      const bytes = new Uint8Array(entry.length);
      const reader = stream.getReader();
      let offset = 0;
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        if (offset + value.length > bytes.length) {
          await reader.cancel();
          throw Error('Invalid checkpoint length.');
        }
        bytes.set(value, offset);
        offset += value.length;
      }
      if (offset !== bytes.length || await fingerprint(bytes) !== entry.digest)
        throw Error('Checkpoint failed its integrity check.');
      return bytes;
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
