// What tests may assume that product code may not.
import type { AddressInfo } from 'node:net';

declare global {
  // A browser test hangs its fixture on the page's window and reads it back through page.evaluate.
  interface Window { [fixture: string]: any }
  var fixture: any;
  var w: any;

  interface PromiseConstructor {
    /** A promise made by hand in a test needs no annotation: it resolves with anything, or nothing. */
    new <T = any>(executor: (resolve: (value?: T | PromiseLike<T>) => void, reject: (reason?: any) => void) => void): Promise<T>;
    withResolvers<T = any>(): { promise: Promise<T>; resolve: (value?: T | PromiseLike<T>) => void; reject: (reason?: any) => void };
  }
}

declare module 'node:net' {
  interface Server {
    /** Test servers listen on a port, never on a pipe. */
    address(): AddressInfo;
  }
}
