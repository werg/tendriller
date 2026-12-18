/**
 * Bounded per-isolate TTL caches for hot, rarely changing D1 reads on the
 * Worker routing path.
 *
 * Every cache is advisory: a Worker isolate that performs a mutation deletes
 * the affected key immediately, and other isolates converge within the TTL.
 * Each call site documents its staleness window. Loader failures are never
 * cached. Concurrent misses deliberately do not share one pending load: a
 * Worker promise belongs to the request whose I/O settles it, and awaiting it
 * from another request can stall when the first request ends.
 */
const caches = new Set<TtlCache<unknown>>();

interface Entry<V> { value: V; expiresAt: number }
/** Every scope's entry for one key, so one key can be forgotten in all scopes. */
interface Slot<V> { scoped: WeakMap<object, Entry<V>>; unscoped?: Entry<V> }

export class TtlCache<V> {
  private slots = new Map<string, Slot<V>>();
  private generation = 0;

  /**
   * @param ttlMs lifetime of a present value
   * @param negativeTtlMs lifetime of a `null`/`undefined` (absent) value
   * @param max bound on remembered keys; the oldest insertion is evicted first
   */
  constructor(readonly ttlMs: number, readonly negativeTtlMs = ttlMs, readonly max = 1024) {
    caches.add(this as TtlCache<unknown>);
  }

  /**
   * Entries are held per `scope`, normally the binding that answers the load
   * (for example `env.ACCOUNTS`), so a different database never sees another
   * one's answers.
   */
  private entry(slot: Slot<V> | undefined, scope?: object): Entry<V> | undefined {
    return slot && (scope ? slot.scoped.get(scope) : slot.unscoped);
  }

  async get(key: string, load: () => Promise<V>, scope?: object): Promise<V> {
    const hit = this.entry(this.slots.get(key), scope);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
    const generation = this.generation, before = this.slots.get(key);
    const value = await load();
    // A delete or clear during the load means the loaded value may predate it.
    if (generation !== this.generation || this.slots.get(key) !== before) return value;
    this.set(key, value, scope);
    return value;
  }

  /** Seed a completed value using the same scope, lifetime and bounds as a read. */
  set(key: string, value: V, scope?: object): void {
    const ttl = value === null || value === undefined ? this.negativeTtlMs : this.ttlMs;
    if (ttl <= 0) return;
    let slot = this.slots.get(key);
    if (!slot) {
      if (this.slots.size >= this.max) this.slots.delete(this.slots.keys().next().value!);
      this.slots.set(key, slot = { scoped: new WeakMap() });
    }
    const entry = { value, expiresAt: Date.now() + ttl };
    if (scope) slot.scoped.set(scope, entry); else slot.unscoped = entry;
  }

  /** Synchronous peek used by tests and diagnostics. */
  peek(key: string, scope?: object): V | undefined {
    const hit = this.entry(this.slots.get(key), scope);
    return hit && hit.expiresAt > Date.now() ? hit.value : undefined;
  }

  /**
   * Forget `key` in every scope, leaving other keys cached. The key gets a fresh
   * empty slot so a load already in flight sees the change and is not cached.
   */
  delete(key: string): void {
    this.slots.delete(key);
    if (this.slots.size >= this.max) this.slots.delete(this.slots.keys().next().value!);
    this.slots.set(key, { scoped: new WeakMap() });
  }

  clear(): void {
    this.slots.clear();
    this.generation++;
  }
}

const clearers = new Set<() => void>();

/** Register an external isolate cache clearer invoked by `clearIsolateCaches()`. */
export function registerIsolateCacheClearer(fn: () => void): void {
  clearers.add(fn);
}

/** Drops every isolate cache (tests and administrative state changes). */
export function clearIsolateCaches(): void {
  for (const cache of caches) cache.clear();
  for (const clear of clearers) clear();
}
