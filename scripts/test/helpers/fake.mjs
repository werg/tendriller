/** `any` or `unknown`: a type that says nothing. `unknown extends T` alone is also true of an object whose
 * members are all optional, which has keys.
 * @template T @typedef {0 extends (1 & T) ? true : unknown extends T ? [keyof T] extends [never] ? true : false : false} Untyped */

/** A stand-in for T: any member may be left out, and each one given is checked against T's own.
 * @template T
 * @typedef {Untyped<T> extends true ? T
 *   : [T] extends [null | undefined | void] ? T
 *   : T extends string | number | boolean | bigint | symbol ? T
 *   : T extends (...args: infer A) => infer R ? (...args: A) => Fake<R>
 *   : T extends NodeJS.EventEmitter ? Partial<import('node:events').EventEmitter> & { [K in Exclude<keyof T, keyof import('node:events').EventEmitter>]?: Fake<T[K]> }
 *   : T extends Node ? Partial<EventTarget> & { [K in Exclude<keyof T, keyof EventTarget>]?: Fake<T[K]> }
 *   : T extends PromiseLike<infer V> ? PromiseLike<Fake<V>>
 *   : T extends readonly (infer E)[] ? readonly Fake<E>[]
 *   : T extends ArrayBufferView | ArrayBuffer | AbortSignal | Map<any, any> | Set<any> ? T
 *   : { [K in keyof T]?: Fake<T[K]> }} Fake */

/** A partial fake, passed where the real T is expected: the test reaches only the members it gives.
 * T comes from where the result goes. With nowhere to take it from (TypeScript would settle on `any`
 * in a JavaScript file) no argument is accepted.
 * @template T @param {Untyped<NoInfer<T>> extends true ? never : Fake<NoInfer<T>>} value
 * @returns {T} */
export const fake = value => /** @type {T} */ (/** @type {unknown} */ (value))
