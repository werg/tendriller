// Who writes here as a guest, from the page's grants (as session/log-grants.mjs guestWritesOf):
// `writer` below the page for `@anyone` or `@signed-in`, on topics (`topics`) or whole domains (null)
export function guestsOf(app) {
  const grants = (app.grants?.() ?? []).filter(g => (g.subject === '@anyone' || g.subject === '@signed-in') && g.role === 'writer');
  if (grants.length === 0) return null;
  const who = grants.some(g => g.subject === '@anyone') ? 'anyone' : 'signed-in';
  const targets = grants.filter(g => g.subject === (who === 'anyone' ? '@anyone' : '@signed-in')).map(g => g.target);
  return { who, topics: targets.every(t => t.startsWith('topic:')) ? targets.map(t => t.slice('topic:'.length)) : null };
}
import { isProcessTreeTopic, processTreeTopic } from '@chronolog/wasm-os/jobs';
import { slimProcessRecord } from '@chronolog/wasm-os/proc-interactions';
import { roomProcessPermissions, submitProcessWindow } from './proc-operation.mjs';

const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });

const processActions = ['compute', 'deliver', 'signal', 'fork'];
const processPermissions = (permissions, inherited, replacement) => Object.fromEntries(
  processActions.map(action => {
    const rule = permissions?.[action] ?? inherited;
    return [action, rule === inherited ? replacement : rule];
  }),
);

// A scratchpad process is controlled by its local signer, even when that
// signer has no writer role on the published log. Rewrite `'writers'` -> `'owner'`
// on both `spawn` and `setPermissions` (including atomic warm-template forks).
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
        permissions: processPermissions(args.permissions, 'writers', 'owner'),
      } },
    };
  });
}


// Process rows are JSON. Compare their actual contents: permissions, child
// output and even the last frame can change without advancing a step.
function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a), other = Object.keys(b);
  return keys.length === other.length && keys.every((k, i) => k === other[i] && sameValue(a[k], b[k]));
}

// Send every PID in order, but omit unchanged rows and the retained suffix of
// each scrubber's previous history. The first reply (also after lost replies,
// another tab or a reset) contains every row. The originals stay immutable.
function processTopicOf(submission) {
  return submission.selectProcess?.topic ?? submission.updates?.find(u => u.topic === 'procs' || isProcessTreeTopic(u.topic))?.topic;
}

function processRows(procs, previous) {
  return Object.entries(procs).map(([pid, proc]) => {
    const prior = previous?.[pid];
    if (!prior || !proc) return [pid, proc];
    if (proc.step === prior.step && sameValue(proc, prior)) return [pid];
    const history = proc.stepHistory, old = prior.stepHistory;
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
function resolveLocalSandboxDomain(sessionOrApp, explicitDomain = null, { fallback = 'os' } = {}) {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) return explicitDomain.trim();
  const s = sessionOrApp?.session ?? sessionOrApp;
  const domains = sessionOrApp?.genesis?.domains ?? s?.genesis?.domains;
  const known = Array.isArray(domains) ? new Set(domains.map(d => d?.domain).filter(Boolean)) : null;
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

export function localProcessBranch(session, domain = null) {
  const resolvedDomain = resolveLocalSandboxDomain(session, domain, { fallback: null });
  let baseline = null;
  const call = (name, args) => session.extensions.call(name, [{ ...(resolvedDomain ? { domain: resolvedDomain } : {}), ...args }]);
  async function request(name, submission) {
    const { signal, ...wireSubmission } = submission ?? {};
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const topic = processTopicOf(wireSubmission);
    const prior = baseline?.topic === topic ? baseline : null;
    const abortToken = signal ? crypto.randomUUID() : undefined;
    const onAbort = abortToken !== undefined
      ? () => { void Promise.resolve().then(() => session.extensions.call('sandbox.abort', [{ abortToken }])).catch(error => console.warn('Cancelling sandbox request failed', error)); }
      : null;
    if (onAbort) signal.addEventListener('abort', onAbort, { once: true });
    let result;
    try {
      result = await call(name, {
        ...wireSubmission,
        processBase: prior?.token ?? null,
        ...(abortToken !== undefined ? { abortToken } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      throw error;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (!result.processRows) return result; // Older worker or a rejected submission.
    const { processRows, processToken, ...reply } = result;
    const procs = Object.fromEntries(processRows.map(row => {
      const [pid, proc, start, count] = row;
      if (row.length === 1) return [pid, prior.procs[pid]];
      if (!count) return [pid, proc];
      const retained = prior.procs[pid].stepHistory.slice(start, start + count);
      return [pid, { ...proc, stepHistory: retained.concat(proc.stepHistory) }];
    }));
    if (processToken) baseline = { topic, token: processToken, procs };
    return { ...reply, states: { [topic]: { ...reply.states?.[topic], procs } } };
  }
  // Keep the tab’s delta baseline in reply order across writes and resets.
  let writes = Promise.resolve();
  return {
    submit(submission) {
      const result = writes.then(() => request('sandbox.submit', submission));
      writes = result.then(() => {}, () => {});
      return result;
    },
    simulate: submission => writes.then(() => request('sandbox.simulate', submission)),
    query: (topic, input) => writes.then(() => call('sandbox.query', { topic, input })),
    topicState: topic => writes.then(() => call('sandbox.topicState', { topic })),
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
export function localVfsAdapter(branch, vfsTopic = 'vfs', { osTopic = 'os/desktop' } = {}) {
  const utf8Dec = new TextDecoder();
  const utf8Enc = new TextEncoder();
  const b64ToBytes = b64 => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const bytesToB64 = bytes => {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  };
  const runVfs = async (cmd, args) => {
    const res = await branch.submit({
      updates: [{ topic: vfsTopic, command: cmd, input: { command: cmd, arguments: args } }],
    });
    if (!res?.accepted) {
      const reason = res?.outcomes?.find?.(o => o?.outcome !== 'accepted')?.reason ?? 'rejected';
      throw new Error(`Private file operation failed: ${reason}`);
    }
    return res;
  };
  const statPath = path => branch.query(vfsTopic, { query: 'stat', arguments: { path } });
  const readBytes = async path => {
    const stat = await statPath(path);
    const size = Number(stat?.size ?? 0);
    if (!size) return new Uint8Array(0);
    const chunks = [];
    let offset = 0;
    while (offset < size) {
      const part = await branch.query(vfsTopic, { query: 'readRange', arguments: { path, offset, length: Math.min(262144, size - offset) } });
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
  const file = path => ({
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
    async writeText(text, opts = {}) {
      await runVfs('writeFile', { path, text, ...(opts.mediaType ? { mediaType: opts.mediaType } : {}) });
      const stat = await statPath(path);
      return { version: stat?.version ?? 1, opId: stat?.opId ?? 'local', pageRoot: stat?.pageRoot ?? null, local: true };
    },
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
    mkdir: path => runVfs('mkdir', { path }),
    delete: path => runVfs('delete', { path }),
    async blobUrl(path) {
      const [stat, bytes] = await Promise.all([statPath(path), readBytes(path)]);
      return URL.createObjectURL(new Blob([bytes], { type: stat?.mediaType || 'application/octet-stream' }));
    },
    async run(cmd, { mode = 'commit', env = {}, cwd = '/mnt/shared' } = {}) {
      const updates = [
        { topic: osTopic, command: 'run', input: { command: { cmd, cwd, ...(Object.keys(env).length ? { env } : {}) } } },
        { topic: vfsTopic, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: osTopic } } },
      ];
      const res = mode === 'ephemeral'
        ? await branch.simulate({ updates })
        : await branch.submit({ updates });
      const r = res?.outcomes?.[0]?.result?.result ?? {}; // the run answers with its result
      const refused = res?.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? null;
      return {
        ok: refused === null && r.exitCode === 0,
        stdout: String(r.stdout ?? ''),
        stderr: String(r.stderr ?? refused ?? ''),
        exitCode: Number.isInteger(r.exitCode) ? r.exitCode : 1,
        cwd: r.cwd ?? cwd,
      };
    },
    tree: (dir = '/') => ({
      async list() {
        const clean = String(dir || '/').replace(/\/+$/u, '') || '/';
        const got = await branch.query(vfsTopic, { query: 'readdir', arguments: { path: clean } });
        const raw = Array.isArray(got) ? got : (got?.entries ?? []);
        return raw.map(e => ({
          name: e.name ?? e.path?.slice(e.path.lastIndexOf('/') + 1) ?? '',
          path: e.path ?? (clean === '/' ? `/${e.name}` : `${clean}/${e.name}`),
          kind: e.kind,
          size: e.size ?? 0,
        }));
      },
      async walk() {
        const clean = String(dir || '/').replace(/\/+$/u, '') || '/';
        const tree = await branch.query(vfsTopic, { query: 'tree', arguments: {} });
        const raw = Array.isArray(tree) ? tree : (tree?.entries ?? []);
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
const commandsOf = updates => (Array.isArray(updates) ? updates : []).slice(0, 8)
  .map(u => `${u?.topic}:${u?.command ?? u?.input?.command}`).join(' ');

/**
 * Time `run` as the timeline span `name` (`trace`: `{ now, measure }` from the session's timeline,
 * `counters`: Chronolog's `perfCounters`), with the commands it ran, whether they were accepted and
 * the work counters that changed. No trace: just `run()`.
 */
async function traced(trace, name, updates, run) {
  if (!trace) return run();
  const startedAt = trace.now();
  const before = trace.counters?.();
  const end = detail => {
    const after = trace.counters?.();
    const work = {};
    for (const key of before && after ? TRACED_WORK : []) {
      const delta = (after[key] ?? 0) - (before[key] ?? 0);
      if (delta) work[key] = delta;
    }
    trace.measure(name, startedAt, { ...(updates ? { commands: commandsOf(updates) } : {}), ...detail,
      ...(Object.keys(work).length ? { work } : {}) });
  };
  try {
    const result = await run();
    end(updates ? { accepted: result?.accepted ?? (result?.outcomes?.every?.(o => o?.outcome === 'accepted') ?? null) } : {});
    return result;
  } catch (error) {
    end({ error: String(error?.code ?? error?.name ?? 'error').slice(0, 80) });
    throw error;
  }
}

/**
 * A browser's private persisted workspace branches (stored locally in IndexedDB, never synced).
 * `trace` (optional) times each branch open, submit and simulation on the session's timeline.
 */
export function localSandboxExtensions({ app, names, persistId = 'private-os', trace = null }) {
  const sandboxes = new Map();
  const processBases = new WeakMap();
  const aborts = new Map();
  const withAbort = async (abortToken, run) => {
    if (abortToken === undefined) return run(undefined);
    const controller = new AbortController();
    aborts.set(abortToken, controller);
    try { return await run(controller.signal); }
    finally { aborts.delete(abortToken); }
  };
  const previous = (branch, token) => {
    const prior = processBases.get(branch);
    return prior && prior.token === token ? prior.procs : null;
  };
  const resets = new Map();
  const defaultDomain = () => resolveLocalSandboxDomain(app);
  const get = domain => {
    const resolved = resolveLocalSandboxDomain(app, domain);
    const reset = resets.get(resolved);
    if (reset) return reset.then(() => get(resolved));
    let pending = sandboxes.get(resolved);
    if (!pending) {
      const branchId = resolved === 'os' || resolved === defaultDomain() ? persistId : `${persistId}-${resolved}`;
      const open = async () => {
        try { await app.session?.getEngine?.(resolved)?.hydrateTopics?.(); } catch {}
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
  const closeDomain = async domain => {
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
    if (guests.topics === null) return true;
    return targetTopics.every(topic =>
      guests.topics.includes(topic) ||
      (isProcessTreeTopic(topic) && (guests.topics.includes('procs') || guests.topics.includes('proc-tree/'))));
  };
  const firstRejection = outcomes => {
    if (!Array.isArray(outcomes) || outcomes.length === 0) return 'empty_outcomes';
    const bad = outcomes.find(o => o?.outcome !== 'accepted' && o?.status !== 'accepted');
    return bad ? String(bad.reason ?? bad.outcome ?? bad.status ?? 'rejected') : null;
  };
  const methods = {
    'sandbox.warm': async ({ domain = null, casRefs = [] } = {}) => {
      await get(domain);
      if (Array.isArray(casRefs) && casRefs.length && typeof app.cas?.get === 'function') {
        const hashes = new Set();
        for (const ref of casRefs) {
          if (typeof ref === 'string' && /^cas:sha256-[a-f0-9]{64}$/u.test(ref)) hashes.add(ref.slice(11));
          if (hashes.size === 8) break;
        }
        await Promise.all([...hashes].map(hash => app.cas.get(hash)));
      }
      return { ok: true };
    },
    /**
     * @param {{ abortToken?: any }} [options]
     */
    'sandbox.abort': ({ abortToken } = {}) => {
      const controller = aborts.get(abortToken);
      if (controller) {
        aborts.delete(abortToken);
        controller.abort();
      }
      return { ok: true };
    },
    /**
     * @param {{ domain?: any, updates?: any[], authorTimeMs?: any, assumes?: any, processBase?: any, abortToken?: any }} [options]
     */
    'sandbox.submit': async ({ domain = null, updates = [], authorTimeMs, assumes, processBase, abortToken } = {}) => {
      return traced(trace, 'sandbox:submit', updates, () => withAbort(abortToken, async signal => {
        const branch = await get(domain);
        const result = await branch.submit({
          updates: scratchpadUpdates(updates),
          authorTimeMs,
          assumes,
          ...(signal ? { signal } : {}),
        });
        if (processBase === undefined) return result;
        const { states, ...receipt } = result;
        if (!result.accepted) return receipt;
        const topic = processTopicOf({ updates });
        if (!topic) return result;
        const procs = states?.[topic]?.procs ?? branch.topicState?.(topic)?.procs;
        if (!procs) return result;
        const rows = processRows(procs, previous(branch, processBase));
        const token = crypto.randomUUID();
        processBases.set(branch, { token, procs });
        return { ...receipt, processRows: rows, processToken: token };
      }));
    },
    /**
     * @param {{ domain?: any, mode?: string, updates?: any[], operationId?: any, authorTimeMs?: any, assumes?: any, selectProcess?: any, processBase?: any, abortToken?: any }} [options]
     */
    'sandbox.simulate': async ({ domain = null, mode = 'private', updates = [], operationId, authorTimeMs, assumes, selectProcess, processBase, abortToken } = {}) => {
      return traced(trace, 'sandbox:simulate', updates, () => withAbort(abortToken, async signal => {
        // The process planner checks every outcome and any staged drive effects.
        // Other processes and topic states can stay in the worker.
        const reply = (result, { slimHistory = false } = {}) => {
          if (!selectProcess) return result;
          const { topic, pid } = selectProcess;
          const state = result.states?.[topic];
          const rawProc = state?.procs?.[pid];
          const proc = slimHistory ? slimProcessRecord(rawProc) : rawProc;
          return {
            outcomes: result.outcomes,
            ...(result.authorTimeMs !== undefined ? { authorTimeMs: result.authorTimeMs } : {}),
            ...(result.operationId !== undefined ? { operationId: result.operationId } : {}),
            states: { [topic]: {
              procs: { [pid]: proc }, driveOutput: state?.driveOutput, staged: state?.staged,
            } },
          };
        };
        if (mode === 'private') {
          const branch = await get(domain);
          const result = reply(await branch.simulate({ updates: scratchpadUpdates(updates), authorTimeMs, assumes, ...(signal ? { signal } : {}) }));
          if (processBase === undefined || !selectProcess?.topic) return result;
          const { procs, ...effects } = result.states[selectProcess.topic];
          return { ...result, states: { [selectProcess.topic]: effects }, processRows: processRows(procs, previous(branch, processBase)) };
        }
        if (await canAuthorShared([...new Set(updates.map(u => u.topic))])) {
          return reply(await app.simulate({
            updates,
            ...(operationId !== undefined ? { operationId } : {}),
            ...(authorTimeMs !== undefined ? { authorTimeMs } : {}),
            ...(assumes !== undefined ? { assumes } : {}),
            ...(signal ? { signal } : {}),
          }), { slimHistory: true });
        }
        const probe = await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: true });
        try {
          return reply(await probe.simulate({ updates, authorTimeMs, assumes, ...(signal ? { signal } : {}) }), { slimHistory: true });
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
     * @param {{ domain?: any, mode?: string, pid?: any, topic?: string, batches?: any[] }} [options]
     */
    'sandbox.previewProvisional': async ({ domain = null, mode = 'shared', pid, topic = 'procs', batches = [] } = {}) => {
      const local = mode === 'private' ? await get(domain) : null;
      const source = local ?? app;
      const readProc = target => target.query(topic, { query: 'get', arguments: { pid } });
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
        ? await local.openPreview()
        : await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: !canWrite });
      try {
        const batchResults = [];
        const accepted = new Set();
        let proc = null;
        for (const batch of batches) {
          const { batchId, authorTimeMs, operationId } = batch;
          if (batch.dependsOn?.some(id => !accepted.has(id))) {
            batchResults.push({ batchId, accepted: false, conflict: true, reason: 'proc:predecessor_refused', outcomes: [] });
            continue;
          }
          const submission = {
            updates: local ? scratchpadUpdates(batch.updates) : batch.updates,
            ...(authorTimeMs !== undefined ? { authorTimeMs } : {}),
            ...(single && !local && operationId !== undefined ? { operationId } : {}),
          };
          const result = probe ? await probe.submit(submission) : await source.simulate(submission);
          const reason = firstRejection(result.outcomes) ?? (result.accepted === false ? 'rejected' : null);
          if (!reason) {
            accepted.add(batchId);
            const tree = result.states?.[topic]?.procs;
            if (tree) proc = tree[pid] ?? null;
          }
          batchResults.push({ batchId, accepted: !reason, conflict: Boolean(reason), reason, outcomes: result.outcomes });
        }
        if (!local && probe && !proc) proc = await readProc(probe);
        return { proc: single && !local ? slimProcessRecord(proc) : proc, batchResults };
      } finally {
        await probe?.close();
      }
    },
    /**
     * Probe the exact cumulative batch with a single continuation quantum.
     * @param {{ domain?: any, mode?: string, pid?: any, topic?: string, opUpdates?: any[], authorTimeMs?: any, dependencies?: any[] }} [options]
     */
    'sandbox.resolveConflict': async ({ domain = null, mode = 'shared', pid, topic = 'procs', opUpdates = [], authorTimeMs, dependencies = [] } = {}) => {
      const probe = mode === 'private' ? await get(domain) :
        await app.branch({ domain: resolveLocalSandboxDomain(app, domain), follow: false, scratchpad: !await canAuthorShared([topic]) });
      const acceptedIndices = [];
      const acceptedUpdates = [];
      const rejected = [];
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
            const args = update.input.arguments;
            if (!Object.hasOwn(args, 'step')) return update;
            return { ...update, input: { ...update.input, arguments: { ...args, step: i === all.length - 1 } } };
          });
          const result = await probe.simulate({
            updates: mode === 'private' ? scratchpadUpdates(updates) : updates, authorTimeMs,
          });
          const reason = firstRejection(result.outcomes);
          if (reason) {
            rejected.push({ index, reason });
          } else {
            acceptedIndices.push(index);
            acceptedUpdates.push(...single);
            proc = result.states?.[topic]?.procs?.[pid] ?? proc;
          }
        }
        return { acceptedIndices, rejected, proc };
      } finally {
        if (mode !== 'private') await probe.close();
      }
    },
    /**
     * @param {{ domain?: any, topic?: any, input?: any }} [options]
     */
    'sandbox.query': async ({ domain = null, topic, input } = {}) => (await get(domain)).query(topic, input),
    /**
     * @param {{ domain?: any, topic?: any }} [options]
     */
    'sandbox.topicState': async ({ domain = null, topic } = {}) => (await get(domain)).topicState?.(topic) ?? null,
    'sandbox.info': async ({ domain = null } = {}) => {
      const branch = await get(domain);
      return {
        persisted: Boolean(branch.persisted),
        persistId: branch.persistId ?? null,
        pending: Array.isArray(branch.pending) ? branch.pending.length : 0,
      };
    },
    'sandbox.reset': ({ domain = null } = {}) => {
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
    /**
     * @param {{ sourcePid?: any, sourceTopic?: any, window?: any, control?: string }} [options]
     */
    'sandbox.shareDesktopProcess': async ({ sourcePid, sourceTopic, window, control = 'source' } = {}) => {
      const domain = defaultDomain();
      const guests = guestsOf(app);
      const guestAllowed = Boolean(guests) && (guests.who === 'anyone' || Boolean((await names?.state())?.signedIn));
      if (!app.can('write') && (!guestAllowed ||
          (guests.topics !== null && !['proc-tree', 'wm'].every(topic => guests.topics.includes(topic))))) {
        throw new Error('Sign in with access to the Shared Workspace to share an app.');
      }
      if (app.genesis.domains.find(d => d.domain === domain)?.privacy.content !== 'public') {
        throw new Error('Checkpoint sharing is only available on a public workspace.');
      }
      if (app.session.domainOfTopic('wm') !== domain || app.session.domainOfTopic('proc-tree') !== domain)
        throw Error('Sharing a process and its window requires both topics in the same domain.');
      if (!['source', 'room'].includes(control) ||
          !/^[A-Za-z0-9._-]{1,60}$/u.test(window?.pid ?? '') || !['canvas', 'view', 'tui'].includes(window?.kind)) {
        throw new Error('Invalid shared app window.');
      }
      const branch = await get(domain);
      const proc = await branch.query(sourceTopic, { query: 'get', arguments: { pid: sourcePid } });
      const virtualRequest = proc?.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request;
      if (!proc?.checkpointRoot || proc.status === 'exited' || proc.status === 'killed' || proc.httpRequest || virtualRequest) {
        throw new Error('This app has no shareable checkpoint.');
      }
      const roots = [proc.checkpointRoot, ...(proc.ramRoot ? [proc.ramRoot] : [])].map(ref => ref.slice('cas:sha256-'.length));
      const nodes = await branch.exportCas(roots, { maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
      await app.cas.putManyVerified(nodes);
      await app.session.publishContent(roots);
      const spawnCmd = command(processTreeTopic(window.pid), 'spawn', {
        pid: window.pid, descriptorRef: proc.descriptorRef, lifecycle: 'resident', halt: proc.halt,
        tty: proc.tty, args: proc.args, argv: proc.argv, env: proc.env, entry: proc.entry, wasi: proc.wasi,
        // `room`: what the scratchpad kept for its signer goes to the room, by the rules of every
        // shared window (guests who may write processes type into it and fork it, 596751b6)
        permissions: control === 'room'
          ? roomProcessPermissions(guests, /** @type {any} */ (processPermissions(proc.permissions, 'owner', 'writers'))) : proc.permissions,
        runFirstQuantum: false,
        initialCheckpointRoot: proc.checkpointRoot, initialRamRoot: proc.ramRoot, initialFrame: proc.frame,
        initialStdout: String(proc.stdout ?? '').slice(-8192),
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
    access: Object.fromEntries(Object.keys(methods).map(name => [name, 'read'])),
    /** Export persisted local topic state + its local-only CAS nodes into `app.cas` for Private → Shared/Permanent VM promotion. */
    async exportTopicToApp(domain = null, topic = 'vfs') {
      const branch = await get(domain);
      const state = branch.topicState?.(topic) ?? null;
      if (!state || typeof state !== 'object') return null;
      const hashes = new Set();
      const collect = value => {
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
        if (nodes?.length) await app.cas.putManyVerified(nodes);
      }
      return state;
    },
    async close() {
      for (const controller of aborts.values()) controller.abort();
      await Promise.all(resets.values());
      await Promise.all([...sandboxes.keys()].map(closeDomain));
    },
  };
}
