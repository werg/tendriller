import assert from 'node:assert/strict';

/** The value, asserted to be there. */
export function present<T>(value: T, what = 'expected a value'): NonNullable<T> {
  assert.ok(value !== null && value !== undefined, what);
  return value as NonNullable<T>;
}

/** What member K holds in whichever branch of a union declares it. */
export type Member<T, K extends PropertyKey> = T extends unknown ? K extends keyof T ? T[K] : never : never;

/** A union result, asserted to carry these members, which are then readable. */
export function carrying<T, K extends string>(value: T, ...keys: K[]): T & { [P in K]: Member<T, P> } {
  for (const key of keys) {
    assert.ok(value !== null && typeof value === 'object' && key in value, `expected a result with ${key}`);
  }
  return value as T & { [P in K]: Member<T, P> };
}

/** An error as `assert.rejects` and `catch` hand it over: page-log refusals carry `code`, a failed child process its output. */
export type Thrown = Error & {
  code?: string | number;
  status?: number;
  transient?: boolean;
  stdout?: string;
  stderr?: string;
};
