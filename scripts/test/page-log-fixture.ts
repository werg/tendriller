// A page log for tests of page helpers: Chronolog's log service in memory under `_tendril/log/*`
// (as the page host serves it), with the host's `page` and `attest` answers for a signed-in
// account. `host.open()` opens a device of an account on the page (`openLogPage`: the first open
// of the owner creates the log and binds its topics; others join with the host's attestation and
// the log's default role, writer). `pageClient()` is the session a page's code sees: the page
// session with the app's definition bound, so `command(name, input)` and `query(name, input)`
// follow its routes.
import {
  LogService,
  MemoryBytesStore,
  createLogIdentity,
  createBuiltinRuntime,
  createLogServiceHandler,
  decodeLogValue,
  decodeLogWire,
  encodeLogWire,
} from '@chronolog/peer-session/log-service';
import type { LogApplicationSession, PrincipalId } from '@chronolog/peer-session/log-service';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { forSignalSocket } from '../../contract/signal-delivery.ts';
import { openLogPage } from '../../session/log-page.ts';
import { pageSession } from '../../session/page-session.ts';
import type { PageSession } from '../../session/page-session.ts';
import type { TestPage } from './helpers/log-page-host.ts';

// Harnesses are hermetic: the CLIs and agent programs they spawn find their workspace from their own
// directory, never a TENDRIL_WORKSPACE the developer's shell or a session hook exports.
delete process.env.TENDRIL_WORKSPACE;

export const PAGE_BASE = 'https://page.test/';
/** Windows short enough that the in-memory host makes facts final within a test, long enough that a write pushed after its local fold is not late. */
export const FAST_SETTLEMENT = Object.freeze({ quietMs: 3_000, intervalMs: 20 });
/** Log service calls that pull facts (Chronolog's mesh tests pause the same ones). */
const FACT_PULLS = new Set(['pullAfter', 'getEntriesByFactIds', 'reconcileUnsequenced', 'boot']);

let runtime: ReturnType<typeof createBuiltinRuntime> | null = null;
/** The process's heavy builtins (SQLite-CAS from the installed file), shared by every device a test opens. */
export const testBuiltins = (): ReturnType<typeof createBuiltinRuntime> => (runtime ??= createBuiltinRuntime());

interface SignalSocketState {
  logId: string;
  signerHex: PrincipalId;
  signerId: string;
  ring: unknown;
}

type SignalWatchMessage = Parameters<LogService['authorizeSignalWatch']>[0] & {
  logId: string;
  relay?: number;
  args?: unknown[];
};

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface PageLogOpenOptions {
  account?: string | null;
  imports?: Record<string, string>;
  // Topic and group declarations vary per test reducer.
  topics?: Record<string, unknown>;
  groups?: Record<string, unknown>;
  definition?: unknown;
  privateLog?: boolean;
  store?: MemoryBytesStore;
  syncIntervalMs?: number;
  peers?: unknown;
  fetchIce?: () => Promise<unknown>;
  gate?: { paused?: boolean; refused?: number };
  requests?: string[];
  wrapFetch?: (f: FetchLike) => FetchLike;
}

/**
 * The host's signal socket (`_tendril/log/signals`) in memory, as the page host and the Node
 * service serve it: the first message is the listener's signed `signal_poll`; the service then
 * pushes it the signals relayed for it (re-checking that it may still read the log), and each later
 * message is a frame its session relays (`{ relay, args }`, answered `{ relayed, result | error }`).
 * Returns the WebSocket class a device's `signals` option takes, and `closeAll`.
 */
export function memorySignalSockets(service: LogService) {
  const sockets = new Set<MemorySignalSocket>();
  // An open socket keeps the process alive, as a real one does
  let alive: ReturnType<typeof setInterval> | null = null;
  const held = () => {
    if (sockets.size > 0 && alive === null) alive = setInterval(() => {}, 1 << 30);
    if (sockets.size === 0 && alive !== null) { clearInterval(alive); alive = null; }
  };
  service.signalListener = (logId, signal) => { for (const socket of sockets) socket.heard(logId, signal); };
  class MemorySignalSocket extends EventTarget {
    readyState = 0;
    url: string | URL;
    protocol: string | string[] | undefined;
    #state: SignalSocketState | null = null;
    constructor(url: string | URL, protocol?: string | string[]) {
      super();
      this.url = url;
      this.protocol = protocol;
      sockets.add(this);
      held();
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    #deliver(value: unknown) {
      if (this.readyState !== 1) return;
      const data = encodeLogWire(value);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
    }
    heard(logId: string, signal: Parameters<LogService['signalFor']>[2] & { seq?: number }) {
      const state = this.#state;
      if (state === null || state.logId !== logId || !forSignalSocket(signal, state.signerId)) return;
      service.signalFor(logId, state.signerHex, signal).then(
        seen => seen !== null ? this.#deliver({ ring: state.ring, cursor: signal.seq, signals: [seen] }) : this.close(4003, 'Signal access revoked'),
        () => {});
    }
    send(text: unknown) {
      if (this.readyState !== 1) throw new Error('InvalidStateError: the socket is not open');
      const message = decodeLogWire(String(text)) as SignalWatchMessage;
      if (this.#state === null) {
        service.authorizeSignalWatch(message).then(answer => {
          const signerId = answer.signerHex;
          this.#state = { logId: message.logId, signerHex: answer.signerHex, signerId, ring: answer.ring };
          this.#deliver({ ring: answer.ring, cursor: answer.cursor, signals: answer.signals.filter(item => forSignalSocket(item, signerId)) });
        }, (err: unknown) => {
          this.#deliver({ error: err instanceof Error ? err.message : String(err) });
          queueMicrotask(() => this.close(1008, 'Signal watch refused'));
        });
        return;
      }
      const { relay, args } = message;
      if (!Number.isSafeInteger(relay) || !Array.isArray(args)) return this.close(1008, 'Signal sockets take relayed frames only');
      if (args[0] !== this.#state.logId) return this.#deliver({ relayed: relay, error: 'SIGNAL_UNAUTHORIZED: not the log this socket listens to' });
      Reflect.apply(service.relaySignalFrame, service, args).then(
        (result: unknown) => this.#deliver({ relayed: relay, result }),
        (err: unknown) => this.#deliver({ relayed: relay, error: err instanceof Error ? err.message : String(err) }));
    }
    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      sockets.delete(this);
      held();
      queueMicrotask(() => this.dispatchEvent(Object.assign(new Event('close'), { code, reason })));
    }
  }
  return { Socket: MemorySignalSocket, closeAll: () => { for (const socket of [...sockets]) socket.close(1001, 'Service closing'); } };
}

export function pageLogHost({ owner = 'acct:owner' }: { owner?: string } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: [new URL(PAGE_BASE).origin], store: new MemoryBytesStore() });
  const signalSockets = memorySignalSockets(service);
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId: string | null = null;
  const fetch: FetchLike = async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const res = await handler(request);
    if (!res) return new Response(null, { status: 404 });
    if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) {
      const decoded = decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } } | null;
      logId = decoded?.result?.logId ?? logId;
    }
    return res;
  };
  const opened: TestPage[] = [];
  return {
    service,
    get logId(): string | null { return logId; },
    /**
     * Open a device of `account` (the owner by default) on the page. The owner's first open creates
     * the log with `imports`, `topics` and `groups`, private unless `privateLog: false`. A device
     * syncs when told to (`syncAll`, `app.sync()`), or every `syncIntervalMs`.
     */
    async open({
      account = owner,
      imports = {},
      topics = {},
      groups,
      definition,
      privateLog = true,
      store = new MemoryBytesStore(),
      syncIntervalMs = 0,
      peers,
      fetchIce,
      gate,
      requests,
      wrapFetch = f => f,
    }: PageLogOpenOptions = {}): Promise<TestPage> {
      // `wrapFetch(fetch)` sees this device's calls to the log service (the lazy conformance tests
      // count them). `gate.paused` refuses this device's fact pulls from the service (as Chronolog's
      // mesh tests do), so whatever it gets meanwhile came over its links; `requests` collects each
      // log service call this device makes (`<account> <method>`)
      const gated: FetchLike = gate || requests ? async (input, init) => {
        const method = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname.split('/').at(-1) ?? '';
        requests?.push(`${account} ${method}`);
        if (gate?.paused && FACT_PULLS.has(method)) { gate.refused = (gate.refused ?? 0) + 1; return new Response(JSON.stringify({ error: 'PULL_PAUSED' }), { status: 503 }); }
        return fetch(input, init);
      } : fetch;
      const page = await openLogPage({
        // The host anchors the log (as a page's host does), with windows short enough for tests
        base: PAGE_BASE,
        store,
        imports,
        topics: topics as Parameters<typeof openLogPage>[0]['topics'],
        privateLog,
        settlement: FAST_SETTLEMENT,
        fetch: wrapFetch(gated),
        signals: signalSockets.Socket as unknown as typeof WebSocket,
        syncIntervalMs,
        ...(peers !== undefined ? { peers: peers as Parameters<typeof openLogPage>[0]['peers'] } : {}),
        // The page host's ICE policy (`peers/ice`): none here, unless a test gives one
        fetchIce: fetchIce ?? (async () => ({ iceServers: [], turnEnabled: false, sfuAvailable: false, expiresAtMs: Date.now() + 3_600_000 })),
        ...(groups ? { groups: groups as Parameters<typeof openLogPage>[0]['groups'] } : {}),
        ...(definition ? { definition: definition as Parameters<typeof openLogPage>[0]['definition'] } : {}),
        builtins: testBuiltins(),
        // An agent account (`agent:<id>`) may create the log before an owner claims the page; its
        // devices hold the `agent` capability
        pageInfo: async () => {
          const role = account === owner ? 'owner' : account?.startsWith('agent:') ? 'agent' : account ? 'guest' : null;
          // The production page response includes the signed genesis when the host still has it.
          const genesisWire = logId ? await service.heldGenesis(logId).then(encodeLogWire, () => undefined) : undefined;
          return { logId, genesisWire, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role, ...(role === 'agent' && logId === null ? { mayCreate: true } : {}) };
        },
        attest: async deviceHex => service.issueJoinAttestation(logId ?? '', { deviceHex, accountId: account ?? '', issuedAtMs: Date.now() }),
        homeSeal: (async () => null) as unknown as NonNullable<Parameters<typeof openLogPage>[0]['homeSeal']>,
        inviteEmail: (async () => null) as unknown as NonNullable<Parameters<typeof openLogPage>[0]['inviteEmail']>,
        stateDefinition: async () => {},
      }) as TestPage;
      opened.push(page);
      return page;
    },
    /**
     * Sync every open device, then sync again so the keys a device sealed as it folded a new
     * admission, and the facts one delivers, reach the others.
     */
    async syncAll(): Promise<void> {
      const live = () => opened.filter(page => page.app.status.phase !== 'closed');
      for (const page of live()) await page.app.sync();
      for (let round = 0; round < 2; round++) for (const page of live()) await page.app.sync();
    },
    async close(): Promise<void> {
      for (const page of opened.splice(0)) await page.app.close().catch(() => {});
      signalSockets.closeAll();
    },
  };
}

/** The session a page's code sees over an opened page, with `definition` bound when given. */
export function pageClient(page: TestPage, definition: unknown = null): any {
  const session = pageSession(page.app, { definition: definition as Parameters<typeof pageSession>[1] extends { definition?: infer D } ? D : never }) as PageSession<LogApplicationSession>;
  return definition ? bindApplicationSession(session, definition as Parameters<typeof bindApplicationSession>[1]) : session;
}
