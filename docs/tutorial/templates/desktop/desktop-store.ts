// Incremental, topic-scoped desktop snapshot reader & shared state caches.
//
// Delegates topic-revision caching, staged `followUp` batching, `changedTopics` tracking,
// and bounded `view.queryMany(...)` RPCs to upstream `createTopicReader` from
// `@chronolog/peer-session/browser`, and delegates `stepHistory` slimming + warm template
// validation to upstream `@chronolog/wasm-os`.
import { createTopicReader } from '@chronolog/peer-session/browser';
import type { TopicQuerySpec, TopicReaderView } from '@chronolog/peer-session/browser';
import type { LogReadViewQuery } from '@chronolog/peer-session';
import {
  slimProcessRecord,
  slimProcessTree,
  slimStepHistory,
  stepHasContent,
} from '@chronolog/wasm-os/proc-interactions';
import type { ProcMap, TopicReader } from '@chronolog/wasm-os/shapes';
import type { AdmissionState } from '@tendriller/core/log-admission';
import { fileVersions } from './startup.ts';
import type { FileVersionCache, FileVersions } from './startup.ts';
import type { Seat } from './turn-seats.ts';
import type { SharedPoint } from './shared-points.ts';
import type { RootRequest } from './root-runs.ts';

export { slimProcessRecord, slimProcessTree, slimStepHistory, stepHasContent };
export type { AdmissionState };

/**
 * A shared window as the `wm` topic keeps it (domain.mjs). `isLocal` marks one only this device
 * holds (private-windows.mjs); `seats`, `sim`, `pkg` and `points` belong to app windows.
 */
export interface DesktopWindow {
  id: string;
  /** 'terminal', 'tui', 'canvas', 'gui', 'view', 'procs', … */
  kind: string;
  title?: string;
  /** the first line a private terminal shows */
  banner?: string;
  appName?: string | null;
  build?: string;
  path?: string | null;
  url?: string | null;
  initialUrl?: string | null;
  pid?: string;
  procTopic?: string;
  /** the opener's account, or its key without one */
  owner?: string;
  /** the key of the device that opened a simulation window */
  openedBy?: string;
  pinned?: boolean;
  /** 'read': watch-only for guests */
  guests?: 'read' | 'write';
  order?: number;
  epoch?: number;
  updatedAtMs?: number;
  isLocal?: boolean;
  seats?: (Seat | null)[];
  /** a simulation window's input log */
  sim?: { start: number; sealed: number; open?: unknown[] } | null;
  pkg?: unknown;
  points?: SharedPoint[];
}

/** The answer to the `wm` topic's `{ query: 'wm' }`; empty of all but these three before the first write. */
export interface WmState {
  windows: Record<string, DesktopWindow>;
  /** in window order */
  list: DesktopWindow[];
  apps: Record<string, unknown>;
  format?: number;
  demoMode?: boolean;
  desktopMeta?: unknown;
  privateMeta?: unknown;
  previewStatus?: unknown;
  packages?: Record<string, unknown>;
  builds?: Record<string, unknown>;
  buildList?: unknown[];
  forks?: Record<string, unknown>;
  forkList?: unknown[];
  running?: unknown[];
  unlisted?: number;
}

export type DesktopView = TopicReaderView;

export interface JobNames {
  names: string[];
  descriptors: Record<string, string>;
}

/** One command's result as the OS topic journals it. */
export interface JournalRow {
  operationId: string;
  opId?: string | null;
  factId?: unknown;
  command: { cmd?: string; cwd: string };
  user: string;
  by?: string | null;
  at?: number | null;
  result: { cwd: string; stdout?: string; stderr?: string; exitCode?: number | null };
}

export interface Journal {
  id: string;
  rows?: JournalRow[];
}

/** What the desktop renders from: one coherent read of the topics it shows. */
export interface DesktopSnapshot {
  authorityRoot: string | null;
  wm: WmState;
  /** by proc-tree topic */
  trees: Record<string, ProcMap>;
  /** shared terminals' results */
  journals: Journal[] | null;
  processReads: FileVersions | null;
  /** the OS topic's `environment` answer */
  os: { packages?: Record<string, { ref?: string; job?: unknown } | undefined> } | null;
  /** the newest root requests, when asked for (`needVotes`) */
  sudo: RootRequest[];
  jobs: string[];
  jobDescriptors: Record<string, string>;
  dbRoot: string | null;
  vfsLastOpId: string | null;
  changedTopics: Set<string>;
}

const NOTEBOOK_KERNEL_TOPIC_RE = /^proc-tree\/(?:nb-|tpl-python-kernel-)/u;
const PROC_TOPIC_RE = /^proc-tree\//u;
const TREE_QUERY = { query: 'list', arguments: { history: 'refs' } };

/**
 * Decide whether an already-mounted window's controller needs `update(win, ...)` for a snapshot
 * tick whose changed topics are `changedTopics`.
 *
 * Returns `true` whenever `changedTopics` is null, undefined, or empty (full refresh or local UI
 * sync), or whenever any topic relevant to `win` appears in `changedTopics`.
 */
export function shouldUpdateMountedWindow(
  win: Pick<DesktopWindow, 'kind' | 'procTopic' | 'appName' | 'isLocal'>,
  changedTopics: ReadonlySet<string> | readonly string[] | null | undefined,
  { osTopic = 'os/desktop' }: { osTopic?: string } = {},
): boolean {
  if (!changedTopics) return true;
  const isSet = changedTopics instanceof Set;
  if (!isSet && !Array.isArray(changedTopics)) return true;
  const size = isSet ? changedTopics.size : changedTopics.length;
  if (size === 0) return true;
  const has = isSet
    ? (topic: string) => changedTopics.has(topic)
    : (topic: string) => changedTopics.includes(topic);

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

function safeTopicKey(view: DesktopView, topic: string): string | null {
  if (typeof view?.topicSource !== 'function') return null;
  try {
    const source = view.topicSource(topic);
    const lastOp = source?.lastOpId ?? null;
    const stateRoot = source?.stateRoot ?? view.stateRoot;
    return `${view.bindingsRoot ?? ''}|${view.authorityRoot ?? ''}|${lastOp ?? 'null'}|${stateRoot ?? 'null'}`;
  } catch (error) {
    if ((error as Error | undefined)?.message !== 'UNKNOWN_TOPIC:' + topic) throw error;
    return null;
  }
}

// Older images return only names. Keep that public shape for command completion.
function projectJobs(raw: unknown): JobNames {
  const names: string[] = [];
  const descriptors: Record<string, string> = Object.create(null);
  for (const job of Array.isArray(raw) ? raw : []) {
    if (typeof job === 'string') names.push(job);
    else if (typeof (job as { name?: unknown })?.name === 'string') {
      const typed = job as { name: string; descriptor?: unknown };
      names.push(typed.name);
      if (typeof typed.descriptor === 'string') descriptors[typed.name] = typed.descriptor;
    }
  }
  return { names, descriptors };
}

function treeSpec(topic: string): TopicQuerySpec {
  return {
    topic,
    key: `tree:${topic}`,
    input: TREE_QUERY,
    project: (res: unknown) => slimProcessTree((res as { procs?: ProcMap } | null | undefined)?.procs ?? {}),
  };
}

// Show all (Process Manager, at the person's request): every process tree but warm templates and
// notebook kernels, which are machinery, never people's programs
const SHOW_ALL_TOPIC_RE = /^proc-tree\/(?!tpl-|nb-)/u;

function wantedTreesFor(view: DesktopView, wm: WmState, allTrees = false): Set<string> {
  const wanted = new Set<string>((wm?.list ?? []).map(win => win.procTopic).filter((t): t is string => Boolean(t)));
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

export interface ReaderOptions {
  osTopic?: string;
  draftCache?: FileVersionCache | null;
  session?: TopicReader | null;
  onError?: (error: unknown, label: string) => unknown;
}

export interface ReadOptions {
  inspect?: boolean;
  needFileVersions?: boolean;
  needVotes?: boolean;
  allTrees?: boolean;
}

/**
 * Create a stateful incremental desktop snapshot reader backed by upstream `createTopicReader`.
 * Unchanged topics are served directly from cache (0 Worker RPCs, 0 QuickJS calls); changed
 * topics share a single Worker RPC up to the per-request query limit.
 */
export function createDesktopSnapshotReader({
  osTopic = 'os/desktop',
  draftCache = null,
  session = null,
  onError = (error, label) => console.warn(label, error),
}: ReaderOptions = {}) {
  let state = snapshotState(osTopic, draftCache, session, onError);
  let pending: Promise<DesktopSnapshot> | null = null;
  return {
    reset(): void {
      // Old reads can finish for their callers without repopulating the new cache.
      state = snapshotState(osTopic, draftCache, session, onError);
      pending = null;
    },
    get stats() { return state.stats; },
    read(view: DesktopView, options?: ReadOptions): Promise<DesktopSnapshot> {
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

function snapshotState(
  osTopic: string,
  draftCache: FileVersionCache | null,
  session: TopicReader | null,
  onError: (error: unknown, label: string) => unknown,
) {
  let ephemeral = 0;
  let activeInspect = false;
  let activeNeedFileVersions = false;
  let activeAllTrees = false;
  let activeNeedVotes = false;
  let activeTreeTopics = new Set<string>();
  let prevVfsKey: string | null = null;
  let processReadsVal: FileVersions | null = null;
  let prevNeedFileVersions = false;

  const baseSpecs: TopicQuerySpec[] = [
    { topic: 'wm', key: 'wm', input: { query: 'wm', arguments: {} }, project: (raw: unknown) => raw ?? { windows: {}, list: [], apps: {} } },
    { topic: osTopic, key: 'os:env', input: { query: 'environment' } },
    { topic: osTopic, key: 'os:jobs', input: { query: 'jobs', includeDescriptors: true }, project: projectJobs, cacheFallback: false, fallback: (error: unknown) => { onError(error, 'Reading available jobs'); return projectJobs(null); } },
    { topic: 'os/journals', key: 'os/journals', input: null },
  ];

  const reader = createTopicReader<DesktopSnapshot>({
    localKey: () => `${activeInspect ? 1 : 0}:${activeNeedFileVersions ? 1 : 0}:${activeAllTrees ? 1 : 0}:${activeNeedVotes ? 1 : 0}`,
    queries: view => {
      const specs = baseSpecs.slice();
      if (activeInspect) {
        specs.push({ topic: 'db', key: 'db', input: null, optional: true, cacheFallback: false, fallback: (error: unknown) => {
          if ((error as Error | undefined)?.message !== 'UNKNOWN_TOPIC:db') onError(error, 'Reading database status');
          return null;
        } });
      }
      if (activeNeedVotes) specs.push({ topic: 'sudo', key: 'sudo', input: { query: 'recent', arguments: {} }, optional: true, cacheFallback: false, fallback: (error: unknown) => {
        if ((error as Error | undefined)?.message !== 'UNKNOWN_TOPIC:sudo') onError(error, 'Reading root requests');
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
      const wm = (values.get('wm') ?? { windows: {}, list: [], apps: {} }) as WmState;
      const wanted = wantedTreesFor(view, wm, activeAllTrees);
      const extra: TopicQuerySpec[] = [];
      for (const topic of wanted) {
        if (!values.has(`tree:${topic}`)) extra.push(treeSpec(topic));
      }
      return extra;
    },
    assemble: async (view, values, info) => {
      const wm = (values.get('wm') ?? { windows: {}, list: [], apps: {} }) as WmState;
      const osState = (values.get('os:env') ?? null) as DesktopSnapshot['os'];
      const jobs = values.get('os:jobs') as JobNames;
      const journals = (values.get('os/journals') ?? null) as DesktopSnapshot['journals'];
      const db = (activeInspect ? (values.get('db') ?? null) : null) as { dbRoot?: string } | null;
      const dbRoot = activeInspect ? (db?.dbRoot ?? null) : null;

      const wantedTreeTopics = wantedTreesFor(view, wm, activeAllTrees);
      const trees: Record<string, ProcMap> = Object.create(null);
      for (const topic of wantedTreeTopics) {
        if (values.has(`tree:${topic}`)) trees[topic] = values.get(`tree:${topic}`) as ProcMap;
      }

      const changedTopics = new Set<string>();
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
          // a draft cache comes with its session
          processReadsVal = await fileVersions(view, draftCache, session as TopicReader);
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
        sudo: (values.get('sudo') ?? []) as DesktopSnapshot['sudo'],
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
    async read(view: DesktopView, { inspect = false, needFileVersions = false, needVotes = false, allTrees = false }: ReadOptions = {}): Promise<DesktopSnapshot> {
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
            topicSource: typeof view?.topicSource === 'function' ? (t: string) => view.topicSource(t) : () => null,
            query: (t: string, i: unknown) => view.query(t, i),
            ...(typeof view?.queryMany === 'function' ? { queryMany: (reqs: readonly LogReadViewQuery[]) => view.queryMany!(reqs) } : {}),
          };
      // a stand-in without revisions; derive reads only what is given here
      return reader.derive(normalized as DesktopView);
    },
  };
}

/**
 * Reactive cache of `admission.state` populated by `refreshAccess` (on connect and
 * status updates). Eliminates serial `admission.state` Worker RPCs before every
 * terminal job, app, or notebook kernel launch.
 */
export function createAdmissionCache(session: { extensions: { call(name: string, args: unknown[]): unknown } }) {
  let current: AdmissionState | null = null;
  let inflight: Promise<AdmissionState | null> | null = null;
  return {
    set(admission: AdmissionState | null | undefined): void {
      inflight = null;
      current = admission && typeof admission === 'object' ? admission : null;
    },
    get(): AdmissionState | null {
      return current;
    },
    async ensure(): Promise<AdmissionState | null> {
      if (current) return current;
      if (!inflight) {
        const request = Promise.resolve(session.extensions.call('admission.state', []))
          .then(res => {
            if (inflight === request && res && typeof res === 'object') current = res as AdmissionState;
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
