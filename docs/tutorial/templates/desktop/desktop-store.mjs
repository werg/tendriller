// Incremental, topic-scoped desktop snapshot reader & shared state caches.
//
// Each topic in a Chronolog readView is a pure deterministic function of its topic
// history (`topicLastOpId`) under the view's `bindingsRoot` and `authorityRoot`.
// Reusing unchanged topic slices turns a 20-RPC full-room snapshot on every keystroke
// or simulation tick into 1 targeted Worker query (or 0 when nothing relevant moved).
//
// `stepHistory` on live process lists is projected to lightweight metadata refs
// (`{ step, stepId, checkpointRoot, ramRoot, timeMs }`), avoiding structured-cloning
// up to 64 × 8 KiB historical `stdout` & `frame` blobs across `postMessage` on every
// tick. Full historical frames are hydrated lazily only when the user scrubs back.
import { fileVersions } from './startup.mjs';

const BACKGROUND_PROC_TOPIC_RE = /^proc-tree\/(?:tpl-python-kernel-|tpl-python-repl-|nb-)/u;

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
 * Create a stateful incremental desktop snapshot reader bound to a desktop session.
 * Unchanged topics are served directly from cache (0 Worker RPCs, 0 QuickJS calls).
 */
export function createDesktopSnapshotReader({ osTopic = 'os/desktop', draftCache = null, session = null } = {}) {
  let prevStateRoot = null;
  let prevInspect = false;
  let prevNeedFileVersions = false;
  let prevSnapshot = null;

  let wmKey = null;
  let wmVal = { windows: {}, list: [], apps: {} };
  let osKey = null;
  let osVal = null;
  let jobsVal = [];
  let journalsKey = null;
  let journalsVal = null;
  let dbKey = null;
  let dbRootVal = null;
  let vfsKey = null;
  let processReadsVal = null;
  const treeCache = new Map(); // topic -> { key, procs }

  return {
    reset() {
      prevStateRoot = null;
      prevSnapshot = null;
      wmKey = osKey = journalsKey = dbKey = vfsKey = null;
      treeCache.clear();
    },
    async read(view, { inspect = false, needFileVersions = false } = {}) {
      const stateRoot = typeof view?.stateRoot === 'string' && view.stateRoot ? view.stateRoot : null;
      if (stateRoot && prevSnapshot && stateRoot === prevStateRoot &&
          inspect === prevInspect && needFileVersions === prevNeedFileVersions) {
        return prevSnapshot;
      }

      const changedTopics = new Set();
      const nextWmKey = safeTopicKey(view, 'wm');
      const nextOsKey = safeTopicKey(view, osTopic);
      const nextJournalsKey = safeTopicKey(view, 'os/journals');
      const nextDbKey = inspect ? safeTopicKey(view, 'db') : null;
      const nextVfsKey = safeTopicKey(view, 'vfs');

      const wmNeed = !prevSnapshot || nextWmKey === null || nextWmKey !== wmKey;
      const osNeed = !prevSnapshot || nextOsKey === null || nextOsKey !== osKey;
      const journalsNeed = !prevSnapshot || nextJournalsKey === null || nextJournalsKey !== journalsKey;
      const dbNeed = inspect && (!prevSnapshot || !prevInspect || nextDbKey === null || nextDbKey !== dbKey);

      const [wmRaw, osState, jobsRaw, journals, db] = await Promise.all([
        wmNeed ? view.query('wm', { query: 'wm', arguments: {} }) : wmVal,
        osNeed ? view.query(osTopic, { query: 'environment' }) : osVal,
        osNeed ? view.query(osTopic, { query: 'jobs' }).catch(() => []) : jobsVal,
        journalsNeed ? view.query('os/journals', null) : journalsVal,
        inspect ? (dbNeed ? view.query('db', null).catch(() => null) : { dbRoot: dbRootVal }) : null,
      ]);

      if (wmNeed) {
        wmVal = wmRaw ?? { windows: {}, list: [], apps: {} };
        wmKey = nextWmKey;
        changedTopics.add('wm');
      }
      if (osNeed) {
        osVal = osState;
        jobsVal = Array.isArray(jobsRaw) ? jobsRaw : [];
        osKey = nextOsKey;
        changedTopics.add(osTopic);
      }
      if (journalsNeed) {
        journalsVal = journals;
        journalsKey = nextJournalsKey;
        changedTopics.add('os/journals');
      }
      if (!inspect) {
        dbRootVal = null;
        dbKey = null;
      } else if (dbNeed) {
        dbRootVal = db?.dbRoot ?? null;
        dbKey = nextDbKey;
        changedTopics.add('db');
      }

      const topics = new Set((wmVal.list ?? []).map(win => win.procTopic).filter(Boolean));
      for (const topic of view.topics ?? []) {
        if (BACKGROUND_PROC_TOPIC_RE.test(topic)) topics.add(topic);
      }
      for (const cachedTopic of treeCache.keys()) {
        if (!topics.has(cachedTopic)) {
          treeCache.delete(cachedTopic);
          changedTopics.add(cachedTopic);
        }
      }

      const trees = Object.create(null);
      const pendingTrees = [];
      for (const topic of topics) {
        const key = safeTopicKey(view, topic);
        const cached = treeCache.get(topic);
        if (cached && key !== null && key === cached.key) {
          trees[topic] = cached.procs;
        } else {
          pendingTrees.push(
            view.query(topic, { query: 'list', arguments: { history: 'refs' } }).then(res => {
              const procs = slimProcessTree(res?.procs ?? {});
              treeCache.set(topic, { key, procs });
              trees[topic] = procs;
              changedTopics.add(topic);
            }),
          );
        }
      }
      if (pendingTrees.length) await Promise.all(pendingTrees);

      if (nextVfsKey !== vfsKey) changedTopics.add('vfs');
      if (needFileVersions && draftCache) {
        if (!prevSnapshot || !prevNeedFileVersions || nextVfsKey === null || nextVfsKey !== vfsKey || !processReadsVal) {
          processReadsVal = await fileVersions(view, draftCache, session);
        }
      } else {
        processReadsVal = null;
      }
      vfsKey = nextVfsKey;

      const snapshot = {
        wm: wmVal,
        trees,
        journals: journalsVal,
        processReads: processReadsVal,
        os: osVal,
        jobs: jobsVal,
        dbRoot: dbRootVal,
        vfsLastOpId: nextVfsKey,
        changedTopics,
      };
      prevStateRoot = stateRoot;
      prevInspect = inspect;
      prevNeedFileVersions = needFileVersions;
      prevSnapshot = snapshot;
      return snapshot;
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

/** Locate a clean, warmed shared Python REPL template ready for O(1) CoW fork. */
export function findWarmPythonReplTemplate(snapshot, { member = false } = {}) {
  const pyJob = snapshot?.jobs?.find(j => j?.name === 'python3' || j?.name === 'python');
  const expectedDesc = typeof pyJob?.descriptor === 'string' ? pyJob.descriptor : null;
  for (const [treeTopic, tree] of Object.entries(snapshot?.trees ?? {})) {
    if (!treeTopic.startsWith('proc-tree/tpl-python-repl-')) continue;
    for (const proc of Object.values(tree ?? {})) {
      if (!proc || !proc.pid?.startsWith('tpl-python-repl-')) continue;
      if (proc.status !== 'waiting' || proc.waitReason !== 'stdin') continue;
      if (proc.lastInput != null || proc.inbox?.length) continue;
      if (expectedDesc && proc.descriptorRef && proc.descriptorRef !== expectedDesc) continue;
      if (typeof proc.stdout !== 'string' || !proc.stdout.endsWith('>>> ')) continue;
      if (!member && proc.permissions?.fork !== 'anyone') continue;
      return { topic: treeTopic, pid: proc.pid };
    }
  }
  return null;
}
