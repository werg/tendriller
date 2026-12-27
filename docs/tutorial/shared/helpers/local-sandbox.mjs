// Who writes here as a guest, from the page's grants (as session/log-grants.mjs guestWritesOf):
// `writer` below the page for `@anyone` or `@signed-in`, on topics (`topics`) or whole domains (null)
/**
 * @param {{ grants?: () => ReturnType<import('@chronolog/peer-session').LogApplicationSession['grants']> }} app
 * @returns {import('@chronolog/wasm-os/proc-interactions').GuestPolicy & { who: 'anyone' | 'signed-in', topics: string[] | null } | null}
 */
export function guestsOf(app) {
  const grants = (app.grants?.() ?? []).filter(g => (g.subject === '@anyone' || g.subject === '@signed-in') && g.role === 'writer');
  if (grants.length === 0) return null;
  const who = grants.some(g => g.subject === '@anyone') ? 'anyone' : 'signed-in';
  const targets = grants.filter(g => g.subject === (who === 'anyone' ? '@anyone' : '@signed-in')).map(g => g.target);
  return { who, topics: targets.every(t => t.startsWith('topic:')) ? targets.map(t => t.slice('topic:'.length)) : null };
}
import { isProcessTreeTopic, processTreeTopic } from '@chronolog/wasm-os/jobs';
import { cleanStart } from '@chronolog/wasm-os/run-output';
import { slimProcessRecord } from '@chronolog/wasm-os/proc-interactions';
import { roomProcessPermissions, submitProcessWindow } from './proc-operation.mjs';

/** @typedef {import('@chronolog/peer-session').LogApplicationSession} App */
/** @typedef {import('@chronolog/peer-session').LogBranch} LogBranch */
/** @typedef {import('@chronolog/peer-session').LogSubmission} LogSubmission */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcPermissions} ProcPermissions */
/** @typedef {import('@chronolog/wasm-os/shapes').PermissionRule} PermissionRule */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcMap} ProcMap */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord} ProcRecord */
/**
 * A part of a sandbox write; `command` is the fact's, else the input's.
 * @typedef {{ topic: string, command?: string, input: { command?: string | { cmd: string, cwd?: string, env?: Record<string, string> }, arguments?: Record<string, unknown> } }} SandboxUpdate
 */
/**
 * What `submit` and `simulate` of a private workspace take.
 * @typedef {object} SandboxSubmission
 * @property {readonly SandboxUpdate[]} [updates]
 * @property {string} [operationId]
 * @property {number} [authorTimeMs]
 * @property {LogSubmission['expects']} [expects]
 * @property {LogSubmission['from']} [from]
 * @property {LogSubmission['expects']} [assumes]
 * @property {{ topic: string, pid: string }} [selectProcess] Ask for this process alone.
 * @property {AbortSignal} [signal]
 */
/**
 * What the Worker answers: a branch's result, with process rows as a delta (`processRows`) when asked.
 * @typedef {object} SandboxReply
 * @property {boolean} [accepted]
 * @property {LogBranch['pending'][number]['outcomes']} [outcomes]
 * @property {Record<string, { procs?: ProcMap, driveOutput?: unknown, staged?: unknown, results?: { result?: Record<string, unknown> }[] } | undefined>} [states]
 * @property {number} [authorTimeMs]
 * @property {string} [operationId]
 * @property {ProcessRow[]} [processRows]
 * @property {string} [processToken]
 */
/**
 * One process of a delta: unchanged (`[pid]`), whole, or with `count` history entries of the previous one kept from `start`.
 * @typedef {[pid: string, proc?: ProcRecord, start?: number, count?: number]} ProcessRow
 */
/**
 * Where a local process branch is run: the page session, or a port client of the Worker's.
 * @typedef {object} SandboxClient
 * @property {{ call: (name: string, args?: readonly unknown[]) => Promise<unknown> }} extensions
 * @property {DomainHost['genesis']} [genesis]
 * @property {DomainHost['session']} [session]
 * @property {DomainHost['domainOfTopic']} [domainOfTopic]
 */
/**
 * What names a log's domains.
 * @typedef {object} DomainHost
 * @property {{ domains?: readonly { domain?: string, topics?: readonly string[], isDefaultDomain?: boolean }[] }} [genesis]
 * @property {(topic: string) => string | null | undefined} [domainOfTopic]
 * @property {DomainHost} [session]
 */
/** @typedef {{ now: () => number, measure: (name: string, startedAt: number, detail: Record<string, unknown>) => void, counters?: () => Readonly<Record<string, number>> | null | undefined }} SandboxTrace */

/** @param {string} topic @param {string} name @param {Record<string, unknown>} args */
const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });

const processActions = ['compute', 'deliver', 'signal', 'fork'];
/**
 * @param {Partial<ProcPermissions> | null | undefined} permissions
 * @param {PermissionRule} inherited
 * @param {PermissionRule} replacement
 */
const processPermissions = (permissions, inherited, replacement) => /** @type {ProcPermissions} */ (Object.fromEntries(
  processActions.map(action => {
    const rule = permissions?.[/** @type {keyof ProcPermissions} */ (action)] ?? inherited;
    return [action, rule === inherited ? replacement : rule];
  }),
));

// A scratchpad process is controlled by its local signer, even when that
// signer has no writer role on the published log. Rewrite `'writers'` -> `'owner'`
// on both `spawn` and `setPermissions` (including atomic warm-template forks).
/** @param {readonly SandboxUpdate[]} updates @returns {SandboxUpdate[]} */
function scratchpadUpdates(updates) {
  return updates.map(update => {
    const cmd = update.command ?? update.input?.command;
    if ((update.topic !== 'procs' && !isProcessTreeTopic(update.topic)) || (cmd !== 'spawn' && cmd !== 'setPermissions')) return update;
    const args = update.input?.arguments;
    if (!args || typeof args !== 'object') return update;
    return {
      ...update,
      input: { ...update.input, arguments: {
        ...args,
        permissions: processPermissions(/** @type {Partial<ProcPermissions> | undefined} */ (args.permissions), 'writers', 'owner'),
      } },
    };
  });
}


// Process rows are JSON. Compare their actual contents: permissions, child
// output and even the last frame can change without advancing a step.
/** @param {unknown} a @param {unknown} b @returns {boolean} */
function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a), other = Object.keys(b);
  const x = /** @type {Record<string, unknown>} */ (a), y = /** @type {Record<string, unknown>} */ (b);
  return keys.length === other.length && keys.every((k, i) => k === other[i] && sameValue(x[k], y[k]));
}

// Send every PID in order, but omit unchanged rows and the retained suffix of
// each scrubber's previous history. The first reply (also after lost replies,
// another tab or a reset) contains every row. The originals stay immutable.
/** @param {SandboxSubmission} submission */
function processTopicOf(submission) {
  return submission.selectProcess?.topic ?? submission.updates?.find(u => u.topic === 'procs' || isProcessTreeTopic(u.topic))?.topic;
}

// Fast scalar fingerprint short-circuit for `ProcRecord` comparison before deep recursive
// `sameValue`, rejecting in O(1) when high-churn process fields differ while still checking
// nested fields (permissions, frames, child output) when the fingerprint matches.
/** @param {ProcRecord | null | undefined} a @param {ProcRecord | null | undefined} b @returns {boolean} */
function sameProcRecord(a, b) {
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

/** @param {ProcMap} procs @param {ProcMap | null | undefined} previous @returns {ProcessRow[]} */
function processRows(procs, previous) {
  return Object.entries(procs).map(/** @returns {ProcessRow} */ ([pid, proc]) => {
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

/** Desktop process branch. Only submissions advance the tab's immutable baseline.
 * Each concurrent preview decodes against the baseline its own request named. */
/**
 * The domain the private workspace branches: the one asked for, else the one holding `vfs` or `wm`.
 * @overload
 * @param {DomainHost | null | undefined} sessionOrApp
 * @param {string | null | undefined} explicitDomain
 * @param {{ fallback: null }} options
 * @returns {string | null}
 */
/**
 * @overload
 * @param {DomainHost | null | undefined} sessionOrApp
 * @param {string | null} [explicitDomain]
 * @returns {string}
 */
/**
 * @param {DomainHost | null | undefined} sessionOrApp
 * @param {string | null} [explicitDomain]
 * @param {{ fallback?: string | null }} [options]
 */
function resolveLocalSandboxDomain(sessionOrApp, explicitDomain = null, { fallback = 'os' } = {}) {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) return explicitDomain.trim();
  const s = sessionOrApp?.session ?? sessionOrApp;
  const domains = sessionOrApp?.genesis?.domains ?? s?.genesis?.domains;
  const known = domains && Array.isArray(domains) ? new Set(domains.map(d => d?.domain).filter(Boolean)) : null;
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
 * @param {SandboxClient} session
 * @param {string | null} [domain]
 * @param {{ fork?: string | null }} [options]
 */
export function localProcessBranch(session, domain = null, { fork = null } = {}) {
  const resolvedDomain = resolveLocalSandboxDomain(session, domain, { fallback: null });
  /** @type {{ topic: string | undefined, token: string, procs: ProcMap } | null} */
  let baseline = null;
  const call = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => session.extensions.call(name, [{ ...(resolvedDomain ? { domain: resolvedDomain } : {}), ...(fork ? { fork } : {}), ...args }]);
  /** @param {string} name @param {SandboxSubmission} submission @returns {Promise<SandboxReply>} */
  async function request(name, submission) {
    const { signal, ...wireSubmission } = submission ?? {};
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const topic = processTopicOf(wireSubmission);
    const prior = baseline?.topic === topic ? baseline : null;
    const abortToken = signal ? crypto.randomUUID() : undefined;
    const onAbort = abortToken !== undefined
      ? () => { void Promise.resolve().then(() => session.extensions.call('sandbox.abort', [{ abortToken }])).catch(error => console.warn('Cancelling sandbox request failed', error)); }
      : null;
    if (onAbort) signal?.addEventListener('abort', onAbort, { once: true });
    /** @type {SandboxReply} */
    let result;
    try {
      result = /** @type {SandboxReply} */ (await call(name, {
        ...wireSubmission,
        processBase: prior?.token ?? null,
        ...(abortToken !== undefined ? { abortToken } : {}),
      }));
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      throw error;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    if (!result.processRows) return result; // Older worker or a rejected submission.
    const { processRows, processToken, ...reply } = result;
    const procs = /** @type {ProcMap} */ (Object.fromEntries(processRows.map(row => {
      const [pid, proc, start, count] = row;
      // A delta row only ever refers to the baseline this request named
      if (row.length === 1) return [pid, /** @type {NonNullable<typeof prior>} */ (prior).procs[pid]];
      if (!count || !proc) return [pid, proc];
      const retained = (/** @type {NonNullable<typeof prior>} */ (prior).procs[pid].stepHistory ?? []).slice(start, /** @type {number} */ (start) + count);
      return [pid, { ...proc, stepHistory: retained.concat(proc.stepHistory ?? []) }];
    })));
    const named = String(topic);
    if (processToken) baseline = { topic, token: processToken, procs };
    return { ...reply, states: { [named]: { ...reply.states?.[named], procs } } };
  }
  // Keep the tab’s delta baseline in reply order across writes and resets.
  /** @type {Promise<unknown>} */
  let writes = Promise.resolve();
  return {
    /** @param {SandboxSubmission} submission */
    submit(submission) {
      const result = writes.then(() => request('sandbox.submit', submission));
      writes = result.then(() => {}, () => {});
      return result;
    },
    simulate: (/** @type {SandboxSubmission} */ submission) => writes.then(() => request('sandbox.simulate', submission)),
    query: (/** @type {string} */ topic, /** @type {unknown} */ input) => writes.then(() => call('sandbox.query', { topic, input })),
    topicState: (/** @type {string} */ topic) => writes.then(() => call('sandbox.topicState', { topic })),
    /** The branch's own content (what its processes stored), as a session's `content`: null for what it does not hold. */
    content: {
      get: (/** @type {string} */ hash, /** @type {{ maxBytes?: number }} */ { maxBytes } = {}) =>
        writes.then(() => /** @type {Promise<Uint8Array | null>} */ (call('sandbox.content', { hash, maxBytes }))),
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
 * @param {Pick<ReturnType<typeof localProcessBranch>, 'submit' | 'simulate' | 'query'>} branch
 * @param {string} [vfsTopic]
 * @param {{ osTopic?: string }} [options]
 */
export function localVfsAdapter(branch, vfsTopic = 'vfs', { osTopic = 'os/desktop' } = {}) {
  const utf8Dec = new TextDecoder();
  const utf8Enc = new TextEncoder();
  const b64ToBytes = (/** @type {string} */ b64) => {
    const fromBase64 = /** @type {{ fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }} */ (/** @type {unknown} */ (Uint8Array)).fromBase64;
    if (typeof fromBase64 === 'function') return fromBase64(b64);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const bytesToB64 = (/** @type {Uint8Array} */ bytes) => {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  };
  const runVfs = async (/** @type {string} */ cmd, /** @type {Record<string, unknown>} */ args) => {
    const res = await branch.submit({
      updates: [{ topic: vfsTopic, command: cmd, input: { command: cmd, arguments: args } }],
    });
    if (!res?.accepted) {
      const reason = res?.outcomes?.find?.(o => o?.outcome !== 'accepted')?.reason ?? 'rejected';
      throw new Error(`Private file operation failed: ${reason}`);
    }
    return res;
  };
  const statPath = async (/** @type {string} */ path) => /** @type {import('@chronolog/wasm-os/shapes').VfsEntry & { mediaType?: string } | null | undefined} */ (
    await branch.query(vfsTopic, { query: 'stat', arguments: { path } }));
  const readBytes = async (/** @type {string} */ path) => {
    const stat = await statPath(path);
    const size = Number(stat?.size ?? 0);
    if (!size) return new Uint8Array(0);
    /** @type {Uint8Array[]} */
    const chunks = [];
    let offset = 0;
    while (offset < size) {
      const part = /** @type {Partial<import('@chronolog/wasm-os/shapes').VfsRange> & { bytes?: unknown, base64?: unknown, text?: unknown } | null | undefined} */ (
        await branch.query(vfsTopic, { query: 'readRange', arguments: { path, offset, length: Math.min(262144, size - offset) } }));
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
  const file = (/** @type {string} */ path) => ({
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
    /** @param {string} text @param {{ mediaType?: string }} [opts] */
    async writeText(text, opts = {}) {
      await runVfs('writeFile', { path, text, ...(opts.mediaType ? { mediaType: opts.mediaType } : {}) });
      const stat = await statPath(path);
      return { version: stat?.version ?? 1, opId: stat?.opId ?? 'local', pageRoot: stat?.pageRoot ?? null, local: true };
    },
    /** @param {Uint8Array | ArrayBuffer | ArrayLike<number>} bytes @param {{ mediaType?: string }} [opts] */
    async writeBytes(bytes, opts = {}) {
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
    mkdir: (/** @type {string} */ path) => runVfs('mkdir', { path }),
    delete: (/** @type {string} */ path) => runVfs('delete', { path }),
    /** @param {string} path */
    async blobUrl(path) {
      const [stat, bytes] = await Promise.all([statPath(path), readBytes(path)]);
      return URL.createObjectURL(new Blob([bytes], { type: stat?.mediaType || 'application/octet-stream' }));
    },
    /**
     * @param {string} cmd
     * @param {{ mode?: 'commit' | 'ephemeral', env?: Record<string, string>, cwd?: string }} [options]
     */
    async run(cmd, { mode = 'commit', env = {}, cwd = '/mnt/shared' } = {}) {
      const updates = [
        { topic: osTopic, command: 'run', input: { command: { cmd, cwd, ...(Object.keys(env).length ? { env } : {}) } } },
      ];
      const res = mode === 'ephemeral'
        ? await branch.simulate({ updates })
        : await branch.submit({ updates });
      const r = /** @type {{ result?: { exitCode?: number, stdout?: unknown, stderr?: unknown, cwd?: string } } | undefined} */ (res?.outcomes?.[0]?.result)?.result ?? {}; // the run answers with its result
      const refused = res?.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? null;
      return {
        ok: refused === null && r.exitCode === 0,
        stdout: String(r.stdout ?? ''),
        stderr: String(r.stderr ?? refused ?? ''),
        exitCode: Number.isInteger(r.exitCode) ? r.exitCode : 1,
        cwd: r.cwd ?? cwd,
      };
    },
    tree: (/** @type {string} */ dir = '/') => ({
      async list() {
        const clean = String(dir || '/').replace(/\/+$/u, '') || '/';
        const got = /** @type {Listing} */ (await branch.query(vfsTopic, { query: 'readdir', arguments: { path: clean } }));
        const raw = /** @type {readonly ListedEntry[]} */ (Array.isArray(got) ? got : (/** @type {{ entries?: readonly ListedEntry[] } | null | undefined} */ (got)?.entries ?? []));
        return raw.map(e => ({
          name: e.name ?? e.path?.slice(e.path.lastIndexOf('/') + 1) ?? '',
          path: e.path ?? (clean === '/' ? `/${e.name}` : `${clean}/${e.name}`),
          kind: e.kind,
          size: e.size ?? 0,
        }));
      },
      async walk() {
        const clean = String(dir || '/').replace(/\/+$/u, '') || '/';
        const tree = /** @type {Listing} */ (await branch.query(vfsTopic, { query: 'tree', arguments: {} }));
        const raw = /** @type {readonly (ListedEntry & { path: string })[]} */ (Array.isArray(tree) ? tree : (tree?.entries ?? []));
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
const TRACED_WORK = Object.freeze(['cas.fault', 'cas.prefetch.nodes', 'sha256Sync.bytes', 'sha256Many.bytes',
  'cbor.decode.bytes', 'wasm.compile.async', 'wasm.compile.sync', 'wasi-proc-v3.compile-restart']);
/** @typedef {{ name?: string, path?: string, kind?: string, size?: number, pageRoot?: string | null, ref?: string | null }} ListedEntry what `readdir` and `tree` list */
/** @typedef {readonly ListedEntry[] | { entries?: readonly ListedEntry[] } | null | undefined} Listing */

const commandsOf = (/** @type {readonly { topic?: string, command?: string, input?: unknown }[] | null | undefined} */ updates) => (Array.isArray(updates) ? updates : []).slice(0, 8)
  .map(u => `${u?.topic}:${u?.command ?? u?.input?.command}`).join(' ');

/**
 * Time `run` as the timeline span `name` (`trace`: `{ now, measure }` from the session's timeline,
 * `counters`: Chronolog's `perfCounters`), with the commands it ran, whether they were accepted and
 * the work counters that changed. No trace: just `run()`.
 * @template T
 * @param {SandboxTrace | null} trace
 * @param {string} name
 * @param {readonly SandboxUpdate[] | null} updates
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
async function traced(trace, name, updates, run) {
  if (!trace) return run();
  const startedAt = trace.now();
  const before = trace.counters?.();
  const end = (/** @type {Record<string, unknown>} */ detail) => {
    const after = trace.counters?.();
    /** @type {Record<string, number>} */
    const work = {};
    for (const key of before && after ? TRACED_WORK : []) {
      const delta = (after?.[key] ?? 0) - (before?.[key] ?? 0);
      if (delta) work[key] = delta;
    }
    trace.measure(name, startedAt, { ...(updates ? { commands: commandsOf(updates) } : {}), ...detail,
      ...(Object.keys(work).length ? { work } : {}) });
  };
  try {
    const result = await run();
    const answer = /** @type {{ accepted?: boolean, outcomes?: readonly { outcome?: string }[] } | null | undefined} */ (result);
    end(updates ? { accepted: answer?.accepted ?? (answer?.outcomes?.every?.(o => o?.outcome === 'accepted') ?? null) } : {});
    return result;
  } catch (error) {
    const failure = /** @type {{ code?: unknown, name?: unknown } | null | undefined} */ (error);
    end({ error: String(failure?.code ?? failure?.name ?? 'error').slice(0, 80) });
    throw error;
  }
}

/** @typedef {{ procs?: ProcMap, driveOutput?: unknown, staged?: unknown }} ProcState a process topic's state */
/** @typedef {SandboxSubmission & { domain?: string | null, fork?: string | null, processBase?: string | null, abortToken?: string }} SandboxWireSubmission */
/** @typedef {{ batchId: string, updates: readonly SandboxUpdate[], authorTimeMs?: number, operationId?: string, dependsOn?: readonly string[] }} SandboxBatch */
/** @typedef {{ pid: string, kind: string, appName?: string, title?: string }} SharedWindow */

/**
 * A browser's private persisted workspace branches (stored locally in IndexedDB, never synced).
 * `trace` (optional) times each branch open, submit and simulation on the session's timeline.
 * @param {object} options
 * @param {App} options.app
 * @param {{ state: () => Promise<{ signedIn?: unknown } | null | undefined> } | null} [options.names] The page's name helper (`member-names.mjs`).
 * @param {string} [options.persistId]
 * @param {SandboxTrace | null} [options.trace]
 */
export function localSandboxExtensions({ app, names, persistId = 'private-os', trace = null }) {
  /** @type {Map<string, Promise<LogBranch>>} */
  const sandboxes = new Map();
  /** @type {WeakMap<LogBranch, { token: string, procs: ProcMap }>} */
  const processBases = new WeakMap();
  /** @type {Map<string, AbortController>} */
  const aborts = new Map();
  /** @template T @param {string | undefined} abortToken @param {(signal: AbortSignal | undefined) => Promise<T>} run */
  const withAbort = async (abortToken, run) => {
    if (abortToken === undefined) return run(undefined);
    const controller = new AbortController();
    aborts.set(abortToken, controller);
    try { return await run(controller.signal); }
    finally { aborts.delete(abortToken); }
  };
  const previous = (/** @type {LogBranch} */ branch, /** @type {string | null} */ token) => {
    const prior = processBases.get(branch);
    return prior && prior.token === token ? prior.procs : null;
  };
  /** @type {Map<string, Promise<{ ok: boolean }>>} */
  const resets = new Map();
  const defaultDomain = () => resolveLocalSandboxDomain(app);
  // Private forks of the page's computer at a moment, by id: scratch branches of this visit
  /** @type {Map<string, Promise<LogBranch>>} */
  const forks = new Map();
  /** The visitor's workspace, or the private fork `fork`. @param {string | null} [domain] @param {string | null} [fork] @returns {Promise<LogBranch>} */
  const get = (domain, fork = null) => {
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
        const engine = /** @type {{ getEngine?: (domain: string) => { topics?: Iterable<string>, hydrateTopics?: (names: Iterable<string>) => unknown } | undefined } | undefined} */ (/** @type {unknown} */ (app.session))?.getEngine?.(resolved);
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
  const closeDomain = async (/** @type {string} */ domain) => {
    const resolved = resolveLocalSandboxDomain(app, domain);
    const pending = sandboxes.get(resolved);
    sandboxes.delete(resolved);
    const branch = await pending;
    await branch?.close();
  };
  const canAuthorShared = async (targetTopics = ['procs']) => {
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
  const firstRejection = (/** @type {readonly { outcome?: string, status?: string, reason?: string | null }[] | undefined} */ outcomes) => {
    if (!outcomes || !Array.isArray(outcomes) || outcomes.length === 0) return 'empty_outcomes';
    const bad = outcomes.find(o => o?.outcome !== 'accepted' && o?.status !== 'accepted');
    return bad ? String(bad.reason ?? bad.outcome ?? bad.status ?? 'rejected') : null;
  };
  const methods = {
    /**
     * Open private fork `fork`: the computer as it was at the write `at` (`{ factId }`), or as it is
     * now. A scratch branch: it asks nothing of the host, sends nothing to anyone, follows nothing,
     * and gives a visitor who may only read the page the rights of its owner over their own copy.
     * @param {{ domain?: string | null, fork?: string, at?: { factId: string } | null }} [options]
     */
    'sandbox.fork': async ({ domain = null, fork = '', at = null } = {}) => {
      if (!/^[A-Za-z0-9._-]{1,64}$/u.test(fork)) throw new Error('A private fork needs an id.');
      const known = forks.get(fork);
      const pending = known ?? traced(trace, 'sandbox:fork', null, () => app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: true, ...(at ? { at: { factId: at.factId } } : {}) }));
      if (!known) {
        forks.set(fork, pending);
        pending.catch(() => forks.delete(fork));
      }
      await pending;
      return { ok: true };
    },
    /** Close private fork `fork` and drop what it held. @param {{ fork?: string }} [options] */
    'sandbox.forkClose': async ({ fork = '' } = {}) => {
      const pending = forks.get(fork);
      forks.delete(fork);
      const branch = await pending;
      if (branch) { processBases.delete(branch); await branch.close(); }
      return { ok: true };
    },
    /** @param {{ domain?: string | null, fork?: string | null, casRefs?: readonly unknown[] }} [options] */
    'sandbox.warm': async ({ domain = null, fork = null, casRefs = [] } = {}) => {
      await get(domain, fork);
      if (Array.isArray(casRefs) && casRefs.length && typeof app.cas?.get === 'function') {
        const hashes = new Set();
        for (const ref of casRefs) {
          if (typeof ref === 'string' && /^cas:sha256-[a-f0-9]{64}$/u.test(ref)) hashes.add(ref.slice(11));
          if (hashes.size === 8) break;
        }
        await Promise.all([...hashes].map(hash => /** @type {NonNullable<App['cas']['get']>} */ (app.cas.get)(hash)));
      }
      return { ok: true };
    },
    /** @param {{ abortToken?: string }} [options] */
    'sandbox.abort': ({ abortToken } = {}) => {
      const controller = aborts.get(String(abortToken));
      if (controller) {
        aborts.delete(String(abortToken));
        controller.abort();
      }
      return { ok: true };
    },
    /** @param {SandboxWireSubmission} [options] */
    'sandbox.submit': async ({ domain = null, fork = null, updates = [], operationId, authorTimeMs, assumes, expects, from, processBase, abortToken } = {}) => {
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
        const procs = /** @type {ProcState | undefined} */ (states?.[topic])?.procs ?? /** @type {ProcState | undefined} */ (branch.topicState?.(topic))?.procs;
        if (!procs) return result;
        const rows = processRows(procs, previous(branch, processBase));
        const token = crypto.randomUUID();
        processBases.set(branch, { token, procs });
        return { ...receipt, processRows: rows, processToken: token };
      }));
    },
    /** @param {SandboxWireSubmission & { mode?: 'private' | 'shared' }} [options] */
    'sandbox.simulate': async ({ domain = null, fork = null, mode = 'private', updates = [], operationId, assumes, expects, selectProcess, processBase, abortToken } = {}) => {
      return traced(trace, 'sandbox:simulate', updates, () => withAbort(abortToken, async signal => {
        // The process planner checks every outcome (including `applies`).
        // Other processes and topic states can stay in the worker.
        const reply = (/** @type {import('@chronolog/peer-session').LogSimulation | Awaited<ReturnType<LogBranch['simulate']>>} */ result, { slimHistory = false } = {}) => {
          if (!selectProcess) return /** @type {SandboxReply} */ (result);
          const { topic, pid } = selectProcess;
          const state = /** @type {ProcState | undefined} */ (result.states?.[topic]);
          const rawProc = state?.procs?.[pid];
          const proc = slimHistory ? slimProcessRecord(rawProc) : rawProc;
          const { authorTimeMs: at, operationId: id } = /** @type {SandboxReply} */ (result);
          return /** @type {SandboxReply} */ ({
            outcomes: result.outcomes,
            ...(at !== undefined ? { authorTimeMs: at } : {}),
            ...(id !== undefined ? { operationId: id } : {}),
            states: { [topic]: { procs: /** @type {ProcMap} */ ({ [pid]: proc }) } },
          });
        };
        const cond = expects !== undefined ? { expects } : assumes !== undefined ? { expects: assumes } : {};
        if (mode === 'private') {
          const branch = await get(domain, fork);
          const result = reply(await branch.simulate({ updates: scratchpadUpdates(updates), ...cond, ...(signal ? { signal } : {}) }));
          if (processBase === undefined || !selectProcess?.topic) return result;
          const { procs, ...effects } = /** @type {NonNullable<NonNullable<SandboxReply['states']>[string]>} */ (result.states?.[selectProcess.topic]);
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
     * @param {{ domain?: string | null, fork?: string | null, mode?: 'private' | 'shared', pid?: string, topic?: string, batches?: readonly SandboxBatch[] }} [options]
     */
    'sandbox.previewProvisional': async ({ domain = null, fork = null, mode = 'shared', pid, topic = 'procs', batches = [] } = {}) => {
      const local = mode === 'private' ? await get(domain, fork) : null;
      const source = local ?? app;
      const readProc = async (/** @type {Pick<LogBranch, 'query'>} */ target) => /** @type {ProcRecord | null} */ (await target.query(topic, { query: 'get', arguments: { pid } }));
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
        ? await /** @type {NonNullable<LogBranch['openPreview']>} */ (local.openPreview).call(local)
        : await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: !canWrite });
      try {
        const batchResults = [];
        const accepted = new Set();
        /** @type {ProcRecord | null} */
        let proc = null;
        for (const batch of /** @type {readonly SandboxBatch[]} */ (batches)) {
          const { batchId, operationId } = batch;
          if (batch.dependsOn?.some(id => !accepted.has(id))) {
            batchResults.push({ batchId, accepted: false, conflict: true, reason: 'proc:predecessor_refused', outcomes: [] });
            continue;
          }
          const submission = {
            updates: local ? scratchpadUpdates(batch.updates) : batch.updates,
            ...(single && !local && operationId !== undefined ? { operationId } : {}),
          };
          const result = probe ? await probe.submit(submission) : await source.simulate(submission);
          const reason = firstRejection(result.outcomes) ?? (/** @type {SandboxReply} */ (result).accepted === false ? 'rejected' : null);
          if (!reason) {
            accepted.add(batchId);
            const tree = /** @type {ProcState | undefined} */ (result.states?.[topic])?.procs;
            if (tree) proc = tree[String(pid)] ?? null;
          }
          batchResults.push({ batchId, accepted: !reason, conflict: Boolean(reason), reason, outcomes: result.outcomes });
        }
        if (!local && probe && !proc) proc = await readProc(/** @type {LogBranch} */ (probe));
        return { proc: single && !local ? slimProcessRecord(proc) : proc, batchResults };
      } finally {
        await probe?.close();
      }
    },
    /**
     * Probe the exact cumulative batch with a single continuation quantum.
     * @param {{ domain?: string | null, fork?: string | null, mode?: 'private' | 'shared', pid?: string, topic?: string, opUpdates?: readonly (readonly SandboxUpdate[])[], authorTimeMs?: number, dependencies?: readonly (readonly number[] | undefined)[] }} [options]
     */
    'sandbox.resolveConflict': async ({ domain = null, fork = null, mode = 'shared', pid, topic = 'procs', opUpdates = [], dependencies = [] } = {}) => {
      const probe = mode === 'private' ? await get(domain, fork) :
        await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: !await canAuthorShared([topic]) });
      /** @type {number[]} */
      const acceptedIndices = [];
      /** @type {SandboxUpdate[]} */
      const acceptedUpdates = [];
      /** @type {{ index: number, reason: string }[]} */
      const rejected = [];
      /** @type {ProcRecord | null} */
      let proc = null;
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
            proc = /** @type {ProcState | undefined} */ (result.states?.[topic])?.procs?.[String(pid)] ?? proc;
          }
        }
        return { acceptedIndices, rejected, proc };
      } finally {
        if (mode !== 'private') await probe.close();
      }
    },
    /** @param {{ domain?: string | null, fork?: string | null, topic?: string, input?: unknown }} [options] */
    'sandbox.query': async ({ domain = null, fork = null, topic = '', input } = {}) => (await get(domain, fork)).query(topic, input),
    /** @param {{ domain?: string | null, fork?: string | null, topic?: string }} [options] */
    'sandbox.topicState': async ({ domain = null, fork = null, topic = '' } = {}) => (await get(domain, fork)).topicState?.(topic) ?? null,
    /** @param {{ domain?: string | null, fork?: string | null, hash?: string, maxBytes?: number }} [options] */
    'sandbox.content': async ({ domain = null, fork = null, hash = '', maxBytes = 4 * 1024 * 1024 } = {}) => {
      const branch = await get(domain, fork);
      const nodes = await branch.exportCas?.([hash], { maxBytes: maxBytes + 1024 * 1024, allowPrivate: true })
        .catch((/** @type {unknown} */ error) => { if (!/^(?:BRANCH_EXPORT|CONTENT)_MISSING:/u.test(String(/** @type {Error | undefined} */ (error)?.message))) throw error; });
      if (!nodes) return null;
      const { ContentAddressedStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
      await cas.putManyVerified(nodes);
      return readBlobDag(cas, hash, 'any', { maxBytes });
    },
    /** @param {{ domain?: string | null, fork?: string | null }} [options] */
    'sandbox.info': async ({ domain = null, fork = null } = {}) => {
      const branch = await get(domain, fork);
      return {
        persisted: Boolean(branch.persisted),
        persistId: branch.persistId ?? null,
        pending: Array.isArray(branch.pending) ? branch.pending.length : 0,
      };
    },
    'sandbox.reset': (/** @type {{ domain?: string | null }} */ { domain = null } = {}) => {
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
    /** @param {{ sourcePid?: string, sourceTopic?: string, window?: SharedWindow, control?: 'source' | 'room' }} [options] */
    'sandbox.shareDesktopProcess': async ({ sourcePid, sourceTopic = '', window, control = 'source' } = {}) => {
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
      if (app.session.domainOfTopic('wm') !== domain || app.session.domainOfTopic('proc-tree') !== domain)
        throw Error('Sharing a process and its window requires both topics in the same domain.');
      if (!['source', 'room'].includes(control) ||
          !window || !/^[A-Za-z0-9._-]{1,60}$/u.test(window.pid ?? '') || !['canvas', 'view', 'tui'].includes(window.kind)) {
        throw new Error('Invalid shared app window.');
      }
      const branch = await get(domain);
      const proc = /** @type {ProcRecord | null | undefined} */ (await branch.query(sourceTopic, { query: 'get', arguments: { pid: sourcePid } }));
      const virtualRequest = proc?.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request;
      if (!proc?.checkpointRoot || proc.status === 'exited' || proc.status === 'killed' || proc.httpRequest || virtualRequest) {
        throw new Error('This app has no shareable checkpoint.');
      }
      const roots = [proc.checkpointRoot, ...(proc.ramRoot ? [proc.ramRoot] : [])].map(ref => ref.slice('cas:sha256-'.length));
      const nodes = await /** @type {NonNullable<LogBranch['exportCas']>} */ (branch.exportCas).call(branch, roots, { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
      await /** @type {NonNullable<App['cas']['putManyVerified']>} */ (app.cas.putManyVerified).call(app.cas, nodes);
      await app.session.publishContent(roots);
      const spawnCmd = command(processTreeTopic(window.pid), 'spawn', {
        pid: window.pid, descriptorRef: proc.descriptorRef, lifecycle: 'resident', halt: proc.halt,
        tty: proc.tty, args: proc.args, argv: proc.argv, env: proc.env, entry: proc.entry, wasi: proc.wasi,
        // `room`: what the scratchpad kept for its signer goes to the room, by the rules of every
        // shared window (guests who may write processes type into it and fork it, 596751b6)
        permissions: control === 'room'
          ? roomProcessPermissions(guests, processPermissions(proc.permissions, 'owner', 'writers')) : proc.permissions,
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
    // Shared promotion additionally checks the signer and is committed through normal admission.
    access: Object.fromEntries(Object.keys(methods).map(name => [name, /** @type {const} */ ('read')])),
    /**
     * Export persisted local topic state + its local-only CAS nodes into `app.cas` for Private → Shared/Permanent VM promotion.
     * @param {string | null} [domain]
     * @param {string} [topic]
     */
    async exportTopicToApp(domain = null, topic = 'vfs') {
      const branch = await get(domain);
      const state = branch.topicState?.(topic) ?? null;
      if (!state || typeof state !== 'object') return null;
      /** @type {Set<string>} */
      const hashes = new Set();
      const collect = (/** @type {unknown} */ value) => {
        if (typeof value === 'string') {
          const m = /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(value);
          if (m) hashes.add(m[1]);
        } else if (Array.isArray(value)) {
          for (const item of value) collect(item);
        } else if (value && typeof value === 'object') {
          for (const v of Object.values(value)) collect(v);
        }
      };
      collect(state);
      if (hashes.size > 0 && typeof branch.exportCas === 'function') {
        const nodes = await branch.exportCas([...hashes], { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
        if (nodes?.length) await /** @type {NonNullable<App['cas']['putManyVerified']>} */ (app.cas.putManyVerified).call(app.cas, nodes);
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
