import { Agent, WebSocket, fetch as undiciFetch, type Dispatcher, type WebSocketInit } from 'undici';

export function localFetch(dispatcher: Dispatcher): (input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => ReturnType<typeof undiciFetch> {
  return (input, init) => undiciFetch(input, { ...init, dispatcher });
}

export function localSocket(dispatcher: Dispatcher): typeof WebSocket {
  return class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[] | WebSocketInit) {
      const init: WebSocketInit = protocols && typeof protocols === 'object' && !Array.isArray(protocols)
        ? { ...protocols, dispatcher }
        : { protocols, dispatcher };
      super(url, init);
    }
  };
}

// Every request, including a followed redirect or literal IP, is restricted to
// loopback hosts. TLS relaxation never enters the tutorial, packages or page.
// The same test-only factory is copied into the child-process preload below,
// so it must stay self-contained (no closure over module state).
export function createLocalDispatcher(): Dispatcher {
  class LocalAgent extends Agent {
    override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
      const hostname = new URL(options.origin as string | URL).hostname;
      if (!hostname.endsWith('.localhost') && hostname !== 'localhost' && hostname !== '127.0.0.1') {
        throw Error('The first-app fixture refuses non-loopback network access.');
      }
      return super.dispatch(options, handler);
    }
  }
  return new LocalAgent({
    connect: {
      rejectUnauthorized: false,
      lookup(_hostname, options, callback) {
        if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
        else callback(null, '127.0.0.1', 4);
      },
    },
  });
}
