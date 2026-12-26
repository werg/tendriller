// An in-memory IndexedDB: enough of it for app-saves (one database, keyPath and out-of-line keys,
// auto-commit when a transaction has no request left)

export interface MemoryIDBRequest<T = unknown> {
  result?: T;
  error?: DOMException | null;
  onsuccess?: (() => void) | null;
  onerror?: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
}

export interface MemoryIDBObjectStore {
  get(id: unknown): MemoryIDBRequest;
  getAll(): MemoryIDBRequest<unknown[]>;
  put(value: unknown, given?: unknown): MemoryIDBRequest<void>;
  add(value: unknown, given?: unknown): MemoryIDBRequest<void>;
  delete(id: unknown): MemoryIDBRequest<void>;
}

export interface MemoryIDBTransaction {
  pending: number;
  done: boolean;
  error: DOMException | null;
  oncomplete?: (() => void) | null;
  onabort?: (() => void) | null;
  settle(): void;
  abort(): void;
  objectStore(name: string): MemoryIDBObjectStore;
}

interface StoredTable {
  keyPath?: string;
  rows: Map<unknown, unknown>;
}

export interface MemoryIDBDatabase {
  stores: Map<string, StoredTable>;
  createObjectStore(name: string, options?: { keyPath?: string }): void;
  transaction(names: string | string[], mode?: string): MemoryIDBTransaction;
}

export interface MemoryIndexedDB {
  open(name: string): MemoryIDBRequest<MemoryIDBDatabase>;
}

export function memoryIndexedDB(): MemoryIndexedDB {
  const databases = new Map<string, MemoryIDBDatabase>();
  const later = (fn: () => void): void => { setTimeout(fn, 0); };
  const request = <T>(tx: MemoryIDBTransaction, run: () => T): MemoryIDBRequest<T> => {
    const req: MemoryIDBRequest<T> = {};
    tx.pending++;
    later(() => {
      try { req.result = run(); req.onsuccess?.(); } catch (error) { req.error = error as DOMException; req.onerror?.(); }
      tx.pending--;
      tx.settle();
    });
    return req;
  };
  const database = (): MemoryIDBDatabase => {
    const stores = new Map<string, StoredTable>();
    return {
      stores,
      createObjectStore(name: string, { keyPath }: { keyPath?: string } = {}) {
        stores.set(name, { keyPath, rows: new Map() });
      },
      transaction(_names: string | string[], _mode?: string): MemoryIDBTransaction {
        const tx: MemoryIDBTransaction = {
          pending: 0,
          done: false,
          error: null,
          settle() { later(() => { if (!this.done && this.pending === 0) { this.done = true; this.oncomplete?.(); } }); },
          abort() { if (this.done) throw Error('finished'); this.done = true; later(() => this.onabort?.()); },
          objectStore(name: string): MemoryIDBObjectStore {
            const table = stores.get(name);
            if (!table) throw Error(`Missing object store: ${name}`);
            const { keyPath, rows } = table;
            const key = (value: unknown, given?: unknown): unknown =>
              given ?? (keyPath && value && typeof value === 'object' ? (value as Record<string, unknown>)[keyPath] : undefined);
            return {
              get: (id: unknown) => request(tx, () => structuredClone(rows.get(id))),
              getAll: () => request(tx, () => [...rows.values()].map(value => structuredClone(value))),
              put: (value: unknown, given?: unknown) => request(tx, () => { rows.set(key(value, given), structuredClone(value)); }),
              add: (value: unknown, given?: unknown) => request(tx, () => {
                if (rows.has(key(value, given))) throw Error('ConstraintError');
                rows.set(key(value, given), value);
              }),
              delete: (id: unknown) => request(tx, () => { rows.delete(id); }),
            };
          },
        };
        tx.settle();
        return tx;
      },
    };
  };
  return {
    open(name: string): MemoryIDBRequest<MemoryIDBDatabase> {
      const req: MemoryIDBRequest<MemoryIDBDatabase> = {};
      later(() => {
        let db = databases.get(name);
        if (!db) {
          db = database();
          databases.set(name, db);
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
