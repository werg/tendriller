// Incremental, topic-scoped desktop snapshot reader & shared state caches.
//
// Delegates topic-revision caching and single-RPC `view.queryMany(...)` batching to
// upstream `createTopicReader` from `@chronolog/peer-session/browser`, turning a 20-RPC
// full-room snapshot on every keystroke or tick into ONE batched Worker RPC (or 0 when
// `stateRoot` and view flags are unchanged).
//
// `stepHistory` on live process lists is projected once per cache miss to lightweight
// metadata refs (`{ step, stepId, checkpointRoot, ramRoot, timeMs }`), avoiding
// structured-cloning up to 64 × 8 KiB historical `stdout` & `frame` blobs across
// `postMessage`. Full historical frames are hydrated lazily when the user scrubs back.
import { createTopicReader } from '@chronolog/peer-session/browser';
import { fileVersions } from './startup.mjs';

const BACKGROUND_PROC_TOPIC_RE = /^proc-tree\/(?:tpl-python-kernel-|tpl-python-repl-|nb-)/u;
const PROC_TOPIC_RE = /^proc-tree\//u;

/** True when a `stepHistory` entry already carries renderable historical output. */
export function stepHasContent(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return Object.hasOwn(entry, 'stdout') || Object.hasOwn(entry, 'frame');
}

/** Strip bulky historical `stdout`/`frame` payloads from `stepHistory` while keeping all rebase/timeline/scrubber refs. */
export function slimStepHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return history;
  let changed = false;
  const out = new Array(history.length);
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i];
    if (!item || typeof item !== 'object') {
      out[i] = item;
      continue;
    }
    if (Object.hasOwn(item, 'stdout') || Object.hasOwn(item, 'frame')) {
      changed = true;
      out[i] = {
        step: item.step,
        ...(item.stepId !== undefined ? { stepId: item.stepId } : {}),
        ...(item.checkpointRoot !== undefined ? { checkpointRoot: item.checkpointRoot } : {}),
        ...(item.ramRoot !== undefined ? { ramRoot: item.ramRoot } : {}),
        ...(item.timeMs !== undefined ? { timeMs: item.timeMs } : {}),
      };
    } else {
      out[i] = item;
    }
  }
  return changed ? out : history;
}

/** Project one process record to slim `stepHistory` refs while keeping its live `stdout`/`frame` intact. */
export function slimProcessRecord(proc) {
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stepHistory) || proc.stepHistory.length === 0) {
    return proc;
  }
  const slimmed = slimStepHistory(proc.stepHistory);
  return slimmed === proc.stepHistory ? proc : { ...proc, stepHistory: slimmed };
}

/** Project every process in a `proc-tree` map to slim `stepHistory` refs. */
export function slimProcessTree(procs) {
  if (!procs || typeof procs !== 'object') return {};
  let changed = false;
  const out = {};
  for (const [pid, proc] of Object.entries(procs)) {
    const slim = slimProcessRecord(proc);
    if (slim !== proc) changed = true;
    out[pid] = slim;
  }
  return changed ? out : procs;
}

function safeTopicKey(view, topic) {
  if (typeof view?.topicLastOpId !== 'function') return null;
  try {
    const lastOp = view.topicLastOpId(topic);
    return `${view.bindingsRoot ?? ''}|${view.authorityRoot ?? ''}|${lastOp ?? 'null'}`;
  } catch {
    return null;
  }
}

/**
 * Create a stateful incremental desktop snapshot reader backed by upstream `createTopicReader`.
 * Unchanged topics are served directly from cache (0 Worker RPCs, 0 QuickJS calls); changed
 * topics are fetched together in ONE batched `view.queryMany(...)` Worker RPC.
 */
export function createDesktopSnapshotReader({ osTopic = 'os/desktop', draftCache = null, session = null } = {}) {
  let activeInspect = false;
  let activeNeedFileVersions = false;
  let prevValues = new Map();
  let prevVfsKey = null;
  let processReadsVal = null;
  let prevNeedFileVersions = false;

  const reader = createTopicReader({
    localKey: () => `${activeInspect ? 1 : 0}:${activeNeedFileVersions ? 1 : 0}`,
    queries: view => {
      const specs = [
        { topic: 'wm', key: 'wm', input: { query: 'wm', arguments: {} }, project: raw => raw ?? { windows: {}, list: [], apps: {} } },
        { topic: osTopic, key: 'os:env', input: { query: 'environment' } },
        { topic: osTopic, key: 'os:jobs', input: { query: 'jobs' }, project: raw => (Array.isArray(raw) ? raw : []), fallback: [] },
        { topic: 'os/journals', key: 'os/journals', input: null },
      ];
      if (activeInspect) {
        specs.push({ topic: 'db', key: 'db', input: null, optional: true, fallback: null });
      }
      for (const topic of view.topics ?? []) {
        if (PROC_TOPIC_RE.test(topic)) {
          specs.push({
            topic,
            key: `tree:${topic}`,
            input: { query: 'list', arguments: { history: 'refs' } },
            project: res => slimProcessTree(res?.procs ?? {}),
          });
        }
      }
      return specs;
    },
    assemble: async (view, values) => {
      const wm = values.get('wm') ?? { windows: {}, list: [], apps: {} };
      const osState = values.get('os:env') ?? null;
      const jobs = values.get('os:jobs') ?? [];
      const journals = values.get('os/journals') ?? null;
      const db = activeInspect ? (values.get('db') ?? null) : null;
      const dbRoot = activeInspect ? (db?.dbRoot ?? null) : null;

      const wantedTreeTopics = new Set((wm.list ?? []).map(win => win.procTopic).filter(Boolean));
      for (const topic of view.topics ?? []) {
        if (BACKGROUND_PROC_TOPIC_RE.test(topic)) wantedTreeTopics.add(topic);
      }

      const trees = Object.create(null);
      const missingTopics = [];
      for (const topic of wantedTreeTopics) {
        const key = `tree:${topic}`;
        if (values.has(key)) {
          trees[topic] = values.get(key);
        } else {
          missingTopics.push(topic);
        }
      }
      if (missingTopics.length > 0) {
        const extra = await Promise.all(
          missingTopics.map(topic =>
            view.query(topic, { query: 'list', arguments: { history: 'refs' } })
              .then(res => [topic, slimProcessTree(res?.procs ?? {})]),
          ),
        );
        for (const [topic, procs] of extra) trees[topic] = procs;
      }

      const changedTopics = new Set();
      if (prevValues.get('wm') !== wm) changedTopics.add('wm');
      if (prevValues.get('os:env') !== osState || prevValues.get('os:jobs') !== jobs) changedTopics.add(osTopic);
      if (prevValues.get('os/journals') !== journals) changedTopics.add('os/journals');
      if (activeInspect && prevValues.get('db') !== db) changedTopics.add('db');
      for (const topic of wantedTreeTopics) {
        if (prevValues.get(`tree:${topic}`) !== trees[topic]) changedTopics.add(topic);
      }
      for (const key of prevValues.keys()) {
        if (key.startsWith('tree:') && !wantedTreeTopics.has(key.slice(5))) changedTopics.add(key.slice(5));
      }

      const nextVfsKey = safeTopicKey(view, 'vfs');
      if (nextVfsKey !== prevVfsKey) changedTopics.add('vfs');
      if (activeNeedFileVersions && draftCache) {
        if (!prevNeedFileVersions || nextVfsKey === null || nextVfsKey !== prevVfsKey || !processReadsVal) {
          processReadsVal = await fileVersions(view, draftCache, session);
        }
      } else {
        processReadsVal = null;
      }

      prevValues = new Map(values);
      for (const topic of missingTopics) prevValues.set(`tree:${topic}`, trees[topic]);
      prevVfsKey = nextVfsKey;
      prevNeedFileVersions = activeNeedFileVersions;

      return {
        wm,
        trees,
        journals,
        processReads: processReadsVal,
        os: osState,
        jobs,
        dbRoot,
        vfsLastOpId: nextVfsKey,
        changedTopics,
      };
    },
  });

  return {
    reset() {
      reader.clear();
      prevValues.clear();
      prevVfsKey = null;
      processReadsVal = null;
      prevNeedFileVersions = false;
    },
    get stats() {
      return reader.stats;
    },
    async read(view, { inspect = false, needFileVersions = false } = {}) {
      activeInspect = Boolean(inspect);
      activeNeedFileVersions = Boolean(needFileVersions);
      // Views without a real stateRoot (synthetic mocks in unit tests) bypass root-level memoization.
      const normalized = typeof view?.stateRoot === 'string' && view.stateRoot
        ? view
        : {
            ...view,
            stateRoot: `ephemeral:${Math.random()}`,
            bindingsRoot: view?.bindingsRoot ?? '',
            authorityRoot: view?.authorityRoot ?? null,
            topics: view?.topics ?? [],
            topicLastOpId: typeof view?.topicLastOpId === 'function' ? t => view.topicLastOpId(t) : () => null,
            query: (t, i) => view.query(t, i),
            ...(typeof view?.queryMany === 'function' ? { queryMany: reqs => view.queryMany(reqs) } : {}),
          };
      return reader.derive(normalized);
    },
  };
}

/**
 * Reactive cache of `admission.state` populated by `refreshAccess` (on connect and
 * status updates). Eliminates serial `admission.state` Worker RPCs before every
 * terminal job, app, or notebook kernel launch.
 */
export function createAdmissionCache(session) {
  let current = null;
  let inflight = null;
  return {
    set(admission) {
      if (admission && typeof admission === 'object') current = admission;
    },
    get() {
      return current;
    },
    async ensure() {
      if (current) return current;
      if (!inflight) {
        inflight = Promise.resolve(session.extensions.call('admission.state', []))
          .then(res => {
            if (res && typeof res === 'object') current = res;
            return current;
          })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
    async guests() {
      return (await this.ensure())?.guests ?? null;
    },
  };
}

/** Find a clean, ready warm process template matching `topicPrefix` and optional `descriptorRef`. */
export function findWarmProcessTemplate(trees, topicPrefix, { descriptorRef = null, member = false, readyCheck = null } = {}) {
  if (!trees || typeof trees !== 'object' || !topicPrefix) return null;
  for (const [treeTopic, tree] of Object.entries(trees)) {
    if (!treeTopic.startsWith(topicPrefix)) continue;
    for (const proc of Object.values(tree ?? {})) {
      if (!proc || !proc.pid) continue;
      if (proc.status !== 'waiting' || (proc.waitReason !== 'stdin' && proc.waitReason !== 'input')) continue;
      if (proc.lastInput != null || proc.inbox?.length) continue;
      if (descriptorRef && proc.descriptorRef && proc.descriptorRef !== descriptorRef) continue;
      if (!member && proc.permissions?.fork !== 'anyone') continue;
      if (typeof readyCheck === 'function' && !readyCheck(proc)) continue;
      return { topic: treeTopic, pid: proc.pid };
    }
  }
  return null;
}

/** Locate a clean, warmed shared Python REPL template ready for O(1) CoW fork. */
export function findWarmPythonReplTemplate(snapshot, { member = false } = {}) {
  const pyJob = snapshot?.jobs?.find(j => j?.name === 'python3' || j?.name === 'python');
  const descriptorRef = typeof pyJob?.descriptor === 'string' ? pyJob.descriptor : null;
  return findWarmProcessTemplate(snapshot?.trees, 'proc-tree/tpl-python-repl-', {
    descriptorRef,
    member,
    readyCheck: proc => proc.pid?.startsWith('tpl-python-repl-') && typeof proc.stdout === 'string' && proc.stdout.endsWith('>>> '),
  });
}
