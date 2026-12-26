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
import { fileVersions } from './startup.mjs';

export { slimProcessRecord, slimProcessTree, slimStepHistory, stepHasContent };

/**
 * A shared window as the `wm` topic keeps it (domain.mjs). `isLocal` marks one only this device
 * holds (private-windows.mjs); `seats`, `sim`, `pkg` and `points` belong to app windows.
 * @typedef {object} DesktopWindow
 * @property {string} id
 * @property {string} kind 'terminal', 'tui', 'canvas', 'gui', 'view', 'procs', …
 * @property {string} [title]
 * @property {string} [banner] the first line a private terminal shows
 * @property {string | null} [appName]
 * @property {string} [build]
 * @property {string | null} [path]
 * @property {string} [pid]
 * @property {string} [procTopic]
 * @property {string} [owner] the opener's account, or its key without one
 * @property {string} [openedBy] the key of the device that opened a simulation window
 * @property {boolean} [pinned]
 * @property {'read' | 'write'} [guests] 'read': watch-only for guests
 * @property {number} [order]
 * @property {number} [epoch]
 * @property {number} [updatedAtMs]
 * @property {boolean} [isLocal]
 * @property {(import('./turn-seats.mjs').Seat | null)[]} [seats]
 * @property {{ start: number, sealed: number, open?: unknown[] } | null} [sim] a simulation window's input log
 * @property {unknown} [pkg]
 * @property {import('./shared-points.mjs').SharedPoint[]} [points]
 */
/**
 * The answer to the `wm` topic's `{ query: 'wm' }`; empty of all but these three before the first write.
 * @typedef {object} WmState
 * @property {Record<string, DesktopWindow>} windows
 * @property {DesktopWindow[]} list in window order
 * @property {Record<string, unknown>} apps
 * @property {number} [format]
 * @property {boolean} [demoMode]
 * @property {unknown} [desktopMeta]
 * @property {unknown} [privateMeta]
 * @property {unknown} [previewStatus]
 * @property {Record<string, unknown>} [packages]
 * @property {Record<string, unknown>} [builds]
 * @property {unknown[]} [buildList]
 * @property {Record<string, unknown>} [forks]
 * @property {unknown[]} [forkList]
 * @property {unknown[]} [running]
 * @property {number} [unlisted]
 */

/** @typedef {import('@chronolog/peer-session/browser').TopicReaderView} DesktopView */
/** @typedef {import('./startup.mjs').FileVersionCache} FileVersionCache */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcMap} ProcMap */
/** @typedef {{ names: string[], descriptors: Record<string, string> }} JobNames */
/** One command's result as the OS topic journals it. @typedef {{ operationId: string, opId?: string | null, factId?: unknown, command: { cmd?: string, cwd: string }, user: string, by?: string | null, at?: number | null, result: { cwd: string, stdout?: string, stderr?: string, exitCode?: number | null } }} JournalRow */
/** @typedef {{ id: string, rows?: JournalRow[] }} Journal */
/**
 * What the desktop renders from: one coherent read of the topics it shows.
 * @typedef {object} DesktopSnapshot
 * @property {string | null} authorityRoot
 * @property {WmState} wm
 * @property {Record<string, ProcMap>} trees by proc-tree topic
 * @property {Journal[] | null} journals shared terminals' results
 * @property {import('./startup.mjs').FileVersions | null} processReads
 * @property {{ packages?: Record<string, { ref?: string, job?: unknown } | undefined> } | null} os the OS topic's `environment` answer
 * @property {import('./root-runs.mjs').RootRequest[]} sudo the newest root requests, when asked for (`needVotes`)
 * @property {string[]} jobs
 * @property {Record<string, string>} jobDescriptors
 * @property {string | null} dbRoot
 * @property {string | null} vfsLastOpId
 * @property {Set<string>} changedTopics
 */

const NOTEBOOK_KERNEL_TOPIC_RE = /^proc-tree\/(?:nb-|tpl-python-kernel-)/u;
const PROC_TOPIC_RE = /^proc-tree\//u;
const TREE_QUERY = { query: 'list', arguments: { history: 'refs' } };

/**
 * Decide whether an already-mounted window's controller needs `update(win, ...)` for a snapshot
 * tick whose changed topics are `changedTopics`.
 *
 * Returns `true` whenever `changedTopics` is null, undefined, or empty (full refresh or local UI
 * sync), or whenever any topic relevant to `win` appears in `changedTopics`.
 *
 * @param {Pick<DesktopWindow, 'kind' | 'procTopic' | 'appName' | 'isLocal'>} win
 * @param {ReadonlySet<string> | readonly string[] | null | undefined} changedTopics
 * @param {{ osTopic?: string }} [options]
 * @returns {boolean}
 */
export function shouldUpdateMountedWindow(win, changedTopics, { osTopic = 'os/desktop' } = {}) {
  if (!changedTopics) return true;
  const isSet = changedTopics instanceof Set;
  if (!isSet && !Array.isArray(changedTopics)) return true;
  const size = isSet ? changedTopics.size : changedTopics.length;
  if (size === 0) return true;
  const has = isSet
    ? (/** @type {string} */ topic) => changedTopics.has(topic)
    : (/** @type {string} */ topic) => changedTopics.includes(topic);

  // Window manager state can update any mounted window (title, seats, attached pid/procTopic, apps).
  if (has('wm')) return true;

  // Any window attached to a specific process tree updates when that tree changes.
  if (win.procTopic && has(win.procTopic)) return true;

  switch (win.kind) {
    case 'terminal':
      return has('os/journals') || has(osTopic) || has('vfs');
    case 'tui':
    case 'canvas':
    case 'view':
    case 'notebook':
      if (!win.procTopic) {
        for (const topic of changedTopics) {
          if (PROC_TOPIC_RE.test(topic)) return true;
        }
      }
      return false;
    case 'procs':
      if (has(osTopic) || has('sudo')) return true;
      for (const topic of changedTopics) {
        if (PROC_TOPIC_RE.test(topic)) return true;
      }
      return false;
    case 'file-explorer':
      return has('vfs') || has('source') || has('source/desktop') || has('$publications');
    case 'live-preview':
      return has('vfs') || has('source') || has('source/desktop');
    case 'shared-browser':
      return has('browser');
    case 'gui':
      if (win.appName === 'notebook') {
        for (const topic of changedTopics) {
          if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic)) return true;
        }
      }
      return false;
    case 'local-app':
    case 'forks-gallery':
    case 'connect-agent':
    case 'puzzles':
      return false;
    default:
      return true;
  }
}

function safeTopicKey(/** @type {DesktopView} */ view, /** @type {string} */ topic) {
  if (typeof view?.topicSource !== 'function') return null;
  try {
    const source = view.topicSource(topic);
    const lastOp = source?.lastOpId ?? null;
    const stateRoot = source?.stateRoot ?? view.stateRoot;
    return `${view.bindingsRoot ?? ''}|${view.authorityRoot ?? ''}|${lastOp ?? 'null'}|${stateRoot ?? 'null'}`;
  } catch (error) {
    if (/** @type {Error | undefined} */ (error)?.message !== 'UNKNOWN_TOPIC:' + topic) throw error;
    return null;
  }
}

// Older images return only names. Keep that public shape for command completion.
/** @returns {JobNames} */
function projectJobs(/** @type {unknown} */ raw) {
  /** @type {string[]} */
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

function treeSpec(/** @type {string} */ topic) {
  return {
    topic,
    key: `tree:${topic}`,
    input: TREE_QUERY,
    project: (/** @type {unknown} */ res) => slimProcessTree(/** @type {{ procs?: ProcMap } | null | undefined} */ (res)?.procs ?? {}),
  };
}

// Show all (Process Manager, at the person's request): every process tree but warm templates and
// notebook kernels, which are machinery, never people's programs
const SHOW_ALL_TOPIC_RE = /^proc-tree\/(?!tpl-|nb-)/u;

function wantedTreesFor(/** @type {DesktopView} */ view, /** @type {WmState} */ wm, allTrees = false) {
  const wanted = new Set(/** @type {string[]} */ ((wm?.list ?? []).map(win => win.procTopic).filter(Boolean)));
  if (allTrees) {
    for (const topic of view.topics ?? []) {
      if (SHOW_ALL_TOPIC_RE.test(topic)) wanted.add(topic);
    }
  }
  if ((wm?.list ?? []).some(win => win.appName === 'notebook')) {
    for (const topic of view.topics ?? []) {
      if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic)) wanted.add(topic);
    }
  }
  return wanted;
}

/** @typedef {{ osTopic?: string, draftCache?: FileVersionCache | null, session?: import('@chronolog/wasm-os/shapes').TopicReader | null, onError?: (error: unknown, label: string) => unknown }} ReaderOptions */
/** @typedef {{ inspect?: boolean, needFileVersions?: boolean, needVotes?: boolean, allTrees?: boolean }} ReadOptions */

/**
 * Create a stateful incremental desktop snapshot reader backed by upstream `createTopicReader`.
 * Unchanged topics are served directly from cache (0 Worker RPCs, 0 QuickJS calls); changed
 * topics share a single Worker RPC up to the per-request query limit.
 * @param {ReaderOptions} [options]
 */
export function createDesktopSnapshotReader({ osTopic = 'os/desktop', draftCache = null, session = null, onError = (error, label) => console.warn(label, error) } = {}) {
  let state = snapshotState(osTopic, draftCache, session, onError);
  /** @type {Promise<DesktopSnapshot> | null} */
  let pending = null;
  return {
    reset() {
      // Old reads can finish for their callers without repopulating the new cache.
      state = snapshotState(osTopic, draftCache, session, onError);
      pending = null;
    },
    get stats() { return state.stats; },
    read(/** @type {DesktopView} */ view, /** @type {ReadOptions | undefined} */ options = undefined) {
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

/**
 * @param {string} osTopic
 * @param {FileVersionCache | null} draftCache
 * @param {import('@chronolog/wasm-os/shapes').TopicReader | null} session
 * @param {(error: unknown, label: string) => unknown} onError
 */
function snapshotState(osTopic, draftCache, session, onError) {
  let ephemeral = 0;
  let activeInspect = false;
  let activeNeedFileVersions = false;
  let activeAllTrees = false;
  let activeNeedVotes = false;
  /** @type {Set<string>} */
  let activeTreeTopics = new Set();
  /** @type {string | null} */
  let prevVfsKey = null;
  /** @type {import('./startup.mjs').FileVersions | null} */
  let processReadsVal = null;
  let prevNeedFileVersions = false;

  /** @type {import('@chronolog/peer-session/browser').TopicQuerySpec[]} */
  const baseSpecs = [
    { topic: 'wm', key: 'wm', input: { query: 'wm', arguments: {} }, project: (/** @type {unknown} */ raw) => raw ?? { windows: {}, list: [], apps: {} } },
    { topic: osTopic, key: 'os:env', input: { query: 'environment' } },
    { topic: osTopic, key: 'os:jobs', input: { query: 'jobs', includeDescriptors: true }, project: projectJobs, cacheFallback: false, fallback: (/** @type {unknown} */ error) => { onError(error, 'Reading available jobs'); return projectJobs(null); } },
    { topic: 'os/journals', key: 'os/journals', input: null },
  ];

  const reader = /** @type {typeof createTopicReader<DesktopSnapshot>} */ (createTopicReader)({
    localKey: () => `${activeInspect ? 1 : 0}:${activeNeedFileVersions ? 1 : 0}:${activeAllTrees ? 1 : 0}:${activeNeedVotes ? 1 : 0}`,
    queries: view => {
      const specs = baseSpecs.slice();
      if (activeInspect) {
        specs.push({ topic: 'db', key: 'db', input: null, optional: true, cacheFallback: false, fallback: (/** @type {unknown} */ error) => {
          if (/** @type {Error | undefined} */ (error)?.message !== 'UNKNOWN_TOPIC:db') onError(error, 'Reading database status');
          return null;
        } });
      }
      if (activeNeedVotes) specs.push({ topic: 'sudo', key: 'sudo', input: { query: 'recent', arguments: {} }, optional: true, cacheFallback: false, fallback: (/** @type {unknown} */ error) => {
        if (/** @type {Error | undefined} */ (error)?.message !== 'UNKNOWN_TOPIC:sudo') onError(error, 'Reading root requests');
        return [];
      } });
      // Query only currently active windows' proc-tree topics in the first pass. On cold boot
      // or when `wm` changes, `followUp` queries the exact `wantedTreesFor(view, wm)` open
      // windows — never hydrating closed historical `proc-tree/*` topics or dormant templates!
      // A running process no window shows comes from the `wm` query's running index instead; only
      // Show all (`allTrees`, the person's request) reads every tree.
      const viewTopics = new Set(view.topics ?? []);
      for (const topic of activeTreeTopics) {
        if (viewTopics.has(topic)) specs.push(treeSpec(topic));
      }
      return specs;
    },
    followUp: (view, values) => {
      const wm = /** @type {WmState} */ (values.get('wm') ?? { windows: {}, list: [], apps: {} });
      const wanted = wantedTreesFor(view, wm, activeAllTrees);
      const extra = [];
      for (const topic of wanted) {
        if (!values.has(`tree:${topic}`)) extra.push(treeSpec(topic));
      }
      return extra;
    },
    assemble: async (view, values, info) => {
      const wm = /** @type {WmState} */ (values.get('wm') ?? { windows: {}, list: [], apps: {} });
      const osState = /** @type {DesktopSnapshot['os']} */ (values.get('os:env') ?? null);
      const jobs = /** @type {JobNames} */ (values.get('os:jobs'));
      const journals = /** @type {DesktopSnapshot['journals']} */ (values.get('os/journals') ?? null);
      const db = /** @type {{ dbRoot?: string } | null} */ (activeInspect ? (values.get('db') ?? null) : null);
      const dbRoot = activeInspect ? (db?.dbRoot ?? null) : null;

      const wantedTreeTopics = wantedTreesFor(view, wm, activeAllTrees);
      /** @type {Record<string, ProcMap>} */
      const trees = Object.create(null);
      for (const topic of wantedTreeTopics) {
        if (values.has(`tree:${topic}`)) trees[topic] = /** @type {ProcMap} */ (values.get(`tree:${topic}`));
      }

      /** @type {Set<string>} */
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
          processReadsVal = await fileVersions(view, draftCache, /** @type {import('@chronolog/wasm-os/shapes').TopicReader} a draft cache comes with its session */ (session));
        }
      } else {
        processReadsVal = null;
      }

      activeTreeTopics = wantedTreeTopics;
      prevVfsKey = nextVfsKey;
      prevNeedFileVersions = activeNeedFileVersions;

      return {
        authorityRoot: view.authorityRoot ?? null,
        wm,
        trees,
        journals,
        processReads: processReadsVal,
        os: osState,
        sudo: /** @type {DesktopSnapshot['sudo']} */ (values.get('sudo') ?? []),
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
    async read(/** @type {DesktopView} */ view, /** @type {ReadOptions} */ { inspect = false, needFileVersions = false, needVotes = false, allTrees = false } = {}) {
      activeInspect = Boolean(inspect);
      activeNeedFileVersions = Boolean(needFileVersions);
      activeAllTrees = Boolean(allTrees);
      activeNeedVotes = Boolean(needVotes);
      // Views without a real stateRoot (synthetic mocks in unit tests) bypass root-level memoization.
      const hasRoot = typeof view?.stateRoot === 'string' && view.stateRoot;
      const normalized = hasRoot
        ? view
        : {
            stateRoot: `ephemeral:${++ephemeral}`,
            bindingsRoot: view?.bindingsRoot ?? '',
            authorityRoot: view?.authorityRoot ?? null,
            topics: view?.topics ?? [],
            topicSource: typeof view?.topicSource === 'function' ? (/** @type {string} */ t) => view.topicSource(t) : () => null,
            query: (/** @type {string} */ t, /** @type {unknown} */ i) => view.query(t, i),
            ...(typeof view?.queryMany === 'function' ? { queryMany: (/** @type {readonly import('@chronolog/peer-session').LogReadViewQuery[]} */ reqs) => /** @type {NonNullable<DesktopView['queryMany']>} */ (view.queryMany)(reqs) } : {}),
          };
      return reader.derive(/** @type {DesktopView} a stand-in without revisions; derive reads only what is given here */ (normalized));
    },
  };
}

/** @typedef {import('@tendriller/core/log-admission').AdmissionState} AdmissionState */

/**
 * Reactive cache of `admission.state` populated by `refreshAccess` (on connect and
 * status updates). Eliminates serial `admission.state` Worker RPCs before every
 * terminal job, app, or notebook kernel launch.
 */
/**
 * @param {{ extensions: { call(name: string, args: unknown[]): unknown } }} session
 */
export function createAdmissionCache(session) {
  /** @type {AdmissionState | null} */
  let current = null;
  /** @type {Promise<AdmissionState | null> | null} */
  let inflight = null;
  return {
    set(/** @type {AdmissionState | null | undefined} */ admission) {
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
            if (inflight === request && res && typeof res === 'object') current = /** @type {AdmissionState} */ (res);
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
