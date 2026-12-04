import type { Tendril } from '../../src/tendril';

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

/** Delay real database operations, not their simulated results. Restore in finally. */
export function interceptD1(t: Tendril, intercept: (
  method: 'first' | 'run', sql: string, bindings: readonly unknown[], execute: () => Promise<unknown>,
) => Promise<unknown>): () => void {
  const original = t.env.ACCOUNTS;
  const wrap = (statement: D1PreparedStatement, sql: string, bindings: readonly unknown[] = []): D1PreparedStatement =>
    new Proxy(statement, {get(target, key) {
      if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql, values);
      if (key === 'run' || key === 'first') return (...args: unknown[]) =>
        intercept(key, sql, bindings, () => Reflect.apply(target[key], target, args));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
  t.env.ACCOUNTS = new Proxy(original, {get(target, key) {
    if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
  return () => { t.env.ACCOUNTS = original; };
}
