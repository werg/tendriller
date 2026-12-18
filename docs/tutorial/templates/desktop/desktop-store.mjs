// Incremental, topic-scoped desktop snapshot reader & shared state caches.
//
// Delegates topic-revision caching, staged `followUp` batching, `changedTopics` tracking,
// and bounded `view.queryMany(...)` RPCs to upstream `createTopicReader` from
// `@chronolog/peer-session/browser`, and delegates `stepHistory` slimming + warm template
// validation to upstream `@chronolog/wasm-os`.
import { createTopicReader } from '@chronolog/peer-session/browser';
import {
  slimProcessRecord,
  slimProcessTree,
  slimStepHistory,
  stepHasContent,
} from '@chronolog/wasm-os/proc-interactions';
import { isCleanTemplateProcess } from '@chronolog/wasm-os/proc-templates';
import { fileVersions } from './startup.mjs';

export { slimProcessRecord, slimProcessTree, slimStepHistory, stepHasContent };

const WARM_TEMPLATE_TOPIC_RE = /^proc-tree\/tpl-/u;
const NOTEBOOK_KERNEL_TOPIC_RE = /^proc-tree\/nb-/u;
const PROC_TOPIC_RE = /^proc-tree\//u;
const TREE_QUERY = { query: 'list', arguments: { history: 'refs' } };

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

function treeSpec(topic) {
  return {
    topic,
    key: `tree:${topic}`,
    input: TREE_QUERY,
    project: res => slimProcessTree(res?.procs ?? {}),
  };
}

function wantedTreesFor(view, wm) {
  const wanted = new Set((wm?.list ?? []).map(win => win.procTopic).filter(Boolean));
  if ((wm?.list ?? []).some(win => win.appName === 'notebook')) {
    for (const topic of view.topics ?? []) {
      if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic)) wanted.add(topic);
    }
  }
  return wanted;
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
  let activeTreeTopics = new Set();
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
      // On initial read or when `wm` moved, batch non-template proc-tree candidates with `wm` in
      // 1 RPC; when `wm` is stable, query only currently open windows' proc-tree topics. Dormant
      // `proc-tree/tpl-*` warm templates are never materialized on cold boot.
      const stableWindows = prevWmKey !== null && safeTopicKey(view, 'wm') === prevWmKey;
      for (const topic of view.topics ?? []) {
        if (!PROC_TOPIC_RE.test(topic) || WARM_TEMPLATE_TOPIC_RE.test(topic)) continue;
        if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic) && !activeTreeTopics.has(topic)) continue;
        if (stableWindows && !activeTreeTopics.has(topic)) continue;
        specs.push(treeSpec(topic));
      }
      return specs;
    },
    followUp: (view, values) => {
      const wm = values.get('wm') ?? { windows: {}, list: [], apps: {} };
      const wanted = wantedTreesFor(view, wm);
      const extra = [];
      for (const topic of wanted) {
        if (!values.has(`tree:${topic}`)) extra.push(treeSpec(topic));
      }
      return extra;
    },
    assemble: async (view, values, info) => {
      const wm = values.get('wm') ?? { windows: {}, list: [], apps: {} };
      const osState = values.get('os:env') ?? null;
      const jobs = values.get('os:jobs');
      const journals = values.get('os/journals') ?? null;
      const db = activeInspect ? (values.get('db') ?? null) : null;
      const dbRoot = activeInspect ? (db?.dbRoot ?? null) : null;

      const wantedTreeTopics = wantedTreesFor(view, wm);
      const trees = Object.create(null);
      for (const topic of wantedTreeTopics) {
        if (values.has(`tree:${topic}`)) trees[topic] = values.get(`tree:${topic}`);
      }

      const changedTopics = new Set();
      for (const topic of info?.changedTopics ?? []) {
        if (!PROC_TOPIC_RE.test(topic) || wantedTreeTopics.has(topic) || activeTreeTopics.has(topic)) {
          changedTopics.add(topic);
        }
      }
      for (const topic of activeTreeTopics) {
        if (!wantedTreeTopics.has(topic)) changedTopics.add(topic);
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

      activeTreeTopics = wantedTreeTopics;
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
      const normalized = hasRoot
        ? view
        : {
            stateRoot: `ephemeral:${++ephemeral}`,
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
      if (!isCleanTemplateProcess(proc, { descriptorRef })) continue;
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
