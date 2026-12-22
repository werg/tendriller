import assert from 'node:assert/strict'

/** The value, asserted to be there.
 * @template T @param {T} value @param {string} [what]
 * @returns {NonNullable<T>} */
export function present(value, what = 'expected a value') {
  assert.ok(value !== null && value !== undefined, what)
  return /** @type {NonNullable<T>} */ (value)
}

/** What member K holds in whichever branch of a union declares it.
 * @template T @template {PropertyKey} K
 * @typedef {T extends unknown ? K extends keyof T ? T[K] : never : never} Member */

/** A union result, asserted to carry these members, which are then readable.
 * @template T @template {string} K @param {T} value @param {...K} keys
 * @returns {T & { [P in K]: Member<T, P> }} */
export function carrying(value, ...keys) {
  for (const key of keys) assert.ok(value !== null && typeof value === 'object' && key in value, `expected a result with ${key}`)
  return /** @type {T & { [P in K]: Member<T, P> }} */ (value)
}

/** An error as `assert.rejects` and `catch` hand it over: page-log refusals carry `code`, a failed child process its output.
 * @typedef {Error & { code?: string | number, status?: number, transient?: boolean, stdout?: string, stderr?: string }} Thrown */
