import type { EventEmitter } from 'node:events';

/** `any` or `unknown`: a type that says nothing. `unknown extends T` alone is also true of an object whose
 * members are all optional, which has keys. */
export type Untyped<T> = 0 extends (1 & T) ? true : unknown extends T ? [keyof T] extends [never] ? true : false : false;

/** A stand-in for T: any member may be left out, and each one given is checked against T's own. */
export type Fake<T> = Untyped<T> extends true ? T
  : [T] extends [null | undefined | void] ? T
  : T extends string | number | boolean | bigint | symbol ? T
  : T extends (...args: infer A) => infer R ? (...args: A) => Fake<R>
  : T extends NodeJS.EventEmitter ? Partial<EventEmitter> & { [K in Exclude<keyof T, keyof EventEmitter>]?: Fake<T[K]> }
  : T extends Node ? Partial<EventTarget> & { [K in Exclude<keyof T, keyof EventTarget>]?: Fake<T[K]> }
  : T extends PromiseLike<infer V> ? PromiseLike<Fake<V>>
  : T extends readonly (infer E)[] ? readonly Fake<E>[]
  : T extends ArrayBufferView | ArrayBuffer | AbortSignal | Map<unknown, unknown> | Set<unknown> ? T
  : { [K in keyof T]?: Fake<T[K]> };

/** A partial fake, passed where the real T is expected: the test reaches only the members it gives.
 * T comes from where the result goes. With nowhere to take it from, no argument is accepted. */
export const fake = <T>(value: Untyped<NoInfer<T>> extends true ? never : Fake<NoInfer<T>>): T =>
  value as unknown as T;
