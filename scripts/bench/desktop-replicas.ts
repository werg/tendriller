import { processTreeTopic } from '../../dist/kit/wasm-os/src/jobs.mjs';
// Independent native Desktop readers on the loopback fixture. They each
// verify their own log, with shared compiled builtins but separate stores,
// identities and connections. Guest controls have no membership or peer links.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LogApplicationSession, createLogIdentity } from '@chronolog/peer-session/log-service';
import { createLocalDispatcher, localFetch, localSocket } from '../local-desktop-network.ts';

/** A reader's signing identity. */
export type Identity = ReturnType<typeof createLogIdentity>;
export type TopicAffinity = NonNullable<Parameters<typeof LogApplicationSession.open>[0]['topicAffinity']>;

/** What one replica's wait measured. */
export interface ReplicaTrace {
  start: number;
  done?: boolean;
  requestBytes: number;
  responseBytes: number;
  queryCount: number;
  queryMs: number;
  requestCount: number;
  headerWaitMs: number;
  [mark: string]: unknown;
}

/** What a journal row is compared with. */
export interface ExpectedShell {
  stdout?: string | RegExp;
  stderr?: string | RegExp;
  command?: string | RegExp;
  exitCode?: number;
}

interface ReaderApp {
  id: string;
  isMember(): boolean;
  peers: { enabled: boolean; list(): Array<{ peer: string }> };
  session: {
    costs(): Record<string, unknown>;
    interruptedFolds: Map<unknown, { reason?: unknown }>;
    onPeerFacts(cb: (event: PeerFactEvent) => void): void;
  };
  query(topic: string, req: Record<string, unknown>): Promise<unknown>;
  onChange(cb: () => void): () => void;
  caughtUp(): Promise<void>;
  close(): Promise<void>;
}

interface PeerFactEvent {
  source?: string;
  from?: unknown;
  factIds?: string[];
  copies?: string[];
}

interface ReaderOwner {
  admitMember(args: { principalHex: string; role: string }): Promise<unknown>;
  removeDevice?: (principalHex: string) => Promise<unknown>;
  removeMember?: (principalHex: string) => Promise<unknown>;
  sync(): Promise<unknown>;
}

async function fixtureModule(root: string, name: string, subpath: string): Promise<Record<string, unknown>> {
  const dir = join(root, 'node_modules', name);
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
    exports: Record<string, string | { default?: string; import?: string }>;
  };
  const entry = pkg.exports['./' + subpath];
  const rel = typeof entry === 'string' ? entry : (entry.default ?? entry.import ?? '');
  return import(pathToFileURL(join(dir, rel)).href) as Promise<Record<string, unknown>>;
}

// Only aggregate fixed counters. Session costs may also contain functions
// and future per-topic breakdowns which do not belong in benchmark output.
export function readerCosts(apps: ReaderApp[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const app of apps) {
    const costs = app.session.costs();
    for (const key of [
      'executedSteps', 'trustedSteps', 'verifiedSteps', 'pendingSteps',
      'provenSteps', 'instantiations', 'checkpointBytes', 'foldedFacts',
    ]) {
      const value = costs[key];
      if (typeof value === 'number' && Number.isFinite(value)) totals[key] = (totals[key] ?? 0) + value;
    }
  }
  return totals;
}

// Count consumed, decoded HTTP body bytes. Never buffer a second copy.
export function measureReplicaResponse(
  response: Response,
  counters: { responseBytes: number },
  trace?: ReplicaTrace,
): Response {
  if (!response.body) return response;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        counters.responseBytes += chunk.byteLength;
        if (trace && !trace.done) trace.responseBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, response);
}

export function socketBytes(data: unknown): number {
  if (typeof data === 'string') return Buffer.byteLength(data);
  if (data && typeof data === 'object') {
    if ('byteLength' in data && typeof data.byteLength === 'number') return data.byteLength;
    if ('size' in data && typeof data.size === 'number') return data.size;
  }
  return 0;
}

// A service notification can enter through ingestPeerFacts too. Only an actual
// fact link supplies the source object. Keep a bounded set and report counts only.
export function peerEvidence() {
  const ids = new Set<string>();
  return {
    record(event: PeerFactEvent): void {
      if (event.source !== 'peer' || !event.from) return;
      for (const id of event.factIds ?? event.copies ?? []) {
        ids.add(id);
        if (ids.size > 2048) ids.delete(ids.values().next().value!);
      }
    },
    saw: (id: string): boolean => ids.has(id),
  };
}

export async function memberReaders(root: string, count: number, owner: ReaderOwner) {
  const mod = await fixtureModule(root, '@chronolog/peer-session', 'log-service');
  const createId = mod.createLogIdentity as () => Identity;
  return admitReaders(Array.from({ length: count }, () => createId()), owner);
}

export async function admitReaders(identities: Identity[], owner: ReaderOwner) {
  const admitted: string[] = [];
  async function close(): Promise<void> {
    const errors: unknown[] = [];
    for (const principalHex of admitted) {
      try {
        await (owner.removeDevice ? owner.removeDevice(principalHex) : owner.removeMember!(principalHex));
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to release ' + errors.length + ' benchmark memberships');
  }
  try {
    for (const { publicKeyHex: principalHex } of identities) {
      await owner.admitMember({ principalHex, role: 'reader' });
      admitted.push(principalHex);
    }
    await owner.sync();
    return { identities, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export interface ReplicasOptions {
  root: string;
  url: string;
  count: number;
  timeoutMs?: number;
  workers?: number;
  identities?: Identity[];
  topicAffinity?: TopicAffinity;
}

export async function replicas({
  root,
  url,
  count,
  timeoutMs = 120_000,
  workers = 0,
  identities,
  topicAffinity,
}: ReplicasOptions) {
  const base = new URL(url);
  if (!base.hostname.endsWith('.localhost') || base.protocol !== 'https:') throw Error('Expected a local HTTPS Desktop fixture');
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw Error('Expected a nonnegative replica count and a positive timeout');
  }
  if (workers !== 0) {
    const backend = await import('./desktop-replica-workers.ts');
    return backend.replicas({ root, url: base.href, count, timeoutMs, workers, identities });
  }
  const [logPageMod, logSvcMod] = await Promise.all([
    fixtureModule(root, '@tendriller/core', 'log-page'),
    fixtureModule(root, '@chronolog/peer-session', 'log-service'),
  ]);
  const openLogPage = logPageMod.openLogPage as (opts: Record<string, unknown>) => Promise<{ app: ReaderApp }>;
  const perfCounters = logSvcMod.perfCounters as (() => Record<string, number>) | undefined;
  const MemoryBytesStore = logSvcMod.MemoryBytesStore as new () => unknown;
  const createBuiltinRuntime = logSvcMod.createBuiltinRuntime as (opts: { providers: unknown[] }) => unknown;
  const sqliteProvider = logSvcMod.sqliteProvider as () => unknown;
  const machineProvider = logSvcMod.machineProvider as () => unknown;

  const builtins = createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] });
  if (identities && identities.length !== count) throw Error('Missing reader identities');
  const rtc = identities
    ? ((await fixtureModule(root, '@chronolog/peer-session', 'webrtc-native')) as {
        createNativePeerConnection(config: unknown, opts: Record<string, unknown>): unknown;
      })
    : undefined;
  const evidence = Array.from({ length: count }, peerEvidence);
  const links = (): number[] => apps.map((app) => app.peers.list().length);
  const dispatcher = createLocalDispatcher();
  const fetchLocal = localFetch(dispatcher);
  const LocalSocket = localSocket(dispatcher);
  const apps: ReaderApp[] = [];
  const traces: ReplicaTrace[] = [];
  // A trace is local to one reader and one observation. Do not retain frames,
  // URLs, file contents or request bodies. Intervals can overlap.
  const at = (trace: ReplicaTrace): number => Math.round(performance.now() - trace.start);
  const mark = (i: number, key: string): void => {
    const trace = traces[i];
    if (trace && !trace.done) trace[key] ??= at(trace);
  };
  const socketFor = (i: number) =>
    class extends LocalSocket {
      constructor(...args: ConstructorParameters<typeof LocalSocket>) {
        super(...args);
        this.addEventListener('message', ({ data }: { data: unknown }) => {
          mark(i, 'firstSocketMs');
          calls.socketMessages++;
          calls.socketBytes += socketBytes(data);
        });
      }
    };
  // Count each transport call, including retries, without recording URLs,
  // submitted bodies or access paths. A read-only replica should not upload.
  const initialCpu = process.threadCpuUsage();
  const calls = {
    socketBytes: 0,
    socketMessages: 0,
    responseBytes: 0,
    requestBytes: 0,
    requests: 0,
    pulls: 0,
    contentReads: 0,
    contentUploads: 0,
    submissions: 0,
    authorityWrites: 0,
    errors: 0,
  };
  async function measuredFetch(index: number, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const reqUrl = new URL(input instanceof Request ? input.url : String(input));
    const method = reqUrl.pathname.split('/').pop();
    const trace = traces[index];
    const begin = performance.now();
    const pull = method === 'pullAfter';
    if (pull) mark(index, 'firstPullMs');
    calls.requests++;
    // Count GET query arguments and serialized POST bodies, excluding headers.
    const bodyLen =
      typeof init?.body === 'string'
        ? Buffer.byteLength(init.body)
        : init?.body && typeof init.body === 'object' && 'byteLength' in init.body
          ? (init.body as ArrayBufferView).byteLength
          : 0;
    const requestBytes = Buffer.byteLength(reqUrl.search) + bodyLen;
    calls.requestBytes += requestBytes;
    if (trace && !trace.done) trace.requestBytes += requestBytes;
    if (method === 'pullAfter') calls.pulls++;
    if (method === 'getContent' || method === 'getContentBatch') calls.contentReads++;
    if (method === 'putContent') calls.contentUploads++;
    if (method === 'submitAuthorityFact') calls.authorityWrites++;
    if (method === 'submitEntries' || method === 'submitEntry') calls.submissions++;
    try {
      const response = await fetchLocal(input as Parameters<typeof fetchLocal>[0], init as Parameters<typeof fetchLocal>[1]);
      if (trace && !trace.done) {
        trace.requestCount++;
        trace.headerWaitMs += Math.round(performance.now() - begin);
        if (pull) {
          trace.firstPullHeadersMs ??= at(trace);
          trace.lastPullHeadersMs = at(trace);
        }
      }
      if (!response.ok) calls.errors++;
      return measureReplicaResponse(response as unknown as Response, calls, trace);
    } catch (error) {
      calls.errors++;
      throw error;
    }
  }
  // Read only aggregate metric families. In particular do not expose
  // application-defined domain labels, file paths or principal keys.
  const runtime = (): Record<string, number> => {
    const cpu = process.threadCpuUsage(initialCpu);
    const out: Record<string, number> = { ...readerCosts(apps), threadCpuMs: (cpu.user + cpu.system) / 1000 };
    for (const [name, n] of Object.entries(perfCounters?.() ?? {})) {
      const key = name.startsWith('fold.rebuild:') ? 'fold.rebuild' + (name.endsWith('.ms') ? '.ms' : '') : name;
      if (/^(?:fold\.rebuild|vm\.(?:reduce|verify\.run|newContext)|session\.(?:live-fold\.(?:promoted|appended)|pull\.(?:pages|entries)|checkpoint\.(?:installed|read|read\.bytes|replayFromGenesis)))(?:\.ms)?$/u.test(key)) {
        out[key] = (out[key] ?? 0) + n;
      }
    }
    return out;
  };
  const pending = new Set<(error?: Error) => void>();
  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const cancel of pending) cancel(Error('Replica group closed'));
    try {
      await Promise.all(apps.map((app) => app.close()));
    } finally {
      await dispatcher.close();
    }
  }
  try {
    // Limit admission bursts on a host that also runs the author and browsers.
    for (let i = 0; i < count; i += 4) {
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(count - i, 4) }, async (_, j) => {
          const { app } = await openLogPage({
            base: base.href,
            store: new MemoryBytesStore(),
            builtins,
            ...(topicAffinity !== undefined ? { topicAffinity } : {}),
            derive: 'submitters',
            residentTopics: [],
            prefetch: false,
            ...(rtc
              ? {
                  identity: identities![i + j],
                  peers: {
                    createPeerConnection: (configuration: unknown) =>
                      rtc.createNativePeerConnection(configuration, {
                        iceInterfaceAddresses: { udp4: '127.0.0.1' },
                        iceUseIpv6: false,
                        iceUseTcp: false,
                      }),
                  },
                }
              : { peers: false }),
            signals: socketFor(i + j),
            fetch: measuredFetch.bind(null, i + j),
          });
          apps[i + j] = app;
          await app.caughtUp();
          if (rtc) {
            if (!app.isMember() || !app.peers.enabled) throw Error('Reader did not join the native mesh');
            app.session.onPeerFacts(evidence[i + j].record);
          }
        }),
      );
      const failure = results.find((r) => r.status === 'rejected');
      if (failure && failure.status === 'rejected') throw failure.reason;
    }
    if (rtc) {
      const deadline = performance.now() + timeoutMs;
      const readerIds = new Set(apps.map((app) => app.id));
      const linkedToAuthor = (): boolean => apps.some((app) => app.peers.list().some((p) => !readerIds.has(p.peer)));
      while (links().some((n) => !n) || !linkedToAuthor()) {
        if (performance.now() > deadline) throw Error('Peer links did not form: ' + links().join(','));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  } catch (error) {
    await close();
    throw error;
  }

  function observe(label: string, start: number, read: (app: ReaderApp, index: number) => Promise<boolean>): Promise<Array<number | null>> {
    if (closed) throw Error('Replica group closed');
    const times: Array<number | null> = Array(count).fill(null);
    const observers = new Set<(error?: Error) => void>();
    const waits = apps.map(
      (app, index) =>
        new Promise<number | null>((resolve, reject) => {
          const trace: ReplicaTrace = (traces[index] = {
            start,
            requestBytes: 0,
            responseBytes: 0,
            queryCount: 0,
            queryMs: 0,
            requestCount: 0,
            headerWaitMs: 0,
          });
          trace.armedMs = at(trace);
          let stopped = false;
          let reading = false;
          let dirty = false;
          let unsubscribe: (() => void) | undefined;
          const timer = setTimeout(
            () => finish(Error('Replica ' + index + ' timed out waiting for ' + label)),
            Math.max(1, start + timeoutMs - performance.now()),
          );
          function finish(error?: Error): void {
            if (stopped) return;
            stopped = true;
            trace.done = true;
            clearTimeout(timer);
            observers.delete(finish);
            pending.delete(finish);
            unsubscribe?.();
            if (error) {
              trace.interruptions = [...app.session.interruptedFolds.values()].map((item) => item.reason);
              reject(error);
            } else {
              times[index] = performance.now() - start;
              resolve(times[index]);
            }
          }
          async function changed(): Promise<void> {
            if (reading || stopped) {
              dirty = true;
              return;
            }
            reading = true;
            try {
              do {
                dirty = false;
                const begin = performance.now();
                const match = await read(app, index);
                trace.queryCount++;
                trace.queryMs += Math.round(performance.now() - begin);
                if (match) {
                  trace.matchedQueryStartMs = Math.round(begin - start);
                  finish();
                }
              } while (dirty && !stopped);
            } catch (error) {
              finish(error instanceof Error ? error : Error(String(error)));
            } finally {
              reading = false;
            }
          }
          observers.add(finish);
          pending.add(finish);
          unsubscribe = app.onChange(() => {
            mark(index, 'firstChangeMs');
            void changed();
          });
          void changed();
        }),
    );
    const result = Promise.all(waits).catch((error: Error) => {
      for (const cancel of observers) cancel(error);
      throw Object.assign(new Error(error.message, { cause: error }), { times });
    });
    // The caller starts waiting before submitting. If submission itself fails,
    // close() may cancel outstanding reads before the caller awaits the result.
    result.catch(() => {});
    return result;
  }

  function matches(actual: unknown, expected: string | RegExp | undefined): boolean {
    if (expected === undefined) return true;
    if (typeof actual !== 'string') return false;
    const value = actual.replaceAll('\r\n', '\n');
    return expected instanceof RegExp ? new RegExp(expected).test(value) : value === expected.replaceAll('\r\n', '\n');
  }

  function wait(operationId: string, stream: string, expected: string | RegExp | ExpectedShell = /^sales\.csv$/m, start = performance.now()) {
    if (!operationId || !stream) throw Error('A wire operation ID and journal stream are required');
    const { stdout, stderr, command, exitCode = 0 }: ExpectedShell =
      typeof expected === 'string' || expected instanceof RegExp ? { stdout: expected } : expected;
    return observe(operationId, start, async (app, index) => {
      const rows = (await app.query('os/journals', { stream })) as Array<{
        operationId: string;
        result: { exitCode: number; stdout: string; stderr: string };
        command: { cmd: string };
      }>;
      const row = rows.find((r) => r.operationId === operationId);
      if (!row) return false;
      if (
        row.result.exitCode !== exitCode ||
        !matches(row.result.stdout, stdout) ||
        !matches(row.result.stderr, stderr) ||
        !matches(row.command.cmd, command)
      ) {
        throw Error('Replica ' + index + ' saw unexpected command or output for ' + operationId);
      }
      return true;
    });
  }

  function waitProc(pid: string, step: number, expected: RegExp, start = performance.now()) {
    if (!pid || !Number.isSafeInteger(step) || step < 0 || !(expected instanceof RegExp)) {
      throw Error('Expected a pid, minimum process step and stdout RegExp');
    }
    return observe('process ' + pid + ' step ' + step, start, async (app) => {
      const proc = (await observedProcess(app, pid)) as { step?: number; stdout?: string } | null;
      return Boolean(proc && (proc.step ?? -1) >= step && matches(proc.stdout, expected));
    });
  }
  function waitFile(path: string, text: string, start = performance.now()) {
    return observe('saved file ' + path, start, async (app) => {
      const row = (await app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })) as { text?: string } | null;
      if (row == null) return false;
      if (row.text !== text) throw Error('Replica saw different saved content at ' + path);
      return true;
    });
  }
  function waitSaved(pid: string, path: string, text: string, start = performance.now()) {
    return observe('saved file and exit ' + pid, start, (app, index) => savedAndExited(app, pid, path, text, traces[index]));
  }
  return {
    links,
    direct: (id: string) => evidence.map((e) => e.saw(id)),
    wait,
    waitProc,
    waitFile,
    waitSaved,
    traces: () => traces.map(({ start: _s, done: _d, ...trace }) => trace),
    traffic: () => ({ ...calls, ...runtime() }),
    close,
  };
}

async function observedProcess(app: { query(topic: string, req: Record<string, unknown>): Promise<unknown> }, pid: string): Promise<unknown> {
  const topic = processTreeTopic(pid);
  try {
    return await app.query(topic, { query: 'get', arguments: { pid } });
  } catch (error) {
    // A connected reader may still be waiting for the launch fact.
    if (['SESSION_TOPIC_NOT_QUERYABLE', 'UNKNOWN_TOPIC'].some((code) => (error as Error).message === code + ':' + topic)) return null;
    throw error;
  }
}

export async function savedAndExited(
  app: { query(topic: string, req: Record<string, unknown>): Promise<unknown> },
  pid: string,
  path: string,
  text: string,
  trace?: ReplicaTrace,
): Promise<boolean> {
  const proc = (await observedProcess(app, pid)) as { status?: string; exitCode?: number } | null;
  if (trace) trace.processStatus = proc?.status ?? 'absent';
  if (!proc || !['exited', 'killed'].includes(proc.status ?? '')) return false;
  if (proc.status !== 'exited' || proc.exitCode !== 0) throw Error('Nano failed to exit cleanly for ' + pid);
  const row = (await app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })) as { text?: string } | null;
  if (row == null) return false;
  if (row.text !== text) throw Error('Unexpected saved content at ' + path);
  return true;
}
