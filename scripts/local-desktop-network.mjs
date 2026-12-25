import { Agent, WebSocket, fetch as undiciFetch } from 'undici';

export function localFetch(/** @type {import('undici').Dispatcher} */ dispatcher) {
  return (/** @type {Parameters<typeof undiciFetch>[0]} */ input, /** @type {Parameters<typeof undiciFetch>[1]} */ init) =>
    undiciFetch(input, { ...init, dispatcher });
}

export function localSocket(/** @type {import('undici').Dispatcher} */ dispatcher) {
  return class extends WebSocket {
    constructor(/** @type {string | URL} */ url, /** @type {string | string[]} */ protocols = []) { super(url, { protocols, dispatcher }); }
  };
}

// Every request, including a followed redirect or literal IP, is restricted to
// loopback hosts. TLS relaxation never enters the tutorial, packages or page.
// The same test-only factory is copied into the child-process preload below,
// so it must stay self-contained (no closure over module state).
export function createLocalDispatcher() {
  class LocalAgent extends Agent {
    /** @param {import('undici').Dispatcher.DispatchOptions} options @param {import('undici').Dispatcher.DispatchHandler} handler */
    dispatch(options, handler) {
      const hostname = new URL(/** @type {string | URL} an Agent is always given one */ (options.origin)).hostname;
      if (!hostname.endsWith('.localhost') && hostname !== 'localhost' && hostname !== '127.0.0.1')
        throw Error('The first-app fixture refuses non-loopback network access.');
      return super.dispatch(options, handler);
    }
  }
  return new LocalAgent({ connect: { rejectUnauthorized: false,
    lookup(_hostname, options, callback) {
      if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
    },
  } });
}
