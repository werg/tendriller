// An in-memory IndexedDB: enough of it for app-saves (one database, keyPath and out-of-line keys,
// auto-commit when a transaction has no request left)
export function memoryIndexedDB() {
  const databases = new Map();
  const later = fn => setTimeout(fn, 0);
  const request = (tx, run) => {
    const req = {};
    tx.pending++;
    later(() => {
      try { req.result = run(); req.onsuccess?.(); } catch (error) { req.error = error; req.onerror?.(); }
      tx.pending--;
      tx.settle();
    });
    return req;
  };
  const database = () => {
    const stores = new Map();
    return {
      stores,
      createObjectStore(name, /** @type {{ keyPath?: string }} */ { keyPath } = {}) { stores.set(name, { keyPath, rows: new Map() }); },
      transaction(_names, _mode) {
        const tx = {
          pending: 0, done: false, error: null,
          settle() { later(() => { if (!this.done && this.pending === 0) { this.done = true; this.oncomplete?.(); } }); },
          abort() { if (this.done) throw Error('finished'); this.done = true; later(() => this.onabort?.()); },
          objectStore(name) {
            const { keyPath, rows } = stores.get(name);
            const key = (value, given) => given ?? value[keyPath];
            return {
              get: id => request(tx, () => structuredClone(rows.get(id))),
              getAll: () => request(tx, () => [...rows.values()].map(value => structuredClone(value))),
              put: (value, given) => request(tx, () => { rows.set(key(value, given), structuredClone(value)); }),
              add: (value, given) => request(tx, () => {
                if (rows.has(key(value, given))) throw Error('ConstraintError');
                rows.set(key(value, given), value);
              }),
              delete: id => request(tx, () => { rows.delete(id); }),
            };
          },
        };
        tx.settle();
        return tx;
      },
    };
  };
  return {
    open(name) {
      const req = {};
      later(() => {
        let db = databases.get(name);
        if (!db) {
          databases.set(name, db = database());
          req.result = db;
          req.onupgradeneeded?.();
        }
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  };
}
