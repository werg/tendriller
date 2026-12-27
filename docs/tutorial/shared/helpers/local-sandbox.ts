import type { LogApplicationSession, LogBranch, LogSimulation, LogSubmission } from '@chronolog/peer-session';
import { isProcessTreeTopic, processTreeTopic } from '@chronolog/wasm-os/jobs';
import type { GuestPolicy } from '@chronolog/wasm-os/proc-interactions';
import { slimProcessRecord } from '@chronolog/wasm-os/proc-interactions';
import { cleanStart } from '@chronolog/wasm-os/run-output';
import type { PermissionRule, ProcMap, ProcPermissions, ProcRecord, VfsEntry, VfsRange } from '@chronolog/wasm-os/shapes';
import { roomProcessPermissions, submitProcessWindow } from './proc-operation.ts';

// Who writes here as a guest, from the page's grants (as session/log-grants.mjs guestWritesOf):
// `writer` below the page for `@anyone` or `@signed-in`, on topics (`topics`) or whole domains (null)
export function guestsOf(
  app: { grants?: () => ReturnType<LogApplicationSession['grants']> },
): (GuestPolicy & { who: 'anyone' | 'signed-in'; topics: string[] | null }) | null {
  const grants = (app.grants?.() ?? []).filter(g => (g.subject === '@anyone' || g.subject === '@signed-in') && g.role === 'writer');
  if (grants.length === 0) return null;
  const who = grants.some(g => g.subject === '@anyone') ? 'anyone' : 'signed-in';
  const targets = grants.filter(g => g.subject === (who === 'anyone' ? '@anyone' : '@signed-in')).map(g => g.target);
  return { who, topics: targets.every(t => t.startsWith('topic:')) ? targets.map(t => t.slice('topic:'.length)) : null };
}

export type App = LogApplicationSession;

/** A part of a sandbox write; `command` is the fact's, else the input's. */
export interface SandboxUpdate {
  topic: string;
  command?: string;
  input: {
    command?: string | { cmd: string; cwd?: string; env?: Record<string, string> };
    arguments?: Record<string, unknown>;
  };
}

/** What `submit` and `simulate` of a private workspace take. */
export interface SandboxSubmission {
  updates?: readonly SandboxUpdate[];
  operationId?: string;
  authorTimeMs?: number;
  expects?: LogSubmission['expects'];
  from?: LogSubmission['from'];
  assumes?: LogSubmission['expects'];
  /** Ask for this process alone. */
  selectProcess?: { topic: string; pid: string };
  signal?: AbortSignal;
}

/** One process of a delta: unchanged (`[pid]`), whole, or with `count` history entries of the previous one kept from `start`. */
export type ProcessRow = [pid: string, proc?: ProcRecord, start?: number, count?: number];

/** What the Worker answers: a branch's result, with process rows as a delta (`processRows`) when asked. */
export interface SandboxReply {
  accepted?: boolean;
  outcomes?: LogBranch['pending'][number]['outcomes'];
  states?: Record<string, { procs?: ProcMap; driveOutput?: unknown; staged?: unknown; results?: { result?: Record<string, unknown> }[] } | undefined>;
  authorTimeMs?: number;
  operationId?: string;
  processRows?: ProcessRow[];
  processToken?: string;
}

/** What names a log's domains. */
export interface DomainHost {
  genesis?: { domains?: readonly { domain?: string; topics?: readonly string[]; isDefaultDomain?: boolean }[] };
  domainOfTopic?: (topic: string) => string | null | undefined;
  session?: DomainHost;
}

/** Where a local process branch is run: the page session, or a port client of the Worker's. */
export interface SandboxClient {
  extensions: { call: (name: string, args?: readonly unknown[]) => Promise<unknown> };
  genesis?: DomainHost['genesis'];
  session?: DomainHost['session'];
  domainOfTopic?: DomainHost['domainOfTopic'];
}

export interface SandboxTrace {
  now: () => number;
  measure: (name: string, startedAt: number, detail: Record<string, unknown>) => void;
  counters?: () => Readonly<Record<string, number>> | null | undefined;
}

/** What `readdir` and `tree` list. */
export interface ListedEntry {
  name?: string;
  path?: string;
  kind?: string;
  size?: number;
  pageRoot?: string | null;
  ref?: string | null;
}

export type Listing = readonly ListedEntry[] | { entries?: readonly ListedEntry[] } | null | undefined;

/** A process topic's state. */
export interface ProcState {
  procs?: ProcMap;
  driveOutput?: unknown;
  staged?: unknown;
}

export interface SandboxWireSubmission extends SandboxSubmission {
  domain?: string | null;
  fork?: string | null;
  processBase?: string | null;
  abortToken?: string;
}

export interface SandboxBatch {
  batchId: string;
  updates: readonly SandboxUpdate[];
  authorTimeMs?: number;
  operationId?: string;
  dependsOn?: readonly string[];
}

export interface SharedWindow {
  pid: string;
  kind: string;
  appName?: string;
  title?: string;
}

export interface LocalSandboxExtensionsOptions {
  app: App;
  /** The page's name helper (`member-names.mjs`). */
  names?: { state: () => Promise<{ signedIn?: unknown } | null | undefined> } | null;
  persistId?: string;
  trace?: SandboxTrace | null;
}

const command = (topic: string, name: string, args: Record<string, unknown>) =>
  ({ topic, command: name, input: { command: name, arguments: args } });

const processActions = ['compute', 'deliver', 'signal', 'fork'] as const;

const processPermissions = (
  permissions: Partial<ProcPermissions> | null | undefined,
  inherited: PermissionRule,
  replacement: PermissionRule,
): ProcPermissions => Object.fromEntries(
  processActions.map(action => {
    const rule = permissions?.[action] ?? inherited;
    return [action, rule === inherited ? replacement : rule];
  }),
) as ProcPermissions;

// A scratchpad process is controlled by its local signer, even when that
// signer has no writer role on the published log. Rewrite `'writers'` -> `'owner'`
// on both `spawn` and `setPermissions` (including atomic warm-template forks).
function scratchpadUpdates(updates: readonly SandboxUpdate[]): SandboxUpdate[] {
  return updates.map(update => {
    const cmd = update.command ?? update.input?.command;
    if ((update.topic !== 'procs' && !isProcessTreeTopic(update.topic)) || (cmd !== 'spawn' && cmd !== 'setPermissions')) return update;
    const args = update.input?.arguments;
    if (!args || typeof args !== 'object') return update;
    return {
      ...update,
      input: {
        ...update.input,
        arguments: {
          ...args,
          permissions: processPermissions(args.permissions as Partial<ProcPermissions> | undefined, 'writers', 'owner'),
        },
      },
    };
  });
}

// Process rows are JSON. Compare their actual contents: permissions, child
// output and even the last frame can change without advancing a step.
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a), other = Object.keys(b);
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  return keys.length === other.length && keys.every((k, i) => k === other[i] && sameValue(x[k], y[k]));
}

// Send every PID in order, but omit unchanged rows and the retained suffix of
// each scrubber's previous history. The first reply (also after lost replies,
// another tab or a reset) contains every row. The originals stay immutable.
function processTopicOf(submission: SandboxSubmission): string | undefined {
  return submission.selectProcess?.topic ?? submission.updates?.find(u => u.topic === 'procs' || isProcessTreeTopic(u.topic))?.topic;
}

// Fast scalar fingerprint short-circuit for `ProcRecord` comparison before deep recursive
// `sameValue`, rejecting in O(1) when high-churn process fields differ while still checking
// nested fields (permissions, frames, child output) when the fingerprint matches.
function sameProcRecord(a: ProcRecord | null | undefined, b: ProcRecord | null | undefined): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b) return false;
  if (
    a.step !== b.step ||
    a.stateRoot !== b.stateRoot ||
    a.status !== b.status ||
    a.stdoutBytes !== b.stdoutBytes ||
    a.stderrBytes !== b.stderrBytes ||
    a.checkpointRoot !== b.checkpointRoot ||
    a.stdout?.length !== b.stdout?.length ||
    a.stderr?.length !== b.stderr?.length
  ) {
    return false;
  }
  return sameValue(a, b);
}

function processRows(procs: ProcMap, previous: ProcMap | null | undefined): ProcessRow[] {
  return Object.entries(procs).map(([pid, proc]): ProcessRow => {
    const prior = previous?.[pid];
    if (!prior || !proc) return [pid, proc];
    if (sameProcRecord(proc, prior)) return [pid];
    const history = proc.stepHistory;
    const old = prior.stepHistory;
    if (!Array.isArray(history) || !history.length || !Array.isArray(old)) return [pid, proc];
    const start = old.findIndex(item => item?.step === history[0]?.step && item?.stepId === history[0]?.stepId);
    if (start < 0) return [pid, proc];
    let count = 0;
    while (count < history.length && start + count < old.length && sameValue(old[start + count], history[count])) count++;
    return count ? [pid, { ...proc, stepHistory: history.slice(count) }, start, count] : [pid, proc];
  });
}

/**
 * The domain the private workspace branches: the one asked for, else the one holding `vfs` or `wm`.
 */
function resolveLocalSandboxDomain(sessionOrApp: DomainHost | null | undefined, explicitDomain: string | null | undefined, options: { fallback: null }): string | null;
function resolveLocalSandboxDomain(sessionOrApp: DomainHost | null | undefined, explicitDomain?: string | null): string;
function resolveLocalSandboxDomain(
  sessionOrApp: DomainHost | null | undefined,
  explicitDomain: string | null = null,
  { fallback = 'os' }: { fallback?: string | null } = {},
): string | null {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) return explicitDomain.trim();
  const s = sessionOrApp?.session ?? sessionOrApp;
  const domains = sessionOrApp?.genesis?.domains ?? s?.genesis?.domains;
  const known = domains && Array.isArray(domains)
    ? new Set(domains.map(d => d?.domain).filter((d): d is string => Boolean(d)))
    : null;
  const fromTopic = s?.domainOfTopic?.('vfs') ?? s?.domainOfTopic?.('wm');
  if (typeof fromTopic === 'string' && fromTopic && (!known || known.has(fromTopic))) return fromTopic;
  if (Array.isArray(domains)) {
    const byTopic = domains.find(d => Array.isArray(d?.topics) && (d.topics.includes('vfs') || d.topics.includes('wm')));
    if (byTopic?.domain) return byTopic.domain;
    const osDomain = domains.find(d => d?.domain === 'os');
    if (osDomain) return 'os';
    const def = domains.find(d => d?.isDefaultDomain);
    if (def?.domain) return def.domain;
  }
  return fallback;
}

/**
 * The page's end of the Worker's private workspace (`localSandboxExtensions`).
 * `fork` names a private fork instead (`sandbox.fork` opened it): every request says which, so one
 * meant for a fork never reaches the visitor's own workspace, nor the other way round.
 */
export function localProcessBranch(session: SandboxClient, domain: string | null = null, { fork = null }: { fork?: string | null } = {}) {
  const resolvedDomain = resolveLocalSandboxDomain(session, domain, { fallback: null });
  let baseline: { topic: string | undefined; token: string; procs: ProcMap } | null = null;
  const call = (name: string, args: Record<string, unknown>) =>
    session.extensions.call(name, [{ ...(resolvedDomain ? { domain: resolvedDomain } : {}), ...(fork ? { fork } : {}), ...args }]);

  async function request(name: string, submission: SandboxSubmission): Promise<SandboxReply> {
    const { signal, ...wireSubmission } = submission ?? {};
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const topic = processTopicOf(wireSubmission);
    const prior = baseline?.topic === topic ? baseline : null;
    const abortToken = signal ? crypto.randomUUID() : undefined;
    const onAbort = abortToken !== undefined
      ? () => {
          void Promise.resolve()
            .then(() => session.extensions.call('sandbox.abort', [{ abortToken }]))
            .catch(error => console.warn('Cancelling sandbox request failed', error));
        }
      : null;
    if (onAbort) signal?.addEventListener('abort', onAbort, { once: true });
    let result: SandboxReply;
    try {
      result = (await call(name, {
        ...wireSubmission,
        processBase: prior?.token ?? null,
        ...(abortToken !== undefined ? { abortToken } : {}),
      })) as SandboxReply;
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      throw error;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    if (!result.processRows) return result; // Older worker or a rejected submission.
    const { processRows: rows, processToken, ...reply } = result;
    const procs = Object.fromEntries(rows.map(row => {
      const [pid, proc, start, count] = row;
      // A delta row only ever refers to the baseline this request named
      if (row.length === 1) return [pid, prior!.procs[pid]];
      if (!count || !proc) return [pid, proc];
      const retained = (prior!.procs[pid]?.stepHistory ?? []).slice(start, (start as number) + count);
      return [pid, { ...proc, stepHistory: retained.concat(proc.stepHistory ?? []) }];
    })) as ProcMap;
    const named = String(topic);
    if (processToken) baseline = { topic, token: processToken, procs };
    return { ...reply, states: { [named]: { ...reply.states?.[named], procs } } };
  }

  // Keep the tab’s delta baseline in reply order across writes and resets.
  let writes: Promise<unknown> = Promise.resolve();
  return {
    submit(submission: SandboxSubmission) {
      const result = writes.then(() => request('sandbox.submit', submission));
      writes = result.then(() => {}, () => {});
      return result;
    },
    simulate: (submission: SandboxSubmission) => writes.then(() => request('sandbox.simulate', submission)),
    query: (topic: string, input: unknown) => writes.then(() => call('sandbox.query', { topic, input })),
    topicState: (topic: string) => writes.then(() => call('sandbox.topicState', { topic })),
    /** The branch's own content (what its processes stored), as a session's `content`: null for what it does not hold. */
    content: {
      get: (hash: string, { maxBytes }: { maxBytes?: number } = {}) =>
        writes.then(() => call('sandbox.content', { hash, maxBytes }) as Promise<Uint8Array | null>),
    },
    info: () => writes.then(() => call('sandbox.info', {})),
    reset: () => {
      const result = writes.then(() => {
        baseline = null;
        return call('sandbox.reset', {});
      });
      writes = result.then(() => {}, () => {});
      return result;
    },
  };
}

/**
 * Private persisted VFS adapter matching the `@tendriller/core/os-bridge` surface used by
 * File Explorer (`workspace-apps.mjs`), backed directly by the private persisted `os` branch.
 */
export function localVfsAdapter(
  branch: Pick<ReturnType<typeof localProcessBranch>, 'submit' | 'simulate' | 'query'>,
  vfsTopic = 'vfs',
  { osTopic = 'os/desktop' }: { osTopic?: string } = {},
) {
  const utf8Dec = new TextDecoder();
  const utf8Enc = new TextEncoder();
  const b64ToBytes = (b64: string): Uint8Array<ArrayBuffer> => {
    const fromBase64 = (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64;
    if (typeof fromBase64 === 'function') return fromBase64(b64);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const bytesToB64 = (bytes: Uint8Array): string => {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  };
  const runVfs = async (cmd: string, args: Record<string, unknown>) => {
    const res = await branch.submit({
      updates: [{ topic: vfsTopic, command: cmd, input: { command: cmd, arguments: args } }],
    });
    if (!res?.accepted) {
      const reason = res?.outcomes?.find?.(o => o?.outcome !== 'accepted')?.reason ?? 'rejected';
      throw new Error(`Private file operation failed: ${reason}`);
    }
    return res;
  };
  const statPath = async (path: string) =>
    (await branch.query(vfsTopic, { query: 'stat', arguments: { path } })) as (VfsEntry & { mediaType?: string }) | null | undefined;
  const readBytes = async (path: string): Promise<Uint8Array<ArrayBuffer>> => {
    const stat = await statPath(path);
    const size = Number(stat?.size ?? 0);
    if (!size) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < size) {
      const part = (await branch.query(vfsTopic, {
        query: 'readRange',
        arguments: { path, offset, length: Math.min(262144, size - offset) },
      })) as (Partial<VfsRange> & { bytes?: unknown; base64?: unknown; text?: unknown }) | null | undefined;
      const data = part?.bytes instanceof Uint8Array
        ? part.bytes
        : typeof part?.base64 === 'string'
          ? b64ToBytes(part.base64)
          : typeof part?.text === 'string'
            ? utf8Enc.encode(part.text)
            : new Uint8Array(0);
      if (!data.byteLength) break;
      chunks.push(data);
      offset += data.byteLength;
    }
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out;
  };
  const file = (path: string) => ({
    stat: () => statPath(path),
    async readText() { return utf8Dec.decode(await readBytes(path)); },
    async readBytes() { return readBytes(path); },
    async readSnapshot() {
      const [stat, bytes] = await Promise.all([statPath(path), readBytes(path)]);
      return {
        text: utf8Dec.decode(bytes),
        expectedVersion: stat?.version,
        expectedPageRoot: stat?.pageRoot,
        expectedOpId: stat?.opId,
      };
    },
    async writeText(text: string, opts: { mediaType?: string } = {}) {
      await runVfs('writeFile', { path, text, ...(opts.mediaType ? { mediaType: opts.mediaType } : {}) });
      const stat = await statPath(path);
      return { version: stat?.version ?? 1, opId: stat?.opId ?? 'local', pageRoot: stat?.pageRoot ?? null, local: true };
    },
    async writeBytes(bytes: Uint8Array | ArrayBuffer | ArrayLike<number>, opts: { mediaType?: string } = {}) {
      const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      await runVfs('writeFile', { path, base64: bytesToB64(arr), ...(opts.mediaType ? { mediaType: opts.mediaType } : {}) });
      const stat = await statPath(path);
      return { version: stat?.version ?? 1, opId: stat?.opId ?? 'local', pageRoot: stat?.pageRoot ?? null, local: true };
    },
    delete: () => runVfs('delete', { path }),
  });
  return {
    vfsTopic,
    isLocal: true,
    file,
    mkdir: (path: string) => runVfs('mkdir', { path }),
    delete: (path: string) => runVfs('delete', { path }),
    async blobUrl(path: string) {
      const [stat, bytes] = await Promise.all([statPath(path), readBytes(path)]);
      return URL.createObjectURL(new Blob([bytes], { type: stat?.mediaType || 'application/octet-stream' }));
    },
    async run(
      cmd: string,
      { mode = 'commit', env = {}, cwd = '/mnt/shared' }: { mode?: 'commit' | 'ephemeral'; env?: Record<string, string>; cwd?: string } = {},
    ) {
      const updates = [
        { topic: osTopic, command: 'run', input: { command: { cmd, cwd, ...(Object.keys(env).length ? { env } : {}) } } },
      ];
      const { bringPackages } = await import('@tendriller/core/os-bridge');
      const { answer: res } = await bringPackages(branch, { updates }, write => mode === 'ephemeral'
        ? branch.simulate({ updates: write.updates })
        : branch.submit(write), answer => answer.outcomes?.[0]?.result, { prepare: false });
      const r = (res?.outcomes?.[0]?.result as { result?: { exitCode?: number; stdout?: unknown; stderr?: unknown; cwd?: string } } | undefined)?.result ?? {}; // the run answers with its result
      const refused = res?.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? null;
      return {
        ok: refused === null && r.exitCode === 0,
        stdout: String(r.stdout ?? ''),
        stderr: String(r.stderr ?? refused ?? ''),
        exitCode: Number.isInteger(r.exitCode) ? (r.exitCode as number) : 1,
        cwd: r.cwd ?? cwd,
      };
    },
    tree: (dir = '/') => ({
      async list() {
        const clean = String(dir || '/').replace(/\/+$/u, '') || '/';
        const got = (await branch.query(vfsTopic, { query: 'readdir', arguments: { path: clean } })) as Listing;
        const raw: readonly ListedEntry[] = Array.isArray(got)
          ? got
          : ((got as { entries?: readonly ListedEntry[] } | null | undefined)?.entries ?? []);
        return raw.map(e => ({
          name: e.name ?? e.path?.slice(e.path.lastIndexOf('/') + 1) ?? '',
          path: e.path ?? (clean === '/' ? `/${e.name}` : `${clean}/${e.name}`),
          kind: e.kind,
          size: e.size ?? 0,
        }));
      },
      async walk() {
        const clean = String(dir || '/').replace(/\/+$/u, '') || '/';
        const tree = (await branch.query(vfsTopic, { query: 'tree', arguments: {} })) as Listing;
        const raw = (Array.isArray(tree) ? tree : (tree?.entries ?? [])) as readonly (ListedEntry & { path: string })[];
        return raw.filter(e => e.path !== '/' && (clean === '/' || e.path === clean || e.path.startsWith(`${clean}/`))).map(e => ({
          name: e.path.slice(e.path.lastIndexOf('/') + 1),
          path: e.path,
          kind: e.kind,
          size: e.size ?? 0,
          hash: e.pageRoot ?? e.ref ?? null,
        }));
      },
    }),
  };
}

// What a traced sandbox call reports of Chronolog's work counters (`perfCounters`), as the change
// over the call: content faults and read-ahead, bytes hashed and decoded, and Wasm compiles.
const TRACED_WORK = Object.freeze([
  'cas.fault', 'cas.prefetch.nodes', 'sha256Sync.bytes', 'sha256Many.bytes',
  'cbor.decode.bytes', 'wasm.compile.async', 'wasm.compile.sync', 'wasi-proc-v3.compile-restart',
]);

const commandsOf = (updates: readonly { topic?: string; command?: string; input?: unknown }[] | null | undefined) =>
  (Array.isArray(updates) ? updates : []).slice(0, 8)
    .map(u => `${u?.topic}:${u?.command ?? (u?.input as { command?: unknown } | undefined)?.command}`).join(' ');

/**
 * Time `run` as the timeline span `name` (`trace`: `{ now, measure }` from the session's timeline,
 * `counters`: Chronolog's `perfCounters`), with the commands it ran, whether they were accepted and
 * the work counters that changed. No trace: just `run()`.
 */
async function traced<T>(
  trace: SandboxTrace | null,
  name: string,
  updates: readonly SandboxUpdate[] | null,
  run: () => Promise<T>,
): Promise<T> {
  if (!trace) return run();
  const startedAt = trace.now();
  const before = trace.counters?.();
  const end = (detail: Record<string, unknown>) => {
    const after = trace.counters?.();
    const work: Record<string, number> = {};
    for (const key of before && after ? TRACED_WORK : []) {
      const delta = (after?.[key] ?? 0) - (before?.[key] ?? 0);
      if (delta) work[key] = delta;
    }
    trace.measure(name, startedAt, {
      ...(updates ? { commands: commandsOf(updates) } : {}),
      ...detail,
      ...(Object.keys(work).length ? { work } : {}),
    });
  };
  try {
    const result = await run();
    const answer = result as { accepted?: boolean; outcomes?: readonly { outcome?: string }[] } | null | undefined;
    end(updates ? { accepted: answer?.accepted ?? (answer?.outcomes?.every?.(o => o?.outcome === 'accepted') ?? null) } : {});
    return result;
  } catch (error) {
    const failure = error as { code?: unknown; name?: unknown } | null | undefined;
    end({ error: String(failure?.code ?? failure?.name ?? 'error').slice(0, 80) });
    throw error;
  }
}

/**
 * A browser's private persisted workspace branches (stored locally in IndexedDB, never synced).
 * `trace` (optional) times each branch open, submit and simulation on the session's timeline.
 */
export function localSandboxExtensions({ app, names, persistId = 'private-os', trace = null }: LocalSandboxExtensionsOptions) {
  const sandboxes = new Map<string, Promise<LogBranch>>();
  const processBases = new WeakMap<LogBranch, { token: string; procs: ProcMap }>();
  const aborts = new Map<string, AbortController>();
  const withAbort = async <T>(abortToken: string | undefined, run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> => {
    if (abortToken === undefined) return run(undefined);
    const controller = new AbortController();
    aborts.set(abortToken, controller);
    try { return await run(controller.signal); }
    finally { aborts.delete(abortToken); }
  };
  const previous = (branch: LogBranch, token: string | null) => {
    const prior = processBases.get(branch);
    return prior && prior.token === token ? prior.procs : null;
  };
  const resets = new Map<string, Promise<{ ok: boolean }>>();
  const defaultDomain = () => resolveLocalSandboxDomain(app);
  // Private forks of the page's computer at a moment, by id: scratch branches of this visit
  const forks = new Map<string, Promise<LogBranch>>();
  /** The visitor's workspace, or the private fork `fork`. */
  const get = (domain?: string | null, fork: string | null = null): Promise<LogBranch> => {
    if (fork !== null) {
      // Never the visitor's own workspace instead: a fork this Worker does not hold is gone
      return forks.get(fork) ?? Promise.reject(Object.assign(new Error('This private fork is no longer open.'), { code: 'SANDBOX_FORK_GONE' }));
    }
    const resolved = resolveLocalSandboxDomain(app, domain);
    const reset = resets.get(resolved);
    if (reset) return reset.then(() => get(resolved));
    let pending = sandboxes.get(resolved);
    if (!pending) {
      const branchId = resolved === 'os' || resolved === defaultDomain() ? persistId : `${persistId}-${resolved}`;
      const open = async () => {
        const engine = (app.session as unknown as {
          getEngine?: (domain: string) => { topics?: Iterable<string>; hydrateTopics?: (names: Iterable<string>) => unknown } | undefined;
        } | undefined)?.getEngine?.(resolved);
        if (typeof engine?.hydrateTopics === 'function' && engine.topics) {
          await engine.hydrateTopics(engine.topics);
        }
        return app.branch({ domain: resolved, follow: false, persist: branchId });
      };
      pending = traced(trace, 'sandbox:open', null, open).catch(error => {
        if (sandboxes.get(resolved) === pending) sandboxes.delete(resolved);
        throw error;
      });
      sandboxes.set(resolved, pending);
    }
    return pending;
  };
  const closeDomain = async (domain: string) => {
    const resolved = resolveLocalSandboxDomain(app, domain);
    const pending = sandboxes.get(resolved);
    sandboxes.delete(resolved);
    const branch = await pending;
    await branch?.close();
  };
  const canAuthorShared = async (targetTopics: readonly string[] = ['procs']): Promise<boolean> => {
    if (app.can('write')) return true;
    const guests = guestsOf(app);
    if (!guests) return false;
    const guestAllowed = guests.who === 'anyone' || Boolean((await names?.state())?.signedIn);
    if (!guestAllowed) return false;
    const { topics } = guests;
    if (topics === null) return true;
    return targetTopics.every(topic =>
      topics.includes(topic) ||
      (isProcessTreeTopic(topic) && (topics.includes('procs') || topics.includes('proc-tree/'))));
  };
  const firstRejection = (outcomes: readonly { outcome?: string; status?: string; reason?: string | null }[] | undefined): string | null => {
    if (!outcomes || !Array.isArray(outcomes) || outcomes.length === 0) return 'empty_outcomes';
    const bad = outcomes.find(o => o?.outcome !== 'accepted' && o?.status !== 'accepted');
    return bad ? String(bad.reason ?? bad.outcome ?? bad.status ?? 'rejected') : null;
  };
  const methods = {
    /**
     * Open private fork `fork`: the computer as it was at the write `at` (`{ factId }`), or as it is
     * now. A scratch branch: it asks nothing of the host, sends nothing to anyone, follows nothing,
     * and gives a visitor who may only read the page the rights of its owner over their own copy.
     */
    'sandbox.fork': async ({ domain = null, fork = '', at = null }: { domain?: string | null; fork?: string; at?: { factId: string } | null } = {}) => {
      if (!/^[A-Za-z0-9._-]{1,64}$/u.test(fork)) throw new Error('A private fork needs an id.');
      const known = forks.get(fork);
      const pending = known ?? traced(trace, 'sandbox:fork', null, () =>
        app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: true, ...(at ? { at: { factId: at.factId } } : {}) }));
      if (!known) {
        forks.set(fork, pending);
        pending.catch(() => forks.delete(fork));
      }
      await pending;
      return { ok: true };
    },
    /** Close private fork `fork` and drop what it held. */
    'sandbox.forkClose': async ({ fork = '' }: { fork?: string } = {}) => {
      const pending = forks.get(fork);
      forks.delete(fork);
      const branch = await pending;
      if (branch) { processBases.delete(branch); await branch.close(); }
      return { ok: true };
    },
    'sandbox.warm': async ({ domain = null, fork = null, casRefs = [] }: { domain?: string | null; fork?: string | null; casRefs?: readonly unknown[] } = {}) => {
      await get(domain, fork);
      if (Array.isArray(casRefs) && casRefs.length && typeof app.cas?.get === 'function') {
        const hashes = new Set<string>();
        for (const ref of casRefs) {
          if (typeof ref === 'string' && /^cas:sha256-[a-f0-9]{64}$/u.test(ref)) hashes.add(ref.slice(11));
          if (hashes.size === 8) break;
        }
        await Promise.all([...hashes].map(hash => (app.cas.get as NonNullable<App['cas']['get']>)(hash)));
      }
      return { ok: true };
    },
    'sandbox.abort': ({ abortToken }: { abortToken?: string } = {}) => {
      const controller = aborts.get(String(abortToken));
      if (controller) {
        aborts.delete(String(abortToken));
        controller.abort();
      }
      return { ok: true };
    },
    'sandbox.submit': async ({
      domain = null,
      fork = null,
      updates = [],
      operationId,
      authorTimeMs,
      assumes,
      expects,
      from,
      processBase,
      abortToken,
    }: SandboxWireSubmission = {}) => {
      return traced(trace, 'sandbox:submit', updates, () => withAbort(abortToken, async signal => {
        const branch = await get(domain, fork);
        const result = await branch.submit({
          updates: scratchpadUpdates(updates),
          ...(operationId !== undefined ? { operationId } : {}),
          ...(authorTimeMs !== undefined ? { authorTimeMs } : {}),
          ...(expects !== undefined ? { expects } : assumes !== undefined ? { expects: assumes } : {}),
          ...(from !== undefined ? { from } : {}),
          ...(signal ? { signal } : {}),
        });
        if (processBase === undefined) return result;
        const { states, ...receipt } = result;
        if (!result.accepted) return receipt;
        const topic = processTopicOf({ updates });
        if (!topic) return result;
        const procs = (states?.[topic] as ProcState | undefined)?.procs ?? (branch.topicState?.(topic) as ProcState | undefined)?.procs;
        if (!procs) return result;
        const rows = processRows(procs, previous(branch, processBase));
        const token = crypto.randomUUID();
        processBases.set(branch, { token, procs });
        return { ...receipt, processRows: rows, processToken: token };
      }));
    },
    'sandbox.simulate': async ({
      domain = null,
      fork = null,
      mode = 'private',
      updates = [],
      operationId,
      assumes,
      expects,
      selectProcess,
      processBase,
      abortToken,
    }: SandboxWireSubmission & { mode?: 'private' | 'shared' } = {}) => {
      return traced(trace, 'sandbox:simulate', updates, () => withAbort(abortToken, async signal => {
        // The process planner checks every outcome (including `applies`).
        // Other processes and topic states can stay in the worker.
        const reply = (
          result: LogSimulation | Awaited<ReturnType<LogBranch['simulate']>>,
          { slimHistory = false } = {},
        ): SandboxReply => {
          if (!selectProcess) return result as SandboxReply;
          const { topic, pid } = selectProcess;
          const state = result.states?.[topic] as ProcState | undefined;
          const rawProc = state?.procs?.[pid];
          const proc = slimHistory ? slimProcessRecord(rawProc) : rawProc;
          const { authorTimeMs: at, operationId: id } = result as SandboxReply;
          return {
            outcomes: result.outcomes,
            ...(at !== undefined ? { authorTimeMs: at } : {}),
            ...(id !== undefined ? { operationId: id } : {}),
            states: { [topic]: { procs: { [pid]: proc } as ProcMap } },
          } as SandboxReply;
        };
        const cond = expects !== undefined ? { expects } : assumes !== undefined ? { expects: assumes } : {};
        if (mode === 'private') {
          const branch = await get(domain, fork);
          const result = reply(await branch.simulate({ updates: scratchpadUpdates(updates), ...cond, ...(signal ? { signal } : {}) }));
          if (processBase === undefined || !selectProcess?.topic) return result;
          const { procs, ...effects } = result.states?.[selectProcess.topic] as NonNullable<NonNullable<SandboxReply['states']>[string]>;
          return { ...result, states: { [selectProcess.topic]: effects }, processRows: processRows(procs ?? {}, previous(branch, processBase)) };
        }
        if (await canAuthorShared([...new Set(updates.map(u => u.topic))])) {
          return reply(await app.simulate({
            updates,
            ...(operationId !== undefined ? { operationId } : {}),
            ...cond,
            ...(signal ? { signal } : {}),
          }), { slimHistory: true });
        }
        const probe = await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: true });
        try {
          return reply(await probe.simulate({ updates, ...cond, ...(signal ? { signal } : {}) }), { slimHistory: true });
        } finally {
          await probe.close();
        }
      }));
    },
    /**
     * Evaluate one or more ephemeral provisional batches against either the live shared domain
     * or the private scratchpad branch in a single Worker RPC, without writing any log fact.
     * On the 1-batch shared fast path with an authorable identity, uses `app.simulate` so
     * Chronolog caches the exact Wasm derivation answer for the upcoming debounced commit.
     */
    'sandbox.previewProvisional': async ({
      domain = null,
      fork = null,
      mode = 'shared',
      pid,
      topic = 'procs',
      batches = [],
    }: { domain?: string | null; fork?: string | null; mode?: 'private' | 'shared'; pid?: string; topic?: string; batches?: readonly SandboxBatch[] } = {}) => {
      const local = mode === 'private' ? await get(domain, fork) : null;
      const source = local ?? app;
      const readProc = async (target: Pick<LogBranch, 'query'>) =>
        (await target.query(topic, { query: 'get', arguments: { pid } })) as ProcRecord | null;
      if (!Array.isArray(batches) || !batches.length) return { proc: await readProc(source), batchResults: [] };

      // One intent can reuse the exact simulation at commit. A sequence needs
      // an isolated head so later intents see the preceding accepted state.
      const canWrite = Boolean(local) || await canAuthorShared([topic]);
      const single = batches.length === 1 && canWrite;
      if (!single && local && !local.openPreview) {
        throw Object.assign(new Error('Private multi-batch previews require a newer Chronolog runtime.'), {
          code: 'BRANCH_PREVIEW_UNSUPPORTED',
        });
      }
      const probe = single ? null : local
        ? await (local.openPreview as NonNullable<LogBranch['openPreview']>).call(local)
        : await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: !canWrite });
      try {
        const batchResults: { batchId: string; accepted: boolean; conflict: boolean; reason: string | null; outcomes: SandboxReply['outcomes'] }[] = [];
        const accepted = new Set<string>();
        let proc: ProcRecord | null = null;
        for (const batch of batches) {
          const { batchId, operationId } = batch;
          if (batch.dependsOn?.some((id: string) => !accepted.has(id))) {
            batchResults.push({ batchId, accepted: false, conflict: true, reason: 'proc:predecessor_refused', outcomes: [] });
            continue;
          }
          const submission = {
            updates: local ? scratchpadUpdates(batch.updates) : batch.updates,
            ...(single && !local && operationId !== undefined ? { operationId } : {}),
          };
          const result = probe ? await probe.submit(submission) : await source.simulate(submission);
          const reason = firstRejection(result.outcomes) ?? ((result as SandboxReply).accepted === false ? 'rejected' : null);
          if (!reason) {
            accepted.add(batchId);
            const tree = (result.states?.[topic] as ProcState | undefined)?.procs;
            if (tree) proc = tree[String(pid)] ?? null;
          }
          batchResults.push({ batchId, accepted: !reason, conflict: Boolean(reason), reason, outcomes: result.outcomes });
        }
        if (!local && probe && !proc) proc = await readProc(probe as LogBranch);
        return { proc: single && !local ? slimProcessRecord(proc) : proc, batchResults };
      } finally {
        await probe?.close();
      }
    },
    /** Probe the exact cumulative batch with a single continuation quantum. */
    'sandbox.resolveConflict': async ({
      domain = null,
      fork = null,
      mode = 'shared',
      pid,
      topic = 'procs',
      opUpdates = [],
      dependencies = [],
    }: {
      domain?: string | null;
      fork?: string | null;
      mode?: 'private' | 'shared';
      pid?: string;
      topic?: string;
      opUpdates?: readonly (readonly SandboxUpdate[])[];
      authorTimeMs?: number;
      dependencies?: readonly (readonly number[] | undefined)[];
    } = {}) => {
      const probe = mode === 'private'
        ? await get(domain, fork)
        : await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: !await canAuthorShared([topic]) });
      const acceptedIndices: number[] = [];
      const acceptedUpdates: SandboxUpdate[] = [];
      const rejected: { index: number; reason: string }[] = [];
      let proc: ProcRecord | null = null;
      try {
        for (const [index, single] of opUpdates.entries()) {
          if (!Array.isArray(single) || single.length === 0) continue;
          if (dependencies[index]?.some(i => !acceptedIndices.includes(i))) {
            rejected.push({ index, reason: 'proc:predecessor_refused' });
            continue;
          }
          const all = [...acceptedUpdates, ...single];
          const updates = all.map((update, i) => {
            const args = update.input.arguments ?? {};
            if (!Object.hasOwn(args, 'step')) return update;
            return { ...update, input: { ...update.input, arguments: { ...args, step: i === all.length - 1 } } };
          });
          const result = await probe.simulate({
            updates: mode === 'private' ? scratchpadUpdates(updates) : updates,
          });
          const reason = firstRejection(result.outcomes);
          if (reason) {
            rejected.push({ index, reason });
          } else {
            acceptedIndices.push(index);
            acceptedUpdates.push(...single);
            proc = (result.states?.[topic] as ProcState | undefined)?.procs?.[String(pid)] ?? proc;
          }
        }
        return { acceptedIndices, rejected, proc };
      } finally {
        if (mode !== 'private') await probe.close();
      }
    },
    'sandbox.query': async ({ domain = null, fork = null, topic = '', input }: { domain?: string | null; fork?: string | null; topic?: string; input?: unknown } = {}) =>
      (await get(domain, fork)).query(topic, input),
    'sandbox.topicState': async ({ domain = null, fork = null, topic = '' }: { domain?: string | null; fork?: string | null; topic?: string } = {}) =>
      (await get(domain, fork)).topicState?.(topic) ?? null,
    'sandbox.content': async ({ domain = null, fork = null, hash = '', maxBytes = 4 * 1024 * 1024 }: { domain?: string | null; fork?: string | null; hash?: string; maxBytes?: number } = {}) => {
      const branch = await get(domain, fork);
      const nodes = await branch.exportCas?.([hash], { maxBytes: maxBytes + 1024 * 1024, allowPrivate: true })
        .catch((error: unknown) => {
          if (!/^(?:BRANCH_EXPORT|CONTENT)_MISSING:/u.test(String((error as Error | undefined)?.message))) throw error;
        });
      if (!nodes) return null;
      const { ContentAddressedStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
      await cas.putManyVerified(nodes);
      return readBlobDag(cas, hash, 'any', { maxBytes });
    },
    'sandbox.info': async ({ domain = null, fork = null }: { domain?: string | null; fork?: string | null } = {}) => {
      const branch = await get(domain, fork);
      return {
        persisted: Boolean(branch.persisted),
        persistId: branch.persistId ?? null,
        pending: Array.isArray(branch.pending) ? branch.pending.length : 0,
      };
    },
    'sandbox.reset': ({ domain = null }: { domain?: string | null } = {}) => {
      const resolved = resolveLocalSandboxDomain(app, domain);
      const current = resets.get(resolved);
      if (current) return current;
      // A reopened worker can have a durable workspace before its first query.
      const pending = get(resolved);
      const reset = pending.then(async branch => {
        processBases.delete(branch);
        await branch.destroy();
        return { ok: true };
      }).finally(() => {
        if (sandboxes.get(resolved) === pending) sandboxes.delete(resolved);
        resets.delete(resolved);
      });
      resets.set(resolved, reset);
      return reset;
    },
    'sandbox.shareDesktopProcess': async ({
      sourcePid,
      sourceTopic = '',
      window,
      control = 'source',
    }: { sourcePid?: string; sourceTopic?: string; window?: SharedWindow; control?: 'source' | 'room' } = {}) => {
      const domain = defaultDomain();
      const guests = guestsOf(app);
      const guestAllowed = !!guests && (guests.who === 'anyone' || Boolean((await names?.state())?.signedIn));
      if (!app.can('write') && (!guests || !guestAllowed ||
          (guests.topics !== null && !['proc-tree', 'wm'].every(topic => guests.topics?.includes(topic))))) {
        throw new Error('Sign in with access to the Shared Workspace to share an app.');
      }
      if (app.genesis.domains?.find(d => d.domain === domain)?.privacy?.content !== 'public') {
        throw new Error('Checkpoint sharing is only available on a public workspace.');
      }
      if (app.session.domainOfTopic('wm') !== domain || app.session.domainOfTopic('proc-tree') !== domain) {
        throw Error('Sharing a process and its window requires both topics in the same domain.');
      }
      if (!['source', 'room'].includes(control) ||
          !window || !/^[A-Za-z0-9._-]{1,60}$/u.test(window.pid ?? '') || !['canvas', 'view', 'tui'].includes(window.kind)) {
        throw new Error('Invalid shared app window.');
      }
      const branch = await get(domain);
      const proc = (await branch.query(sourceTopic, { query: 'get', arguments: { pid: sourcePid } })) as ProcRecord | null | undefined;
      const virtualRequest = proc?.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request;
      if (!proc?.checkpointRoot || proc.status === 'exited' || proc.status === 'killed' || proc.httpRequest || virtualRequest) {
        throw new Error('This app has no shareable checkpoint.');
      }
      const roots = [proc.checkpointRoot, ...(proc.ramRoot ? [proc.ramRoot] : [])].map(ref => ref.slice('cas:sha256-'.length));
      const nodes = await (branch.exportCas as NonNullable<LogBranch['exportCas']>).call(branch, roots, { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
      await (app.cas.putManyVerified as NonNullable<App['cas']['putManyVerified']>).call(app.cas, nodes);
      await app.session.publishContent(roots);
      const spawnCmd = command(processTreeTopic(window.pid), 'spawn', {
        pid: window.pid, descriptorRef: proc.descriptorRef, lifecycle: 'resident', halt: proc.halt,
        tty: proc.tty, args: proc.args, argv: proc.argv, env: proc.env, entry: proc.entry, wasi: proc.wasi,
        // `room`: what the scratchpad kept for its signer goes to the room, by the rules of every
        // shared window (guests who may write processes type into it and fork it, 596751b6)
        permissions: control === 'room'
          ? roomProcessPermissions(guests, processPermissions(proc.permissions, 'owner', 'writers'))
          : proc.permissions,
        runFirstQuantum: false,
        initialCheckpointRoot: proc.checkpointRoot, initialRamRoot: proc.ramRoot, initialFrame: proc.frame,
        initialStdout: (proc.stdout ?? '').length > 8192 ? cleanStart(String(proc.stdout).slice(-8192)) : proc.stdout ?? '',
      });
      await submitProcessWindow(app, spawnCmd, {
        id: `win-${window.pid}`, pid: window.pid, appName: window.appName, kind: window.kind, title: window.title,
      }, `proc.share.${window.pid}`);
      return { pid: window.pid };
    },
  };
  return {
    methods,
    /** The branch itself, for what drives it in this Worker (a game that runs live). */
    branch: get,
    // Shared promotion additionally checks the signer and is committed through normal admission.
    access: Object.fromEntries(Object.keys(methods).map(name => [name, 'read' as const])),
    /**
     * Export persisted local topic state + its local-only CAS nodes into `app.cas` for Private → Shared/Permanent VM promotion.
     */
    async exportTopicToApp(domain: string | null = null, topic = 'vfs') {
      const branch = await get(domain);
      const state = branch.topicState?.(topic) ?? null;
      if (!state || typeof state !== 'object') return null;
      const hashes = new Set<string>();
      const collect = (value: unknown) => {
        if (typeof value === 'string') {
          const m = /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(value);
          if (m?.[1]) hashes.add(m[1]);
        } else if (Array.isArray(value)) {
          for (const item of value) collect(item);
        } else if (value && typeof value === 'object') {
          for (const v of Object.values(value)) collect(v);
        }
      };
      collect(state);
      if (hashes.size > 0 && typeof branch.exportCas === 'function') {
        const nodes = await branch.exportCas([...hashes], { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
        if (nodes?.length) await (app.cas.putManyVerified as NonNullable<App['cas']['putManyVerified']>).call(app.cas, nodes);
      }
      return state;
    },
    async close() {
      for (const controller of aborts.values()) controller.abort();
      await Promise.all(resets.values());
      await Promise.all([...forks.values()].map(pending => pending.then(branch => branch.close(), () => {})));
      forks.clear();
      await Promise.all([...sandboxes.keys()].map(closeDomain));
    },
  };
}
