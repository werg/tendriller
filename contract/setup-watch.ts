import type { ApiError, HubSocket, PageClient } from './client.ts';

/** The socket the watch reads. */
export type SetupSocket = Pick<HubSocket, 'readyState' | 'addEventListener' | 'removeEventListener'> & {
  close(code?: number, reason?: string): void;
};

export interface SetupAssistantNotice {
  proposalId: string | null;
  approved: boolean;
  revision: string | null;
}

export interface SetupMcpNotice {
  connected: boolean;
  grants: string[];
  updatedAt: number;
}

export type SetupNotice = { type: 'setup'; version: 1 } & (
  | { assistant: SetupAssistantNotice; mcp?: SetupMcpNotice }
  | { mcp: SetupMcpNotice; assistant?: SetupAssistantNotice }
);

export interface SetupWatchStatus {
  state: 'connected' | 'handler_failed' | 'access_revoked' | 'application_not_found' | 'reconnecting' | 'closed';
  retryInMs?: number;
  futureWakeVerified?: boolean;
  next?: string;
}

export interface WatchApplicationSetupOptions {
  readonly page: Pick<PageClient, 'request' | 'socket'>;
  readonly signal?: AbortSignal;
  onChange(notice: SetupNotice): unknown;
  onStatus?(status: SetupWatchStatus): void;
  openSocket?(path: string, protocols: string[]): SetupSocket;
}

export const SETUP_WATCH_PROTOCOL = 'tendriller.setup.v1';

const fail = (code: string): Error & { code: string } => Object.assign(Error(code), { code });

export function validateSetupNotice(input: unknown): SetupNotice {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('INVALID_SETUP_NOTICE');
  }
  const value = input as Record<string, unknown>;
  if (value.type !== 'setup' || value.version !== 1) {
    throw fail('INVALID_SETUP_NOTICE');
  }
  const keys = Object.keys(value).sort().join();
  const hex = /^[a-f0-9]{64}$/;
  const validAssistant = (a: unknown): a is SetupAssistantNotice => {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
    const obj = a as Record<string, unknown>;
    return Object.keys(obj).sort().join() === 'approved,proposalId,revision'
      && typeof obj.approved === 'boolean'
      && (obj.proposalId === null || (typeof obj.proposalId === 'string' && hex.test(obj.proposalId)))
      && (obj.revision === null || (typeof obj.revision === 'string' && obj.revision.length > 0 && obj.revision.length <= 80))
      && obj.approved === (obj.revision !== null)
      && (!obj.approved || obj.proposalId !== null);
  };
  const validMcp = (m: unknown): m is SetupMcpNotice => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
    const obj = m as Record<string, unknown>;
    return Object.keys(obj).sort().join() === 'connected,grants,updatedAt'
      && typeof obj.connected === 'boolean'
      && Array.isArray(obj.grants) && obj.grants.length <= 64
      && obj.grants.every(g => typeof g === 'string' && g.length > 0 && g.length <= 128)
      && obj.connected === (obj.grants.length > 0)
      && typeof obj.updatedAt === 'number' && Number.isSafeInteger(obj.updatedAt) && obj.updatedAt >= 0;
  };
  if (keys === 'assistant,type,version') {
    if (!validAssistant(value.assistant)) throw fail('INVALID_SETUP_NOTICE');
    return value as unknown as SetupNotice;
  }
  if (keys === 'mcp,type,version') {
    if (!validMcp(value.mcp)) throw fail('INVALID_SETUP_NOTICE');
    return value as unknown as SetupNotice;
  }
  if (keys === 'assistant,mcp,type,version') {
    if (!validAssistant(value.assistant) || !validMcp(value.mcp)) throw fail('INVALID_SETUP_NOTICE');
    return value as unknown as SetupNotice;
  }
  throw fail('INVALID_SETUP_NOTICE');
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
  if (signal.aborted) done();
});

/**
 * Notifications wake the running native process, never imply a future model turn.
 */
export function watchApplicationSetup({
  page,
  signal,
  onChange,
  onStatus = () => {},
  openSocket = (path, protocols) => page.socket(path, protocols),
}: WatchApplicationSetupOptions): Readonly<{ closed: Promise<void>; close(): Promise<void> }> {
  if (!page || typeof page.request !== 'function' || typeof openSocket !== 'function' || typeof onChange !== 'function') {
    throw fail('INVALID_SETUP_WATCH');
  }
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]);
  let socket: SetupSocket | undefined;
  let failures = 0;
  const closed = (async () => {
    while (!lifetime.aborted) {
      let terminal = false;
      try {
        const transport = socket = openSocket('setup/watch', [SETUP_WATCH_PROTOCOL]);
        await new Promise<void>(resolve => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let ended = false;
          const done = (code: number) => {
            if (ended) return;
            ended = true;
            clearTimeout(timer);
            lifetime.removeEventListener('abort', abort);
            for (const [type, listener] of listeners) transport.removeEventListener(type, listener);
            terminal = code === 4003 || code === 1008;
            resolve();
          };
          const close = (code = 1000, reason?: string) => {
            done(code);
            // A client cannot send the semantic 1008/1011 close codes. Settle
            // locally first so even a synchronous close event preserves them.
            try { if (transport.readyState < 2) transport.close(1000, reason); }
            catch { /* Completion and cleanup must survive a failed close. */ }
          };
          const abort = () => close();
          const disconnected = (event: Event) => done((event as CloseEvent).code);
          const opened = () => { clearTimeout(timer); onStatus({ state: 'connected', futureWakeVerified: false }); };
          const errored = () => close(1011, 'Setup transport failed');
          const message = (frame: Event) => {
            const event = frame as MessageEvent;
            if (lifetime.aborted || socket !== transport) return;
            try {
              if (typeof event.data !== 'string' || new TextEncoder().encode(event.data).length > 16384) throw fail('INVALID_SETUP_NOTICE');
              const notice = validateSetupNotice(JSON.parse(event.data));
              failures = 0;
              Promise.resolve(onChange(notice)).catch(() => onStatus({ state: 'handler_failed' }));
            } catch { close(1008, 'Invalid setup notice'); }
          };
          const listeners: [string, (event: Event) => void][] = [
            ['close', disconnected],
            ['open', opened],
            ['error', errored],
            ['message', message],
          ];
          timer = setTimeout(abort, 7000);
          lifetime.addEventListener('abort', abort, { once: true });
          for (const [type, listener] of listeners) transport.addEventListener(type, listener);
          if (lifetime.aborted) abort();
        });
      } catch { /* bounded reconnect backoff for transport outages */ }
      finally { socket = undefined; }
      if (lifetime.aborted || terminal) break;
      // WebSocket upgrade errors hide HTTP status. Diagnose failed sockets,
      // never poll a healthy idle one. A missing host application cannot be
      // repaired by restoring its credential, and must remain visibly retrying.
      let applicationMissing = false;
      try {
        await page.request('', { signal: AbortSignal.any([lifetime, AbortSignal.timeout(5000)]) });
      } catch (cause) {
        const error = cause as Partial<ApiError> | null | undefined;
        if (error?.status === 404) applicationMissing = error.code === 'not_found';
        if (error?.status === 401 || error?.status === 403) { onStatus({ state: 'access_revoked' }); break; }
        /* network failure remains retryable */
      }
      if (lifetime.aborted) break;
      const retryInMs = Math.min(60000, 1000 * 2 ** Math.min(failures++, 6));
      if (applicationMissing) {
        onStatus({
          state: 'application_not_found',
          retryInMs,
          next: "The page was deleted or its grant removed. Create a replacement with tendril page new <slug> in the same workspace; keep this page's private folder and device storage for recovery.",
        });
      } else {
        onStatus({ state: 'reconnecting', retryInMs });
      }
      await pause(retryInMs, lifetime);
    }
    onStatus({ state: 'closed', futureWakeVerified: false });
  })();
  return Object.freeze({ closed, close() { stop.abort(); return closed; } });
}
