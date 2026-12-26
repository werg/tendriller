/** In-memory hub endpoint speaking the tendriller.hub.v1 JSON frames. */
export interface FakeHubFrame {
  t: string;
  [field: string]: unknown;
}

export class FakeHubSocket extends EventTarget {
  readyState = 0;
  sent: FakeHubFrame[] = [];
  url: string | URL;
  protocols: string | string[] | undefined;

  constructor(url: string | URL, protocols?: string | string[]) {
    super();
    this.url = url;
    this.protocols = protocols;
    this.onCreate?.(this);
  }

  onCreate?: (socket: FakeHubSocket) => void;

  accept(): this {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
    return this;
  }

  send(text: string): void {
    this.sent.push(JSON.parse(text) as FakeHubFrame);
  }

  frames(type: string): FakeHubFrame[] {
    return this.sent.filter(frame => frame.t === type);
  }

  push(frame: FakeHubFrame): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }

  drop(code = 1006): void {
    this.close(code);
  }
}

export function fakeHub() {
  const connections: FakeHubSocket[] = [];
  class HubSocket extends FakeHubSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      connections.push(this);
    }
  }
  return {
    WebSocket: HubSocket as unknown as typeof WebSocket,
    connections,
    get last(): FakeHubSocket {
      return connections.at(-1)!;
    },
  };
}

export const TOKEN = 'ta_' + 'a'.repeat(32);
export const PAGE = 'aaaaaaaaaaaa';
