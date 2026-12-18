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

const WARM_TEMPLATE_TOPIC_RE = /^proc-tree\/tpl-/u;
const NOTEBOOK_KERNEL_TOPIC_RE = /^proc-tree\/nb-/u;
const PROC_TOPIC_RE = /^proc-tree\//u;
const TREE_QUERY = { query: 'list', arguments: { history: 'refs' } };
const MAX_BATCH = 128;

// The packaged reader predates automatic chunking. Keep every request on
// the same pinned view, including on clients running that version.
async function queryBatches(view, requests) {
  if (requests.length <= MAX_BATCH) return view.queryMany(requests);
  const results = [];
  for (let i = 0; i < requests.length; i += MAX_BATCH) {
    results.push(...await view.queryMany(requests.slice(i, i + MAX_BATCH)));
  }
  return results;
}

/** True when a `stepHistory` entry already carries renderable historical output. */
export function stepHasContent(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return Object.hasOwn(entry, 'stdout') || Object.hasOwn(entry, 'frame');
}

/** Strip bulky historical `stdout`/`frame` payloads from `stepHistory` while keeping all rebase/timeline/scrubber refs. */
export function slimStepHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return history;
  let out = null;
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (Object.hasOwn(item, 'stdout') || Object.hasOwn(item, 'frame')) {
      out ??= history.slice();
      out[i] = {
        step: item.step,
        ...(item.stepId !== undefined ? { stepId: item.stepId } : {}),
        ...(item.checkpointRoot !== undefined ? { checkpointRoot: item.checkpointRoot } : {}),
        ...(item.ramRoot !== undefined ? { ramRoot: item.ramRoot } : {}),
        ...(item.timeMs !== undefined ? { timeMs: item.timeMs } : {}),
      };
    }
  }
  return out ?? history;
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
  } catch (error) {
    if (error?.message !== 'UNKNOWN_TOPIC:' + topic) throw error;
    return null;
  }
}

// Older images return only names. Keep that public shape for command completion.
function projectJobs(raw) {
  const names = [];
  const descriptors = Object.create(null);
  for (const job of Array.isArray(raw) ? raw : []) {
    if (typeof job === 'string') names.push(job);
    else if (typeof job?.name === 'string') {
      names.push(job.name);
      if (typeof job.descriptor === 'string') descriptors[job.name] = job.descriptor;
    }
  }
  return { names, descriptors };
}

/**
 * Create a stateful incremental desktop snapshot reader backed by upstream `createTopicReader`.
 * Unchanged topics are served directly from cache (0 Worker RPCs, 0 QuickJS calls); changed
 * topics share a single Worker RPC up to the per-request query limit.
 */
export function createDesktopSnapshotReader({ osTopic = 'os/desktop', draftCache = null, session = null, onError = (error, label) => console.warn(label, error) } = {}) {
  let state = snapshotState(osTopic, draftCache, session, onError);
  let pending = null;
  return {
    reset() {
      // Old reads can finish for their callers without repopulating the new cache.
      state = snapshotState(osTopic, draftCache, session, onError);
      pending = null;
    },
    get stats() { return state.stats; },
    read(view, options) {
      // Assemble in request order. The common uncontended read starts immediately.
      const current = state;
      const run = () => current.read(view, options);
      const result = pending ? pending.then(run, run) : run();
      pending = result;
      const release = () => { if (pending === result) pending = null; };
      result.then(release, release);
      return result;
    },
  };
}

function snapshotState(osTopic, draftCache, session, onError) {
  let ephemeral = 0;
  let activeInspect = false;
  let activeNeedFileVersions = false;
  let prevValues = new Map();
  let prevWmKey = null;
  let prevVfsKey = null;
  let processReadsVal = null;
  let prevNeedFileVersions = false;

  const baseSpecs = [
    { topic: 'wm', key: 'wm', input: { query: 'wm', arguments: {} }, project: raw => raw ?? { windows: {}, list: [], apps: {} } },
    { topic: osTopic, key: 'os:env', input: { query: 'environment' } },
    { topic: osTopic, key: 'os:jobs', input: { query: 'jobs', includeDescriptors: true }, project: projectJobs, cacheFallback: false, fallback: error => { onError(error, 'Reading available jobs'); return projectJobs(null); } },
    { topic: 'os/journals', key: 'os/journals', input: null },
  ];

  const reader = createTopicReader({
    localKey: () => `${activeInspect ? 1 : 0}:${activeNeedFileVersions ? 1 : 0}`,
    queries: view => {
      const specs = baseSpecs.slice();
      if (activeInspect) {
        specs.push({ topic: 'db', key: 'db', input: null, optional: true, cacheFallback: false, fallback: error => {
          if (error?.message !== 'UNKNOWN_TOPIC:db') onError(error, 'Reading database status');
          return null;
        } });
      }
      // When the window list can change, batch non-template proc-tree candidates with wm so
      // open windows stay 1-RPC batched and cached by createTopicReader. Dormant warm templates
      // (`proc-tree/tpl-*`) are never materialized on cold boot — they are queried on demand
      // when launching Python or Notebook.
      const stableWindows = prevWmKey !== null && safeTopicKey(view, 'wm') === prevWmKey;
      const hasOpenNotebook = (prevValues.get('wm')?.list ?? []).some(win => win.appName === 'notebook');
      for (const topic of view.topics ?? []) {
        if (!PROC_TOPIC_RE.test(topic) || WARM_TEMPLATE_TOPIC_RE.test(topic)) continue;
        if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic) && !hasOpenNotebook && !prevValues.has(`tree:${topic}`)) continue;
        if (stableWindows && !prevValues.has(`tree:${topic}`) && !NOTEBOOK_KERNEL_TOPIC_RE.test(topic)) continue;
        specs.push({
          topic,
          key: `tree:${topic}`,
          input: TREE_QUERY,
          project: res => slimProcessTree(res?.procs ?? {}),
        });
      }
      return specs;
    },
    assemble: async (view, values) => {
      const wm = values.get('wm') ?? { windows: {}, list: [], apps: {} };
      const osState = values.get('os:env') ?? null;
      const jobs = values.get('os:jobs');
      const journals = values.get('os/journals') ?? null;
      const db = activeInspect ? (values.get('db') ?? null) : null;
      const dbRoot = activeInspect ? (db?.dbRoot ?? null) : null;

      const wantedTreeTopics = new Set((wm.list ?? []).map(win => win.procTopic).filter(Boolean));
      const hasNotebookWindow = (wm.list ?? []).some(win => win.appName === 'notebook');
      if (hasNotebookWindow) {
        for (const topic of view.topics ?? []) {
          if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic)) wantedTreeTopics.add(topic);
        }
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
            view.query(topic, TREE_QUERY)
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

      prevValues = new Map([['wm', wm], ['os:env', osState], ['os:jobs', jobs], ['os/journals', journals]]);
      if (activeInspect) prevValues.set('db', db);
      for (const topic of wantedTreeTopics) prevValues.set(`tree:${topic}`, trees[topic]);
      prevWmKey = safeTopicKey(view, 'wm');
      prevVfsKey = nextVfsKey;
      prevNeedFileVersions = activeNeedFileVersions;

      return {
        authorityRoot: view.authorityRoot ?? null,
        wm,
        trees,
        journals,
        processReads: processReadsVal,
        os: osState,
        jobs: jobs.names,
        jobDescriptors: jobs.descriptors,
        dbRoot,
        vfsLastOpId: nextVfsKey,
        changedTopics,
      };
    },
  });

  return {
    get stats() {
      return reader.stats;
    },
    async read(view, { inspect = false, needFileVersions = false } = {}) {
      activeInspect = Boolean(inspect);
      activeNeedFileVersions = Boolean(needFileVersions);
      // Views without a real stateRoot (synthetic mocks in unit tests) bypass root-level memoization.
      const hasRoot = typeof view?.stateRoot === 'string' && view.stateRoot;
      const large = typeof view?.queryMany === 'function' && view.topics?.length > MAX_BATCH - 5;
      const normalized = hasRoot && !large
        ? view
        : {
            stateRoot: hasRoot ? view.stateRoot : `ephemeral:${++ephemeral}`,
            bindingsRoot: view?.bindingsRoot ?? '',
            authorityRoot: view?.authorityRoot ?? null,
            topics: view?.topics ?? [],
            topicLastOpId: typeof view?.topicLastOpId === 'function' ? t => view.topicLastOpId(t) : () => null,
            query: (t, i) => view.query(t, i),
            ...(typeof view?.queryMany === 'function' ? { queryMany: reqs => queryBatches(view, reqs) } : {}),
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
      inflight = null;
      current = admission && typeof admission === 'object' ? admission : null;
    },
    get() {
      return current;
    },
    async ensure() {
      if (current) return current;
      if (!inflight) {
        const request = Promise.resolve(session.extensions.call('admission.state', []))
          .then(res => {
            if (inflight === request && res && typeof res === 'object') current = res;
            return current;
          })
          .finally(() => { if (inflight === request) inflight = null; });
        inflight = request;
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
      if (descriptorRef && proc.descriptorRef !== descriptorRef) continue;
      if (!member && proc.permissions?.fork !== 'anyone') continue;
      if (typeof readyCheck === 'function' && !readyCheck(proc, treeTopic)) continue;
      return { topic: treeTopic, pid: proc.pid };
    }
  }
  return null;
}

/** Locate a clean, warmed shared Python REPL template ready for O(1) CoW fork. */
export function findWarmPythonReplTemplate(snapshot, { member = false, program = 'python3' } = {}) {
  const pyJob = snapshot?.jobs?.find(j => j?.name === program || j === program);
  if (!pyJob) return null;
  const descriptorRef = snapshot?.jobDescriptors?.[program] ?? pyJob.descriptor ?? snapshot?.os?.packages?.[program]?.job ?? null;
  // A legacy name-only image cannot disambiguate templates left by an upgrade.
  if (!descriptorRef && Object.keys(snapshot.trees ?? {}).filter(t => t.startsWith('proc-tree/tpl-python-repl-')).length > 1) return null;
  return findWarmProcessTemplate(snapshot?.trees, 'proc-tree/tpl-python-repl-', {
    descriptorRef,
    member,
    readyCheck: (proc, topic) => topic === 'proc-tree/' + proc.pid && proc.tty?.raw !== true &&
      (proc.cwd == null || proc.cwd === '/mnt/shared') && typeof proc.stdout === 'string' && proc.stdout.endsWith('>>> '),
  });
}
