// First: a browser without what the OS needs gets a card that says so, and the Desktop chrome does not mount or boot.
import { engineSupport, whenEngineReady } from './engine-support.ts';
import { agentActivityWord, renderAgentPresenceBar, renderPresenceListEl } from './desktop-agent-presence.ts';
import { desktopIndex, initialDesktopSnapshot, readDesktopProcess } from './startup.ts';
import { createAheadTrials } from './start-ahead.ts';
import { shouldUpdateMountedWindow } from './window-update.ts';
import type { createProcessPrefetcher as CreateProcessPrefetcher, createShellWarmer as CreateShellWarmer } from './terminal-launcher.ts';
import { createProcsWindowMounter, createShellWindowMounter } from './shell-window.ts';
import type { createVmHubController as CreateVmHubController } from './vm-hub-controller.ts';
import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { rebasePreference } from './rebase.ts';
import type { localProcessBranch as LocalProcessBranch } from '@tendriller/kit/helpers/local-sandbox';
import type { mountProcessScrubber as MountProcessScrubber } from './scrubber.ts';
import { processScheduler, wakeableHere } from '@tendriller/kit/helpers/process-scheduler';
import { createSilenceWatch, silenceKey } from '@tendriller/kit/helpers/silent-steps';
import { stepUpdate, submitPrivate } from './process-submit.ts';
import { loadCachedPrivateMeta, mountAppearance, saveCachedPrivateMeta } from './appearance.ts';
import { animateMinimize, mountDesktopA11y, removeWindowAnimated, sessionChipLabel, sessionChipName } from './desktop-a11y.ts';
import { reopenWindowArgs, windowClosePlan } from './window-close.ts';
import { announce, openDialog, reducedMotion, sound, toast } from './desktop-design.ts';
import { builtin, warmLinkedApp } from './app-assets.ts';
import { connectLocalApps, mountLocalApp, mountPuzzlePicker } from './local-apps.ts';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { presencePeople } from '@tendriller/kit/helpers/presence';
import { isProcessTreeTopic, processTreeTopic as resolveProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import { stepOutputReader } from '@chronolog/wasm-os/run-output';
import { closeDesktopDock, mountDesktopDock, type PaletteItem } from './dock.ts';
import { minimizeWelcome, mountDesktopShell, openWelcome, welcomeTabState } from './desktop-shell.ts';
import { renderTasks } from './task-stacks.ts';
import { programs } from '@tendriller/kit/helpers/terminal-who';
import {
  attentionBadgeText,
  createReadMarks,
  rankAttentionItems,
  summarizeAttention,
  type AttentionItem,
  type AttentionSeverity,
  type ReadMarks,
} from '@tendriller/kit/helpers/attention';
import type { ProgramStatusSummary } from '@tendriller/kit/helpers/terminal-osc';
import { blockedKindLabel, isStickyProgramStatus } from './program-chrome.ts';
import { createIcon, displayTitle, iconKey } from './desktop-icons.ts';
import { formatRouteHash, parseRouteHash } from '@tendriller/kit/helpers/router';
import { arrivalPlan, desktopLink, desktopLinkPath } from './desktop-links.ts';
import {
  FIFTEEN_SEED, FORK_HINT, PRIMARY_SCENE, REPORT_COMMAND, REPORT_PATH, REPORT_SCRIPT, availableScene, forkSceneUpdates,
  reportScriptUpdate, resolveLauncher,
} from './desktop-scenes.ts';
import { createSceneWarm } from './scene-warm.ts';
import { catalog as guiCatalog } from './gui-catalog.ts';
import { INLINE_APP_IDS, appManifestOf } from './app-manifest.ts';
import { mountObservedWindow, mountWhenShown, partOfWindow, rememberedOpens } from './observed-window.ts';
import { alreadyTold, followRefusals, mountRefusals, refusalLog, refusalWords } from './refused-writes.ts';
import { createDemand, savesData } from '@tendriller/kit/helpers/demand';
import { sessionBuilds } from '@tendriller/kit/helpers/builds-session';
import { sessionPreviews } from '@tendriller/kit/helpers/previews';
import { createDesktopTrust, keyName } from './trust-ui.ts';
import { guestName } from './guest-name.ts';
// Time travel (UX1): the machine timeline, its write guard and deep links
import { createTimeTravel } from './time-travel.ts';
import { forkSaves, forkWindows, inForkError, mountForkBar, type Journal as ForkJournal } from './private-fork.ts';
import { readPoint, record as pointsOf, type PointSession } from './shared-points.ts';
import { addWindowMenuItem, openMenu, refreshWindowMenus, windowCommands, windowMenuButton } from './window-menu.ts';
import { arrivalNotice, arrivalPlace, windowInUse } from './stage-arrivals.ts';
import { deepLinkUrl, parseDeepLink } from '@tendriller/kit/helpers/deep-link';
import { hostDock } from './page-options.ts';
import { createLaunchQueue } from './launch-queue.ts';
import { hasAccount, mayAuthor, showSignIn } from './visitor-access.ts';
import {
  describeBootFailure, formatOpeningStage, isPrivateFirstDemoConfig, isSharedRoomConfig,
  isTransitoryRoomConfig, openingPrefixForConfig, resolveWorkspaceMode, shouldDeferInitialLaunch,
} from '@tendriller/kit/helpers/workspace-mode';
import { desktopBuildClaims } from './build-note.ts';
import { focusesInput, mountTouchWm, tileDropSide } from './touch-wm.ts';
import { mountKeyBar } from './key-bar.ts';
import { friendlyError, pendingSync, showFailure, wheelhouseReader } from './friendly-failures.ts';
import { createActivityTracker, mountActivityHud } from '@tendriller/kit/helpers/activity-progress';
import { loadSavedPrivateWindows, savePrivateWindows } from './private-windows.ts';
import { lazyModule } from './lazy-loader.ts';
import type { LogApplicationSession, LogOperation } from '@chronolog/peer-session';
import type { classifyEffectCommand as ClassifyEffectCommand } from '@chronolog/wasm-os/effect-jobs';
import type { foregroundArgv as ForegroundArgv, processTreeTopic as ProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import type { OsSubmission, ProcMap, ProcRecord, ProcStep, Tty } from '@chronolog/wasm-os/shapes';
import type { BrowserForkConfiguration } from '@tendriller/core/browser-forks';
import type { BrowserOwnerAttachment, BrowserPageSession } from '@tendriller/core/browser-owner';
import type { RuntimeChatSnapshot } from '@tendriller/core/contract';
import type { createOsBridge } from '@tendriller/core/os-bridge';
import type { PageConfiguration as BootPageConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import type { DeepLinkResult } from '@tendriller/kit/helpers/deep-link';
import type { DemandSession } from '@tendriller/kit/helpers/demand';
import type { roomProcessPermissions as RoomProcessPermissions, terminalJobUpdates as TerminalJobUpdates } from '@tendriller/kit/helpers/proc-operation';
import type { createTerminalWidget as CreateTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import type { createAdmissionCache, DesktopSnapshot, DesktopWindow } from './desktop-store.ts';
import type { PageSimulate } from './egress-approval.ts';
import type { CatalogApp } from './gui-catalog.ts';
import type { Staged, Telemetry } from './live-preview.ts';
import type { NameState } from './name-prompt.ts';
import type { Pane } from './observed-window.ts';
import type { InstalledPackage } from './portable-apps.ts';
import type { ProcWindow } from './process-views.ts';
import type { WindowStatus } from './process-draft.ts';
import { gameStartsHere, liveGame, startCommands, type LiveGame } from './live-games.ts';
import type { GameStart } from './live-view.ts';
import type { GameMoment } from './live-replay.ts';
import type { GamePlace } from './live-runs.ts';
import type { LiveTree } from '@chronolog/wasm-os/live-session';
import type { GameSeat } from './moderation.ts';
import type { runOutput } from './trust-ui.ts';
import type { RoomMeta } from './vm-hub-controller.ts';
import type { RunningEntry } from './window-close.ts';
import type { ExplorerSession } from './workspace-apps.ts';
import type { DesktopChatMentionsHandle } from './chat-mentions.ts';

// Lazy-loaded heavy desktop modules (kept off the initial boot bundle until opened).
const loadPkgRegistry = lazyModule(() => import('@tendriller/kit/helpers/pkg-registry'));
const loadChatMentions = lazyModule(() => import('./chat-mentions.ts'));
const loadWorkspaceApps = lazyModule(() => import('./workspace-apps.ts'));
const loadLivePreview = lazyModule(() => import('./live-preview.ts'));
const loadSharedRooms = lazyModule(() => import('./shared-rooms.ts'));
const loadInlineCopy = lazyModule(() => import('@tendriller/kit/helpers/inline-copy'));
const loadForksView = lazyModule(() => import('@tendriller/kit/helpers/forks-view'));
const loadLiveView = lazyModule(() => import('./live-view.ts'));
const loadTogether = lazyModule(() => import('./together.ts'));
const loadModeration = lazyModule(() => import('./moderation.ts'));
const loadEgress = lazyModule(() => import('./egress-approval.ts'));
const loadRootRuns = lazyModule(() => import('./root-runs.ts'));
const loadInvite = lazyModule(() => import('./invite.ts'));
const loadSharedBrowser = lazyModule(() => import('./shared-browser.ts'));
const loadNixPackages = lazyModule(() => import('./nix-packages.ts'));

// The shapes the Desktop passes around. Modules take `Pick<DesktopContext, …>` of what they use.
export type { DesktopWindow, ProcWindow, DeepLinkResult, CatalogApp, ProcMap };

/** A window as the page holds it: `isLocal` says which side, and a private one carries what opened it. */
export type PageWindow = DesktopWindow & {
  isLocal?: boolean;
  app?: Parameters<typeof mountLocalApp>[1]['app'];
  initialDir?: string;
  onReady?: (() => unknown) | null;
};

/** The page's session, with what the page session serves beside the log's own. */
export type PageSession = DesktopSession & Pick<BrowserPageSession, 'presence' | 'refusedWrites' | 'status' | 'onStatus' | 'extensions' | 'command'>;

export interface LaunchOptions {
  kind?: string;
  tty?: Tty | null;
  args?: string[];
  forceLocal?: boolean;
  forceShared?: boolean;
}

/** An installed program as the window manager lists it. */
export interface AppSpec {
  descriptorRef: string;
}

export type ChatRelays = NonNullable<Parameters<NonNullable<NonNullable<Window['tendril']>['chat']>['configure']>[0]>['relays'];

/** The session status, with what a failing sync says. */
export type SessionStatus = PageSession['status'] & {
  canAuthor?: boolean;
  network?: unknown;
  connected?: unknown;
  signalStream?: unknown;
  signalError?: unknown;
  syncError?: string | null;
  contentPublishError?: string | null;
  lastPrefetchError?: string | null;
};

export type OpenFailure = { message?: string; code?: unknown; limit?: { kind?: unknown } } | null | undefined;
export type NotebookOptions = NonNullable<Parameters<Runtime['notebookKernels']>[0]>;
export type ApplicationBackend = Parameters<NonNullable<NonNullable<Window['tendril']>['application']['install']>>[0];
/** A step of what is starting, as its status shows it. */
export type Report = (text: string) => unknown;
/** What loads once the page is configured. */
export type Runtime = typeof import('./desktop-session.ts');
export type UpdateArgs = Parameters<NonNullable<WindowController['update']>>;
export type WindowGroup = NonNullable<ReturnType<Runtime['joinWindowGroup']>>;
export type ProcessGroup = NonNullable<ReturnType<Runtime['joinProcessGroup']>>;

/** A window on screen. */
export interface MountedWindow {
  el: HTMLElement;
  titleSpan: HTMLElement;
  agentBadge: HTMLElement;
  controller: WindowController;
  forkBtn: HTMLButtonElement | null;
  maxBtn: HTMLButtonElement;
  closeBtn: HTMLButtonElement;
  group: WindowGroup | null;
  processGroup: ProcessGroup | null;
  viewersEl: HTMLElement;
  forkRun?: ForkSource['run'];
  presenceUi?: { destroy(): unknown } | null;
  shown?: boolean;
  closing?: boolean;
  /** What the Close button closes. */
  closeWindow?: PageWindow;
}

/** What a window's Fork button does. */
export interface ForkSource {
  label: string;
  title?: string;
  enabled?: unknown;
  highlight?: unknown;
  run: () => unknown;
}

/**
 * The session the page writes through. A log finds a write's domain by its topics; the Desktop names
 * it as well (`OsSubmission`).
 */
export type DesktopSession = LogApplicationSession & {
  submit(submission: OsSubmission, options?: { expected?: ((code: string) => unknown) | null }): Promise<LogOperation>;
  extensions?: { call?: (name: string, ...args: unknown[]) => Promise<unknown> };
};

/** The private, device-only branch. */
export type DesktopBranch = ReturnType<typeof LocalProcessBranch>;
/** The OS handle. */
export type DesktopOs = ReturnType<typeof createOsBridge>;

export interface DesktopUpdate {
  topic: string;
  command: string;
  input: { command: string; arguments: Record<string, unknown> };
}

/** A process with the proc-tree topic that holds it. */
export type ListedProc = ProcRecord & { procTopic: string };

/** What the page renders from: the snapshot reader's answer, or the empty one before the first read. */
export type PageSnapshot = Partial<DesktopSnapshot> & Pick<DesktopSnapshot, 'wm' | 'trees'> & { mail?: unknown[] };

/** A mounted window body. Each kind implements what it can. */
export interface WindowController {
  update?: (win?: DesktopWindow, extra?: { vfsLastOpId?: string | null }) => unknown;
  destroy?: () => unknown;
  flush?: (options?: { done?: boolean; requireSaved?: boolean; background?: boolean }) => Promise<unknown>;
  focus?: () => unknown;
  fit?: () => unknown;
  visibility?: (visible: boolean) => unknown;
  /** Mounts a window shown only as a summary (observed-window.ts). */
  start?: () => unknown;
  /** False while only the summary is shown. */
  live?: boolean;
  reveal?: (cell: number | string) => unknown;
  dismissRefusal?: () => unknown;
  openPath?: (path: string) => unknown;
  openUrl?: (url: string, options?: { newTab?: boolean }) => unknown;
  setDir?: (dir: string) => unknown;
  selectTab?: (tab: string) => unknown;
  /** Terminals. */
  runCommand?: (command: string) => unknown;
  /** Terminals. */
  note?: (text: string) => unknown;
  /** Acknowledge sticky OSC 7501 `done`/`error` statuses once seen. */
  acknowledgeStatus?: () => unknown;
}

/** Starts and ends processes on this device's private branch. */
export interface LocalJob {
  spawn: (options: {
    pid: string;
    descriptorRef: string;
    tty?: Tty | null;
    maxFuel?: number;
    quantumFuel?: number;
    args?: string[];
    env?: Record<string, string>;
  }) => Promise<unknown>;
  submitBatch: DesktopContext['submitLocalProcBatch'];
  /** `place`: the private fork it runs in, or null. */
  kill: (pid: string, topic?: string, place?: string | null) => Promise<unknown>;
}

/** What page.ts hands the modules it mounts. */
export interface DesktopContext {
  OS_TOPIC: string;
  classifyEffectCommand: typeof ClassifyEffectCommand;
  createTerminalWidget: typeof CreateTerminalWidget;
  foregroundArgv: typeof ForegroundArgv;
  processTreeTopic: typeof ProcessTreeTopic;
  roomProcessPermissions: typeof RoomProcessPermissions;
  terminalJobUpdates: typeof TerminalJobUpdates;
  mountTuiBody: ReturnType<Runtime['desktopProcessViews']>['mountTuiBody'];
  nudgeEgress: () => { ready: boolean; activeCount: number };
  wheelNames: ReturnType<typeof wheelhouseReader>;
  /** The account that what this device signs counts for, and how one is shown (`waitsFor`). */
  myAccount: () => string | null;
  accountName: (account: string) => string;
  activity: ReturnType<typeof createActivityTracker>;
  admissionCache: ReturnType<typeof createAdmissionCache> | null;
  /** Shared and private ones. */
  allWindows: () => DesktopWindow[];
  backgroundError: (error: unknown, operation: string) => void;
  buildClaims: ReturnType<typeof desktopBuildClaims>;
  bytesToBase64: (bytes: Uint8Array) => string;
  canWrite: () => boolean;
  command: (topic: string, name: string, args: Record<string, unknown>) => DesktopUpdate;
  submitShared: (updates: DesktopUpdate[], options?: { expected?: ((code: string) => unknown) | null }) => Promise<unknown>;
  wmCommand: (name: string, args: unknown) => Promise<unknown>;
  configuration: BootPageConfiguration;
  desktopTrust: ReturnType<typeof createDesktopTrust>;
  ensureLocalSandboxBranch: (place?: string | null) => DesktopBranch;
  focusAnyWindow: (win: DesktopWindow) => void;
  getLive: () => { refresh(): Promise<unknown> };
  getOs: () => DesktopOs;
  getPrefetchProcess: () => ReturnType<typeof CreateProcessPrefetcher> | null;
  getSession: () => DesktopSession;
  getShellWarmer: () => ReturnType<typeof CreateShellWarmer> | null;
  getSnapshot: () => PageSnapshot;
  loadPkgRegistry: () => Promise<typeof import('@tendriller/kit/helpers/pkg-registry')>;
  localJob: LocalJob;
  localWindows: Map<string, DesktopWindow>;
  normalizeMountPath: (base: string, path: string) => string;
  openBrowserUrl: (url?: string, options?: { newTab?: boolean }) => unknown;
  openFileInWorkspace: (path: string) => unknown;
  onProgramStatus?: (winId: string, summary: ProgramStatusSummary) => unknown;
  procOf: (win: Pick<DesktopWindow, 'isLocal' | 'pid' | 'procTopic' | 'forkId'>) => ProcRecord | null | undefined;
  progress: <T>(title: string, task: (...args: Parameters<Parameters<ReturnType<typeof createActivityTracker>['track']>[1]>) => T | Promise<T>) => Promise<T>;
  reportError: (error: unknown) => void;
  scheduleShellWarm: (branch?: DesktopBranch | Promise<DesktopBranch> | null, options?: { prefetchOnly?: boolean }) => void;
  /** Programs started ahead of their launch, across the terminals. */
  aheadTrials: ReturnType<typeof createAheadTrials>;
  /** Simulate `updates` where a window of this kind writes; nothing is written. */
  previewLaunch: (win: { isLocal?: boolean; forkId?: string }, updates: unknown[], selectProcess: { topic: string; pid: string }) => Promise<unknown>;
  startProcApp: (appName: string, options: { kind?: string; tty?: Tty | null; args?: string[]; forceLocal?: boolean; forceShared?: boolean }, report?: unknown) => Promise<unknown>;
  submitLocalProcBatch: (updates: (DesktopUpdate | ReturnType<DesktopContext['terminalJobUpdates']>[number])[], options?: { authorTimeMs?: number; signal?: AbortSignal; operationId?: string }, place?: string | null) => Promise<unknown>;
  syncWindows: () => unknown;
  forkProcWindow: (win: Pick<DesktopWindow, 'pid' | 'kind' | 'isLocal' | 'procTopic'> & Partial<DesktopWindow>, step?: ProcStep | null) => Promise<unknown>;
  /** The room's index of shared processes. */
  runningIndex: () => unknown[];
  /** Processes the full index dropped. */
  unlistedCount: () => number;
  showingAll: () => boolean;
  setShowAll: (on: boolean, options?: { refresh?: boolean }) => Promise<unknown>;
  openRunningWindow: (entry: RunningEntry) => Promise<unknown>;
  localProcesses: () => ListedProc[];
  sharedProcesses: () => ListedProc[];
  procRunning: (proc: { status?: string } | null | undefined) => boolean;
}

type Simulation = { signal?: AbortSignal; selectProcess?: unknown; updates?: unknown[] };
type Kernel = ReturnType<ReturnType<Runtime['notebookKernels']>>;

/** A controller for a body whose module is still loading; what it is told meanwhile reaches it after. */
function mountLazyController(
  body: HTMLElement,
  loader: () => Promise<WindowController | null | undefined>,
  label = 'Loading…',
  activity: DesktopContext['activity'] | null = null,
): WindowController {
  let destroyed = false;
  let inner: WindowController | null | undefined = null;
  let pendingTab: string | null = null;
  let pendingPath: string | null = null;
  let pendingUrl: { url: string; options?: { newTab?: boolean } } | null = null;
  let pendingDir: string | null = null;
  let pendingUpdateArgs: UpdateArgs | null = null;
  const placeholder = document.createElement('div');
  placeholder.className = 'pane-pad';
  placeholder.textContent = label;
  let placeholderTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    placeholderTimer = null;
    if (!destroyed && !inner) body.replaceChildren(placeholder);
  }, 120);
  const loadHandle = activity?.start(label.replace(/^Loading\s+/u, '').replace(/…$/u, '') || 'Loading', { detail: label }) ?? null;
  void loader().then(ctrl => {
    if (placeholderTimer) { clearTimeout(placeholderTimer); placeholderTimer = null; }
    loadHandle?.done();
    if (destroyed) {
      ctrl?.destroy?.();
      return;
    }
    inner = ctrl;
    if (pendingTab !== null) inner?.selectTab?.(pendingTab);
    if (pendingPath !== null) void inner?.openPath?.(pendingPath);
    if (pendingUrl !== null) void inner?.openUrl?.(pendingUrl.url, pendingUrl.options);
    if (pendingDir !== null) inner?.setDir?.(pendingDir);
    if (pendingUpdateArgs !== null) inner?.update?.(...pendingUpdateArgs);
  }).catch(err => {
    if (placeholderTimer) { clearTimeout(placeholderTimer); placeholderTimer = null; }
    loadHandle?.done();
    if (!destroyed) {
      placeholder.textContent = `Load error: ${err?.message ?? err}`;
      body.replaceChildren(placeholder);
    }
  });
  return {
    update(...args: UpdateArgs) {
      if (inner) inner.update?.(...args);
      else pendingUpdateArgs = args;
    },
    selectTab(tab) {
      if (inner) inner.selectTab?.(tab);
      else pendingTab = tab;
    },
    async openPath(path) {
      if (inner) await inner.openPath?.(path);
      else pendingPath = path;
    },
    async openUrl(url, options) {
      if (inner) await inner.openUrl?.(url, options);
      else pendingUrl = { url, options };
    },
    setDir(dir) {
      if (inner) inner.setDir?.(dir);
      else pendingDir = dir;
    },
    fit() { inner?.fit?.(); },
    flush(options) { return inner?.flush?.(options) ?? Promise.resolve(); },
    destroy() {
      destroyed = true;
      if (placeholderTimer) { clearTimeout(placeholderTimer); placeholderTimer = null; }
      loadHandle?.done();
      inner?.destroy?.();
    },
  };
}

const $ = (id: string): PageElement => document.getElementById(id) as PageElement;
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'proc-tree';
const bytesToBase64 = (bytes: Uint8Array) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

const boot = async () => {
  if (!engineSupport.ok && !engineSupport.degraded) return; // engine-support.ts shows what this browser lacks
  // Tokens and accent for the kit parts inside the desktop; the desktop keeps its own chrome.
  adoptTokens(document, { page: false });
  // The name question lives in the session popover (name-prompt.ts). Tendriller's own dock appears
  // once the page knows its visitor is signed in (page-options.ts, `renderStatus`).
  /** What the host puts on the page. */
  const host: { tendril?: Window['tendril']; __TENDRIL__?: { id?: string; application?: { id?: string } } } = window;
  host.tendril?.hostUi?.configure({ nameNotice: 'page' });
  const showHostDock = hostDock({ hostUi: host.tendril?.hostUi, chat: host.tendril?.chat, root: document.documentElement,
    options: { row: $('page-options-row'), button: $('settings-page-options'), dot: $('page-options-dot'), gear: $('sb-settings'), gearDot: $('sb-settings-dot'),
      closeSettings: () => { try { $('settings-pop').hidePopover(); } catch { /* Not open */ } } } });
  showHostDock(false);
  const appearance = mountAppearance();
  mountDesktopShell();
  // A first visitor chooses a scene in Welcome. Don't start a second scene
  // behind it, even if an empty room arrives after they dismiss the guide.
  const welcomeOnArrival = !$('welcome').hidden;
  requestAnimationFrame(() => requestAnimationFrame(() => performance.mark('desktop.shell-visible')));
  await untilLocalOpen();
  const status = $('status');
  const activity = createActivityTracker({ delayMs: 1000 });
  mountActivityHud(activity);
  const bootActivity = activity.start('Chronolog OS', { detail: 'Connecting to workspace…' });
  // Set when the workspace opens: what uses them waits for that (`workspaceReady`)
  let session!: PageSession;
  let os!: DesktopOs;
  let configuration!: DesktopContext['configuration'];
  let signInUrl: string | null | undefined;
  let processStorage!: ReturnType<typeof openPageStorage>;
  // Other members' direct links, for the Shared Browser.
  let directLinks: BrowserOwnerAttachment['rtc'] | null = null;
  let terminalJobUpdates!: Runtime['terminalJobUpdates'];
  let roomProcessPermissions!: Runtime['roomProcessPermissions'];
  let submitProcessWindow!: Runtime['submitProcessWindow'];
  let writeRefusal!: Runtime['writeRefusal'];
  let createTerminalWidget!: Runtime['createTerminalWidget'];
  let foregroundArgv!: Runtime['foregroundArgv'];
  let processTreeTopic!: Runtime['processTreeTopic'];
  let classifyEffectCommand!: Runtime['classifyEffectCommand'];
  let mountTuiBody!: DesktopContext['mountTuiBody'];
  let mountCanvasBody!: ReturnType<Runtime['desktopProcessViews']>['mountCanvasBody'];
  let mountViewBody!: ReturnType<Runtime['desktopProcessViews']>['mountViewBody'];
  let gui!: ReturnType<Runtime['sharedGui']>;
  let live!: ReturnType<Runtime['createLiveView']>;
  let roomAgent!: ReturnType<Runtime['roomAgents']>;
  let launchRoomPackage: ((pkg: Parameters<ReturnType<Runtime['sharedGui']>['launch']>[0] & InstalledPackage & { id: string }) => Promise<unknown>) | undefined;
  let syncRoomChat = () => {};
  let workspaceReady = false;
  let workspaceOpened: () => void = () => {};
  const workspaceOpen = new Promise(resolve => { workspaceOpened = () => resolve(undefined); });
  // Launches asked for before the workspace opens: their controls pulse and a toast offers Cancel (launch-queue.ts)
  const startup = createLaunchQueue({
    notify(_id, button, cancel) {
      const name = button.querySelector('.app-name')?.textContent?.trim() || button.getAttribute('aria-label') || button.textContent.trim() || 'The app';
      return toast(`${name} opens as soon as the workspace is ready.`, { tone: 'info', duration: 10_000,
        actions: [{ text: 'Cancel', id: 'cancel-launch', onClick: () => { cancel(); showOpening(); } }] });
    },
  });
  // While an earlier moment is shown, the session the page writes through refuses shared writes
  // The private fork this tab holds (private-fork.ts), and whether the Desktop shows it now
  let privateFork: { id: string; label: string; branch: DesktopBranch; trees: Map<string, ProcMap>; left: number; kernels: ReturnType<Runtime['notebookKernels']> | null } | null = null;
  let showsFork = false;
  // Where private windows and programs belong: a fork's id, or null for the visitor's own workspace
  const herePlace = () => (showsFork && privateFork ? privateFork.id : null);
  const timeTravel = createTimeTravel({ blocked: () => (herePlace() ? inForkError() : null), fork: options => forkPrivately(options), leaveFork: () => showPlace(false) });
  const applicationId = host.__TENDRIL__?.application?.id;
  const index = desktopIndex(/^[a-f0-9]{64}$/.test(applicationId ?? '') ?
    openPageStorage({profileId:browserProfileId(applicationId)}).storage : null);
  const lastWindows = index.read();
  let restoreFocus: string | undefined;
  const configurationReady = loadPublicConfiguration({
    url: new URL('./configuration.json', import.meta.url),
    notice: null,
    onRetry: ({delayMs}) => showOpening(`retry in ${Math.ceil(delayMs / 1000)}s`),
  });
  const queuedControls = new Set([
    'launch-demo', 'open-local-shell', 'deck-open-shell', 'open-pi',
    'open-files', 'open-preview', 'open-connect-agent', 'open-connect-agent-side', 'open-forks',
  ]);
  let opening = 'connecting to workspace';
  let failed = false;
  let roomMeta: RoomMeta | null = null;
  function showOpening(next = opening) {
    opening = next;
    const queued = startup.size ? ` · ${startup.size} queued` : '';
    const prefix = openingPrefixForConfig(configuration, roomMeta);
    status.textContent = `${prefix} · ${opening}${queued}`;
    if (!workspaceReady && !failed) bootActivity.update(opening + queued);
  }
  function showBootError(error: unknown) {
    const info = describeBootFailure(error);
    const box = $('boot-error');
    if (!box) return;
    $('boot-error-title').textContent = info.title;
    $('boot-error-body').textContent = info.next;
    const codeEl = $('boot-error-code');
    if (codeEl) {
      codeEl.textContent = info.code ? `Code: ${info.code}` : '';
      codeEl.hidden = !info.code;
    }
    const retryBtn = $('boot-error-retry');
    if (retryBtn) retryBtn.onclick = () => location.reload();
    const dismissBtn = $('boot-error-dismiss');
    if (dismissBtn) dismissBtn.onclick = () => { box.hidden = true; };
    box.hidden = false;
  }
  function queueLaunch(event: Event) {
    const button = (event.target as Element).closest?.('button');
    if (!button || !queuedControls.has(button.id)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (failed) return;
    if (button.id === 'launch-demo') {
      $('computer-section').scrollIntoView({block: 'start'});
    }
    const aliases: Record<string, string> = { 'deck-open-shell': 'open-local-shell',
      'open-connect-agent-side': 'open-connect-agent' };
    startup.set(aliases[button.id] || button.id, button);
    showOpening();
  }
  document.addEventListener('click', queueLaunch, true);
  showOpening();
  const tabId = crypto.randomUUID().slice(0, 8);
  let names: NameState | null = null;
  let administrator = false;
  let welcomeCopy: Awaited<ReturnType<Awaited<ReturnType<typeof loadInlineCopy>>['mountInlineCopy']>> | null = null;
  let vmHub: ReturnType<typeof CreateVmHubController> | null = null;
  let slimProcessRecord!: Runtime['slimProcessRecord'];
  let localProcessBranch!: Runtime['localProcessBranch'];
  let localVfsAdapter!: Runtime['localVfsAdapter'];
  let createProcessPrefetcher!: Runtime['createProcessPrefetcher'];
  let createShellWarmer!: Runtime['createShellWarmer'];
  let createVmHubController!: Runtime['createVmHubController'];
  let mountStoppedNotice!: Runtime['mountStoppedNotice'];
  let mountNameHome!: Runtime['mountNameHome'];
  let mountProcessScrubber!: Runtime['mountProcessScrubber'];
  let roomFullNotified = false;
  let publicWorkspace = false;
  let anonymousWrite = false;
  let pageAccess: string | null = null;
  let accessReady!: (value?: unknown) => void;
  const accessKnown = new Promise(resolve => { accessReady = resolve; });
  let member = false;
  let snapshot: PageSnapshot = {
    wm: { windows: {}, list: [], apps: {} },
    os: null,
    trees: {},
    mail: [],
    sudo: [],
  };
  let accessSettled = false;
  const isTransitoryRoom = () => isTransitoryRoomConfig(configuration, roomMeta);
  const isSharedRoom = () => isSharedRoomConfig(configuration, roomMeta);
  const isPrivateFirstDemo = () => isPrivateFirstDemoConfig(configuration, roomMeta);
  // An account and the right to write are different things (visitor-access.ts): an anonymous
  // collaborator in a Shared VM writes without an account, and a signed-in reader has one
  const accountHolder = () => hasAccount(names);
  const mayWrite = () => mayAuthor({ member, names, anonymousWrite });
  const canWrite = () => workspaceReady && mayWrite();
  const currentMode = () => resolveWorkspaceMode({
    configuration,
    roomMeta,
    workspaceReady,
    canWrite: canWrite(),
    administrator,
    inPrivateFork: Boolean(herePlace()),
    publicWorkspace,
  });
  // A visitor without a name shows a name from its device key, like "Calm Otter 3f", on every visit
  const shortWho = () => (names?.name || names?.account)?.slice(0, 14) || guestName(names?.alias) || 'Visitor';
  // The VM's write scope, set from currentMode() (renderStatus): in a Shared VM new windows open shared,
  // in a personal desktop (or read-only view) they stay in this browser.
  let vmScope = 'private';
  const sharedScope = () => canWrite() && vmScope === 'shared' && !herePlace();
  const isPrivateMode = () => !sharedScope();

  // Per-client ephemeral windows & zero-sign-in local sandbox procs (0 log writes!)
  const localWindows = new Map<string, PageWindow>();
  let localSandboxBranch: DesktopBranch | null = null;
  const localTrees = new Map<string, ProcMap>();
  const goneTrees = new Map<string, ProcMap>();
  const treesAt = (place: string | null) => (place === null ? localTrees : privateFork?.id === place ? privateFork.trees : goneTrees);
  const localTopicFor = (pid: string, place: string | null = herePlace()) => {
    for (const [topic, tree] of treesAt(place)) if (Object.hasOwn(tree, pid)) return topic;
    return processTreeTopic(pid);
  };
  const localProcesses = (place: string | null = herePlace()) => [...treesAt(place)].flatMap(([procTopic, tree]) =>
    Object.values(tree).map(proc => ({ ...proc, procTopic })));
  const sharedProcesses = () => Object.entries(snapshot.trees ?? {}).flatMap(([procTopic, tree]) =>
    Object.values(tree).map(proc => ({ ...proc, procTopic })));
  let localFocusedId: string | null = null;
  let forceTour = false;
  let autoDemoStarted = welcomeOnArrival;
  const mounted = new Map<string, MountedWindow>();

  /** The private branch of `place`; a window passes its own, so what it does stays where it is. */
  function ensureLocalSandboxBranch(place: string | null = herePlace()): DesktopBranch {
    if (place !== null) return privateFork?.id === place ? privateFork.branch : localProcessBranch(session, { fork: place });
    return localSandboxBranch ??= localProcessBranch(session);
  }
  // Anything the person opens or starts: the fork scene's warm (below) yields to it
  let yieldSceneWarm = () => {};
  let yields = 0;
  // The same warm, started without waiting for quiet
  let warmSceneNow = () => {};

  async function submitLocalProcBatch(
    updates: Parameters<DesktopContext['submitLocalProcBatch']>[0],
    options?: Parameters<typeof submitPrivate>[2],
    place: string | null = herePlace(),
  ) {
    yieldSceneWarm();
    const branch = await ensureLocalSandboxBranch(place);
    // Terminal job updates are the same records.
    const res = await submitPrivate(branch, updates as Parameters<typeof submitPrivate>[1], options);
    for (const topic of new Set(updates.map(u => u.topic).filter(isProcessTreeTopic))) {
      const tree = (res.states?.[topic] as { procs?: unknown } | undefined)?.procs ?? ((await branch.query(topic, { query: 'list', arguments: {} })) as { procs?: unknown }).procs;
      // A process topic lists its processes.
      treesAt(place).set(topic, tree as ProcMap);
    }
    syncWindows();
    renderStatus();
    return res;
  }

  async function submitLocalProc(command: string, args: { pid: string } & Record<string, unknown>, topic = processTreeTopic(args.pid), place: string | null = herePlace()) {
    return submitLocalProcBatch(
      [{ topic, command, input: { command, arguments: args } }], undefined, place,
    );
  }

  const localJob: LocalJob = {
    spawn: ({ pid, descriptorRef, tty = null, maxFuel = 12_000_000, quantumFuel = 6_000_000, args = [], env = {} }) => submitLocalProc('spawn', {
      pid,
      descriptorRef,
      lifecycle: 'resident',
      ...(tty ? { tty } : {}),
      ...(args.length ? { args } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel },
      permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
      entry: '_start',
      wasi: true,
    }),
    submitBatch: submitLocalProcBatch,
    kill: (pid, topic, place) => submitLocalProc('signal', { pid, signal: 'SIGKILL', step: true }, topic, place),
  };
  const localJobAt = (place: string | null) => ({
    ...localJob,
    submitBatch: (
      updates: Parameters<typeof submitLocalProcBatch>[0],
      options?: Parameters<typeof submitLocalProcBatch>[1],
    ) => submitLocalProcBatch(updates, options, place),
  });

  // A program that only computes pauses here after many steps: its window asks (process-views.ts)
  const silence = createSilenceWatch({
    unseen: () => toast('A program with no open window has been computing for a while without any output, and is paused. Open its window to keep it running or stop it.', { tone: 'warn' }),
  });
  silence.onChange(() => { queueMicrotask(scheduleProcesses); });
  async function dispatchWake(args: Record<string, unknown>, isLocal: boolean, topic: string) {
    const updates = [stepUpdate(topic, args)], options = { operationId: 'wake.' + crypto.randomUUID() };
    const key = silenceKey({ isLocal, procTopic: topic }, String(args.pid));
    if (isLocal) await submitLocalProcBatch(updates);
    else await os.job.submitBatch(updates, options);
    silence.stepped(key);
    if (!isLocal) await live.refresh();
  }
  const localClock = processScheduler({
    account: () => myAccount(),
    // The scheduler names a process's tree.
    dispatch: (args, _signal, topic) => dispatchWake({ ...args }, true, topic as string),
    onError: e => console.warn('Private continuation', e.message),
  });
  const sharedClock = processScheduler({
    account: () => myAccount(),
    delay: 450,
    dispatch: (args, _signal, topic) => dispatchWake({ ...args }, false, topic as string),
    // `input_pending`: another device of this account sent the awaited step first
    onError: e => { if (!/continuation_fenced|deadline_not_due|input_pending|terminated/.test(e.message)) console.warn('Shared continuation', e.message); },
  });
  // The shared processes whose windows this tab shows (syncWindows keeps it).
  // By proc-tree topic.
  let shownPids = new Map<string, Set<string>>();
  // Views that step their shared process themselves (process-views.ts). When one ends, also without
  // a page update (Back to shell), the scheduler goes on with its process.
  const steppedByWindow = new Set<ProcWindow>();
  function onStepping(win: ProcWindow, stepping: boolean) {
    if (stepping) steppedByWindow.add(win); else steppedByWindow.delete(win);
    queueMicrotask(scheduleProcesses);
  }
  function scheduleProcesses() {
    const visible = document.visibilityState === 'visible';
    localClock.update(visible ? Object.fromEntries(localProcesses().filter(p => silence.mayStep(silenceKey({ isLocal: true, procTopic: p.procTopic }, String(p.pid)), p)).map(p => [p.procTopic + '/' + p.pid, p])) : {});
    // Lazy by default: a shared process steps on the device that shows it or started it. Others'
    // background processes are folded from their signed steps and never run here.
    const mine: Record<string, ListedProc> = Object.create(null);
    for (const [procTopic, tree] of Object.entries(snapshot.trees ?? {})) {
      const active = wakeableHere(tree, { shown: shownPids.get(procTopic), stepped: [...steppedByWindow].filter(w => w.procTopic === procTopic).map(w => String(w.pid)), publicKeyHex: myDeviceId() ?? null, principal: names?.account ?? null, account: myAccount() });
      for (const proc of Object.values(active)) if (silence.mayStep(silenceKey({ procTopic }, String(proc.pid)), proc)) mine[procTopic + '/' + proc.pid] = { ...proc, procTopic };
    }
    sharedClock.update(visible && canWrite() ? mine : {});
  }
  // A window with no process or no tree names none
  const treeOf = (win: Pick<PageWindow, 'isLocal' | 'procTopic' | 'forkId'> | null | undefined) => (win?.isLocal ? treesAt(win.forkId ?? null).get(win.procTopic ?? '') : snapshot.trees?.[win?.procTopic ?? '']);
  const procOf = (win: Pick<PageWindow, 'isLocal' | 'procTopic' | 'pid' | 'forkId'> | null | undefined) => treeOf(win)?.[win?.pid ?? ''];
  // The private sandbox takes what the process views ask of a job.
  const jobFor = (win: PageWindow) => (win?.isLocal ? (localJobAt(win.forkId ?? null) as unknown as DesktopOs['job']) : os.job);
  async function refreshProc(win: PageWindow) {
    if (!win || win.isLocal) return;
    // Only process windows refresh.
    const pid = win.pid as string;
    const raw = await readDesktopProcess(session, pid, win.procTopic, { history: 'refs' });
    const proc = slimProcessRecord(raw);
    if (proc && typeof proc === 'object') {
      if (win.procTopic) {
        snapshot.trees = { ...snapshot.trees, [win.procTopic]: { ...snapshot.trees?.[win.procTopic], [pid]: proc } };
      }
      mounted.get(win.id)?.controller?.update?.();
      return;
    }
    await live.refresh();
  }
  const refreshFor = (win: PageWindow) => (win?.isLocal ? Promise.resolve() : refreshProc(win));

  const desktop = $('desktop');
  const presenceEl = $('presence-list');

  const warningTimes = new Map();
  function backgroundError(thrown: unknown, operation: string) {
    const error = thrown as (Error & { code?: string }) | null | undefined;
    if (error?.name === 'AbortError' || error?.code === 'kernel:interrupted') return;
    console.warn(operation, error);
    // Repeated change notifications can encounter the same offline worker.
    const now = Date.now();
    if (now - (warningTimes.get(operation) ?? 0) < 30_000) return;
    warningTimes.set(operation, now);
    const detail = friendlyError(error)?.title ?? error?.message ?? String(error);
    toast(`${operation} failed. ${String(detail).slice(0, 240)}`, { tone: 'warn' });
  }
  const warnOn = (operation: string) => (error: unknown) => backgroundError(error, operation);

  const editMode = $('shared-edit-mode');
  const previewUntilDone = () => editMode.value === 'preview';
  try { if (sessionStorage.getItem('desktop.shared-edits') === 'preview') editMode.value = 'preview'; } catch (error) { backgroundError(error, 'Reading editor preferences'); }
  editMode.onchange = () => {
    // A select.
    try { sessionStorage.setItem('desktop.shared-edits', editMode.value as string); } catch (error) { backgroundError(error, 'Saving editor preferences'); }
  };
  let snapshotReader: ReturnType<Runtime['createDesktopSnapshotReader']> | null = null;
  // Process Manager's Show all: read every process tree while it lasts (desktop-store.ts allTrees)
  let showAllProcesses = false;
  let admissionCache: ReturnType<Runtime['createAdmissionCache']> | null = null;
  let createAdmissionCache!: Runtime['createAdmissionCache'];
  let createDesktopSnapshotReader!: Runtime['createDesktopSnapshotReader'];
  let joinWindowGroup!: Runtime['joinWindowGroup'];
  let joinProcessGroup!: Runtime['joinProcessGroup'];
  let processGroupRoot!: Runtime['processGroupRoot'];
  let shellWarmer: ReturnType<typeof CreateShellWarmer> | null = null;
  let prefetchProcess: ReturnType<typeof CreateProcessPrefetcher> | null = null;
  let lastWelcomeVfsKey: string | null = null;
  const derive = (view: Parameters<ReturnType<Runtime['createDesktopSnapshotReader']>['read']>[0]) => {
    snapshotReader ??= createDesktopSnapshotReader({ osTopic: OS_TOPIC, onError: backgroundError });
    return snapshotReader.read(view, { inspect: $('workspace-inspector').open, needVotes: member, allTrees: showAllProcesses });
  };

  // A refused shared write is told once, by the Desktop's toast and tray (refused-writes.ts)
  const reportError = (error: unknown) => { if (!alreadyTold(error)) void showFailure(error, { status: $('status') }); };
  const command = (topic: string, name: string, args: Record<string, unknown>) => ({ topic, command: name, input: { command: name, arguments: args } });
  // `expected(code)`: refusals the caller handles itself (refused-writes.ts does not tell them)
  async function submitShared(updates: DesktopUpdate[], { expected = null }: { expected?: ((code: string) => unknown) | null } = {}) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    return activity.track('Workspace', async () => {
      const op = await session.submit({ operationId: crypto.randomUUID(), updates }, { expected });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op, fallback: 'Shared update refused.' });
      await live.refresh();
    }, { detail: 'Syncing change…' });
  }

  async function submitProcAndWindow(procCmd: Parameters<Runtime['submitProcessWindow']>[1], windowArgs: Parameters<Runtime['submitProcessWindow']>[2]) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    yieldSceneWarm();
    await submitProcessWindow(session, procCmd, windowArgs, `proc.${procCmd.command}.${windowArgs.pid}`);
    await live.refresh();
  }

  async function wmCommand(name: string, args: unknown) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    if (name === 'openWindow') yieldSceneWarm();
    return activity.track('Workspace', async () => {
      const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op, fallback: 'wm_refused' });
      await live.refresh();
    }, { detail: 'Updating desktop…' });
  }

  async function forkProcWindow(win: Parameters<DesktopContext['forkProcWindow']>[0], step: Parameters<DesktopContext['forkProcWindow']>[1] = null) {
    if (!win.pid || (!win.isLocal && !canWrite())) return;
    return activity.track(win.title || win.appName || 'Process', async () => {
      // A shown window.
      await mounted.get(win.id as string)?.controller?.flush?.({ requireSaved: true });
      const childPid = `${(win.pid as string).slice(0, 40)}-f${crypto.randomUUID().slice(0, 5)}`;
      const args = { pid: win.pid as string, childPid, ...(step ? { fromStep: step.step, fromCheckpointRoot: step.checkpointRoot } : {}) };
      const forkKind = win.kind === 'terminal' ? 'tui' : win.kind;
      const window = {
        id: `${win.isLocal ? 'local' : 'win'}-${childPid}`,
        title: `${win.appName || win.kind} · fork${step ? ` at step ${step.step}` : ''}`,
        kind: forkKind, appName: win.appName, pid: childPid,
      };
      const forkedInfo = { fromStep: step?.step ?? null, fromTitle: win.title };
      forkedWindows.set(window.id, forkedInfo);
      // Show the original and forked process side by side (matching GUI app forks).
      localLayout = 'grid';
      if (win.isLocal) {
        await submitLocalProc('fork', args, win.procTopic, win.forkId ?? null);
        openLocalWorkspaceApp(window.id, window.title, forkKind, { ...window, procTopic: win.procTopic });
      } else {
        localFocusedId = window.id;
        await submitProcAndWindow(command(win.procTopic ?? processTreeTopic(args.pid), 'fork', args), window);
      }
      toast(step ? `Forked from step ${step.step} — both copies run independently!` : 'Forked live process — try two different answers side-by-side!', { tone: 'ok' });
    }, { detail: 'Forking live process…' });
  }

  // Check the current record again after saves. A terminal may have started a
  // job, or someone may have closed it and opened a new window with the same ID.
  const procRunning = (proc: { status?: string } | null | undefined) => Boolean(proc) && !['exited', 'killed'].includes(proc?.status ?? '');
  const myDeviceId = () => (session?.identity as { id?: string } | undefined)?.id ?? (session as { id?: string } | undefined)?.id ?? session?.publicKeyHex;
  const myPrincipal = () => names?.account || myDeviceId();
  // As a process's `waitsFor` names it: the account on this device's member entry (a member who joined without one has
  // its key's id), else what a signed-in guest writes under, else the key's id
  const myAccount = (): string | null => {
    const own = admissionCache?.get()?.members?.find(member => member.self);
    return (own ? own.accountId ?? own.principalId : names?.account || myDeviceId()) ?? null;
  };
  const accountName = (account: string): string => admissionCache?.get()?.members?.find(member => member.accountId === account || member.principalId === account)?.label ??
    (/^[0-9a-f]{64}$/iu.test(account) ? keyName(account) : 'another person');
  // What the room may know this person by: a member admitted by device key owns windows as that key, signed in or not
  const myKeys = (): Set<unknown> => new Set([myPrincipal(), myDeviceId(), session?.publicKeyHex, session?.identity?.publicKey].filter(Boolean));
  function closeRestriction(win: PageWindow) {
    if (win.isLocal) return '';
    if (!canWrite()) return 'You need write access to close a shared window';
    if (administrator) return '';
    if (win.pinned) return 'Only a room administrator can close a pinned window';
    if (win.guests === 'read' && !member) return 'Guests can only watch this window';
    if (!snapshot.wm?.demoMode && win.owner && !myKeys().has(win.owner))
      return 'Only the person who opened this window or a room administrator can close it';
    return '';
  }
  function ownsWindowAndJob(win: PageWindow) {
    const proc = procOf(win);
    const mine = myKeys();
    return Boolean(mine.has(win.owner) && proc && (mine.has(proc.owner) || mine.has(proc.ownerKey)));
  }
  async function closeWindowAndProcess(clicked: PageWindow) {
    const plan = windowClosePlan(allWindows(), clicked.id, procOf, procRunning);
    if (!plan) return;
    const { win, ends } = plan;
    if (win.isLocal !== clicked.isLocal || win.order !== clicked.order) throw Error('This window was replaced.');
    const restriction = closeRestriction(win);
    if (restriction) throw Error(restriction);
    if (win.isLocal) {
      localWindows.delete(win.id);
      if (localFocusedId === win.id) localFocusedId = null;
      // The window goes at once; its process ends as the private sandbox folds the signal, which
      // may wait behind a run there, so the close never waits on it
      // A window that ends has a process.
      // A private game's tree is in the workspace alone: this page lists it only once it writes there
      if (ends || (liveGame(win.appName) && win.pid)) void localJob.kill(win.pid as string, win.procTopic, win.forkId ?? null).catch(reportError);
      return;
    }
    const target = { id: win.id, order: win.order };
    if (!ends || !ownsWindowAndJob(win)) return wmCommand('closeWindow', target);
    // Someone else's process may not be ours to end: then the window closes alone, the process
    // runs on in the room's running index and Process Manager lists it ("running · no window"),
    // and the refusal that says so is no news to tell. The signal comes first, so the window
    // manager sees the process ended and takes it off the index in the same fact.
    const denied = (code: string | null | undefined) => /denied|permission|unauthori[sz]ed/iu.test(code ?? '');
    try {
      await submitShared([command(win.procTopic ?? processTreeTopic(win.pid as string), 'signal', { pid: win.pid, signal: 'SIGKILL' }), command('wm', 'closeWindow', { ...target, pid: win.pid })],
        { expected: denied });
    } catch (error) {
      if (!denied((error as Error).message)) throw error;
      await wmCommand('closeWindow', target);
    }
  }

  // ─────────────────────────────── the games that run live (live-games.ts, live-view.ts)
  const gamePlace = (win: PageWindow): GamePlace | null => (win.pid && win.procTopic
    ? { topic: win.procTopic, ...(win.isLocal ? { isPrivate: true, fork: win.forkId ?? null } : {}) } : null);
  /** The process a shared game window starts: every page that shows the window names the same, so the log takes one. */
  function gamePid(game: LiveGame, win: PageWindow): string {
    if (win.isLocal) return `${game.id}-${crypto.randomUUID().slice(0, 8)}`;
    const again = win.pid && /^(.*?)(?:\.(\d+))?$/u.exec(win.pid);
    return again ? `${again[1]}.${Number(again[2] ?? 1) + 1}` : `${game.id}-${win.order}-${win.id.replace(/^win-/u, '')}`.slice(0, 56);
  }
  /** The seats that `key` holds in the shared live games: a kick frees them with its windows (moderation.ts). */
  async function gameSeats(key: string): Promise<GameSeat[]> {
    const games = Object.values(snapshot.wm?.windows ?? {}).filter(win => liveGame(win.appName) && win.pid);
    return (await Promise.all(games.map(async win => {
      const topic = processTreeTopic(win.pid as string);
      const tree = await session.query(topic, { query: 'live', arguments: {} }) as LiveTree | null;
      return (tree?.seats ?? []).flatMap((seat, slot) => (seat && (seat.key === key || seat.who === key) ? [{ topic, slot }] : []));
    }))).flat();
  }

  /** What starts `game` in `win`, or in a new window beside it `from` a moment of a run. */
  async function beginGame(game: LiveGame, win: PageWindow, from: GameMoment | null, digest: (seats: (string | null)[]) => Promise<string>): Promise<GameStart> {
    const spec = snapshot.wm?.apps?.[game.id] as AppSpec | undefined;
    if (!spec) throw Error('This game is not on this desktop.');
    const isLocal = Boolean(win.isLocal), fresh = from !== null;
    const name = `${game.id}-${crypto.randomUUID().slice(0, 8)}`;
    const target = fresh ? { id: `${isLocal ? 'local' : 'win'}-${name}`, title: `${game.title} · fork` } : { id: win.id, title: win.title || game.title };
    const pid = fresh ? name : gamePid(game, win), topic = processTreeTopic(pid);
    const permissions = isLocal ? { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }
      : roomProcessPermissions(await (admissionCache as NonNullable<typeof admissionCache>).guests());
    // Whoever starts a board, plays alone or takes a game over sits down with it. A lobby waits for Play
    const sits = isLocal || fresh || !game.lobby;
    const updates = [
      ...startCommands(game, { pid, descriptorRef: spec.descriptorRef, permissions, from: from && { checkpointRoot: from.checkpointRoot, tick: from.from } })
        .map(({ command: verb, arguments: args }) => command(topic, verb, args)),
      ...(sits ? [command(topic, 'seat', {})] : []),
      ...(from?.runs.length ? [command(topic, 'live', { from: from.from, runs: from.runs, digest: await digest([myDeviceId() ?? null, ...Array<null>(game.seats - 1).fill(null)]) })] : []),
      ...(isLocal ? [] : [command('wm', 'openWindow', { ...target, kind: 'canvas', appName: game.id, pid })]),
    ];
    const place: GamePlace = { topic, ...(isLocal ? { isPrivate: true, fork: win.forkId ?? null } : {}) };
    return {
      place, updates,
      // A private workspace has the checkpoint already; from the log it may still have to come
      refs: [spec.descriptorRef, ...(from && !isLocal ? [from.checkpointRoot] : [])],
      started: async () => {
        if (fresh) localLayout = 'grid';
        if (!isLocal) {
          if (fresh) localFocusedId = target.id;
          return live.refresh();
        }
        if (fresh) return openLocalWorkspaceApp(target.id, target.title, 'local-app', { app: win.app, appName: game.id, pid, procTopic: topic });
        const now = localWindows.get(win.id);
        if (now?.pid) void localJob.kill(now.pid, now.procTopic, now.forkId ?? null).catch(warnOn('Ending the last game'));
        if (now) localWindows.set(win.id, { ...now, pid, procTopic: topic });
        syncWindows();
      },
    };
  }
  function mountGameBody(win: PageWindow, body: HTMLElement): WindowController {
    const game = liveGame(win.appName) as LiveGame;
    const now = () => (win.isLocal ? localWindows.get(win.id) : snapshot.wm?.windows?.[win.id] as PageWindow | undefined) ?? win;
    return mountLazyController(body, async () => {
      const [{ mountLiveGame }, { liveClient }] = await Promise.all([loadLiveView(), import('./live-client.ts')]);
      return mountLiveGame(body, {
        game, session, me: myDeviceId() ?? '', windowId: win.id, isPrivate: Boolean(win.isLocal),
        canWrite: () => Boolean(win.isLocal) || canWrite(),
        place: () => gamePlace(now()),
        begin: from => beginGame(game, now(), from, seats => liveClient(session)('digest', { game: from?.digest ?? '', seats })),
        openedHere: () => openedGames.has(win.id),
        startsHere: () => win.isLocal === true || gameStartsHere({ starting: now().starting, openedHere: openedGames.has(win.id), mine: myKeys().has(now().owner) }),
        group: () => mounted.get(win.id)?.group ?? null,
        link: () => windowLinkUrl(win.id),
        past: () => (snapshot.wm?.games ?? []).filter(played => played.appName === game.id).map(({ topic, at }) => ({ topic, atMs: at })),
        multiplayer: win.forkId ? null : () => openSharedVms(),
        setFork: forkSetter(win),
        ...(win.onReady ? { onReady: win.onReady } : {}),
        onPlay: () => { plays[game.id] = (plays[game.id] ?? 0) + 1; together?.changed(); },
      }) as unknown as WindowController;
    }, `Loading ${game.title}…`, activity);
  }
  /** How often something done here counted in each game (the tour waits for it). */
  const plays: Record<string, number> = {};
  /** The windows of shared games that were opened on this page. */
  const openedGames = new Set<string>();
  async function openSharedGame(game: LiveGame): Promise<string> {
    const id = `win-${crypto.randomUUID().slice(0, 8)}`;
    localFocusedId = id;
    openedGames.add(id);
    await wmCommand('openWindow', { id, title: game.title, kind: 'canvas', appName: game.id, starting: true });
    return id;
  }

  // The link that opens shared window `id` (desktop-links.ts), on this page and branch
  function windowLinkUrl(id: string) {
    const url = new URL(location.href);
    url.searchParams.delete('demo');
    const { branch } = parseRouteHash(location.hash, { defaultPath: '/' });
    url.hash = formatRouteHash(desktopLinkPath({ kind: 'window', id }), { branch, defaultPath: '/' });
    return url.href;
  }
  const inviteNote = () => ({
    'write-anonymous': 'Anyone with this link opens this window and can use it with you. No account needed.',
    write: 'Anyone with this link can watch. People who sign in can use it with you.',
    read: 'Anyone with this link can watch this window. Only members of this page can change it.',
  } as Record<string, string>)[pageAccess ?? ''] ?? 'Only people with access to this page can open this link.';

  async function shareProcWindow(win: PageWindow & { pid: string }) {
    await mounted.get(win.id)?.controller?.flush?.({ requireSaved: true });
    const pid = `${win.pid.slice(0, 40)}-s${crypto.randomUUID().slice(0, 5)}`;
    localFocusedId = `win-${pid}`;
    await session.extensions.call('sandbox.shareDesktopProcess', [{ sourcePid: win.pid, sourceTopic: win.procTopic, control: 'room', window: {
      pid, appName: win.appName, kind: win.kind, title: `${win.appName || win.kind} · shared copy`,
    } }]);
    await live.refresh();
  }
  // A window keeps the scope it opened with. The one change the model has is a copy: a private
  // process window's ⋯ menu shares a copy of it, at its current checkpoint, with the Shared VM and
  // leaves the private window as it is. Other windows choose their scope at launch (launchPrivately).
  const canShareCopy = (win: PageWindow | null | undefined) => {
    if (!win?.isLocal || win.forkId || !win.pid || liveGame(win.appName) || !publicWorkspace || !canWrite()) return false;
    const proc = procOf(win);
    const openExchanges = Array.isArray(proc?.exchanges) && proc.exchanges.length > 0;
    return Boolean(proc?.checkpointRoot) && !(openExchanges || (proc?.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request));
  };
  addWindowMenuItem(win => canShareCopy(win)
    // Only a window with a process is offered this.
    ? { id: 'share-copy', text: 'Share a copy with the Shared VM', run: () => shareProcWindow(win as PageWindow & { pid: string }).catch(reportError) } : null);

  // Every window has one Fork action in its title bar. It copies what the window shows:
  // the latest state, or the step selected in its history. Apps with their own
  // timeline (GUI apps, live games) report that point through setFork.
  const forkSources = new Map<string, ForkSource>();
  const historicalSteps = new Map<string, NonNullable<Parameters<DesktopContext['forkProcWindow']>[1]>>();
  const forkedWindows = new Map<string, { fromStep: number | null | undefined; fromTitle?: string }>();
  function renderFork(win: PageWindow) {
    const entry = mounted.get(win.id);
    const button = entry?.forkBtn;
    if (!button || button.dataset.busy) return;
    let source = forkSources.get(win.id);
    if (!source && win.pid && !liveGame(win.appName)) {
      const step = historicalSteps.get(win.id) ?? null;
      const proc = procOf(win);
      const root = step ? step.checkpointRoot : proc?.checkpointRoot;
      const live = proc?.status === 'waiting' || proc?.status === 'running' || proc?.status === 'yielded';
      source = {
        label: step ? `⑂ Fork step ${step.step}` : live ? '⑂ Fork live' : '⑂ Fork',
        title: step ? `Open an independent side-by-side copy from step ${step.step}` : 'Fork this live process side-by-side (O(1) copy-on-write memory) — diverge independently',
        enabled: (win.isLocal || canWrite()) && Boolean(root),
        highlight: Boolean(step || live),
        run: () => forkProcWindow(win, step),
      };
    }
    button.hidden = !source;
    if (!source) return;
    button.textContent = source.label;
    button.title = source.title ?? '';
    button.disabled = !source.enabled;
    button.classList.toggle('primary', Boolean(source.highlight && source.enabled));
    entry.forkRun = source.run;
  }
  const forkSetter = (win: PageWindow) => (source: ForkSource | null | undefined) => {
    if (source) forkSources.set(win.id, source); else forkSources.delete(win.id);
    renderFork(win);
  };

  // A process window's history bar (scrubber.ts) stays hidden until its ⋯ menu's History opens
  // it, as in app windows (app-timeline.ts); it shows by itself while an earlier step is on screen.
  const processHistories = new Map<string, ReturnType<typeof MountProcessScrubber>>();
  addWindowMenuItem(win => {
    const history = processHistories.get(win?.id);
    return history?.available
      ? { id: 'history', text: history.open ? 'Hide history' : 'History', run: () => history.setOpen(!history.open) } : null;
  });
  const scrubberFor = (win: PageWindow, body: HTMLElement, render: (proc: ProcRecord) => unknown) => {
    const history = mountProcessScrubber(body, {
      // The views update it with whole records.
      render: render as Parameters<typeof mountProcessScrubber>[1]['render'],
      // A window with history has a process.
      loadFullHistory: () => (win.isLocal ? procOf(win) : readDesktopProcess(session, win.pid as string, win.procTopic)),
      onSelect: step => {
        if (step) historicalSteps.set(win.id, step); else historicalSteps.delete(win.id);
        renderFork(win);
      },
    });
    processHistories.set(win.id, history);
    return history;
  };

  const forkOf = (win?: { forkId?: string }) => (win?.forkId ? { fork: win.forkId } : {});

  // A port cannot carry an AbortSignal through an extension call: abortable member shared runs go
  // to session.simulate directly, while guest/extension runs use an explicit abortToken + sandbox.abort.
  const abortableSandboxSimulate = (args: Record<string, unknown>, signal: AbortSignal | undefined) => {
    if (!signal) return session.extensions.call('sandbox.simulate', [args]);
    if (signal.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    const abortToken = crypto.randomUUID();
    const onAbort = () => {
      void Promise.resolve().then(() => session.extensions.call('sandbox.abort', [{ abortToken }])).catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return session.extensions.call('sandbox.simulate', [{ ...args, abortToken }]).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  };
  const simulateSubmission = (mode: 'private' | 'shared', { signal, ...submission }: Simulation, win?: { forkId?: string }) => mode === 'shared' && signal && member
    // Named for the domain, as a write is.
    ? session.simulate({ ...submission, signal } as unknown as Parameters<PageSession['simulate']>[0])
    : mode === 'private' && submission.selectProcess
      // The caller's updates.
      ? ensureLocalSandboxBranch(win?.forkId ?? null).simulate({ ...submission, ...(signal ? { signal } : {}) } as unknown as Parameters<DesktopBranch['simulate']>[0])
      : abortableSandboxSimulate({ mode, ...submission, ...(mode === 'private' ? forkOf(win) : {}) }, signal);
  // Notebook windows run cells in a kernel process (notebook-host.ts), once the workspace is open.
  let notebookKernel: ReturnType<Runtime['notebookKernels']> | null = null;
  // A private fork's notebooks run on the fork
  let makeKernels: ((place: string | null) => ReturnType<Runtime['notebookKernels']>) | null = null;
  const kernelsAt = (win: { forkId?: string }) => (win.forkId && makeKernels && privateFork?.id === win.forkId
    ? privateFork.kernels ??= makeKernels(win.forkId) : notebookKernel);
  let egress: ReturnType<Awaited<ReturnType<typeof loadEgress>>['desktopEgress']> | null = null;
  const egressList = document.createElement('button');
  egressList.type = 'button';
  egressList.className = 'os-btn sm';
  egressList.textContent = 'Network access…';
  egressList.hidden = true;
  egressList.onclick = () => void egress?.showApprovals();
  // The image's wheels, read once, for `pip install` suggestions.
  const wheelNames = wheelhouseReader(() => os?.file('/pkg/wheels/wheelhouse.json').readText());
  const kernelOf = (win: PageWindow, mode: 'private' | 'shared') => (request: Parameters<Kernel>[0], options: Parameters<Kernel>[1]) => {
    const kernels = kernelsAt(win);
    return kernels ? kernels(win, mode)(request, options) : Promise.reject(Error('The workspace is still opening.'));
  };

  function normalizeMountPath(base: string, rawTarget: string) {
    const joined = rawTarget.startsWith('/') ? rawTarget : `${base.replace(/\/$/u, '')}/${rawTarget}`;
    const parts: string[] = [];
    for (const seg of joined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return `/${parts.join('/')}`;
  }

  let localLayout = 'grid';
  let followPeers = false;

  let remotePeerCount = 0;
  let directPeerCount = 0;
  let remoteAgentCount = 0;

  // Who is here: the page's one presence (`session.presence`, read with the kit's
  // helpers/presence.ts). This device publishes who it is and what it is doing; Chronolog
  // republishes it and withdraws it when the tab closes, so there is no heartbeat here.
  let people: ReturnType<typeof presencePeople> = [];
  let networkDegraded: { label?: string } | null = null; // the network summary while the connection is degraded, else null (together.ts)
  let followAgent = false;
  const followed = new Map<string, string | null>(); // device -> the window it last focused
  const followedAgentPath = new Map<string, string>(); // agent device -> last path

  function renderAgentPresence() {
    renderAgentPresenceBar({
      people,
      sharedScope: sharedScope(),
      followAgent,
      mounted,
      chip: $('sb-agent'),
      textEl: $('agent-activity-text'),
      listEl: $('agent-list'),
      followBtn: $('agent-follow-btn'),
    });
    if ($('sb-agent')?.hidden && $('agent-pop')?.matches?.(':popover-open')) $('agent-pop').hidePopover();
    // The desktop card's "Connect an agent" is an empty state: gone while an agent is here
  }

  // After an agent changes files or apps, one toast offers Review (go there) and Rewind (time travel).
  // The first sighting of an agent never toasts, nor does a moving agent you already follow.
  const agentPathSeen = new Map<string, string>(); // agent device -> its last path
  let agentToastAt = 0;
  function noticeAgentEdits() {
    if (!sharedScope()) return;
    for (const p of people) {
      if (p.kind !== 'agent' || !p.path) continue;
      const prev = agentPathSeen.get(p.device);
      agentPathSeen.set(p.device, p.path);
      if (prev === undefined || prev === p.path || agentActivityWord(p) !== 'working' || followAgent) continue;
      if (Date.now() - agentToastAt < 45_000) continue;
      agentToastAt = Date.now();
      const where = allWindows().find(w => w.id === p.path);
      toast(`${p.label ?? 'An agent'} changed ${where ? displayTitle(where) : String(p.path).split('/').filter(Boolean).at(-1) ?? p.path}`, { tone: 'info', actions: [
        { text: 'Review', id: 'agent-review', onClick: () => reviewAgentPath(p.path as string) },
        { text: 'Rewind', id: 'agent-rewind', onClick: () => openTimeTravel() },
      ] });
    }
  }
  function reviewAgentPath(path: string) {
    const win = allWindows().find(w => w.id === path);
    if (win) { minimizeWelcome(); focusAnyWindow(win); return; }
    if (typeof path === 'string' && (path.startsWith('/shared/') || path.startsWith('/src/'))) void openFileInWorkspace(path);
  }
  const openTimeTravel = () => {
    minimizeWelcome();
    for (const pop of document.querySelectorAll('.sb-pop:popover-open')) pop.hidePopover?.();
    if (!workspaceReady) { toast('Time travel opens once this desktop connects.', { tone: 'info' }); return; }
    void timeTravel.open().catch(reportError);
  };

  let lastAnnouncedWho: string | null = null;
  function announceSelf(phase = 'online', { path = localFocusedId, summary = '' }: { path?: string | null; summary?: string } = {}) {
    // What someone does in a private fork is theirs
    if (!workspaceReady || herePlace()) return;
    const who = shortWho();
    if (who !== lastAnnouncedWho) {
      lastAnnouncedWho = who;
      void session.presence.set('who', { label: who, kind: 'human' }).catch(err => {
        if (lastAnnouncedWho === who) lastAnnouncedWho = null;
        warnOn('Updating presence')(err);
      });
    }
    void session.presence.set('activity', { phase, ...(path ? { path: String(path).slice(0, 256) } : {}),
      ...(summary ? { summary: String(summary).slice(0, 128) } : {}) }).catch(warnOn('Sharing workspace activity'));
  }

  function renderPresenceList() {
    renderPresenceListEl(presenceEl, people);
  }

  // Who else has a shared window open: the window group's viewers, as avatars in its titlebar
  // (ringed for whoever has it focused), and their pointers and typing over it (together.ts)
  let together: ReturnType<Awaited<ReturnType<typeof loadTogether>>['mountTogether']> | null = null;
  let togetherLoading = false;
  function renderViewers(entry: MountedWindow) {
    if (!entry.viewersEl) return;
    const viewers = entry.group?.isOpen ? entry.group.viewers() : [];
    if (together && entry.group && !entry.presenceUi) {
      entry.presenceUi = together.attachWindow({ id: entry.el.dataset.winId as string, kind: entry.el.dataset.winKind as string },
        { body: entry.el.querySelector('.wm-body') as HTMLElement, group: entry.group });
    }
    if (together) together.renderAvatars(entry.viewersEl, viewers, entry.el.dataset.winId as string);
    else {
      entry.viewersEl.hidden = !viewers.length;
      // data-count as the avatars keep it (together.ts renderAvatars), whichever shows
      entry.viewersEl.dataset.count = String(viewers.length);
      entry.viewersEl.textContent = viewers.length ? `👥 ${viewers.length}` : '';
      entry.viewersEl.title = viewers.length ? `Also here: ${viewers.map(p => p.label ?? (p.kind === 'agent' ? 'Agent' : 'Member')).join(', ')}` : '';
    }
  }

  function showPeople() {
    people = presencePeople(session.presence.entries());
    renderPresenceList();
    renderAgentPresence();
    for (const entry of mounted.values()) {
      renderViewers(entry);
      if (entry.el?.dataset?.winKind === 'connect-agent') entry.controller?.update?.();
    }
    const agentCount = people.filter(p => p.kind === 'agent').length;
    if (people.length !== remotePeerCount || agentCount !== remoteAgentCount) {
      remotePeerCount = people.length;
      remoteAgentCount = agentCount;
      updateRoomPills();
      syncRoomChat();
    } else renderSessionChip();
    noticeAgentEdits();
    // Follow mode: go to the window someone focused most recently (or follow an active agent)
    let moved = null;
    for (const p of people) {
      if (p.phase === 'focused' && p.path && followed.get(p.device) !== p.path) moved = p;
      followed.set(p.device, p.phase === 'focused' ? p.path : null);
      if (followAgent && p.kind === 'agent' && p.path && followedAgentPath.get(p.device) !== p.path) {
        followedAgentPath.set(p.device, p.path);
        const matchWin = allWindows().find(w => w.id === p.path);
        if (matchWin && localFocusedId !== matchWin.id) {
          localFocusedId = matchWin.id;
          syncWindows();
        } else if (typeof p.path === 'string' && (p.path.startsWith('/shared/') || p.path.startsWith('/src/'))) {
          void openFileInWorkspace(p.path);
        }
      }
    }
    if (followPeers && moved && localFocusedId !== moved.path) {
      localFocusedId = moved.path;
      syncWindows();
    }
    together?.changed();
  }

  // The link that opens this desktop (the invitation to a second screen): UX1's link format
  const pageLinkUrl = () => deepLinkUrl({});
  // Run `cmd` in a shared terminal, opening one if there is none (the tour's "Run it for me")
  async function runInSharedTerminal(cmd: string) {
    const existing = allWindows().find(w => w.kind === 'terminal' && !w.isLocal);
    const id = existing?.id ?? await openTerminal({ shared: true });
    localFocusedId = id;
    syncWindows();
    (await untilMounted(id)).runCommand?.(cmd);
  }
  // Changes whenever a command finishes in a shared terminal (its journal's newest row)
  const lastShellRun = () => (snapshot.journals ?? []).filter(s => String(s?.id).startsWith('sh:'))
    .map(s => s.rows?.at(-1)?.operationId ?? '').join('|');

  function startPresence() {
    announceSelf('online', { summary: 'in workspace' });
    if (!together && !togetherLoading) {
      togetherLoading = true;
      void loadTogether().then(({ mountTogether }) => {
        together = mountTogether({
          session, tabId, shortWho, people: () => people,
          // The connection row lives in the session popover; the chip shows a dot only when it is degraded
          netHost: $('session-network'),
          onNetwork: (summary, degraded) => { networkDegraded = degraded ? summary : null; renderSessionChip(); },
          pageUrl: pageLinkUrl, inviteNote,
          // The sites programs here may reach, as the owner allowed them (egress-approval.ts)
          networkExtras: [egressList],
          // A public log is readable by its host; otherwise nothing is claimed either way
          hostCanRead: () => configuration?.privateLog === false ? true : null,
          isPrivateMode,
          tour: {
            openScene: id => { minimizeWelcome(); return startScene(id); },
            openApp: id => { minimizeWelcome(); return openAppById(id); },
            has: id => Boolean(resolveLauncher(id, launcherContext())),
            runShared: cmd => { minimizeWelcome(); return runInSharedTerminal(cmd); },
            state: () => ({ windows: allWindows(), canWrite: canWrite(), me: shortWho(), shellLast: lastShellRun(), plays }),
          },
        });
        for (const entry of mounted.values()) {
      renderViewers(entry);
      if (entry.el?.dataset?.winKind === 'connect-agent') entry.controller?.update?.();
    }
        together.changed();
      }).catch(err => { togetherLoading = false; console.warn('Together tray failed:', err); });
    }
    session.presence.onChange(showPeople);
    showPeople();
  }

  function activeWindowId(all: PageWindow[]) {
    if (localFocusedId && all.some(w => w.id === localFocusedId)) return localFocusedId;
    return all.findLast(w => !minimized.has(w.id))?.id ?? null;
  }

  // A touch screen's caret goes in a terminal only when the person taps it (touch-wm.ts focusesInput)
  const touchScreen = () => Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches);
  function revealWindow(id: string, { focusInput = false } = {}) {
    const entry = mounted.get(id);
    if (!entry?.el) return;
    entry.el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
    if (focusesInput(focusInput, { touch: touchScreen() })) entry.controller?.focus?.();
  }

  // Shared app windows this visitor chose to open here (a tab, Open, a link), kept across reloads.
  // Others show their latest signed step without loading the app (observed-window.ts).
  const openedHere = rememberedOpens({ storage: () => processStorage?.storage ?? null, viewer: () => session?.publicKeyHex ?? null });
  const refusals = refusalLog();
  mountRefusals({ log: refusals, dismiss: id => session.refusedWrites.dismiss(id), sendAgain: id => session.refusedWrites.sendAgain(id), button: $('sb-refused') as HTMLButtonElement, count: $('refused-count'), list: $('refused-list'), clear: $('refused-clear'), toast });
  const minimized = new Set<string>(); // off stage until focused again (Alt+Shift+H, desktop-a11y.ts)
  let privateWorkspaceHydrated = false;
  const partHere = (win: PageWindow) => partOfWindow(win, { opened: openedHere, inlineApps: INLINE_APP_IDS,
    // Owners and seats are principals (`myDeviceId`), never the device's signing key
    me: [names?.account, myDeviceId()] });
  // What this visitor does with each window: shown (read its state), acting on it (run steps here),
  // Verify. A shown window holds a lease on its topic (demand.ts).
  // Its `verify` takes a target or none.
  const demand = createDemand({ session: () => session as unknown as DemandSession });
  // Pictures signed into others' writes, read only while a summary shows one (previews.ts)
  const signedPictures: NonNullable<Parameters<typeof mountObservedWindow>[2]['previews']> = { list: (topic, options) => sessionPreviews(session).list(topic, options), read: preview => sessionPreviews(session).read(preview) };
  // Trust and provenance (trust-ui.ts): badges, Verify, "Where from?", "What my browser did"
  const desktopTrust = createDesktopTrust({ session: () => session, demand, windows: () => [
    { id: 'os', title: 'Shared terminal commands', target: { topic: 'os/desktop' } },
    ...demand.views(v => v.visible && v.target).map(v => ({ id: v.id, title: mounted.get(v.id)?.titleSpan?.textContent || v.id, target: v.target })),
  ] });
  $('sb-settings')?.before(desktopTrust.trayButton());
  // A compile is claimed as a build of its inputs on the OS topic (build-note.ts), when the line is
  // the compile alone and its run kept its read set; the toast names who claimed the same build.
  let buildsHeld: { session: PageSession; builds: ReturnType<typeof sessionBuilds> } | null = null;
  const buildsNow = () => (buildsHeld?.session === session ? buildsHeld
    : (buildsHeld = { session, builds: sessionBuilds(session, { topic: OS_TOPIC }) })).builds;
  const buildClaims = desktopBuildClaims({
    builds: { key: spec => buildsNow().key(spec), find: key => buildsNow().find(key), built: (...args) => buildsNow().built(...args),
      claims: key => buildsNow().claims(key) },
    image: async () => {
      const view = await session.readView();
      try { return await view.query(OS_TOPIC, { query: 'image' }); } finally { view.release?.(); }
    },
  });
  const windowTarget = (win: PageWindow) => (win.isLocal ? null
    : win.pid ? { topic: win.procTopic ?? processTreeTopic(win.pid) }
    : win.kind === 'gui' ? { topic: 'wm' }
    : null);
  const windowView = (win: PageWindow) => {
    const target = windowTarget(win);
    const existing = demand.get(win.id);
    return existing ? existing.update({ pid: win.pid, target }) : demand.view(win.id, { pid: win.pid, target });
  };
  // Unified OSC 7501 program status registry & Priority Attention Queue (@tendriller/kit/helpers/attention)
  const windowProgramStatuses = new Map<string, { summary: ProgramStatusSummary; updatedAt: number }>();
  let readMarks: ReadMarks = createReadMarks('desktop');
  let watchRootRequestsRef: (() => Promise<void>) | null = null;
  let chatMentions: DesktopChatMentionsHandle | null = null;
  let chatMentionsLoading = false;

  function focusAnyWindow(win: PageWindow) {
    if (win.kind === 'gui') openedHere.add(win.id);
    minimized.delete(win.id);
    localFocusedId = win.id;
    announceSelf('focused', { path: win.id, summary: win.title });
    syncWindows();
    revealWindow(win.id, { focusInput: win.kind === 'terminal' });
    const tracked = windowProgramStatuses.get(win.id)?.summary;
    if (isStickyProgramStatus(tracked)) {
      mounted.get(win.id)?.controller.acknowledgeStatus?.();
    }
  }

  const ensureChatMentions = () => {
    const chat = window.tendril?.chat;
    if (!chat) return;
    if (chatMentions) { chatMentions.attachNow(); return; }
    if (chatMentionsLoading) return;
    chatMentionsLoading = true;
    void loadChatMentions()
      .then(({ mountDesktopChatMentions }) => {
        if (chatMentions) return;
        chatMentions = mountDesktopChatMentions({
          chat,
          getPeople: () => {
            const chatPeople = (chat.snapshot().people ?? []).map(p => ({
              kind: 'human' as const,
              handle: p.handle,
              label: p.handle,
              bio: null,
            }));
            const presenceList = people.map(p => ({
              kind: p.kind,
              handle: p.label,
              label: p.label,
              bio: p.summary,
            }));
            return [...chatPeople, ...presenceList];
          },
          getAgents: () => window.tendril?.agents?.snapshot?.()?.agents ?? [],
          getRelays: () => roomAgent?.relays?.() ?? null,
          getWindows: () => allWindows(),
          listSharedFiles: async () => {
            if (!os) return [];
            const entries = await os.tree('/shared').walk(3);
            return entries.filter(e => e.kind === 'file').map(e => ({ path: e.path, size: e.size }));
          },
        });
      })
      .catch(warnOn('Loading chat mention autocomplete'))
      .finally(() => { chatMentionsLoading = false; });
  };

  const markChatRead = (atMs?: number) => {
    const chat = window.tendril?.chat;
    if (!chat) return;
    const snap = chat.snapshot();
    const room = snap.room || 'main';
    let latest = atMs ?? 0;
    for (const msg of snap.messages ?? []) {
      if (typeof msg.at === 'number' && msg.at > latest) latest = msg.at;
    }
    readMarks.markRead(`chat:${room}`, latest || Date.now());
  };

  const ATTENTION_CAT: Readonly<Record<AttentionSeverity, string>> = {
    blocked: 'Blocked',
    error: 'Error',
    approval: 'Approval',
    mention: 'Mention',
    orphan: 'Update',
    done: 'Done',
  };

  const handleWindowProgramStatus = (winId: string, summary: ProgramStatusSummary): void => {
    const prev = windowProgramStatuses.get(winId);
    const prevState = prev?.summary.state ?? null;
    const prevProgress = prev?.summary.primary?.progress;
    const nextState = summary?.state && summary.state !== 'idle' ? summary.state : null;
    if (!nextState) {
      if (!prev) return;
      windowProgramStatuses.delete(winId);
    } else {
      const sameSignal = prev
        && prev.summary.state === nextState
        && prev.summary.primary?.msg === summary.primary?.msg
        && prev.summary.primary?.kind === summary.primary?.kind;
      windowProgramStatuses.set(winId, { summary, updatedAt: sameSignal ? prev.updatedAt : Date.now() });
    }
    renderAttentionPill();
    if (prevState !== nextState || prevProgress !== summary?.primary?.progress) {
      syncWindows();
    }
  };

  interface DesktopAttentionEntry {
    readonly item: AttentionItem;
    readonly icon: string;
    readonly run: () => unknown;
  }

  function collectAttentionEntries(): DesktopAttentionEntry[] {
    const entries: DesktopAttentionEntry[] = [];
    const wins = allWindows();

    // 1. Live OSC 7501 window statuses (`blocked`, `error`, `done`)
    for (const win of wins) {
      const tracked = windowProgramStatuses.get(win.id);
      const state = tracked?.summary.state;
      if (!tracked || (state !== 'blocked' && state !== 'error' && state !== 'done')) continue;
      const primary = tracked.summary.primary;
      const winName = displayTitle(win);
      const progName = primary?.app || winName;
      const title = state === 'blocked'
        ? `${progName} · ${blockedKindLabel(primary?.kind)}`
        : state === 'error'
          ? `${progName} · Error`
          : `${progName} · Done`;
      const summaryText = primary?.msg || primary?.title || (state === 'blocked' ? 'Waiting for input' : state === 'error' ? 'Program reported an error' : 'Completed');
      entries.push({
        icon: iconKey(win),
        item: {
          id: `win:${win.id}:${state}`,
          severity: state,
          kind: state === 'blocked' ? (primary?.kind ?? 'question') : 'status',
          source: winName,
          title,
          summary: summaryText,
          timestampMs: tracked.updatedAt,
          unread: true,
          ...(primary?.progress !== undefined ? { progress: primary.progress } : {}),
        },
        run: () => { minimizeWelcome(); focusAnyWindow(win); },
      });
    }

    // 2. Pending `/dev/http` network egress prompts on waiting shared processes
    if (!herePlace()) {
      for (const proc of sharedProcesses()) {
        if (proc.status !== 'waiting') continue;
        const exchanges = (proc as { exchanges?: readonly { url?: string; n?: number }[] }).exchanges;
        const pendingExchange = Array.isArray(exchanges) ? exchanges.find(ex => ex.n === 0 && typeof ex.url === 'string') : undefined;
        const reqUrl = pendingExchange?.url ?? (proc as { frame?: { request?: { url?: string } } }).frame?.request?.url ?? null;
        if (!reqUrl) continue;
        let host = 'network';
        try { host = new URL(reqUrl).host || 'network'; } catch { host = 'network'; }
        const prog = String(proc.argv?.[0] ?? proc.pid ?? 'program').split('/').pop() || 'program';
        const procWin = wins.find(w => !w.isLocal && w.pid === proc.pid);
        entries.push({
          icon: procWin ? iconKey(procWin) : 'globe',
          item: {
            id: `net:${proc.pid}:${host}`,
            severity: 'approval',
            kind: 'network',
            source: prog,
            title: `Allow network access (${host})`,
            summary: `${prog} is waiting on /dev/http`,
            unread: true,
          },
          run: () => {
            minimizeWelcome();
            if (procWin) focusAnyWindow(procWin);
            const nudged = egress?.nudge?.();
            if (!nudged?.activeCount) void egress?.showApprovals?.();
          },
        });
      }
    }

    // 3. Pending `sudo` / package root votes
    const myPrincipals = [names?.account, myDeviceId()].filter(Boolean) as string[];
    const nowMs = Date.now();
    for (const req of snapshot.sudo ?? []) {
      if (!req || req.status !== 'voting' || req.executed) continue;
      if (typeof req.deadlineMs === 'number' && req.deadlineMs <= nowMs) continue;
      const ballots = req.ballots ?? {};
      if (myPrincipals.some(p => Object.hasOwn(ballots, p))) continue;
      const cmdPreview = Array.isArray(req.argv) ? req.argv.slice(0, 3).join(' ') : 'root command';
      const who = req.requestedBy?.user || 'A member';
      entries.push({
        icon: 'shield',
        item: {
          id: `sudo:${req.id}`,
          severity: 'approval',
          kind: 'permission',
          source: who,
          title: `Approve root request · ${cmdPreview}`,
          summary: `${who} asked for approval`,
          unread: true,
        },
        run: () => { void watchRootRequestsRef?.().catch(reportError); },
      });
    }

    // 4. Unread Room Chat mentions, replies & open asks tracked with `createReadMarks`
    if (sharedScope() && window.tendril?.chat) {
      const snap = window.tendril.chat.snapshot();
      const room = snap.room || 'main';
      const scope = `chat:${room}`;
      const pingSet = new Set(snap.pingIds ?? []);
      const selfHandle = (snap.userHandle || '').trim().toLowerCase();
      const mentionRe = selfHandle
        ? new RegExp(`(?:^|\\s)@${selfHandle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'iu')
        : null;
      let chatItemsAdded = 0;
      for (const msg of snap.messages ?? []) {
        if (msg.isSelf) continue;
        const isPing = pingSet.has(msg.id);
        const isUnread = readMarks.isUnread(scope, msg.at);
        const hasOpenAsk = Boolean(msg.ask && !msg.ask.decision && msg.ask.forMe !== false);
        const mentionsMe = Boolean(
          selfHandle && (
            msg.toHandles?.some(h => h.toLowerCase() === selfHandle || h.toLowerCase() === 'all')
            || mentionRe?.test(msg.text)
          ),
        );
        if (hasOpenAsk && (isPing || isUnread)) {
          chatItemsAdded++;
          entries.push({
            icon: 'chat',
            item: {
              id: `chat:ask:${msg.id}`,
              severity: 'approval',
              kind: msg.ask?.kind === 'question' ? 'question' : 'review',
              source: msg.senderHandle ? `@${msg.senderHandle}` : 'Chat',
              title: msg.ask?.title || 'Question in Room Chat',
              summary: msg.senderHandle ? `From @${msg.senderHandle}` : 'Room Chat',
              ...(typeof msg.at === 'number' ? { timestampMs: msg.at } : {}),
              unread: true,
            },
            run: () => { markChatRead(msg.at); renderAttentionPill(); openChat(); },
          });
        } else if (isPing || (isUnread && mentionsMe)) {
          chatItemsAdded++;
          entries.push({
            icon: 'chat',
            item: {
              id: `chat:mention:${msg.id}`,
              severity: 'mention',
              kind: 'message',
              source: msg.senderHandle ? `@${msg.senderHandle}` : 'Chat',
              title: msg.senderHandle ? `@${msg.senderHandle} in Chat` : 'Mention in Chat',
              summary: msg.text.replace(/\s+/gu, ' ').trim().slice(0, 96),
              ...(typeof msg.at === 'number' ? { timestampMs: msg.at } : {}),
              unread: true,
            },
            run: () => { markChatRead(msg.at); renderAttentionPill(); openChat(); },
          });
        }
      }
      if (chatItemsAdded === 0 && pingSet.size > 0) {
        entries.push({
          icon: 'chat',
          item: {
            id: `chat:pings:${room}`,
            severity: 'mention',
            kind: 'message',
            source: 'Chat',
            title: `${pingSet.size} unread mention${pingSet.size === 1 ? '' : 's'} in Chat`,
            summary: 'Open Room Chat',
            unread: true,
          },
          run: () => { markChatRead(); renderAttentionPill(); openChat(); },
        });
      }
    }

    const byId = new Map(entries.map(e => [e.item.id, e]));
    return rankAttentionItems(entries.map(e => e.item))
      .map(item => byId.get(item.id))
      .filter((entry): entry is DesktopAttentionEntry => Boolean(entry));
  }

  function renderAttentionPill(): void {
    const btn = $('sb-attention');
    const textEl = $('sb-attention-text');
    if (!btn || !textEl) return;
    const ranked = collectAttentionEntries();
    const summary = summarizeAttention(ranked.map(e => e.item));
    if (summary.total === 0) {
      btn.hidden = true;
      delete btn.dataset.severity;
      return;
    }
    const label = attentionBadgeText(summary);
    textEl.textContent = label;
    btn.dataset.severity = summary.top?.severity ?? 'done';
    btn.title = summary.top
      ? `${summary.top.title}${summary.top.summary ? ` — ${summary.top.summary}` : ''} · Click to open attention queue`
      : 'Needs attention';
    btn.setAttribute('aria-label', `${label}${summary.top ? `: ${summary.top.title}` : ''}`);
    btn.hidden = false;
  }

  function paletteAttentionItems(): PaletteItem[] {
    return collectAttentionEntries().map(({ item, icon, run }) => ({
      cat: ATTENTION_CAT[item.severity],
      icon,
      label: item.title,
      hint: item.summary || item.source,
      tone: item.severity,
      run,
    }));
  }

  const scheduleShellWarm: DesktopContext['scheduleShellWarm'] = (branch = null, options = undefined) => {
    shellWarmer?.(branch, options);
  };

  let demoAssetsPrefetched = false;
  function scheduleDemoAssetPrefetch() {
    if (demoAssetsPrefetched || document.hidden || savesData()) return;
    demoAssetsPrefetched = true;
    const run = () => {
      if (document.hidden || savesData()) { demoAssetsPrefetched = false; return; }
      for (const id of ['fifteen']) void builtin(id).catch(warnOn('Demo asset prefetch'));
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2_500 });
    else setTimeout(run, 800);
  }

  const aheadTrials = createAheadTrials();

  const mountShellBody = createShellWindowMounter({
    OS_TOPIC,
    activity,
    get admissionCache() { return admissionCache; },
    allWindows: () => allWindows(),
    backgroundError,
    buildClaims,
    bytesToBase64,
    canWrite,
    get classifyEffectCommand() { return classifyEffectCommand; },
    command,
    get configuration() { return configuration; },
    get createTerminalWidget() { return createTerminalWidget; },
    desktopTrust,
    ensureLocalSandboxBranch,
    focusAnyWindow,
    get foregroundArgv() { return foregroundArgv; },
    getLive: () => live,
    getOs: () => os,
    getPrefetchProcess: () => prefetchProcess,
    getSession: () => session,
    getShellWarmer: () => shellWarmer,
    getSnapshot: () => snapshot,
    loadPkgRegistry,
    localJob,
    localWindows,
    mountTuiBody: (...args) => mountTuiBody(...args),
    normalizeMountPath,
    nudgeEgress: () => {
      if (snapshot?.trees) egress?.setTrees?.(snapshot.trees);
      const curOwner = names?.account || myDeviceId();
      if (curOwner) egress?.setOwner?.(curOwner);
      return egress?.nudge?.() ?? { ready: false, activeCount: 0 };
    },
    openBrowserUrl: (url, options) => openBrowserUrl(url, options),
    openFileInWorkspace: path => openFileInWorkspace(path),
    onProgramStatus: handleWindowProgramStatus,
    procOf: (...args) => procOf(...args),
    get processTreeTopic() { return processTreeTopic; },
    progress,
    reportError,
    get roomProcessPermissions() { return roomProcessPermissions; },
    scheduleShellWarm,
    aheadTrials,
    previewLaunch: (win, updates, selectProcess) =>
      simulateSubmission(win.isLocal ? 'private' : 'shared', { updates, selectProcess } as Simulation, win),
    startProcApp: (name, options, report) => startProcApp(name, options, report as Report),
    submitLocalProcBatch,
    submitShared,
    syncWindows: () => syncWindows(),
    get terminalJobUpdates() { return terminalJobUpdates; },
    wheelNames,
    myAccount,
    accountName,
  });

  const mountProcsBody = createProcsWindowMounter({
    allWindows: () => allWindows(),
    command,
    forkProcWindow,
    // The room's running index: a shared process no window shows is listed without reading its tree
    runningIndex: () => (herePlace() ? [] : sharedScope() || !isPrivateFirstDemo() ? snapshot.wm?.running ?? [] : []),
    unlistedCount: () => (herePlace() ? 0 : sharedScope() || !isPrivateFirstDemo() ? snapshot.wm?.unlisted ?? 0 : 0),
    // Show all: Process Manager asks to read every process tree (never automatic: dac39cc6)
    showingAll: () => showAllProcesses,
    setShowAll: async (on, { refresh = true } = {}) => {
      showAllProcesses = Boolean(on);
      if (refresh) await live.refresh();
    },
    openRunningWindow: async entry => {
      const args = reopenWindowArgs(entry, crypto.randomUUID().slice(0, 5));
      localFocusedId = args.id;
      await wmCommand('openWindow', args);
    },
    getLive: () => live,
    localJob,
    localProcesses: () => localProcesses(),
    procRunning,
    reportError,
    sharedProcesses: () => (herePlace() ? [] : sharedProcesses()),
    myAccount,
    accountName,
    submitShared,
  });

  const allWindows = (): PageWindow[] => [
    ...(herePlace() || (isPrivateFirstDemo() && !sharedScope()) ? [] : (snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false }))),
    ...[...localWindows.values()].filter(w => (w.forkId ?? null) === herePlace()).map(w => ({ ...w, isLocal: true })),
  ];
  // Windows of the place not shown (the shared computer while in a private fork, or that fork): kept
  // as they are, out of sight
  const parkedIds = () => new Set([...(herePlace() ? snapshot.wm?.list ?? [] : []), ...[...localWindows.values()].filter(w => (w.forkId ?? null) !== herePlace())].map(w => w.id));
  let mruWindowIds: string[] = [];
  let stageSlots: string[] = []; // explicit visual left/right ordering for drag-to-swap & tab-drop
  const knownWinIds = new Set<string>();
  const touchMru = (id: string | null | undefined) => {
    if (!id) return;
    mruWindowIds = [id, ...mruWindowIds.filter(x => x !== id)].slice(0, 24);
  };
  let dragWinId: string | null = null;
  function clearDrop(el: HTMLElement) {
    el.classList.remove('drag-over');
    delete el.dataset.dropSide;
  }
  function finishDrag() {
    dragWinId = null;
    document.body.classList.remove('wm-dragging');
    for (const el of desktop.querySelectorAll('.drag-over')) clearDrop(el);
  }
  function dropSide(el: HTMLElement, x: number) {
    return tileDropSide(x, el.getBoundingClientRect(), getComputedStyle(desktop).getPropertyValue('--split-left'),
      desktop.classList.contains('layout-single') && !narrow());
  }
  function placeWindowIntoSlot(sourceId: string, targetId: string, side = '') {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const all = allWindows();
    const activeIds = new Set(all.map(w => w.id));
    if (!activeIds.has(sourceId) || !activeIds.has(targetId)) return;
    const current = stageSlots.filter(id => activeIds.has(id)).slice(0, 2);
    const srcIdx = current.indexOf(sourceId);
    const dstIdx = current.indexOf(targetId);
    minimized.delete(sourceId);
    if (side) {
      stageSlots = side === 'left' ? [sourceId, targetId] : [targetId, sourceId];
    } else if (srcIdx >= 0 && dstIdx >= 0) {
      const src = current[srcIdx];
      const dst = current[dstIdx];
      if (src !== undefined && dst !== undefined) {
        current[srcIdx] = dst;
        current[dstIdx] = src;
      }
      stageSlots = current;
    } else if (dstIdx >= 0) {
      current[dstIdx] = sourceId;
      stageSlots = current;
    } else {
      stageSlots = [sourceId, targetId];
    }
    localFocusedId = sourceId;
    localLayout = 'grid';
    mounted.get(sourceId)?.el?.classList.remove('wide');
    mounted.get(targetId)?.el?.classList.remove('wide');
    touchMru(sourceId);
    syncWindows();
    requestAnimationFrame(() => {
      for (const id of stageSlots) mounted.get(id)?.controller?.fit?.();
    });
  }
  let lastNavSig = '';
  let lastStage: string[] = [];
  let lastFocused: string | null = null;
  let readsRoom: boolean | null = null;
  // A shared window someone else opens (an app, a fork, a take-over) takes a stage place only when
  // one is free or held by someone else's window this person is not using: the focused one, one they play in,
  // or one focused or typed into lately (stage-arrivals.ts). Otherwise it waits in the taskbar,
  // minimized until shown, and one notice says who opened what. Windows this person opens, and
  // links they follow (both focus the window), take the stage as before. Arrivals count only once
  // the room's windows have loaded, and only for windows this page never listed before. Admission
  // is a load too: the windows that were in the room before this person could read it are caught
  // up with, not news. They fill free places and the rest wait in the taskbar without a notice.
  // Catching up starts when the room becomes readable and ends with the first look at its windows
  // (in a room with none yet, the first window to come is caught up with too).
  let arrivalsLive = false, catchingUp = false;
  const everListed = new Set<string>();
  const focusedAt = new Map<string, number>();
  const inputAt = new Map<string, number>();
  const noticedArrivals = new Set<string>();
  for (const type of ['keydown', 'pointerdown']) {
    desktop?.addEventListener(type, event => {
      const id = (event.target as Partial<Element> | null)?.closest?.('.wm-window')?.dataset?.winId;
      if (id) inputAt.set(id, performance.now());
    }, true);
  }
  const ownWindow = (win: PageWindow) => win.isLocal || !win.owner || myKeys().has(win.owner);
  const playingIn = (win: PageWindow | null | undefined) => Array.isArray(win?.seats) && win.seats.some(seat => seat && myKeys().has(seat.author));
  // One notice at a time: arrivals while it shows join it ("Ada opened Chess and 1 more")
  let arrivalToast: ReturnType<typeof toast> | null = null;
  let arrivalsNoticed: PageWindow[] = [];
  function noticeArrivals(waiting: PageWindow[]) {
    const fresh = waiting.filter(win => !noticedArrivals.has(win.id));
    if (!fresh.length) return;
    for (const win of fresh) noticedArrivals.add(win.id);
    arrivalsNoticed = arrivalToast?.element.isConnected ? [...arrivalsNoticed, ...fresh] : fresh;
    arrivalToast?.dismiss();
    const latest = arrivalsNoticed.at(-1) as PageWindow;
    const who = people.find(p => p.device === latest.owner)?.label || keyName(latest.owner, { me: myPrincipal() });
    arrivalToast = toast(arrivalNotice(who, displayTitle(latest), arrivalsNoticed.length), { tone: 'info', actions: [{ text: 'Show', id: 'show-arrival',
      onClick: () => {
        const win = allWindows().find(w => w.id === latest.id);
        if (win) focusAnyWindow(win);
      } }] });
  }
  function syncWindows(changedTopics: ReadonlySet<string> | null = null) {
    const topics = changedTopics instanceof Set ? changedTopics : null;
    const all = allWindows();
    const activeIds = new Set(all.map(w => w.id));
    const parked = parkedIds();
    const newlyArrived: PageWindow[] = [];
    for (const w of all) {
      if (!knownWinIds.has(w.id)) {
        knownWinIds.add(w.id);
        newlyArrived.push(w);
      }
    }
    // A window this visitor just opened (a click or key moments ago), not a room loading or a peer's window.
    if (newlyArrived.length && lastNavSig && navigator.userActivation?.isActive) sound('open');
    for (const id of [...knownWinIds]) {
      if (!activeIds.has(id) && !parked.has(id)) knownWinIds.delete(id);
    }
    mruWindowIds = mruWindowIds.filter(id => activeIds.has(id));
    stageSlots = stageSlots.filter(id => activeIds.has(id));

    const layout = localLayout;
    const narrowViewport = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 860px)')?.matches;
    // Someone else's new windows: a free or idle stage place, else the taskbar with a notice
    const reads = session?.can?.('read') !== false;
    if (readsRoom === false && reads) catchingUp = true;
    readsRoom = reads;
    const caughtUp = catchingUp || !reads;
    const live = arrivalsLive ? newlyArrived.filter(w => !everListed.has(w.id)) : [];
    const theirs = live.filter(w => !ownWindow(w) && w.id !== localFocusedId);
    let arrivedStage = null;
    if (theirs.length) {
      const now = performance.now();
      const arrivedIds = new Set(newlyArrived.map(w => w.id));
      const before = all.filter(w => !arrivedIds.has(w.id));
      const was = activeWindowId(before);
      const places = layout === 'focus' || narrowViewport || mounted.get(was ?? '')?.el?.classList.contains('wide') ? 1 : 2;
      const inUse = (id: string) => windowInUse({ now, playing: playingIn(before.find(w => w.id === id)), focusedAt: focusedAt.get(id) ?? -Infinity,
        inputAt: inputAt.get(id) ?? -Infinity });
      const mine = (id: string) => before.some(w => w.id === id && ownWindow(w));
      let stage = lastStage.filter(id => before.some(w => w.id === id));
      const waiting: PageWindow[] = [];
      for (const win of live) {
        // A link this person follows focuses its window
        const place = arrivalPlace({ id: win.id, own: ownWindow(win), followed: win.id === localFocusedId, caughtUp, stage, places, focused: was, inUse, mine });
        // Off stage until shown (minimized: the stage's fallback focus passes it by too)
        if (!place.stage) {
          minimized.add(win.id);
          if (place.notice) waiting.push(win);
          continue;
        }
        stage = place.replaces ? stage.map(id => id === place.replaces ? win.id : id) : [...stage, win.id];
      }
      noticeArrivals(waiting);
      arrivedStage = stage;
    }
    for (const w of newlyArrived) {
      everListed.add(w.id);
      if (!minimized.has(w.id)) touchMru(w.id);
    }
    if (catchingUp && reads && all.some(w => !w.isLocal)) catchingUp = false;
    const focused = activeWindowId(all);
    if (focused) touchMru(focused);
    // When this person last had each window focused (one they chose, not the stage's fallback)
    const chosen = focused && focused === localFocusedId ? focused : null;
    if (lastFocused && lastFocused !== chosen) focusedAt.set(lastFocused, performance.now());
    if (chosen) focusedAt.set(chosen, performance.now());
    lastFocused = chosen;
    const focusedWide = Boolean(focused && mounted.get(focused)?.el?.classList.contains('wide'));
    const maxVisible = (layout === 'focus' || narrowViewport || focusedWide) ? 1 : 2;
    const stageOrder: string[] = [];
    const arrivedOnStage = newlyArrived.filter(w => !minimized.has(w.id)).map(w => w.id);
    // Only someone else's windows arrived: the places stage-arrivals.ts gave them, never one in use
    if (arrivedStage && arrivedOnStage.length && arrivedOnStage.every(id => theirs.some(w => w.id === id)) && maxVisible === 2) {
      stageSlots = arrivedStage.slice(0, 2);
    } else if (arrivedOnStage.length > 0 && maxVisible === 2) {
      // A brand-new window this person opened (or the room loading) goes on stage alongside the focused window.
      const latestNew = arrivedOnStage.at(-1);
      if (latestNew && latestNew !== focused && focused) {
        stageSlots = [focused, latestNew];
      } else if (latestNew) {
        stageSlots = [latestNew, ...stageSlots.filter(id => id !== latestNew)].slice(0, 2);
      }
    }
    // Preserve explicit left/right slot positions if the focused window is already in `stageSlots`
    if (maxVisible === 2 && focused && stageSlots.length === 2 && stageSlots.includes(focused)) {
      stageOrder.push(...stageSlots);
    } else {
      // Focus moving to a window off stage keeps the one this person is using beside it (a game they play in)
      const usedAt = performance.now();
      const using = (id: string) => windowInUse({ now: usedAt, playing: playingIn(all.find(w => w.id === id)),
        focusedAt: focusedAt.get(id) ?? -Infinity, inputAt: inputAt.get(id) ?? -Infinity });
      const slots = [...stageSlots].sort((x, y) => Number(using(y)) - Number(using(x)));
      for (const id of [focused, ...slots, ...mruWindowIds, ...all.map(w => w.id).reverse()]) {
        if (id && activeIds.has(id) && !stageOrder.includes(id) && (id === focused || !minimized.has(id))) {
          stageOrder.push(id);
          if (stageOrder.length >= maxVisible) break;
        }
      }
      if (maxVisible === 2) stageSlots = [...stageOrder];
    }
    // Welcome belongs to this visitor. Keep the room's layout and task list
    // current without acquiring window leases or joining viewer groups.
    const readingWelcome = !$('welcome').hidden;
    const welcomeState = welcomeTabState();
    const visibleIds = new Set<string>(readingWelcome ? [] : stageOrder);
    // What this person sees: nothing is on stage while they read Welcome
    lastStage = [...visibleIds];
    // From the first look at the room's shared windows on, a new one is someone's arrival
    if (workspaceReady) arrivalsLive = true;

    desktop.classList.toggle('layout-focus', layout === 'focus' || narrowViewport);
    desktop.classList.toggle('layout-single', visibleIds.size <= 1);
    if ($('follow-toggle')) {
      $('follow-toggle').textContent = followPeers ? 'Follow: On' : 'Follow: Off';
      $('follow-toggle').setAttribute('aria-pressed', String(followPeers));
    }
    $('empty-hint').hidden = stageOrder.length > 0 && !forceTour;
    if ($('close-tour')) $('close-tour').hidden = true;
    if ($('workspace-inspector').open) renderInspector(all.find(w => w.id === focused));

    const navSig = `${welcomeState}:${workspaceReady}:${focused ?? ''}|${stageOrder.join(',')}|${all.map(w => {
      const st = windowProgramStatuses.get(w.id)?.summary;
      return `${w.id}:${w.isLocal ? 'L' : 'S'}:${w.title}:${w.appName}:${w.pid}:${minimized.has(w.id)}:${st?.state ?? ''}:${st?.primary?.progress ?? ''}`;
    }).join('\n')}`;
    if (navSig !== lastNavSig) {
      lastNavSig = navSig;
      const bindDrag = (tab: HTMLElement, win: PageWindow) => {
        tab.draggable = true;
        tab.ondragstart = ev => {
          dragWinId = win.id;
          ev.dataTransfer?.setData('text/chronolog-win', win.id);
          if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
        };
        tab.ondragend = finishDrag;
        tab.ondragover = ev => {
          if (dragWinId && dragWinId !== win.id) ev.preventDefault();
        };
        tab.ondrop = ev => {
          const src = ev.dataTransfer?.getData('text/chronolog-win') || dragWinId;
          if (src && src !== win.id) {
            ev.preventDefault();
            placeWindowIntoSlot(src, win.id);
          }
        };
      };
      const reconnecting = !workspaceReady && !all.length && lastWindows.length > 0;
      renderTasks($('window-tabs'), reconnecting ? lastWindows : all, {
        reconnecting, focused: reconnecting ? restoreFocus : focused, visibleIds, minimized,
        running: win => procRunning(procOf(win)), bindDrag: bindDrag as Parameters<typeof renderTasks>[2]['bindDrag'],
        welcomeState,
        statusOf: win => windowProgramStatuses.get(win.id)?.summary ?? null,
        select(id) {
          minimizeWelcome();
          if (reconnecting) { restoreFocus = id; return; }
          const current = allWindows().find(w => w.id === id);
          if (current) focusAnyWindow(current);
        },
        sharedScope, createTerminal: shared => {
          minimizeWelcome();
          void openTerminal({shared, forceNew: true}).catch(reportError);
        },
      });
    }

    for (const [id, entry] of mounted.entries()) {
      if (parked.has(id)) {
        if (entry.shown !== false) { entry.shown = false; entry.el.hidden = true; entry.controller.visibility?.(false); }
      } else if (!activeIds.has(id)) {
        demand.get(id)?.close();
        entry.controller.destroy?.();
        entry.presenceUi?.destroy();
        entry.processGroup?.close();
        entry.group?.close();
        removeWindowAnimated(entry.el);
        processHistories.delete(id);
        windowProgramStatuses.delete(id);
        mounted.delete(id);
        // A drag whose source is gone gets no `dragend`
        if (dragWinId === id) finishDrag();
      }
    }
    renderAttentionPill();

    for (const win of all) {
      // Made below when this is a new window
      let entry = mounted.get(win.id) as MountedWindow;
      const isNew = !entry;
      // The window list and history live in the room snapshot. A spectator
      // need not load every iframe to see the tabs. Keep existing controllers
      // alive for pending saves, and let background package providers run.
      if (!entry && !win.pkg && readingWelcome && !win.isLocal && win.id !== localFocusedId) continue;
      if (!entry && win.kind === 'gui' && !win.pkg && !visibleIds.has(win.id)) continue;
      if (!entry) {
        const el = document.createElement('section');
        el.className = `wm-window ${win.isLocal ? 'local' : 'shared'}`;
        el.dataset.winId = win.id;
        el.tabIndex = -1;
        el.dataset.winKind = win.kind;
        if (win.appName) el.dataset.appName = win.appName;
        if (win.pid) el.dataset.pid = win.pid;
        el.addEventListener('pointerdown', () => {
          if (localFocusedId !== win.id) focusAnyWindow(win);
        }, true);

        const titlebar = document.createElement('div');
        titlebar.className = 'wm-titlebar';
        titlebar.draggable = true;
        titlebar.title = 'Drag onto the other pane to swap · double-click to maximize';
        titlebar.ondragstart = ev => {
          if ((ev.target as Element).closest('button')) { ev.preventDefault(); return; }
          dragWinId = win.id;
          document.body.classList.add('wm-dragging');
          ev.dataTransfer?.setData('text/chronolog-win', win.id);
          if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
        };
        titlebar.ondragend = finishDrag;
        el.addEventListener('dragover', ev => {
          const src = dragWinId || ev.dataTransfer?.types?.includes('text/chronolog-win');
          if (!src || dragWinId === win.id) return;
          ev.preventDefault();
          const side = dropSide(el, ev.clientX);
          if (side) el.dataset.dropSide = side;
          else delete el.dataset.dropSide;
          el.classList.add('drag-over');
        });
        el.addEventListener('dragleave', ev => {
          if (!el.contains(ev.relatedTarget as Node)) clearDrop(el);
        });
        el.addEventListener('drop', ev => {
          const side = dropSide(el, ev.clientX);
          clearDrop(el);
          const src = ev.dataTransfer?.getData('text/chronolog-win') || dragWinId;
          if (src && src !== win.id) {
            ev.preventDefault();
            placeWindowIntoSlot(src, win.id, side);
          }
        });
        const titleSpan = document.createElement('span');
        titleSpan.className = 'wm-title';
        titleSpan.textContent = displayTitle(win);
        // Workspace tools are local windows over the shared drive: no scope tag.
        const tool = ['connect-agent', 'file-explorer', 'live-preview', 'shared-browser', 'forks-gallery', 'procs', 'puzzles'].includes(win.kind);
        const badge = document.createElement('span');
        badge.className = `wm-badge ${win.isLocal ? 'local' : 'shared'}`;
        badge.textContent = win.isLocal ? 'Local' : 'Shared';
        const modeInfo = currentMode();
        const scopeTitle = win.isLocal
          ? 'Local · saved in this browser only; nobody else sees this window'
          : `Shared · everyone in this ${modeInfo.kind === 'shared-link' ? 'Invite-only Shared VM' : 'Public Shared VM'} sees this window`;
        badge.title = scopeTitle;
        badge.hidden = tool;
        // A shared window's live group: drafts, cursors and previews go to whoever else has it open
        let group = null;
        if (!win.isLocal && !tool) {
          try { group = joinWindowGroup(session, { id: win.id }); } catch (error) { backgroundError(error, 'Joining window signals'); }
        }
        let processGroup = null;
        if (!win.isLocal && !tool && win.pid && ['tui', 'canvas', 'view', 'terminal', 'notebook'].includes(win.kind)) {
          try { processGroup = joinProcessGroup(session, processGroupRoot(win.pid, snapshot.trees?.[win.procTopic as string], win.procTopic)); } catch (error) { backgroundError(error, 'Joining process signals'); }
        }
        const viewersEl = document.createElement('span');
        viewersEl.className = 'wm-viewers';
        viewersEl.hidden = true;

        const syncPill = document.createElement('button');
        syncPill.type = 'button';
        syncPill.className = 'wm-sync-pill';
        syncPill.hidden = true;
        syncPill.title = 'Process input and delivery status';
        // A refused input stays on the pill until clicked; otherwise a click sends what waits
        syncPill.onclick = () => {
          const controller = mounted.get(win.id)?.controller;
          if (controller?.dismissRefusal?.()) return;
          void controller?.flush?.({ done: true });
        };
        const onSyncStatus = (st: WindowStatus) => {
          syncPill.hidden = !st?.text;
          if (!st) return;
          syncPill.textContent = st.text;
          syncPill.dataset.phase = st.phase;
          const hint = st.refused ? 'Dismiss this notice' : st.heldLine ? 'This line is on your device. Press Enter to run it.' :
            st.canFlushNow ? 'Submit the current draft' : '';
          syncPill.title = hint ? `${st.text} · ${hint}` : st.text;
          // Sending only part of a line is different from pressing Enter.
          syncPill.disabled = !st.canFlushNow && !st.refused;
        };

        let forkBtn: HTMLButtonElement | null = null;
        let forkNotice: HTMLElement | null = null;
        if (!tool) {
          forkNotice = document.createElement('p');
          forkNotice.className = 'cterm-meta pane-row';
          forkNotice.dataset.processForkStatus = '';
          forkNotice.setAttribute('role', 'status');
          forkNotice.style.cssText = 'margin:0;padding:.4rem .65rem';
          forkNotice.hidden = true;
          forkBtn = document.createElement('button');
          forkBtn.type = 'button';
          forkBtn.textContent = 'Fork';
          forkBtn.dataset.action = 'fork';
          forkBtn.hidden = true;
          const button = forkBtn, notice = forkNotice;
          forkBtn.onclick = async () => {
            const run = mounted.get(win.id)?.forkRun;
            if (!run) return;
            notice.hidden = true;
            button.disabled = true;
            button.dataset.busy = '1';
            try {
              await run();
            } catch (caught) {
              const error = caught as { message?: string } | null | undefined;
              // A refusal in plain words (the OS's, or the page service's: refused-writes.ts)
              const plain = friendlyError(error);
              // The test matched it.
              const service = /^[A-Za-z_:]+$/u.test(error?.message ?? '') ? refusalWords((error as { message: string }).message) : null;
              notice.textContent = plain ? `${plain.title} ${plain.next}` : service ? `${service.title} ${service.next}` : error?.message ?? String(error);
              notice.hidden = false;
            } finally {
              delete button.dataset.busy;
              renderFork(win);
            }
          };
        }
        const minBtn = document.createElement('button');
        minBtn.type = 'button';
        minBtn.textContent = '—';
        minBtn.dataset.action = 'minimize';
        minBtn.title = 'Minimize to taskbar';
        minBtn.setAttribute('aria-label', 'Minimize window');
        minBtn.onclick = () => minimizeWindow(win.id);
        const maxBtn = document.createElement('button');
        maxBtn.type = 'button';
        maxBtn.dataset.action = 'maximize';
        maxBtn.title = 'Maximize';
        maxBtn.setAttribute('aria-label', 'Maximize');
        const toggleMaximize = () => {
          localFocusedId = win.id;
          localLayout = localLayout === 'focus' ? 'grid' : 'focus';
          syncWindows();
          requestAnimationFrame(() => mounted.get(win.id)?.controller?.fit?.());
        };
        maxBtn.onclick = toggleMaximize;
        titlebar.ondblclick = ev => {
          if ((ev.target as Element).closest('button')) return;
          toggleMaximize();
        };
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '';
        closeBtn.dataset.action = 'close';
        closeBtn.title = 'Close window';
        closeBtn.setAttribute('aria-label', 'Close window');
        closeBtn.onclick = async () => {
          const clicked = entry.closeWindow;
          entry.closing = true;
          closeBtn.disabled = true;
          closeBtn.setAttribute('aria-busy', 'true');
          closeBtn.title = 'Waiting for saves before closing';
          try {
            await mounted.get(win.id)?.controller?.flush?.({ requireSaved: true });
            // Set each time the window renders.
            await closeWindowAndProcess(clicked as PageWindow);
            if (win.isLocal) renderStatus();
          } catch (error) { reportError(error); }
          finally {
            entry.closing = false;
            closeBtn.removeAttribute('aria-busy');
            closeBtn.title = 'Close window';
            syncWindows();
          }
        };

        // A shared window's link lands a friend in it: copy it, or scan its QR code on a phone
        let inviteBtn = null;
        if (!win.isLocal && !tool) {
          inviteBtn = document.createElement('button');
          inviteBtn.type = 'button';
          inviteBtn.textContent = 'Share';
          inviteBtn.dataset.action = 'invite';
          inviteBtn.title = 'Invite someone: copy a link that opens this window';
          inviteBtn.onclick = () => void loadInvite().then(({ showInvite }) => showInvite({ url: windowLinkUrl(win.id), title: displayTitle(win), note: inviteNote() }));
        }

        const agentBadge = document.createElement('span');
        agentBadge.className = 'wm-agent-badge';
        agentBadge.hidden = true;
        titlebar.append(createIcon(iconKey(win), displayTitle(win)), titleSpan, agentBadge, badge, viewersEl, syncPill, ...(inviteBtn ? [inviteBtn] : []), ...(forkBtn ? [forkBtn] : []), windowMenuButton(win), minBtn, maxBtn, closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller: WindowController;
        if (liveGame(win.appName) && (win.kind === 'canvas' || win.kind === 'local-app')) controller = mountWhenShown(() => mountGameBody(win, body));
        else if (win.kind === 'gui') {
          el.dataset.sharedApp = String(win.appName);
          const live = () => gui.mount(body,win,onSyncStatus,forkSetter(win),{visible:visibleIds.has(win.id),demand:windowView(win),link:cell => copyCellLink(win, cell)});
          // Updated with its window each render.
          controller = partHere(win) ? (live() as unknown as WindowController) : (mountObservedWindow(body, win, {
            // An app is always updated with its window.
            live: live as unknown as () => Pane, isPart: partHere, previews: signedPictures,
            who: id => keyName(id, { me: myDeviceId() }),
            sizeBytes: appManifestOf(win.appName ?? '')?.assetBytes ?? null,
            open: () => { openedHere.add(win.id); mounted.get(win.id)?.controller.start?.(); focusAnyWindow(win); },
          }) as unknown as WindowController);
        } else if (win.isLocal && win.kind === 'local-app') {
          // A local app window carries its catalog entry.
          const app = win.app as NonNullable<PageWindow['app']>;
          el.dataset.localApp = app.id;
          controller = mountLocalApp(body, ({...win,setFork:forkSetter(win),link:(cell: string | number) => copyCellLink(win, cell),...(app.kernel && {kernel:kernelOf(win,'private')})} as unknown as Parameters<typeof mountLocalApp>[1]), () => {
            if (localFocusedId !== win.id) focusAnyWindow(win);
          });
        }
        // Process windows mount when first shown (observed-window.ts)
        else if (win.kind === 'terminal') controller = mountWhenShown(() => mountShellBody(win, body, onSyncStatus));
        else if (win.kind === 'tui') controller = mountWhenShown(() => mountTuiBody(win as ProcWindow, body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'canvas') controller = mountWhenShown(() => mountCanvasBody(win as ProcWindow, body, { onSyncStatus, group: processGroup }));
        // A process window has its pid.
        else if (win.kind === 'view') controller = mountWhenShown(() => mountViewBody(win as ProcWindow, body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'forks-gallery') controller = mountLazyController(body, async () => {
          const { mountPageForks } = await loadForksView();
          const pad = document.createElement('div');
          pad.className = 'pane-pad';
          body.replaceChildren(pad);
          // The host's configuration.json states page_url.
          const panel = mountPageForks({ root: pad, session, configuration: configuration as BrowserForkConfiguration });
          return { update() {}, destroy() { panel.close(); } };
        }, 'Loading Remix & Forks…');
        else if (win.kind === 'connect-agent') controller = mountLazyController(body, async () => {
          const { createAgentConnectGuide } = await import('@tendriller/kit/helpers/agent-connect');
          const pad = document.createElement('div');
          pad.className = 'connect-pane';
          const guide = createAgentConnectGuide({
            document,
            roomAgent,
            directControl: {
              isPrivate: () => isPrivateMode(),
              isSignedIn: accountHolder,
              isOwner: () => administrator,
              isTransitory: () => isTransitoryRoom(),
              getPageUrl: () => roomMeta?.bareUrl || roomMeta?.inviteUrl || location.href,
              getPageId: () => configuration?.pageId ?? window.tendril?.identity?.page ?? null,
              getServiceOrigin: () => configuration?.serviceOrigin || 'https://tendriller.dev',
              getSignInUrl: () => signInUrl || null,
              getConnectedAgents: () => people.filter(p => p.kind === 'agent'),
              // Zero-install `_tendril/mcp` answers only on open-write pages (server/src/mcp-public.ts)
              hasOpenMcp: () => anonymousWrite,
              onBeforeSignIn: () => {
                try { sessionStorage.setItem('chronolog.desktop.pendingAction', 'connect-agent'); } catch {}
              },
              // Mounted with the session, before a window asks.
              onPromoteToShared: () => (vmHub as NonNullable<typeof vmHub>).promoteToSharedVm(),
              onCreateAgentInvite: () => (vmHub as NonNullable<typeof vmHub>).createAgentInvite(),
            },
            onOpenChat: () => window.tendril?.chat?.open(),
            onRewind: () => $('agent-rewind-btn')?.click(),
          });
          pad.append(guide.element);
          body.replaceChildren(pad);
          return { update: () => guide.update(), destroy: () => guide.destroy() };
        }, 'Loading…', activity);
        else if (win.kind === 'file-explorer') controller = mountLazyController(body, async () => {
          const { createFileExplorer, privateExplorerOs } = await loadWorkspaceApps();
          const onPreview = (target: string) => {
            const nextDir = target === '/src' ? '/src' : '/shared/app';
            if (localWindows.has(placeId('local-preview'))) {
              localFocusedId = placeId('local-preview');
              syncWindows();
              mounted.get(placeId('local-preview'))?.controller?.setDir?.(nextDir);
            } else {
              openLocalWorkspaceApp('local-preview', 'Live Preview', 'live-preview', { initialDir: nextDir });
            }
          };
          if (isPrivateMode()) {
            const branch = ensureLocalSandboxBranch(win.forkId ?? null);
            const localOs = privateExplorerOs(localVfsAdapter(branch, 'vfs'));
            // The branch answers the explorer's queries.
            const localSession = ({
              applicationId: configuration?.applicationId ?? 'private-os',
              content: session?.content,
              query: (topic: Parameters<DesktopBranch['query']>[0], input: Parameters<DesktopBranch['query']>[1]) =>
                (topic === 'source' || topic === '$publications') && session
                  ? session.query(topic, input)
                  : branch.query(topic, input),
            }) as unknown as ExplorerSession;
            return createFileExplorer(body, { os: localOs, session: localSession, canWrite: () => true, onPreview, privateSrc: true, activity });
          }
          return createFileExplorer(body, { os, session, canWrite, whereFrom: path => desktopTrust.openFile(path),
            copyLink: path => timeTravel.copyLink({ file: path }, path), onPreview, activity });
        }, 'Loading Files…', activity);
        else if (win.kind === 'live-preview') controller = mountLazyController(body, async () => {
          const { createLivePreview, privatePreviewOs } = await loadLivePreview();
          const initialDir = win.initialDir === '/src' ? '/src' : '/shared/app';
          if (isPrivateMode()) {
            const localOs = privatePreviewOs(localVfsAdapter(ensureLocalSandboxBranch(win.forkId ?? null), 'vfs'));
            return createLivePreview(body, { os: localOs, session, initialDir, privateSrc: true, canWrite: () => true, onOpenFile: path => openFileInWorkspace(path) });
          }
          let reportedErrorBefore = false;
          const onTelemetry = (payload: Telemetry) => {
            if (!canWrite()) return;
            const isProblem = payload.status !== 'ok' || (payload.consoleErrors?.length ?? 0) > 0;
            if (!isProblem && !reportedErrorBefore) return;
            reportedErrorBefore = isProblem;
            void wmCommand('reportPreviewStatus', payload).catch(() => {});
          };
          const publishBranch = (args: Record<string, unknown>) => session.extensions.call('branches.publish', [args]) as Promise<Staged>;
          return createLivePreview(body, {
            os,
            session,
            initialDir,
            canWrite,
            canPublish: () => administrator,
            onOpenFile: path => openFileInWorkspace(path),
            onTelemetry,
            onStagePreview: administrator ? args => publishBranch({ ...args, branch: 'preview' }) : null,
            onPublishLive: administrator ? args => publishBranch({ ...args, branch: 'main' }) : null,
          });
        }, 'Loading Live Preview…', activity);
        else if (win.kind === 'shared-browser') controller = mountLazyController(body, async () => {
          // Wait briefly for the workspace session when booting so collaborative sharing attaches
          // cleanly, but never block direct browsing if the workspace is slow or offline.
          const [{ createSharedBrowser }] = await Promise.all([
            loadSharedBrowser(),
            Promise.race([workspaceOpen, new Promise(resolve => setTimeout(resolve, 1500))]),
          ]);
          const initialUrl = typeof win.initialUrl === 'string' && win.initialUrl
            ? win.initialUrl
            : (typeof win.url === 'string' && win.url ? win.url : undefined);
          return createSharedBrowser(body, {
            session: workspaceReady ? session : null,
            links: workspaceReady ? directLinks : null,
            canWrite,
            label: workspaceReady ? (people.find(p => p.device === session.id)?.label ?? '') : '',
            nameOf: device => (workspaceReady
              ? (people.find(p => p.device === device)?.label ?? keyName(device, { me: session.id }))
              : keyName(device)),
            ...(initialUrl ? { initialUrl } : {}),
          });
        }, 'Loading Browser…', activity);
        // Its opener passes these.
        else if (win.kind === 'puzzles') controller = mountPuzzlePicker(body, win as unknown as Parameters<typeof mountPuzzlePicker>[1]);
        else controller = mountProcsBody(body);

        if (forkNotice) body.prepend(forkNotice);
        const forkedInfo = forkedWindows.get(win.id);
        if (forkedInfo) {
          const banner = document.createElement('div');
          banner.className = 'fork-magic-banner';
          const pill = document.createElement('span');
          pill.className = 'fork-magic-pill';
          pill.textContent = forkedInfo.fromStep ? `⑂ Forked at step ${forkedInfo.fromStep}` : '⑂ Live fork';
          const msg = document.createElement('span');
          msg.textContent = 'Shared memory pages intact — enter a different answer here while the original keeps running independently.';
          const dismiss = document.createElement('button');
          dismiss.type = 'button';
          dismiss.textContent = '×';
          dismiss.setAttribute('aria-label', 'Dismiss fork banner');
          dismiss.onclick = () => { banner.remove(); forkedWindows.delete(win.id); };
          banner.append(pill, msg, dismiss);
          body.prepend(banner);
        }
        entry = { el, titleSpan, agentBadge, controller, forkBtn, maxBtn, closeBtn, group, processGroup, viewersEl };
        mounted.set(win.id, entry);
      }

      const wasHidden = entry.el.hidden;
      const shouldHide = !visibleIds.has(win.id);
      const wasFocused = entry.el.classList.contains('focused');
      const isFocused = win.id === focused;
      entry.el.classList.toggle('focused', isFocused);
      entry.el.hidden = shouldHide;
      // Lazy by default: a window off stage stops replaying and rendering until it is shown again.
      if (wasHidden !== shouldHide || entry.shown === undefined) {
        entry.shown = !shouldHide;
        entry.controller.visibility?.(!shouldHide);
      }
      // Acting on a window: it is focused here, and for a shared app, this visitor is part of it
      windowView(win).set({ visible: !shouldHide, interacting: !shouldHide && win.id === focused && (win.kind !== 'gui' || partHere(win)) });
      // Keep per-process topic affinity aligned when a terminal, GUI app, or notebook attaches/detaches a job.
      if (!win.isLocal && ['tui', 'canvas', 'view', 'terminal', 'notebook', 'gui'].includes(win.kind)) {
        let desiredTopic = null;
        if (win.pid) {
          try { desiredTopic = processGroupRoot(win.pid, snapshot.trees?.[win.procTopic as string], win.procTopic); } catch (error) { backgroundError(error, 'Finding process signals'); desiredTopic = null; }
        } else if (win.appName === 'notebook') {
          desiredTopic = `nb-${win.id}`;
        }
        const expectedTopic = desiredTopic ? resolveProcessTreeTopic(desiredTopic) : null;
        if ((entry.processGroup?.topic ?? null) !== expectedTopic) {
          entry.processGroup?.close();
          entry.processGroup = null;
          if (desiredTopic) {
            try { entry.processGroup = joinProcessGroup(session, desiredTopic); } catch (error) { backgroundError(error, 'Joining process signals'); }
          }
        }
      }
      // In the window's group and process interest group while it is shown here
      let groupToggled = false;
      for (const membership of [entry.group, entry.processGroup]) {
        if (membership && membership.isOpen === shouldHide) {
          if (shouldHide) membership.hide(); else membership.open();
          groupToggled = true;
        }
      }
      if (groupToggled) renderViewers(entry);
      const slotIdx = stageOrder.indexOf(win.id);
      entry.el.style.order = slotIdx >= 0 ? String(slotIdx) : '';
      if (wasHidden && !shouldHide) {
        requestAnimationFrame(() => entry.controller.fit?.());
      }
      if (!entry.closing) {
        entry.closeWindow = win;
        const restriction = closeRestriction(win);
        entry.closeBtn.disabled = Boolean(restriction);
        // The job may still be syncing when the terminal first appears.
        const leavesJob = win.pid ? !ownsWindowAndJob(win) : win.kind === 'terminal' && !myKeys().has(win.owner);
        entry.closeBtn.title = restriction || (win.isLocal ? 'Close window'
          : leavesJob
            ? 'Close shared window for everyone. Any running job stays in Process Manager.'
            : 'Close shared window for everyone');
        entry.closeBtn.setAttribute('aria-label', entry.closeBtn.title);
      }
      if (entry.maxBtn) {
        entry.maxBtn.dataset.state = layout === 'focus' ? 'restore' : 'max';
        entry.maxBtn.title = layout === 'focus' ? 'Restore side-by-side tiles' : 'Maximize';
        entry.maxBtn.setAttribute('aria-label', entry.maxBtn.title);
      }
      entry.titleSpan.textContent = displayTitle(win);
      entry.el.setAttribute('aria-label', `${displayTitle(win)} · ${win.isLocal ? 'Local' : 'Shared'} window`);
      renderFork(win);
      if (isNew || wasHidden !== shouldHide || wasFocused !== isFocused || shouldUpdateMountedWindow(win, topics, { osTopic: OS_TOPIC })) {
        entry.controller.update?.(win, { vfsLastOpId: snapshot.vfsLastOpId ?? null });
      }
    }
    // An item may apply now that did not before (a process's first checkpoint): show its ⋯ button
    refreshWindowMenus();
    notifyMountedWaiters();
    if ($('workspace-inspector').open) renderInspector(all.find(w => w.id === focused));
    if (isPrivateMode() && !herePlace() && privateWorkspaceHydrated) {
      savePrivateWindows(all, localFocusedId ?? undefined);
    }
    shownPids = new Map();
    for (const w of all) if (!w.isLocal && w.pid && visibleIds.has(w.id)) {
      // A window with a process has its tree.
      const topic = w.procTopic as string;
      const pids = shownPids.get(topic) ?? new Set();
      shownPids.set(topic, pids);
      pids.add(w.pid);
    }
    scheduleProcesses();
    scheduleProcIdleTrim();
  }

  function renderInspector(win: PageWindow | undefined) {
    const proc = procOf(win);
    const marks = (performance.getEntriesByType?.('mark') ?? [])
      .filter(e => /^(?:desktop|runtime|worker)\b/u.test(e.name))
      .slice(-10)
      .map(e => `  ${e.name}: ${Math.round(e.startTime)} ms`);
    const measures = (performance.getEntriesByType?.('measure') ?? [])
      .filter(e => /^(?:desktop|runtime|worker)\b/u.test(e.name))
      .slice(-10)
      .map(e => `  ${e.name}: ${Math.round(e.duration)} ms`);
    $('inspector-data').textContent = [
      `Database Merkle root: ${snapshot.dbRoot ?? '—'}`,
      `Direct WebRTC peers: ${directPeerCount}`,
      ...(proc ? [`Checkpoint: ${proc.checkpointRoot ?? '—'}`, `RAM root: ${proc.ramRoot ?? '—'}`,
        `Package CAS reference: ${proc.descriptorRef ?? '—'}`, `Fuel used: ${proc.fuelUsed ?? '0'}`] : []),
      ...(marks.length ? ['', 'Boot & lifecycle marks:', ...marks] : []),
      ...(measures.length ? ['', 'Recent execution measures:', ...measures] : []),
    ].join('\n');
  }
  $('workspace-inspector').ontoggle = () => {
    if (!$('workspace-inspector').open) return;
    renderInspector(allWindows().find(w => w.id === localFocusedId));
    // Refresh from one coherent view even when no further changes arrive.
    void live?.refresh().catch(reportError);
  };
  let renderPackages: (() => unknown) | undefined;
  let drawerNoteShown = '';
  const syncScopeButtons = () => {
    renderPackages?.();
    const mode = currentMode();
    document.documentElement.dataset.osMode = mode.dataOsMode;
    document.documentElement.dataset.vmKind = mode.kind;
    const scopeNote = $('welcome-scope');
    if (scopeNote && scopeNote.textContent !== mode.welcomeScope) scopeNote.textContent = mode.welcomeScope;
    const settingsCtx = $('settings-context-text');
    if (settingsCtx && settingsCtx.textContent !== mode.settingsContext) settingsCtx.textContent = mode.settingsContext;
    const drawerNote = $('local-app-status');
    if (drawerNote) {
      // Written when the scope changes only: local-apps.ts reports results and errors in this line too
      if (drawerNoteShown !== mode.drawerNote) drawerNote.textContent = drawerNoteShown = mode.drawerNote;
    }
    const nameLbl = $('instance-name-label');
    if (nameLbl) nameLbl.textContent = mode.nameLabel;
    const resetPrivateBtn = $('instance-reset-private');
    if (resetPrivateBtn) resetPrivateBtn.hidden = mode.kind !== 'personal';
    const visBtn = $('instance-vis-toggle');
    if (visBtn) visBtn.hidden = mode.vmScope !== 'shared' || !isTransitoryRoom();
    // Keeping a personal desktop or a temporary Shared VM as an owned VM (vm-hub-controller.ts)
    const claimVmBtn = $('instance-claim-vm');
    if (claimVmBtn) claimVmBtn.hidden = !(mode.kind === 'personal' || isTransitoryRoom());
    const sessionInvBtn = $('session-copy-invite');
    if (sessionInvBtn) sessionInvBtn.hidden = mode.dataOsMode !== 'shared' || !roomMeta?.inviteUrl;
  };
  // "Open privately", the launch-time scope choice. In a Shared VM a launcher opens shared; this opens
  // the same app in this browser instead. In a private VM every window is private already. Null for
  // a launcher with no private form (Files, Workspace apps, the Puzzles picker).
  const PI_LAUNCH = { kind: 'tui', tty: { cols: 72, rows: 16, raw: true }, args: ['pi', '/mnt/shared'] }; // dock.ts's open-pi
  function privateLaunch(button: HTMLElement | null | undefined) {
    const target = button?.dataset?.launch ? $(button.dataset.launch) : button;
    if (!target) return null;
    if (target.id === 'open-local-shell') return () => openTerminal({ shared: false, forceNew: true });
    if (target.id === 'open-pi') return () => launchProcApp('pi', { ...PI_LAUNCH, forceLocal: true });
    const app = target.dataset.app;
    if (app && guiCatalog.some(spec => spec.id === app)) return () => localApps.open(app, { privately: true });
    return null;
  }
  function launchPrivately(button: HTMLElement & { disabled?: boolean }) {
    const run = sharedScope() && !button.disabled ? privateLaunch(button) : null;
    if (!run) return false;
    closeDesktopDock();
    minimizeWelcome();
    void Promise.resolve(run()).catch(reportError);
    return true;
  }
  // Right-click, long-press, the Menu key or Shift+F10 on a launcher in a Shared VM: where to open it
  let closeLaunchMenu: ((options?: { refocus?: boolean }) => unknown) | null = null;
  function launchMenu(event: MouseEvent) {
    const button = (event.target as Partial<Element>).closest?.('#sidebar .dock-grid > button[id^="open-"], .tb-pinned [data-launch]') as HTMLButtonElement | null | undefined;
    if (!button || button.disabled) return;
    // A pinned app that runs is its window button (task-stacks.ts): its launcher opens another
    const launcher = button.dataset.launch ? $(button.dataset.launch) : button;
    const running = 'tabWinId' in button.dataset;
    const shared = sharedScope() && Boolean(privateLaunch(button));
    if (!launcher || (!shared && !running)) return;
    event.preventDefault();
    closeLaunchMenu?.({ refocus: false });
    const name = button.querySelector('.app-name')?.textContent?.trim() || button.dataset.pinTitle || button.getAttribute('aria-label') || 'this app';
    const anchor = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : button.getBoundingClientRect();
    closeLaunchMenu = openMenu(shared ? [
      { id: 'open-shared', text: running ? 'New window in this Shared VM' : 'Open in this Shared VM', run: () => launcher.click() },
      { id: 'open-private', text: running ? 'New local window (this browser)' : 'Open locally (this browser)', run: () => launchPrivately(button) },
    ] : [
      { id: 'open-new', text: `New ${name} window`, run: () => launcher.click() },
    ], { anchor, label: `Open ${name}`, returnFocus: button, onClose: () => { closeLaunchMenu = null; } });
  }
  $('sidebar').addEventListener('contextmenu', launchMenu);
  document.querySelector('.tb-pinned')?.addEventListener('contextmenu', launchMenu);

  let sharedVmDirectoryStats: { openVms?: number | null; totalOnline?: number | null } | null = null;
  // The public Shared VMs directory (vm-hub-controller.ts) as a hint on the session popover's launch buttons
  function renderSharedVmStats() {
    const openVms = sharedVmDirectoryStats?.openVms ?? null;
    const totalOnline = sharedVmDirectoryStats?.totalOnline ?? null;
    const hint = (totalOnline ?? 0) > 0 ? `${totalOnline} online across ${openVms} public Shared VM${openVms === 1 ? '' : 's'}`
      : (openVms ?? 0) > 0 ? `${openVms} open public Shared VM${openVms === 1 ? '' : 's'}` : 'Launch a live Shared VM or join a public one';
    for (const id of ['session-share', 'session-switch-vm']) if ($(id)) ($(id) as HTMLElement).title = hint;
  }

  // The status bar's one session chip: "Private VM · Share", or "Shared VM" with who is here, and a
  // warning dot only while the connection is degraded. Its popover holds people, invite, chat and the
  // connection's detail (together.ts).
  // A character has a code point.
  const avatarHue = (text: unknown) => { let h = 0; for (const ch of String(text)) h = (h * 31 + (ch.codePointAt(0) as number)) % 360; return h; };
  function renderSessionChip() {
    const chip = $('sb-session');
    if (!chip) return;
    const mode = currentMode();
    const shared = mode.dataOsMode === 'shared';
    const online = remotePeerCount + 1;
    const cap = roomMeta?.participantCap ?? (isTransitoryRoom() ? 10 : null);
    if (chip.dataset.mode !== mode.dataOsMode) chip.dataset.mode = mode.dataOsMode;
    if (chip.dataset.vmKind !== mode.kind) chip.dataset.vmKind = mode.kind;
    if (mode.readOnlyInShared) chip.dataset.readOnly = 'true';
    else delete chip.dataset.readOnly;
    const label = sessionChipLabel(mode.kind);
    if ($('sb-session-label').textContent !== label) $('sb-session-label').textContent = label;
    const cueEl = chip.querySelector('.sb-session-share');
    if (cueEl && cueEl.textContent !== mode.chipCue) cueEl.textContent = mode.chipCue;
    const net = networkDegraded ? 'warn' : '';
    if ((chip.dataset.net ?? '') !== net) { if (net) chip.dataset.net = net; else delete chip.dataset.net; }
    const here = shared ? `${online}${cap ? ` of ${cap}` : ''} here` : '';
    // The name starts with the words the chip shows (Label in Name, WCAG 2.5.3): see sessionChipName
    chip.setAttribute('aria-label', sessionChipName({
      shared: mode.kind,
      online,
      cap,
      readOnly: mode.readOnlyInShared,
      degraded: networkDegraded?.label ?? '',
    }));
    const visText = mode.kind === 'shared-link' ? 'unlisted link' : 'listed publicly';
    chip.title = shared
      ? `${label} · ${visText} · ${here}${mode.readOnlyInShared ? ' · read-only (your edits stay local)' : ''}${networkDegraded ? ` · ${networkDegraded.label}` : ''}`
      : 'Personal · saved in this browser only. Choose Share to launch a Public or Invite-only Shared VM.';
    const avatars = $('sb-session-avatars');
    if (avatars) {
      const humans = shared ? [{ label: shortWho(), device: myDeviceId() ?? 'me' }, ...people.filter(p => p.kind !== 'agent')] : [];
      const key = humans.map(p => `${p.device}:${p.label ?? ''}`).join('|');
      if (avatars.dataset.key !== key) {
        avatars.dataset.key = key;
        // The initial is drawn by CSS (data-initial): it is decoration, not a word of the chip's label
        const avatar = (initial: string, className = 'sb-avatar') => {
          const dot = document.createElement('span');
          dot.className = className;
          dot.dataset.initial = initial;
          return dot;
        };
        avatars.replaceChildren(...humans.slice(0, 3).map(p => {
          const dot = avatar((String(p.label ?? '?').trim()[0] ?? '?').toUpperCase());
          dot.style.setProperty('--who', `hsl(${avatarHue(p.device)} 52% 42%)`);
          return dot;
        }), ...(humans.length > 3 ? [avatar(`+${humans.length - 3}`, 'sb-avatar more')] : []));
      }
    }
    const popName = $('session-pop-name');
    if (popName) popName.textContent = mode.kind === 'personal' ? mode.popoverTitle : ($('title')?.textContent?.trim() || mode.popoverTitle);
    const popSub = $('session-pop-sub');
    if (popSub) popSub.textContent = shared
      ? `${label} · ${here} · ${mode.readOnlyInShared ? 'read-only here (your edits stay local)' : visText} · you are ${shortWho()}`
      : 'Saved in this browser only. Nobody else sees it.';
    const p2pEl = $('sb-p2p');
    const p2pText = $('sb-p2p-text');
    if (p2pEl && p2pText) {
      const liveDirect = shared ? Math.max(directPeerCount, Number(session?.status?.connectedPeers ?? 0)) : 0;
      if (shared && liveDirect > 0) {
        p2pEl.hidden = false;
        p2pEl.dataset.state = 'direct';
        p2pText.textContent = liveDirect > 1 ? `P2P · ${liveDirect}` : 'P2P';
        p2pEl.title = `Direct WebRTC P2P connected to ${liveDirect} ${liveDirect === 1 ? 'peer' : 'peers'} · zero-server sync`;
      } else if (shared && remotePeerCount > 0) {
        p2pEl.hidden = false;
        p2pEl.dataset.state = 'relay';
        p2pText.textContent = 'Relay';
        p2pEl.title = 'Connected via relay · establishing direct WebRTC peer links';
      } else {
        p2pEl.hidden = true;
      }
    }
  }

  function updateRoomPills() {
    const sharedCount = snapshot.wm?.list?.length ?? 0;
    const heroBadge = $('hero-room-badge');
    if (heroBadge) {
      const online = remotePeerCount + 1;
      heroBadge.textContent = sharedCount > 0
        ? `${sharedCount} SHARED LIVE · ${online} ACTIVE`
        : `${online} ACTIVE · READY`;
    }
    renderSessionChip();
    renderSharedVmStats();
  }

  function renderStatus() {
    if (!workspaceReady) return;
    const statusEl = $('status');
    // Until the page's names answer, a member is taken to have an account (no Sign in flash)
    const signed = names ? hasAccount(names) : member;
    const sandboxPill = $('sandbox-pill');
    if (sandboxPill) sandboxPill.hidden = canWrite();
    // The scope first: the status below reads it (a stale 'private' hid Sign in on a Shared VM)
    vmScope = currentMode().vmScope;
    syncScopeButtons();
    showHostDock(signed);
    syncRoomChat();
    // A visitor who has not signed in always has a Sign in link: it is the one way in once the
    // status bar keeps no scope switch. Who you are shows in the session popover; the status bar
    // keeps no other standing text.
    showSignIn(statusEl, { url: signed ? null : signInUrl, writer: canWrite() });
    // Pi runs as soon as the machine has it, signed out too (a private sandbox process)
    const noPi = !snapshot.wm?.apps?.pi;
    for (const launch of [$('open-pi'), ...document.querySelectorAll('[data-quick-exp="pi"]')]) {
      if (launch && launch.disabled !== noPi) launch.disabled = noPi;
    }

    updateRoomPills();
    renderScenes();
  }

  function progress<T>(title: string, task: (...args: Parameters<Parameters<typeof activity.track>[1]>) => T | Promise<T>): Promise<T> {
    return activity.track(title, task, { detail: 'Opening…' });
  }
  function launchProcApp(name: string, options: LaunchOptions) {
    return progress(name, report => startProcApp(name, options, report)).catch(error => { reportError(error); return null; });
  }
  // Errors go to the caller, which tells them once (launchProcApp's report, or the terminal that ran it)
  async function startProcApp(appName: string, { kind, tty = null, args = [], forceLocal = false, forceShared = false }: LaunchOptions, report: Report) {
    const appSpec = snapshot.wm?.apps?.[appName] as AppSpec | undefined;
    if (!appSpec) throw Error('This program is unavailable on the current machine.');
    forceTour = false;
    closeDesktopDock();
    const prefix = appName.split('-')[0];
    const pid = `${prefix}-${crypto.randomUUID().slice(0, 5)}`;
    programs.launched(pid);
    const isLocal = forceLocal || (!forceShared && !sharedScope());
    report(isLocal ? 'Starting local process…' : 'Starting shared process…');
    if (isLocal) {
      await localJob.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty, args });
      // Each launcher states it.
      openLocalWorkspaceApp(`local-${pid}`, appName, kind as string, { appName, pid, procTopic: processTreeTopic(pid) });
      return { pid, isLocal: true };
    }
    const id = `win-${pid}`;
    localFocusedId = id;
    // A shared window exists only with a session.
    const guests = await (admissionCache as NonNullable<typeof admissionCache>).guests();
    await submitProcAndWindow(
      command(processTreeTopic(pid), 'spawn', {
        pid,
        descriptorRef: appSpec.descriptorRef,
        lifecycle: 'resident',
        ...(tty ? { tty } : {}),
        ...(args.length ? { args } : {}),
        halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 12_000_000, quantumFuel: 6_000_000 },
        permissions: roomProcessPermissions(guests),
        entry: '_start',
        wasi: true,
      }),
      { id, title: appName, kind, appName, pid },
    );
    return { pid, isLocal: false };
  }

  // One launcher by id (desktop-scenes.ts): the desktop's own windows, bundled GUI apps and the
  // programs the machine registered. Scenes and app links go through it.
  function launcherContext() { return { gui: new Set(guiCatalog.map(app => app.id)), procs: snapshot.wm?.apps ?? {} }; }
  async function openAppById(id: string, options: NonNullable<Parameters<ReturnType<typeof connectLocalApps>['open']>[1]> = {}) {
    const target = resolveLauncher(id, launcherContext());
    if (!target) throw Error('This app is not on this desktop.');
    forceTour = false;
    closeDesktopDock();
    if (target.type === 'builtin') return id === 'browser' ? openBrowserUrl() : openTerminal();
    if (target.type === 'gui') return localApps.open(id, options);
    return launchProcApp(id, { kind: target.kind, ...(target.kind === 'tui' ? { tty: { cols: 72, rows: 16, raw: true }, args: [id] } : {}) });
  }

  // A terminal in the default scope: shared with everyone on the page, or private to this browser.
  // Clicking Terminal in Shared mode focuses an existing shared terminal instead of spawning
  // duplicates; `+ New shared terminal` (`forceNew: true`) opens an additional numbered terminal.
  async function openTerminal({ shared = sharedScope(), forceNew = false } = {}) {
    forceTour = false;
    closeDesktopDock();
    if (!shared) {
      const existingCount = allWindows().filter(w => w.isLocal && w.kind === 'terminal').length;
      const id = `local-sh-${crypto.randomUUID().slice(0, 6)}`;
      openLocalWorkspaceApp(id, existingCount ? `Terminal ${existingCount + 1}` : 'Terminal', 'terminal');
      return id;
    }
    const existingShared = allWindows().filter(w => w.kind === 'terminal' && !w.isLocal);
    if (!forceNew && existingShared.length > 0) {
      const target = existingShared.find(w => w.id === localFocusedId) ?? existingShared[existingShared.length - 1];
      if (target) {
        revealWindow(target.id, { focusInput: true });
        return target.id;
      }
    }
    const id = `sh-${crypto.randomUUID().slice(0, 6)}`;
    const title = existingShared.length ? `Terminal ${existingShared.length + 1}` : 'Terminal';
    localFocusedId = id;
    await wmCommand('openWindow', { id, title, kind: 'terminal' });
    return id;
  }

  const mountWaiters = new Map<string, Set<() => void>>();
  function notifyMountedWaiters() {
    if (!mountWaiters.size) return;
    for (const [id, callbacks] of mountWaiters) {
      if (!mounted.get(id)?.controller) continue;
      mountWaiters.delete(id);
      for (const cb of callbacks) cb();
    }
  }
  async function untilMounted(id: string, timeoutMs = 15_000) {
    const immediate = mounted.get(id)?.controller;
    if (immediate) return immediate;
    return new Promise<WindowController>((resolve, reject) => {
      let waiters = mountWaiters.get(id);
      if (!waiters) { waiters = new Set(); mountWaiters.set(id, waiters); }
      const onReady = () => {
        clearTimeout(timer);
        const controller = mounted.get(id)?.controller;
        if (controller) resolve(controller);
        else reject(Error('The window closed before mounting.'));
      };
      const timer = setTimeout(() => {
        waiters?.delete(onReady);
        if (waiters && !waiters.size) mountWaiters.delete(id);
        reject(Error('The window did not open in time.'));
      }, timeoutMs);
      waiters.add(onReady);
    });
  }

  // The fork scene's program on the drive it runs from: this browser's copy for a private terminal
  async function ensureReportScript(shared: boolean) {
    if (!shared) {
      const result = await ensureLocalSandboxBranch().submit({ updates: [reportScriptUpdate()] });
      if (!result.accepted) throw Error('Could not copy the example program into this browser.');
      return;
    }
    const file = os.file(REPORT_PATH);
    if (await file.stat() !== null) return;
    try { await file.writeText(REPORT_SCRIPT, { expectedVersion: 0, mediaType: 'text/x-python' }); }
    catch (error) { if (await file.stat() === null) throw error; } // Someone else put it there first
  }

  // "Two answers to one prompt": a terminal runs a program that stops at a question; forking
  // the waiting program gives two copies that each take their own answer
  // Its phases are `desktop.scene.fork.*` measures on the Performance timeline (the program's own
  // start and first output are the terminal's `desktop.job.*` entries).
  async function startForkScene() {
    const shared = sharedScope();
    if (!shared) await forkSceneWarm.settled();
    const script = performance.now();
    await ensureReportScript(shared);
    performance.measure('desktop.scene.fork.script', { start: script, detail: { shared } });
    const opening = performance.now();
    const id = await openTerminal({ shared });
    const terminal = await untilMounted(id);
    performance.measure('desktop.scene.fork.terminal', { start: opening, detail: { shared } });
    terminal.note?.(FORK_HINT);
    terminal.runCommand?.(REPORT_COMMAND);
  }

  async function startScene(id: string) {
    const scene = availableScene(id, launcherContext());
    if (!scene) throw Error('This scene needs an app that is not on this desktop.');
    if (scene.run === 'fork') return startForkScene();
    yieldSceneWarm();
    if (scene.run === 'terminal') return openTerminal();
    if (scene.run === 'browser') return openBrowserUrl();
    if (scene.run === 'rewind') return localApps.open('fifteen', { seed: FIFTEEN_SEED });
    return openAppById(scene.app);
  }
  let sceneRunning = false;
  function runScene(id: string, button: Element | null = null) {
    if (sceneRunning) return;
    sceneRunning = true;
    performance.mark('desktop.scene.start', { detail: { id } });
    button?.setAttribute('aria-busy', 'true');
    void startScene(id).catch(reportError).finally(() => {
      sceneRunning = false;
      button?.removeAttribute('aria-busy');
    });
  }
  const startPrimaryScene = () => runScene(PRIMARY_SCENE, $('launch-demo'));
  // The fork scene's first Python start, warmed before its click (scene-warm.ts): its own
  // operation, simulated on this browser's private branch, so the click finds Python's program
  // compiled and its library in this browser. Private mode only: a shared terminal runs elsewhere.
  // Anything else the person opens or starts aborts it (`yieldSceneWarm`); it runs again once the
  // desktop is quiet.
  const forkSceneWarm = createSceneWarm({
    ready: () => workspaceReady && isPrivateMode() && typeof terminalJobUpdates === 'function'
      && Boolean(availableScene('fork', launcherContext())),
    savesData,
    isHidden: () => document.hidden,
    warm: async signal => {
      const pid = `scene-warm-${crypto.randomUUID().slice(0, 8)}`;
      const procTopic = processTreeTopic(pid);
      const started = performance.now();
      const result = await ensureLocalSandboxBranch().simulate({
        // The report command is one program.
        updates: forkSceneUpdates({ pid, procTopic, osTopic: OS_TOPIC, tty: { cols: 80, rows: 24 }, jobUpdates: terminalJobUpdates, argvOf: foregroundArgv as (line: string) => string[] }) as Parameters<DesktopBranch['submit']>[0]['updates'],
        selectProcess: { topic: procTopic, pid },
        signal,
      }).catch(error => {
        if (signal.aborted) performance.measure('desktop.scene.fork.warm', { start: started, detail: { yielded: true } });
        throw error;
      });
      const proc = result?.states?.[procTopic]?.procs?.[pid];
      performance.measure('desktop.scene.fork.warm', { start: started,
        detail: { accepted: Boolean(result?.outcomes?.every(o => o?.outcome === 'accepted')), status: proc?.status ?? null } });
    },
  });
  yieldSceneWarm = () => { yields++; forkSceneWarm.yieldTo(); };
  warmSceneNow = () => forkSceneWarm.now();
  // Someone about to start it warms it at once
  for (const target of [$('launch-demo'), ...document.querySelectorAll('[data-scene="fork"]')]) {
    for (const type of ['pointerenter', 'focus', 'touchstart']) target?.addEventListener(type, () => forkSceneWarm.now(), { passive: true });
  }
  // A scene card shows while its app is on this desktop
  function renderScenes() {
    const context = launcherContext();
    for (const card of document.querySelectorAll('[data-scene]')) {
      const available = Boolean(availableScene(card.dataset.scene as string, context));
      if (card.hidden === available) card.hidden = !available;
    }
  }
  for (const card of document.querySelectorAll('[data-scene]')) {
    // A scene card names one.
    card.onclick = () => runScene(card.dataset.scene as string, card);
    queuedControls.add(card.id);
  }

  // Tools open once, by a fixed id: a private fork has its own (Files there shows the fork's files)
  const TOOL_IDS = new Set(['local-files', 'local-preview', 'local-procs', 'local-browser', 'local-forks-gallery', 'local-connect-agent', 'local-puzzles']);
  const placeId = (id: string) => (TOOL_IDS.has(id) && herePlace() ? `${id}-${herePlace()}` : id);
  function openLocalWorkspaceApp(
    id: string,
    title: string,
    kind: string,
    { replaces, ...extra }: { replaces?: string; appName?: string | null; app?: PageWindow['app']; branch?: { app?: string }; [key: string]: unknown } = {},
  ) {
    yieldSceneWarm();
    id = placeId(id);
    const place = herePlace();
    if (place) extra.forkId = place;
    // A window that replaces another, like a game chosen in Puzzles, takes its place.
    if (replaces && localWindows.delete(replaces)) {
      stageSlots = stageSlots.map(slot => slot === replaces ? id : slot);
      mruWindowIds = mruWindowIds.map(slot => slot === replaces ? id : slot);
      knownWinIds.add(id);
    }
    const resolvedAppName = extra.appName ?? extra.app?.id ?? extra.branch?.app ?? null;
    localWindows.set(id, { id, title, kind, ...(resolvedAppName ? { appName: resolvedAppName } : {}), ...extra } as PageWindow);
    localFocusedId = id;
    syncWindows();
    renderStatus();
    revealWindow(id, { focusInput: kind === 'terminal' });
  }

  function openBrowserUrl(url?: string, options?: { newTab?: boolean }) {
    forceTour = false;
    closeDesktopDock();
    minimizeWelcome();
    const id = placeId('local-browser');
    minimized.delete(id);
    const cleanUrl = typeof url === 'string' ? url.trim() : '';
    if (localWindows.has(id)) {
      localFocusedId = id;
      syncWindows();
      revealWindow(id);
      if (cleanUrl) void mounted.get(id)?.controller?.openUrl?.(cleanUrl, options);
      return id;
    }
    openLocalWorkspaceApp(id, 'Browser', 'shared-browser', cleanUrl ? { initialUrl: cleanUrl } : {});
    return id;
  }

  // ─────────────────────────────── a private fork of this computer (private-fork.ts)
  // What the place not shown had in focus and on stage, to come back to
  let elsewhere: { focused: string | null; slots: string[]; mru: string[] } = { focused: null, slots: [], mru: [] };
  const forkBar = mountForkBar({
    onBack: () => void showPlace(false).catch(reportError),
    onOpen: () => void showPlace(true).catch(reportError),
    onDiscard: () => void discardFork().catch(reportError),
    onCompare: () => privateFork && timeTravel.compareFork(privateFork, {
      open: path => void showPlace(true).then(() => openFileInWorkspace(path)).catch(reportError),
    }),
  });
  const renderForkBar = () => forkBar.render(privateFork && { label: privateFork.label, left: privateFork.left, home: vmScope === 'shared' ? 'Back to shared' : 'Back to my VM' }, showsFork);

  /** Show the private fork, or go back. The windows of each side stay as they are while the other shows. */
  async function showPlace(fork: boolean) {
    if (fork === showsFork || (fork && !privateFork)) return;
    // Typed input and edits still waiting to be saved belong to the side they were made on
    const saving = await Promise.allSettled([...mounted.values()].filter(entry => entry.shown).map(entry => entry.controller.flush?.()));
    const failed = saving.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed && fork) throw Error(`A window could not save its last change, so the fork did not open: ${(failed.reason as Error | undefined)?.message ?? 'unknown reason'}`);
    if (fork === showsFork || (fork && !privateFork)) return; // Someone switched meanwhile
    if (fork) announceSelf('online', { path: null, summary: 'in workspace' });
    const back = elsewhere;
    elsewhere = { focused: localFocusedId, slots: stageSlots, mru: mruWindowIds };
    showsFork = fork;
    localFocusedId = back.focused;
    stageSlots = back.slots;
    mruWindowIds = back.mru;
    minimizeWelcome();
    closeDesktopDock();
    renderForkBar();
    renderStatus();
    syncWindows();
    announce(fork ? 'Showing your personal fork. Only you see it.' : 'Back to shared');
  }

  async function confirmDialog(title: string, message: string, confirmText: string, variant = 'danger'): Promise<boolean> {
    const p = document.createElement('p');
    p.textContent = message;
    const { closed } = openDialog({
      title,
      body: [p],
      actions: [
        { text: 'Cancel', value: 'cancel' },
        { text: confirmText, variant, value: 'confirm' },
      ],
    });
    return (await closed) === 'confirm';
  }

  /** Fork the computer as it was at `at`, or as it is now, and show the fork. */
  async function forkPrivately({ at = null, label }: { at?: { factId: string } | null; label: string }): Promise<boolean> {
    if (privateFork && !(await confirmDialog('Replace personal fork?', `You have a personal fork already: this computer ${privateFork.label}. Replace it? What you did there is deleted.`, 'Replace fork'))) return false;
    const id = `fork-${crypto.randomUUID().slice(0, 8)}`;
    await activity.track('Personal fork', async () => {
      await session.extensions.call('sandbox.fork', [{ fork: id, at }]);
      try {
        const branch = localProcessBranch(session, { fork: id });
        const [wm, journals] = await Promise.all([
          branch.query('wm', { query: 'wm', arguments: {} }) as Promise<Partial<PageSnapshot['wm']> | null>,
          (branch.query('os/journals', null) as Promise<ForkJournal[] | null>).catch(error => { warnOn('What the terminals had printed')(error); return null; }),
        ]);
        const { windows, apps, left } = forkWindows(wm?.list, Array.isArray(journals) ? journals : null, id);
        const trees = new Map<string, ProcMap>();
        await Promise.all([...new Set(windows.flatMap(w => (w.procTopic ? [w.procTopic] : [])))].map(async topic => {
          const list = (await branch.query(topic, { query: 'list', arguments: {} })) as { procs?: ProcMap } | null;
          trees.set(topic, list?.procs ?? {});
        }));
        await discardFork({ show: false });
        privateFork = { id, label, branch, trees, left: left.length, kernels: null };
        for (const win of windows) localWindows.set(win.id, { ...win, isLocal: true } as PageWindow);
        elsewhere = { focused: windows.at(-1)?.id ?? null, slots: [], mru: [] };
        await showPlace(true);
        // App windows open from their last point; one that cannot is told and stays in shared
        const saves = forkSaves({ readShared: (copy, entry) => readPoint(copy.build, copy, entry, session as unknown as PointSession) });
        for (const win of apps) {
          if (herePlace() !== id) break;
          await localApps.openForked(pointsOf(win) as Parameters<typeof localApps.openForked>[0], saves).catch(error => {
            if (privateFork?.id === id) { privateFork.left++; renderForkBar(); }
            toast(`${win.title ?? 'An app'} did not open in the fork: ${(error as Error).message}`, { tone: 'warn' });
          });
        }
        if (!windows.length && !apps.length && herePlace() === id) await openTerminal({ shared: false });
      } catch (error) {
        if (privateFork?.id !== id) await session.extensions.call('sandbox.forkClose', [{ fork: id }]).catch(warnOn('Closing a fork'));
        throw error;
      }
    }, { detail: 'Copying this computer…' });
    return true;
  }

  async function discardFork({ show = true } = {}) {
    const gone = privateFork;
    if (!gone) return;
    if (show && !(await confirmDialog('Discard personal fork?', 'Discard this personal fork? What you did in it is deleted.', 'Discard fork'))) return;
    await showPlace(false);
    privateFork = null;
    for (const [id, win] of localWindows) if (win.forkId === gone.id) localWindows.delete(id);
    renderForkBar();
    syncWindows();
    await session.extensions.call('sandbox.forkClose', [{ fork: gone.id }]);
    if (show) toast('Personal fork discarded');
  }

  async function openFileInWorkspace(filePath: string) {
    const clean = filePath.startsWith('/mnt/') ? filePath.slice(4) : filePath;
    const id = placeId('local-files');
    if (localWindows.has(id) && mounted.get(id)?.controller?.openPath) {
      localFocusedId = id;
      syncWindows();
      await mounted.get(id)?.controller.openPath?.(clean);
      return;
    }
    openLocalWorkspaceApp(id, 'Files', 'file-explorer');
    await mounted.get(id)?.controller?.openPath?.(clean);
  }

  // The host injects the page ID in the HTML, before the configuration or owner is needed.
  const pageId = host.__TENDRIL__?.id || configurationReady.then(value => value.pageId || value.applicationId);
  // The Notebook's Python is started ahead when someone opens it or is about to (never at page boot),
  // so the first cell finds the kernel computed.
  function startKernelAhead(appName: string, mode: 'private' | 'shared') {
    if (!appManifestOf(appName)?.kernel || savesData() || document.hidden || (mode === 'shared' && !canWrite())) return;
    const descriptorRef = (snapshot.wm?.apps?.['python-kernel'] as AppSpec | undefined)?.descriptorRef;
    if (!descriptorRef) return;
    prefetchProcess?.({ descriptorRef }, { priority: 'high' });
    void notebookKernel?.startAhead(mode);
  }

  const localApps = connectLocalApps({progress,
    // A game with seats opens shared whenever this visitor may write: it has no private mode
    shared: ({ force = false }: { force?: boolean } = {}) => (force ? canWrite() && !herePlace() : sharedScope()) ? gui : null,
    page: pageId,
    open(id, title, kind, options) {
      forceTour = false;
      // What local-apps.ts passes.
      const props = options as NonNullable<Parameters<typeof openLocalWorkspaceApp>[3]> & { source?: unknown; branch?: { recovery?: unknown } };
      if (props.branch?.recovery) localLayout = 'focus';
      else if (props.source) localLayout = 'grid';
      openLocalWorkspaceApp(id, title, kind, props);
      const appName = props?.appName ?? props?.app?.id ?? props?.branch?.app ?? null;
      if (appName) startKernelAhead(appName, 'private');
    },
    close(id) {
      if (!localWindows.delete(id)) return;
      if (localFocusedId === id) localFocusedId = null;
      syncWindows();
      renderStatus();
    },
    windows: allWindows, focus: focusAnyWindow, openSharedGame,
  });
  // Links (desktop-links.ts): a replay plays at once in this browser, privately. Windows, apps
  // and scenes wait for the workspace, then open in the visitor's default scope. desktop-shell.ts
  // opens Welcome sections. A followed link leaves the address bar, so a reload does not repeat it.
  const readLink = () => desktopLink({ route: parseRouteHash(location.hash, { defaultPath: '/' }), search: location.search });
  function clearLink() {
    const url = new URL(location.href);
    url.searchParams.delete('demo');
    const { branch } = parseRouteHash(location.hash, { defaultPath: '/' });
    url.hash = branch ? formatRouteHash('/', { branch, defaultPath: '/' }) : '';
    history.replaceState(history.state, '', url);
  }
  // Cell links (c=): the app in a window asks for one, the Desktop copies it; opening one asks
  // the window's app to scroll to the cell and mark it (app-frame.ts `reveal`)
  function copyCellLink(win: PageWindow, cell: string | number) {
    const what = typeof cell === 'number' ? `cell ${cell + 1}` : `cell ${cell}`;
    if (win.isLocal) { toast(`This window is only in this tab, so ${what} has no link yet. Share the window to link to it.`); return; }
    void timeTravel.copyLink({ window: win.id, cell }, `${what} of ${win.title || 'this window'}`);
  }
  async function revealCell(id: string | null | undefined, cell: string | number): Promise<DeepLinkResult> {
    if (id === undefined) return { status: 'invalid', message: 'A link to a cell names its window too.' };
    const win = allWindows().find(w => w.id === id);
    if (!win) return { status: 'gone', message: 'That window has been closed, and its cells with it.' };
    const controller = mounted.get(win.id)?.controller;
    // A shared app window shown as a picture opens its app first, as Open does
    if (controller?.live === false) { openedHere.add(win.id); controller.start?.(); focusAnyWindow(win); }
    if (typeof controller?.reveal !== 'function') return { status: 'unsupported', message: 'This window cannot show a single cell.' };
    const found = await Promise.race([controller.reveal(cell), new Promise(resolve => setTimeout(() => resolve(null), 20000))]);
    if (found === true) return { status: 'ok' };
    if (found === null) return { status: 'not-yet', message: 'The app in that window has not opened yet. The window is here.' };
    return { status: 'gone', message: `That cell is no longer in ${win.title || 'this window'}. The rest of it is here.` };
  }

  async function followLink(link: NonNullable<ReturnType<typeof readLink>>) {
    clearLink();
    try {
      // The default scope depends on whether this visitor may write
      if (link.kind !== 'replay') await accessKnown;
      if (link.kind === 'replay') await localApps.watch(link.moves, { privately: true });
      else if (link.kind === 'demo') await startScene(PRIMARY_SCENE);
      else if (link.kind === 'scene') await startScene(link.id);
      else if (link.kind === 'app') await openAppById(link.id);
      else if (link.kind === 'window') {
        const win = allWindows().find(w => w.id === link.id);
        if (!win) throw Error('That shared window has been closed. Its apps are still on the desktop.');
        focusAnyWindow(win);
      }
    } catch (error) { reportError(error); }
  }
  // A deep link (#/?t=…&w=…&f=…) stays in the address while it is shown, so a reload shows it again
  const readDeepLink = () => parseDeepLink(parseRouteHash(location.hash, { defaultPath: '/' }));
  const followDeepLink = () => {
    const link = readDeepLink();
    if (link) autoDemoStarted = true;
    void timeTravel.follow(link);
  };
  followDeepLink();
  addEventListener('hashchange', followDeepLink);
  const warmLink = (link: ReturnType<typeof readLink>) => {
    if (!document.hidden && !savesData()) void warmLinkedApp(link).catch(warnOn('Linked app prefetch'));
  };
  let arrivingLink = readLink();
  warmLink(arrivingLink);
  // Acted on now, so there is one.
  if (arrivalPlan(arrivingLink).when === 'now') { autoDemoStarted = true; void followLink(arrivingLink as NonNullable<typeof arrivingLink>); arrivingLink = null; }
  else if (arrivalPlan(arrivingLink).when !== 'workspace') arrivingLink = null;
  addEventListener('hashchange', () => {
    const link = readLink();
    warmLink(link);
    const { when } = arrivalPlan(link);
    if (when === 'now' || (when === 'workspace' && workspaceReady)) void followLink(link as NonNullable<typeof link>);
    else if (when === 'workspace') arrivingLink = link;
  });
  renderScenes();
  desktop.addEventListener('pointerdown', () => closeDesktopDock());
  // Touch: drag a title bar to swap panes, swipe it to switch windows on a phone, the soft keyboard, the terminal key bar.
  mountTouchWm({ desktop, swap: placeWindowIntoSlot, focus: id => wmFocus(id) });
  mountKeyBar();
  // Draggable split divider between the two visible panes
  const splitResizer = $('split-resizer');
  if (splitResizer) {
    let draggingSplit = false;
    let pendingSplitPct: string | null = null;
    let splitRaf = 0;
    const flushSplitPct = () => {
      splitRaf = 0;
      if (pendingSplitPct !== null) {
        desktop.style.setProperty('--split-left', pendingSplitPct);
        pendingSplitPct = null;
      }
    };
    splitResizer.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      draggingSplit = true;
      splitResizer.classList.add('dragging');
      desktop.classList.add('dragging-split');
      splitResizer.setPointerCapture?.(ev.pointerId);
    });
    splitResizer.addEventListener('pointermove', ev => {
      if (!draggingSplit) return;
      const rect = desktop.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.max(25, Math.min(75, ((ev.clientX - rect.left) / rect.width) * 100));
      pendingSplitPct = `${pct.toFixed(1)}%`;
      if (!splitRaf) splitRaf = requestAnimationFrame(flushSplitPct);
    });
    const finishSplit = () => {
      if (!draggingSplit) return;
      draggingSplit = false;
      splitResizer.classList.remove('dragging');
      desktop.classList.remove('dragging-split');
      if (splitRaf) { cancelAnimationFrame(splitRaf); flushSplitPct(); }
      for (const entry of mounted.values()) {
        if (!entry.el.hidden) entry.controller.fit?.();
      }
    };
    splitResizer.addEventListener('pointerup', finishSplit);
    splitResizer.addEventListener('pointercancel', finishSplit);
    splitResizer.addEventListener('dblclick', () => {
      desktop.style.setProperty('--split-left', '50%');
      requestAnimationFrame(() => {
        for (const entry of mounted.values()) {
          if (!entry.el.hidden) entry.controller.fit?.();
        }
      });
    });
  }
  const fitVisibleWindows = () => {
    requestAnimationFrame(() => {
      for (const entry of mounted.values()) {
        if (!entry.el.hidden) entry.controller.fit?.();
      }
    });
  };
  let vpResizeTimer: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener('resize', () => {
    clearTimeout(vpResizeTimer ?? undefined);
    vpResizeTimer = setTimeout(() => {
      syncWindows();
      fitVisibleWindows();
    }, 120);
  });
  const flushAllProvisional = () => {
    for (const entry of mounted.values()) void entry.controller?.flush?.({ background: true }).catch(warnOn('Saving pending edits'));
  };
  window.addEventListener('pagehide', flushAllProvisional);
  let hideTrimTimer: ReturnType<typeof setTimeout> | null = null;
  let idleProcTrimTimer: ReturnType<typeof setTimeout> | null = null;
  let hadProcWin = false;
  function scheduleProcIdleTrim() {
    const hasProcWin = allWindows().some(w => w.kind === 'terminal' || w.kind === 'tui' || w.kind === 'canvas' || w.kind === 'view');
    if (hasProcWin) {
      hadProcWin = true;
      if (idleProcTrimTimer !== null) { clearTimeout(idleProcTrimTimer ?? undefined); idleProcTrimTimer = null; }
      return;
    }
    if (!hadProcWin || idleProcTrimTimer !== null || !session?.extensions?.call) return;
    idleProcTrimTimer = setTimeout(() => {
      idleProcTrimTimer = null;
      const stillNone = !allWindows().some(w => w.kind === 'terminal' || w.kind === 'tui' || w.kind === 'canvas' || w.kind === 'view');
      if (stillNone) {
        hadProcWin = false;
        void session?.extensions?.call?.('worker.trimIdle', []).catch(() => {});
      }
    }, 3000);
  }
  document.addEventListener('visibilitychange', () => {
    scheduleProcesses();
    if (document.visibilityState === 'hidden') {
      flushAllProvisional();
      clearTimeout(hideTrimTimer ?? undefined);
      // Keep warm WASI run-lane Workers (cc/llvm/node) across brief tab switches when a terminal is open
      const hasTerminal = allWindows().some(w => w.kind === 'terminal' || w.kind === 'tui');
      hideTrimTimer = setTimeout(() => {
        hideTrimTimer = null;
        if (document.visibilityState === 'hidden' && session?.extensions?.call) {
          void session.extensions.call('worker.trimIdle', []).catch(() => {});
        }
      }, hasTerminal ? 180_000 : 15_000);
    } else if (hideTrimTimer !== null) {
      clearTimeout(hideTrimTimer ?? undefined);
      hideTrimTimer = null;
    }
  });
  // The Shared VMs launcher (vm-hub-controller.ts), once the desktop is connected
  function openSharedVms() {
    closeDesktopDock();
    if (vmHub) void vmHub.openSharedRoomsHub().catch(reportError);
    else toast('Shared VMs open once this desktop connects.', { tone: 'info' });
  }
  function openChat() {
    closeDesktopDock();
    if (!sharedScope() || !window.tendril?.chat) { toast('Chat is available inside Shared VMs.', { tone: 'info' }); return; }
    markChatRead();
    renderAttentionPill();
    ensureChatMentions();
    window.tendril.chat.open();
  }
  function toggleFollowAgent() {
    followAgent = !followAgent;
    renderAgentPresence();
    toast(followAgent ? 'Following the agent across windows and files' : 'Stopped following the agent', { tone: 'ok' });
  }
  const openPopover = (id: string) => {
    for (const pop of document.querySelectorAll('.sb-pop:popover-open')) if (pop.id !== id) pop.hidePopover?.();
    try { $(id)?.showPopover?.(); } catch { /* Already open */ }
  };
  // Everything the status bar keeps in popovers is one search away in the command palette (dock.ts)
  function paletteCommands() {
    const shared = sharedScope();
    const agents = people.filter(p => p.kind === 'agent');
    const cmd = (icon: string, label: string, hint: string, run: () => unknown, extra = {}) => ({ cat: 'Action', icon, label, hint, run, ...extra });
    // The focused window's own actions (a game's Stop playing), named with the window's title
    const focusedWin = allWindows().find(w => w.id === activeWindowId(allWindows()));
    const windowActions = focusedWin ? windowCommands(focusedWin).map(item => cmd(iconKey(focusedWin), item.text, displayTitle(focusedWin), item.run)) : [];
    return [
      ...windowActions,
      cmd('history', 'Time travel · Rewind this computer', 'History', openTimeTravel),
      cmd('shield', 'What my browser did', 'Trust', () => $('sb-browser-work')?.click()),
      ...herePlace() ? [cmd('rooms', vmScope === 'shared' ? 'Back to shared' : 'Back to my VM', 'Session', () => void showPlace(false).catch(reportError))] : [cmd('rooms', shared ? `${currentMode().chipLabel} · People, invite & connection` : 'Personal · Share in a Shared VM', 'Session', () => openPopover('people-pop'))],
      shared && roomMeta?.inviteUrl ? cmd('link', 'Copy invite link', 'Shared VM', () => $('session-copy-invite')?.click()) : null,
      shared && together ? cmd('rooms', 'Invite people · QR code and link', 'Shared VM', () => together?.invite()) : null,
      shared ? cmd('chat', 'Chat with this Shared VM', 'Chat & voice', openChat) : null,
      shared ? cmd('rooms', followPeers ? 'Stop following others' : 'Follow others', 'Shared VM', () => { followPeers = !followPeers; syncWindows(); }) : null,
      agents.length ? cmd('agent', followAgent ? 'Stop following the agent' : 'Follow the agent', 'Agent', toggleFollowAgent) : null,
      agents.length ? cmd('history', 'Review & rewind the agent\'s changes', 'Agent', openTimeTravel) : null,
      cmd('agent', agents.length ? 'Connect another agent' : 'Connect an agent', 'Agent', () => openConnectAgent()),
      cmd('palette', 'Settings', 'Settings', () => { setSettingsPanel('settings'); openPopover('settings-pop'); }),
      cmd('app', 'Keyboard shortcuts', 'Alt+Shift+/', () => openShortcutHelp()),
      !$('session-name')?.hidden ? cmd('rooms', 'Your name · How others see you', 'Session', () => {
        openPopover('people-pop');
        queueMicrotask(() => $('session-name-line')?.querySelector('[data-action="edit"]')?.click());
      }) : null,
      cmd('remix', 'Use it in your own app · Add the sandbox to your code, or remix this page', 'Learn', () => openWelcomeAt('build-your-own')),
      cmd('link', 'Chronolog OS on GitHub', 'Learn', () => window.open('https://github.com/werg/chronolog-os', '_blank', 'noopener')),
      cmd('link', 'Chronolog on GitHub', 'Learn', () => window.open('https://github.com/werg/chronolog', '_blank', 'noopener')),
      host.tendril?.hostUi ? cmd('palette', 'Page options · Share, agents, voice, sync, offline, diagnostics', 'Settings', () => host.tendril?.hostUi?.openPageOptions()) : null,
    ];
  }

  function openConnectAgent() {
    if (!workspaceReady) {
      if (!failed) {
        startup.set('open-connect-agent', $('open-connect-agent'));
        showOpening();
      }
      return;
    }
    forceTour = false;
    closeDesktopDock();
    const existing = allWindows().find(w => w.kind === 'connect-agent');
    if (existing) {
      localFocusedId = existing.id;
      syncWindows();
      revealWindow(existing.id);
      return;
    }
    openLocalWorkspaceApp('local-connect-agent', 'Connect an agent', 'connect-agent');
  }

  const setSettingsPanel = (panel: string) => {
    const pop = $('settings-pop');
    if (!pop) return;
    const next = panel === 'settings' ? 'settings' : 'customize';
    pop.dataset.panel = next;
    for (const tab of pop.querySelectorAll('[data-pop-tab]')) {
      tab.setAttribute('aria-selected', String(tab.dataset.popTab === next));
    }
    pop.scrollTop = 0;
  };
  for (const tab of document.querySelectorAll('#settings-pop [data-pop-tab]')) {
    tab.addEventListener('click', () => setSettingsPanel(tab.dataset.popTab as string));
  }
  // One settings popover with two tabs (Customize, Settings): the gear reopens the tab last shown
  // (Customize at first); the desktop name and Customize open Customize, the palette's Settings opens Settings.

  const openCustomizePanel = () => {
    closeDesktopDock();
    setSettingsPanel('customize');
    const pop = $('settings-pop');
    if (!pop?.matches?.(':popover-open')) {
      try { pop?.showPopover?.(); } catch { /* Already shown or detached */ }
    }
    requestAnimationFrame(() => {
      if (pop) pop.scrollTop = 0;
      // A touch screen would raise its keyboard over the popover: there focus stays on the tab (desktop-a11y.ts)
      if (!matchMedia('(pointer: coarse)').matches) $('instance-name')?.focus?.({ preventScroll: true });
    });
  };
  const minimizeWindow = (id: string) => {
    animateMinimize(mounted.get(id)?.el, document.querySelector(`#window-tabs [data-tab-win-id="${CSS.escape(id)}"]`));
    minimized.add(id);
    stageSlots = stageSlots.filter(x => x !== id);
    const ids = new Set(allWindows().map(w => w.id));
    localFocusedId = mruWindowIds.find(x => x !== id && ids.has(x) && !minimized.has(x)) ?? null;
    syncWindows();
    if (localFocusedId) wmFocus(localFocusedId);
    else document.querySelector(`#window-tabs [data-tab-win-id="${CSS.escape(id)}"]`)?.focus();
  };
  const showDesktop = () => {
    const all = allWindows();
    if (!all.length) return;
    for (const w of all) minimized.add(w.id);
    stageSlots = [];
    localFocusedId = null;
    syncWindows();
  };

  const openEditDesktop = () => {
    forceTour = false;
    closeDesktopDock();
    minimizeWelcome();
    localLayout = 'grid';
    if (localWindows.has(placeId('local-preview'))) {
      localFocusedId = placeId('local-preview');
      syncWindows();
      mounted.get(placeId('local-preview'))?.controller?.setDir?.('/src');
    } else {
      openLocalWorkspaceApp('local-preview', 'Live Preview', 'live-preview', { initialDir: '/src' });
    }
    void openFileInWorkspace('/src/index.html');
  };

  const openNixPackages = () => {
    void loadNixPackages().then(({ openNixPackagesDialog }) => {
      openNixPackagesDialog({
        installedPackages: () => Object.keys(snapshot.os?.packages ?? {}),
        isShared: () => sharedScope(),
        runInTerminal: async cmd => {
          minimizeWelcome();
          const id = await openTerminal({ shared: sharedScope() });
          const terminal = await untilMounted(id);
          void terminal.runCommand?.(cmd);
        },
      });
    }).catch(reportError);
  };

  const dock = mountDesktopDock({
    // The drive Files opens here: the shared one, or the private copy of this place
    files: () => {
      if (!os) return null;
      if (!isPrivateMode()) return { place: 'shared', list: () => os.tree('/shared').walk(3) };
      return { place: herePlace() ?? 'private', list: async () => localVfsAdapter(ensureLocalSandboxBranch(), 'vfs').tree('/shared').walk() };
    },
    launchProcApp, launchDemoWorkspace: startPrimaryScene, openTerminal,
    openBrowser: openBrowserUrl,
    openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, reportError,
    openConnectAgent,
    // The palette lists "· private" rows for launchers that can also open privately here
    openPrivately: button => (sharedScope() && privateLaunch(button) ? () => launchPrivately(button) : null),
    openCustomize: openCustomizePanel,
    openEditDesktop,
    openNixPackages,
    openSharedRooms: () => openSharedVms(),
    commands: paletteCommands,
    attention: paletteAttentionItems,
    toggleTheme: () => {
      const next = appearance.toggleTheme();
      toast(`Switched to ${next} theme`, { tone: 'ok' });
    },
    showDesktop,
    setTour: value => { forceTour = value; },
    getWindows: allWindows,
    onFullscreenToggle: fitVisibleWindows,
    toggleLayout: () => { localLayout = localLayout === 'focus' ? 'grid' : 'focus'; syncWindows(); fitVisibleWindows(); },
    toggleFollow: () => { followPeers = !followPeers; syncWindows(); },
  });
  if ($('sb-attention')) $('sb-attention').onclick = () => dock.openPalette({ focusAttention: true });

  // Standby card quick actions & desktop right-click context menu
  // The desktop name opens its details (name, description, look)
  if ($('sb-desktop-name')) $('sb-desktop-name').onclick = openCustomizePanel;
  // Session popover: Share (private), switch or launch, chat
  const hideSessionPop = () => { try { $('people-pop')?.hidePopover?.(); } catch { /* Not open */ } };
  if ($('session-share')) $('session-share').onclick = () => { hideSessionPop(); openSharedVms(); };
  if ($('session-switch-vm')) $('session-switch-vm').onclick = () => { hideSessionPop(); openSharedVms(); };
  if ($('session-chat')) $('session-chat').onclick = () => { hideSessionPop(); openChat(); };
  // Agent popover: follow, review and rewind its changes, connect another
  const hideAgentPop = () => { try { $('agent-pop')?.hidePopover?.(); } catch { /* Not open */ } };
  if ($('agent-follow-btn')) $('agent-follow-btn').onclick = () => toggleFollowAgent();
  if ($('agent-rewind-btn')) $('agent-rewind-btn').onclick = () => { hideAgentPop(); openTimeTravel(); };
  if ($('agent-connect-btn')) $('agent-connect-btn').onclick = () => { hideAgentPop(); minimizeWelcome(); openConnectAgent(); };
  // Welcome's "Things to try": each ticks once tried in this browser (launch-demo and hero-agent run their own launchers)
  const TRIED = 'chronolog-desktop.tried';
  const tried = (): Set<string> => { try { return new Set(JSON.parse(localStorage.getItem(TRIED) ?? '[]') as string[]); } catch { return new Set(); } };
  const markTried = (key: string, set = tried()) => {
    set.add(key);
    try { localStorage.setItem(TRIED, JSON.stringify([...set])); } catch { /* Private mode: this view only */ }
    for (const btn of document.querySelectorAll(`[data-try="${CSS.escape(key)}"]`)) btn.dataset.tried = 'true';
  };
  for (const key of tried()) for (const btn of document.querySelectorAll(`[data-try="${CSS.escape(key)}"]`)) btn.dataset.tried = 'true';
  for (const btn of document.querySelectorAll('[data-try]')) {
    btn.addEventListener('click', () => {
      markTried(btn.dataset.try as string);
      if (btn.dataset.try === 'rewind') openTimeTravel();
      else if (btn.dataset.try === 'invite') { if (sharedScope() && together) together.invite(); else openSharedVms(); }
      else if (btn.dataset.try === 'verify') $('sb-browser-work')?.click();
      else if (btn.dataset.try === 'build') $('build-your-own')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    });
  }
  // Welcome, scrolled to one of its sections (the palette's Use it in your own app)
  const openWelcomeAt = (id: string) => {
    if ($('welcome')?.hidden) $('open-tour')?.click();
    requestAnimationFrame(() => $(id)?.scrollIntoView({ block: 'start' }));
  };
  // Use it in your own app: Remix opens this page's fork flow; the other actions are links
  for (const btn of document.querySelectorAll('[data-build="remix"]')) btn.addEventListener('click', () => { markTried('build'); $('open-forks')?.click(); });
  for (const link of document.querySelectorAll('#build-your-own a[href^="http"]')) link.addEventListener('click', () => markTried('build'));
  const ctxMenu = $('desk-context-menu');
  const closeCtxMenu = () => { if (ctxMenu && !ctxMenu.hidden) ctxMenu.hidden = true; };
  if (ctxMenu) {
    desktop.addEventListener('contextmenu', ev => {
      if ((ev.target as Element).closest('.wm-window, input, textarea, [contenteditable]')) return;
      ev.preventDefault();
      ctxMenu.hidden = false;
      const rect = ctxMenu.getBoundingClientRect();
      const x = Math.min(ev.clientX, Math.max(8, window.innerWidth - rect.width - 8));
      const y = Math.min(ev.clientY, Math.max(8, window.innerHeight - rect.height - 8));
      ctxMenu.style.left = `${x}px`;
      ctxMenu.style.top = `${y}px`;
      ctxMenu.querySelector('button')?.focus?.({ preventScroll: true });
    });
    ctxMenu.addEventListener('click', ev => {
      const btn = (ev.target as Element).closest('button[data-ctx]');
      if (!btn) return;
      const act = btn.dataset.ctx;
      closeCtxMenu();
      if (act === 'terminal') $('open-local-shell')?.click();
      else if (act === 'files') $('open-files')?.click();
      else if (act === 'preview') $('open-preview')?.click();
      else if (act === 'edit-desktop') openEditDesktop();
      else if (act === 'customize') openCustomizePanel();
      else if (act === 'rooms') openSharedVms();
      else if (act === 'palette') dock.togglePalette();
      else if (act === 'shortcuts') openShortcutHelp();
      else if (act === 'welcome') openWelcome();
    });
    document.addEventListener('pointerdown', ev => {
      if (!ctxMenu.hidden && !ctxMenu.contains(ev.target as Node)) closeCtxMenu();
    }, true);
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !ctxMenu.hidden) { ev.preventDefault(); closeCtxMenu(); }
    });
    window.addEventListener('resize', closeCtxMenu);
  }
  // Keyboard access to the window manager: Alt+Shift keys, help, split divider (desktop-a11y.ts)
  const narrow = () => matchMedia('(max-width: 860px)').matches;
  const wmFocus = (id: string) => {
    const win = allWindows().find(w => w.id === id);
    if (!win) return;
    minimizeWelcome();
    focusAnyWindow(win);
    const entry = mounted.get(id);
    if (!entry) return;
    if (focusesInput(true, { touch: touchScreen() })) entry.controller?.focus?.();
    if (!entry.el.contains(document.activeElement)) entry.el.focus({ preventScroll: true });
  };
  let openShortcutHelp = () => {};
  const a11yHandle = mountDesktopA11y({
    list: () => allWindows().map(w => ({ id: w.id, title: displayTitle(w) })),
    focusedId: () => $('welcome').hidden ? activeWindowId(allWindows()) : null,
    focus: wmFocus,
    fit: fitVisibleWindows,
    openPalette: () => dock.togglePalette(),
    maximize(id) {
      localFocusedId = id;
      localLayout = localLayout === 'focus' ? 'grid' : 'focus';
      syncWindows();
      fitVisibleWindows();
    },
    minimize(id) {
      minimizeWindow(id);
    },
    move(id, side) {
      const other = stageSlots.find(x => x !== id);
      if (!other || narrow()) return false;
      stageSlots = side === 'left' ? [id, other] : [other, id];
      localFocusedId = id;
      localLayout = 'grid';
      syncWindows();
      fitVisibleWindows();
      return true;
    },
    close(id) {
      const button = mounted.get(id)?.closeBtn;
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
  });
  openShortcutHelp = () => a11yHandle.showShortcuts();
  if ($('settings-shortcuts')) $('settings-shortcuts').onclick = () => {
    try { $('settings-pop')?.hidePopover?.(); } catch {}
    openShortcutHelp();
  };
  // Clicking the primary "Open the demo desktop" hero CTA should land users directly in a ready Terminal
  // rather than an empty desktop wallpaper when no windows are open yet.
  if ($('hero-enter-desktop')) {
    $('hero-enter-desktop').addEventListener('click', () => {
      if (allWindows().length > 0) return;
      if (workspaceReady) {
        void openTerminal({ shared: sharedScope() }).catch(reportError);
      } else if (!failed && $('open-local-shell')) {
        startup.set('open-local-shell', $('open-local-shell'));
        showOpening();
      }
    });
  }

  for (const id of queuedControls) {
    const button = $(id);
    if (button && !button.hidden) button.disabled = false;
  }
  for (const launch of document.querySelectorAll('[data-quick-exp="pi"]') as NodeListOf<HTMLButtonElement>) launch.disabled = false;
  $('welcome').addEventListener('welcomechange', () => syncWindows());
  syncWindows();
  performance.mark('desktop.interactive');
  // Nothing warms at start: a launcher warms its app on hover or focus (local-apps.ts)

  try {
    // Overlap Worker startup (`openBrowserOwner`) with loading the heavier UI session chunk (`desktop-session.ts`)
    // so the log opens immediately without waiting for xterm.js, Notebook, and Shared GUI bundles.
    const sessionRuntimePromise = import('./desktop-session.ts');
    const [openedConfiguration, { openBrowserOwner }] = await Promise.all([configurationReady, import('./desktop-boot.ts')]);
    await untilLocalOpen();
    configuration = openedConfiguration;
    if (configuration.pageId) readMarks = createReadMarks(`desktop:${configuration.pageId}`);
    // Before the workspace opens the chip says only what the configuration settles; else it stays "Connecting…"
    if (isSharedRoom() || isPrivateFirstDemo()) {
      syncScopeButtons();
      renderSessionChip();
    }
    showOpening();
    if (configuration.params?.demoMode === true) for (const link of document.querySelectorAll('[data-demo-only]')) link.hidden = false;
    const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
    signInUrl = configuration.serviceOrigin && configuration.pageId
      ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;
    const profileId = browserProfileId(configuration.applicationId);
    const [attachment, runtime] = await Promise.all([
      openBrowserOwner({
        workerUrl: new URL('./worker.mjs', import.meta.url),
        profileId,
        applicationId: configuration.applicationId,
        configuration,
        timeoutMs: 90_000,
        onProgress: ({ elapsedMs, stage }) => showOpening(formatOpeningStage(stage, elapsedMs, Boolean(configuration?.forkHandoff))),
        onRetry: ({delayMs}) => showOpening(`retry in ${Math.ceil(delayMs / 1000)}s`),
      }),
      sessionRuntimePromise,
    ]);
    ({
      createAdmissionCache, createDesktopSnapshotReader, joinWindowGroup, joinProcessGroup, processGroupRoot,
      slimProcessRecord, localProcessBranch, localVfsAdapter,
      createProcessPrefetcher, createShellWarmer, createVmHubController,
      mountStoppedNotice, mountNameHome, mountProcessScrubber,
    } = runtime);
    const {
      createApplicationBackend, createOsBridge, createLiveView, desktopProcessViews,
      packageShelf, enablePackage, sharedGui, roomAgents, reviewedSharedFile, notebookKernels,
    // The backend over the page session.
    } = runtime as Runtime & { createApplicationBackend: (session: PageSession) => ApplicationBackend };
    await untilLocalOpen();
    // A write the log refuses, at once or after this device showed it, is told and kept in the tray
    directLinks = attachment.rtc ?? null;
    // The page session, its writes guarded.
    session = followRefusals(timeTravel.guard(attachment.session), { explain: friendlyError, onRefused: refusals.add, onGone: refusals.remove }) as unknown as PageSession;
    mountStoppedNotice({ stopped: attachment.session.stopped, button: $('sb-stopped'), pop: $('stopped-pop'), explain: friendlyError, toast });
    activity.attachContentProgress(listener => session.onContentProgress?.(listener) ?? (() => {}), { label: 'Loading workspace data' });
    window.tendril?.application?.install?.(createApplicationBackend(session));
    window.tendril?.transport?.install?.(attachment.session);
    // Page options, Agents & MCP: the owner connects an assistant to this page
    void import('@tendriller/kit/helpers/hosted-mcp').then(({ enableHostedMcp }) => enableHostedMcp({ session: attachment.session }))
      .catch(warnOn('Connecting an assistant'));
    ({terminalJobUpdates, roomProcessPermissions, submitProcessWindow, writeRefusal, createTerminalWidget, foregroundArgv, processTreeTopic, classifyEffectCommand} = runtime);
    processStorage = openPageStorage({profileId});
    const rebasing = rebasePreference($('rebase-mode') as HTMLSelectElement, $('rebase-help'), processStorage.storage,
      configuration.applicationId, configuration.params?.demoMode === true);
    member = Boolean(session.status?.canAuthor);
    let answers: ReturnType<Awaited<ReturnType<typeof loadEgress>>['desktopTendril']> | null = null;
    const tendril = () => loadEgress().then(({ desktopTendril }) => (answers ??= desktopTendril(session))());
    os = createOsBridge(session, {
      topic: OS_TOPIC, procTopic: PROCS_TOPIC, procTopicFor: processTreeTopic as (pid?: string) => string, vfsTopic: 'vfs',
      outside: async (request, line) => (await tendril()).outside(request, line),
    });
    admissionCache = createAdmissionCache(session);
    shellWarmer = createShellWarmer({
      session, savesData, onError: backgroundError,
      // A terminal's first line waits for the shell, and its first Python for what the fork scene's
      // warm fetches. Unless the person has started something meanwhile, that warm follows at once
      runAhead: async branch => {
        const before = yields;
        await os.run('true', { preview: true, branch: await (branch as ReturnType<typeof ensureLocalSandboxBranch>) as unknown as NonNullable<Parameters<DesktopOs['run']>[1]>['branch'] });
        if (yields === before) warmSceneNow();
      },
    });
    prefetchProcess = createProcessPrefetcher(session, { savesData, onError: backgroundError });
    // Owner/admin inline Welcome copy editor backed by admin-only /system/welcome-copy.json (vfs:admin_only).
    if ($('welcome')) {
      void loadInlineCopy().then(({ mountInlineCopy, vfsCopyStorage }) => {
        if (!$('welcome') || welcomeCopy) return;
        welcomeCopy = mountInlineCopy($('welcome'), {
          canEdit: () => administrator,
          storage: vfsCopyStorage(os, '/system/welcome-copy.json'),
          buttonHost: $('welcome-copy-slot'),
          onStatus: (msg, tone) => toast(msg, { tone: tone === 'warn' ? 'warn' : 'ok' }),
        });
        return welcomeCopy.refresh();
      }).catch(warnOn('Loading welcome text'));
    }
    ({mountTuiBody, mountCanvasBody, mountViewBody} = desktopProcessViews({
      previewUntilDone, session, pageId: configuration.pageId as string, tabId, shortWho, canWrite, isFocused: id => localFocusedId === id,
      procOf, treeOf, jobFor, refreshFor, scrubberFor,
      revealWindow: id => { const win = allWindows().find(w => w.id === id); if (win) focusAnyWindow(win); },
      openBrowserUrl: (url, options) => openBrowserUrl(url, options),
      activity, onStepping, silence, account: myAccount, accountName,
      onProgramStatus: handleWindowProgramStatus,
    }));
    const kernelTopics = new Map();
    makeKernels = place => {
      const kernelTopic = (mode: 'private' | 'shared', pid: string) => mode === 'private' ? localTopicFor(pid, place) :
        kernelTopics.get(pid) ?? Object.keys(snapshot.trees ?? {}).find(t => Object.hasOwn(snapshot.trees[t] ?? {}, pid)) ?? processTreeTopic(pid);
      return notebookKernels({
      topicFor: kernelTopic as (mode: 'private' | 'shared', pid: unknown) => string,
      onError: backgroundError,
      onTree(mode, pid, topic) { if (mode === 'shared') kernelTopics.set(pid, topic); },
      rootPidFor: pid => processGroupRoot(pid, snapshot.trees?.[kernelTopic('shared', pid)], kernelTopic('shared', pid)),
      topic: PROCS_TOPIC,
      programs: () => snapshot.wm?.apps ?? {},
      simulate: ((mode: 'private' | 'shared', submission: Simulation) =>
        simulateSubmission(mode, submission, place ? { forkId: place } : undefined)) as unknown as NotebookOptions['simulate'],
      submit: ((mode: 'private' | 'shared', updates: DesktopUpdate[], options: Parameters<typeof submitLocalProcBatch>[1]) => activity.track('Notebook', () => (mode === 'private' ? submitLocalProcBatch(updates, options, place) : os.job.submitBatch(updates, options)) as Promise<unknown>, { detail: 'Running cell…' })) as unknown as NotebookOptions['submit'],
      permissions: async () => roomProcessPermissions(await (admissionCache as NonNullable<typeof admissionCache>).guests()),
      // Plots: files on the shared or private persisted drive, read when a cell shows them.
      writeFiles: (mode, files) => mode === 'private'
        ? Promise.all(files.map(({ path, bytes, mediaType }) =>
            localVfsAdapter(ensureLocalSandboxBranch(place), 'vfs').file(path).writeBytes(bytes, { mediaType })))
        : os.writeFiles(files.map(({ path, bytes, mediaType }) => ({ path, bytes, mediaType }))),
      readFile: async (mode, path) => mode === 'private'
        ? localVfsAdapter(ensureLocalSandboxBranch(place), 'vfs').file(path).readBytes().catch(() => null)
        : os.file(path).readBytes(),
      printed: mode => stepOutputReader((mode === 'private' ? ensureLocalSandboxBranch(place) : session) as unknown as Parameters<typeof stepOutputReader>[0], PROCS_TOPIC),
      who: () => shortWho(),
      // Comparison forks left running are found among this device's forks (notebook-host.ts).
      list: async mode => Object.fromEntries((mode === 'private' ? localProcesses(place) : sharedProcesses()).map(p => [p.pid, p])),
      deviceKey: () => myDeviceId() ?? null,
      account: () => myAccount(),
      // Bytes of the Python image and packages a cold kernel start downloads (shown under the cell).
      onContentProgress: (_mode, listener) => session.onContentProgress?.(listener) ?? (() => {}),
      signals: (session.signals ?? null) as unknown as NotebookOptions['signals'],
      autoCoprocess: () => canWrite(),
      // A cell's badge, as the terminal's: who signed it, whether this tab ran it, what was checked
      // of that run and whether the cell shows what it printed. The run is one fact in its kernel's
      // process tree (notebook-host.ts reads its record): no topic's counts speak for it
      // (trust-ui.ts `runBadge`); a private kernel runs here.
      async trust(mode, { signerKey, factId, mine, output }) {
        const b = await desktopTrust.runBadge({ signerKey, factId, mine: mine || mode === 'private', output: output as Parameters<typeof runOutput>[1] });
        return { state: b.state, label: b.text, tone: b.tone, detail: b.detail, signer: b.signers };
      },
      // The notebook asks for its badges again when this browser checks something (a Verify, a proof)
      // or the log folds a step it ran, checked or proved: the answers read that evidence (notebook-host.ts)
      checks: { costs: () => demand.costs(), onChecked: fn => demand.onChecked(fn) },
      async read(mode, pid) {
        const readOne = async (topic: string, queryFn: (topic: string) => Promise<unknown>) => {
          try { return slimProcessRecord((await queryFn(topic)) as Parameters<typeof slimProcessRecord>[0]); }
          catch (error) {
            if (/^(?:SESSION_TOPIC_NOT_QUERYABLE|UNKNOWN_TOPIC):/u.test(String((error as Error | undefined)?.message ?? ''))) return null;
            throw error;
          }
        };
        if (mode === 'private') {
          const cached = treesAt(place).get(localTopicFor(pid, place))?.[pid];
          if (cached) return { proc: cached };
          // Query the private persisted branch, which keeps private kernels across page reloads.
          const branch = ensureLocalSandboxBranch(place);
          const queryLocal = (topic: string) => branch.query(topic, { query: 'get', arguments: { pid, history: 'refs' } });
          const topic = localTopicFor(pid, place);
          return { proc: await readOne(topic, queryLocal) };
        }
        const queryShared = (topic: string) => readDesktopProcess(session, pid, topic, { history: 'refs' });
        const topic = kernelTopic(mode, pid);
        return { proc: await readOne(topic, queryShared) };
      },
    });
    };
    notebookKernel = makeKernels(null);
    // Network access for this device's own processes in the shared workspace, asked here (egress-approval.ts).
    void loadEgress().then(({ desktopEgress }) => {
      egress = desktopEgress({ session, simulate: simulateSubmission as unknown as PageSimulate, storage: processStorage.storage, tendril, procTopic: PROCS_TOPIC,
        onError: error => {
          console.warn('Network access:', error);
          const plain = friendlyError(error);
          toast(plain ? `${plain.title} ${plain.next}` : `Network access failed: ${(error as Error | undefined)?.message ?? error}`, { tone: 'warn', duration: 6000 });
        } });
      const initialOwner = myPrincipal();
      if (initialOwner) egress.setOwner(initialOwner);
      if (snapshot?.trees) egress.setTrees(snapshot.trees);
      window.addEventListener('pagehide', event => { if (!event.persisted) egress?.stop?.(); });
    }).catch(err => console.warn('Network access setup failed:', err));
    egressList.hidden = false;
    gui = sharedGui({os,session:session as unknown as Parameters<Runtime['sharedGui']>[0]['session'],tabId,processStorage,previewUntilDone,allowOrdered:rebasing.enabled,canWrite,activity:activity as unknown as Parameters<Runtime['sharedGui']>[0]['activity'],kernelFor:(win,mode)=>kernelOf(win,mode),subscribeKernelStatus:(mode,pid,fn)=>notebookKernel?.subscribeStatus?.(mode,pid,fn)??(()=>{}),setSeat:args=>wmCommand('setSeat',args),refresh:()=>live.refresh(),
      page:configuration.pageId || configuration.applicationId,
      pictures: configuration.privateLog === false,
      contentVisibility: configuration.privateLog === true ? 'private' : 'public',
      resumeRecovery: record => localApps.resume(record),
      focus:win=>{if (localFocusedId!==win.id) focusAnyWindow(win);},
      open:async args=>{
        forceTour=false;
        localFocusedId=args.id;
        if (args.source) localLayout='grid';
        closeDesktopDock();
        $('computer-section').scrollIntoView({block:'start'});
        await wmCommand('openWindow',args);
        // Only the device that opened this app starts its kernel ahead, never a joining reader.
        startKernelAhead(args.appName, 'shared');
      },
    });
    launchRoomPackage = async pkg => {
      return progress(pkg.title, async report => {
        report('Checking the program…');
        await enablePackage(session,os,{...pkg,name:pkg.id},administrator);
        report('Opening the window…');
        return gui.launch(pkg);
      });
    };
    renderPackages=packageShelf({os,session,launch:launchRoomPackage,command:wmCommand,admin:()=>administrator,
      shared:sharedScope,packages:()=>(snapshot.wm?.packages??{}) as Record<string, InstalledPackage>});
    $('package-install').onclick=()=>$('package-file').click();
    // Chat is the Shared VM's conversation (the agent pipe in `os`), shown by the runtime chat:
    // @cloud / @local are relays this tab asks, and a file in a message saves to /shared/proposals/.
    const chat = window.tendril?.chat ?? null;
    roomAgent = roomAgents({ configuration, onChange(relays) { chat?.configure({ relays: relays as ChatRelays }); } });
    let cloudChecked = false;
    chat?.configure({
      title: 'Chat',
      relays: roomAgent.relays() as ChatRelays,
      saveFile: reviewedSharedFile({session, submit: submitShared, canWrite}),
      connectAgent() { chat.close(); openConnectAgent(); },
      resolveAuthor(publicKeyHex, { self }) {
        if (self) return shortWho();
        const peer = people.find(p => p.device === publicKeyHex);
        if (peer?.label) return peer.label;
        return guestName(String(publicKeyHex ?? '').slice(0, 4)) || null;
      },
    });
    let roomNotice: 'private' | 'loading' | 'signin' | 'open' | 'no-agent' | undefined;
    const hasAnsweringAgent = () => people.some(p => p.kind === 'agent')
      || (window.tendril?.agents?.snapshot?.()?.agents?.length ?? 0) > 0
      || Boolean(roomAgent?.relays?.()?.cloud);
    syncRoomChat = () => {
      // Someone signed in talks on the page itself too, outside a Shared VM
      if (!sharedScope() && !accountHolder()) {
        if (roomNotice !== 'private') {
          roomNotice = 'private';
          chat?.close?.();
          chat?.configure({ notice: { message: 'Chat is available inside Shared VMs.', disableComposer: true } });
        }
        return;
      }
      const next = !workspaceReady
        ? 'loading'
        : !(member || accountHolder() || anonymousWrite)
          ? 'signin'
          : hasAnsweringAgent() || !sharedScope()
            ? 'open'
            : 'no-agent';
      if (next === roomNotice) return;
      roomNotice = next;
      chat?.configure({
        notice: next === 'loading'
          ? { message: 'Loading Shared VM…', disableComposer: true }
          : next === 'signin'
            ? { message: 'Sign in to join the chat.', ...(signInUrl ? { actionLabel: 'Sign in', actionUrl: signInUrl } : {}), disableComposer: true }
            : next === 'no-agent'
              ? {
                  message: 'No agent is connected to this Shared VM yet. Connect your local agent (Claude Code, Antigravity, or Codex) to chat with an AI here.',
                  actionLabel: 'Connect an agent',
                  actionKind: 'connect-agent',
                }
              : null,
      });
    };
    syncRoomChat();
    let customPageTitle = document.title;
    const showRoomPings = ({ pingIds, unreadCount }: { pingIds?: readonly unknown[] | null; unreadCount?: number | null }) => {
      const count = sharedScope() ? (pingIds?.length ?? 0) : 0;
      // The taskbar's Chat carries what the dock's button does: pings, else unread
      const unread = sharedScope() ? Math.max(0, unreadCount ?? 0) : 0;
      const pin = $('tb-chat-tag');
      if (pin) {
        pin.textContent = count ? '@' + (count > 1 ? count : '') : unread ? (unread > 9 ? '9+' : String(unread)) : '';
        pin.closest('button')?.setAttribute('aria-label', count ? `Chat, ${count} mention${count === 1 ? '' : 's'} or replies` : unread ? `Chat, ${unread} unread` : 'Chat');
      }
      const label = count === 1 ? '1 ping' : count + ' pings';
      const title = count ? '(' + label + ') ' + customPageTitle : customPageTitle;
      if (document.title !== title) document.title = title;
      $('room-chat-tag').textContent = count ? String(count) : '';
      if ($('session-chat-tag')) $('session-chat-tag').textContent = count ? String(count) : '';
    };
    if (window.tendril?.chat) {
      const onChatSnapshot = (snap: RuntimeChatSnapshot) => {
        showRoomPings(snap);
        if ((snap.unreadCount ?? 0) === 0 && (snap.pingIds?.length ?? 0) === 0) markChatRead();
        renderAttentionPill();
      };
      onChatSnapshot(window.tendril.chat.snapshot());
      window.tendril.chat.onChange(onChatSnapshot);
      window.tendril.chat.onOpenRequest(open => {
        if (open) {
          markChatRead();
          renderAttentionPill();
          ensureChatMentions();
        }
      });
    }
    $('open-room-chat').onclick = () => { if (!sharedScope()) return; openChat(); };

    // --- Instance Customization (Private Persisted & Shared Rooms) + Shared Rooms Hub ---
    vmHub = createVmHubController({
      $,
      activity,
      appearance,
      configuration,
      ensureLocalSandboxBranch: () => ensureLocalSandboxBranch(null),
      getAdministrator: () => administrator,
      getRoomMeta: () => roomMeta,
      getSignInUrl: () => signInUrl,
      getWorkspaceReady: () => workspaceReady,
      isPrivateMode,
      isTransitoryRoom,
      loadSharedRooms,
      localTrees,
      localWindows,
      onCustomPageTitle: nextTitle => { customPageTitle = nextTitle; },
      onDirectoryStats: nextStats => { sharedVmDirectoryStats = nextStats; },
      renderSharedVmStats,
      reportError,
      session,
      setRoomMeta: nextMeta => { roomMeta = nextMeta; },
      hasAccount: accountHolder,
      syncScopeButtons,
      syncWindows,
      updateRoomPills,
      warnOn,
      wmCommand,
    });
    const { applyDesktopMeta, fetchRoomMeta } = vmHub;


    // Pi's private scratchpad and descriptor load when someone reaches for Pi, not for every visitor.
    let warmedPiDescriptor: string | null = null;
    const warmPi = () => {
      const descriptorRef = (snapshot.wm?.apps?.pi as AppSpec | undefined)?.descriptorRef;
      if (warmedPiDescriptor === descriptorRef || !workspaceReady || !descriptorRef || savesData()) return;
      warmedPiDescriptor = descriptorRef;
      void session.extensions.call('sandbox.warm', [{ casRefs: [descriptorRef] }]).catch(error => {
        if (warmedPiDescriptor === descriptorRef) warmedPiDescriptor = null;
        backgroundError(error, 'Pi warm-up');
      });
    };
    for (const launcher of [$('open-pi'), ...document.querySelectorAll('[data-quick-exp="pi"]')]) {
      launcher?.addEventListener('pointerenter', warmPi);
      launcher?.addEventListener('focus', warmPi);
    }
    // Notebook's Python is fetched and started ahead on hover or focus, so Cell 1 starts fast.
    let warmedNotebookDescriptor: string | null = null;
    const warmNotebook = () => {
      const descriptorRef = (snapshot.wm?.apps?.['python-kernel'] as AppSpec | undefined)?.descriptorRef;
      if (!workspaceReady || !descriptorRef || savesData()) return;
      startKernelAhead('notebook', sharedScope() ? 'shared' : 'private');
      if (warmedNotebookDescriptor === descriptorRef) return;
      warmedNotebookDescriptor = descriptorRef;
      void session.extensions.call('sandbox.warm', [{ casRefs: [descriptorRef] }]).catch(error => {
        if (warmedNotebookDescriptor === descriptorRef) warmedNotebookDescriptor = null;
        backgroundError(error, 'Notebook warm-up');
      });
    };
    for (const launcher of [$('open-notebook'), $('scene-notebook'), ...document.querySelectorAll('[data-launch="open-notebook"]')]) {
      launcher?.addEventListener('pointerenter', warmNotebook);
      launcher?.addEventListener('focus', warmNotebook);
    }
    let rootRuns: ReturnType<Awaited<ReturnType<typeof loadRootRuns>>['desktopRootRuns']> | null = null;
    // `sudo` in a terminal asks this page's members, and so does `pkg add` for a name that is taken (root-runs.ts)
    const watchRootRequests = async () => {
      const { desktopRootRuns } = await loadRootRuns();
      rootRuns ??= desktopRootRuns({ session, os, osTopic: OS_TOPIC,
        me: () => ({ principals: [names?.account, myDeviceId()], administrator }) });
      await rootRuns.update(snapshot.sudo ?? [], snapshot.os?.packages ?? {});
    };
    watchRootRequestsRef = watchRootRequests;
    let lastSnapshotError = '';
    live = createLiveView({
      onChange: listener => session.onChange(listener),
      onStatus: listener => session.onStatus(st => {
        const peers = Number((st as { connectedPeers?: number } | null | undefined)?.connectedPeers ?? 0);
        if (peers !== directPeerCount) {
          directPeerCount = peers;
          renderSessionChip();
        }
        listener(st);
      }),
      readView: () => session.readView(),
    }, derive, {
      pauseWhenHidden: true,
      onError(caught: unknown) {
        const err = caught as Error | undefined;
        const msg = String(err?.message ?? err);
        lastSnapshotError = msg;
        if (!workspaceReady && /(?:UNKNOWN_TOPIC|SESSION_TOPIC_NOT_QUERYABLE):/u.test(msg)) {
          showOpening('waiting for workspace bindings');
          return;
        }
        console.error('Desktop snapshot failed', err);
        if (!workspaceReady) showOpening('workspace sync interrupted');
        else { const plain = friendlyError(err); status.textContent = plain ? plain.title : `Sync error: ${err?.message ?? err}`; }
      },
    });
    let accessRefreshInFlight: Promise<unknown> | null = null;
    let accessRefreshPending = false;
    let announcedLabel: string | undefined;
    const maybeRunInitialDesktopLaunch = () => {
      if (!workspaceReady) return;
      if (shouldDeferInitialLaunch({
        accessSettled,
        sharedConfig: isSharedRoom(),
        privateFirstDemo: isPrivateFirstDemo(),
      })) return;
      // Restore a returning visitor's open personal windows once access settles so a live Shared VM
      // never warms or restores personal windows by mistake.
      if (isPrivateMode() && !isSharedRoom() && !herePlace()) forkSceneWarm.whenIdle();
      if (isPrivateMode() && !isSharedRoom() && !herePlace() && !privateWorkspaceHydrated) {
        privateWorkspaceHydrated = true;
        if (!autoDemoStarted && localWindows.size === 0) {
          const saved = loadSavedPrivateWindows();
          if (saved.windows.length > 0) {
            autoDemoStarted = true;
            for (const item of saved.windows) {
              if (item.kind === 'local-app') {
                if (guiCatalog.some(a => a.id === item.appId)) void localApps.open(item.appId as string, item.pid ? { pid: item.pid } : {});
              } else {
                openLocalWorkspaceApp(item.id, item.title, item.kind);
              }
            }
            if (saved.focusedId && localWindows.has(saved.focusedId)) {
              localFocusedId = saved.focusedId;
              syncWindows();
            }
          }
        }
      }
      // The template's demoMode starts a clean desktop window for whoever arrives at an empty desktop
      // and opportunistically warms the WASI shell & demo scene assets while idle.
      if (configuration.params?.demoMode) {
        // Only queue non-blocking CAS idle prefetch at boot (never run Wasm on the Worker
        // until a terminal mounts so opening Notebook/Life/Files has 0 Worker contention).
        scheduleShellWarm(null, { prefetchOnly: true });
        scheduleDemoAssetPrefetch();
        if (!autoDemoStarted && !herePlace() && localWindows.size === 0 && (!sharedScope() || (snapshot.wm?.list?.length ?? 0) === 0)) {
          autoDemoStarted = true;
          if (isSharedRoom()) {
            if (sharedScope()) void openTerminal({ shared: true }).catch(reportError);
          } else if (isPrivateMode()) {
            void openTerminal({ shared: false }).catch(reportError);
          } else {
            startPrimaryScene();
          }
        }
      }
    };
    // Your name: one home in the session popover, and a short hint under the chip the first time
    const nameHome = $('session-name') ? mountNameHome({
      section: $('session-name'), line: $('session-name-line'), chip: $('sb-session'),
      call: (name, ...args) => session.extensions.call(name, args),
      openPopover: () => openPopover('people-pop'),
      onChange(next) {
        names = next ?? names;
        renderStatus();
        if (announcedLabel !== shortWho()) {
          announcedLabel = shortWho();
          announceSelf('online', { summary: 'in workspace' });
        }
      },
    }) : null;
    live.subscribe(snap => {
      if (snap?.value) {
        const wasReady = workspaceReady;
        const changedAuthority = workspaceReady && snapshot.authorityRoot !== (snap.value as PageSnapshot).authorityRoot;
        snapshot = snap.value as PageSnapshot;
        if (changedAuthority) void refreshAccess().catch(warnOn('Refreshing workspace access'));
        egress?.setTrees(snapshot.trees);
        if (snapshot.sudo?.length) void watchRootRequests().catch(warnOn('Following root requests'));
        renderAttentionPill();
        index.record(snapshot.wm?.list);
        together?.changed();
        notebookKernel?.notifyProcessChange?.();
        privateFork?.kernels?.notifyProcessChange?.();
        if (welcomeCopy && (lastWelcomeVfsKey === null || snapshot.vfsLastOpId === null || snapshot.vfsLastOpId !== lastWelcomeVfsKey)) {
          lastWelcomeVfsKey = snapshot.vfsLastOpId ?? null;
          void Promise.resolve(welcomeCopy.refresh()).catch(warnOn('Refreshing welcome text'));
        }
        if (!workspaceReady) {
          workspaceReady = true;
          workspaceOpened();
          bootActivity.done();
          // Warm the OS shell reducer, WASI shell descriptor, VFS /shared dentries & run-lane Worker
          // during browser idle time so the very first cold `ls` runs with 0 cold-download latency.
          if (!savesData()) {
            const scheduleIdle = globalThis.requestIdleCallback ?? (fn => setTimeout(fn, 150));
            scheduleIdle(() => {
              void session.extensions.call('sandbox.warm', []).catch(warnOn('Sandbox warm-up'));
              shellWarmer?.(null, { prefetchOnly: false });
              // Idle-prefetch Node.js (bin/node.wasm + hot bootstrap libs) after shell warm-up when online on a non-2G link
              const conn = (navigator as { connection?: { effectiveType?: string } }).connection;
              if (!document.hidden && conn?.effectiveType !== '2g' && conn?.effectiveType !== 'slow-2g') {
                scheduleIdle(() => {
                  if (!savesData() && !document.hidden) {
                    void session.extensions.call('os.prefetchNode', [{ priority: 'idle' }]).catch(() => {});
                  }
                });
              }
            });
          }
          if (!localWindows.size && restoreFocus && snapshot.wm?.list?.some(w=>w.id===restoreFocus))
            localFocusedId = restoreFocus;
          localApps.setMergeRecovery(record => {
            // A window shown as a picture opens its app first, as Open does
            const id = record.recovery?.window, controller = mounted.get(id as string)?.controller;
            if (controller?.live === false) { openedHere.add(id as string); controller.start?.(); }
            return gui.reconcileRecovery(record);
          });
          $('open-room-chat').disabled = !window.tendril?.chat;
          document.removeEventListener('click', queueLaunch, true);
          performance.mark('desktop.session-ready');
          startPresence();
          // Who can do what, and administrators' moderation (reads the page's rules only when opened)
          void loadModeration().then(({ mountModeration }) => {
            mountModeration({ session, people: () => people, wm: () => snapshot.wm, procs: () => Object.fromEntries(sharedProcesses().map(p => [p.procTopic + '/' + p.pid, p])), gameSeats, onChanged: () => void live.refresh() });
          }).catch(err => console.warn('Moderation setup failed:', err));
          timeTravel.attach({
            session: attachment.session, windows: allWindows, procOf,
            focusWindow: id => { const win = allWindows().find(w => w.id === id); if (win) focusAnyWindow(win); return Boolean(win); },
            openCell: (id, cell) => revealCell(id, cell),
            openFile: path => openFileInWorkspace(path), hasAccount: accountHolder, openForks: () => $('open-forks')?.click(),
          });
          dock.updateConfiguration(configuration);
          // Launches asked for before the workspace opened stay private across the handoff;
          // later ones open in the default scope. A link or a queued launch decides what opens.
          if (startup.size || arrivingLink) autoDemoStarted = true;
          const launches = startup.take();
          queueMicrotask(() => {
            for (const button of launches) {
              if ((button as HTMLButtonElement).disabled) reportError(Error('A queued app is unavailable on the current machine.'));
              else button.click();
            }
            if (arrivingLink) {
              const link = arrivingLink;
              arrivingLink = null;
              void followLink(link);
            }
            try {
              if (sessionStorage.getItem('chronolog.desktop.pendingAction') === 'connect-agent') {
                sessionStorage.removeItem('chronolog.desktop.pendingAction');
                minimizeWelcome();
                openConnectAgent();
              }
            } catch {}
          });
        }
        // Resolve scope first so initial room meta, windows, and chat hydrate accurately on reload and cold joins.
        renderStatus();
        if ((sharedScope() || isSharedRoom()) && snapshot.wm?.desktopMeta) {
          applyDesktopMeta(snapshot.wm.desktopMeta);
        }
        syncWindows(wasReady && !changedAuthority ? (snapshot.changedTopics ?? null) : null);
        syncRoomChat();
        // Hydrate live room-meta (all shared rooms so visibility & invite URL stay accurate) or local customization.
        if (workspaceReady && !roomMeta && (isSharedRoom() || vmScope === 'shared')) {
          void fetchRoomMeta().then(meta => {
            if (meta && !snapshot.wm?.desktopMeta) {
              applyDesktopMeta({ name: meta.name, description: meta.description, style: meta.style });
            }
          });
        } else if (workspaceReady && accessSettled && isPrivateMode() && !isSharedRoom() && !herePlace() && !loadCachedPrivateMeta()) {
          void ensureLocalSandboxBranch().topicState('wm').then(localWm => {
            const meta = localWm as { privateMeta?: unknown; desktopMeta?: unknown } | null | undefined;
            const restored = meta?.privateMeta ?? meta?.desktopMeta;
            if (restored) {
              saveCachedPrivateMeta(restored);
              applyDesktopMeta(restored);
            }
          }).catch(() => {});
        }
        maybeRunInitialDesktopLaunch();
      }
    });

    const accessKey = (st: SessionStatus | null | undefined) => `${Boolean(st?.canAuthor)}|${st?.network ?? st?.connected ?? st?.online}|${Boolean(st?.signalStream)}`;
    let lastAccessStatusKey = accessKey(session.status);
    let previousStatus: SessionStatus | null | undefined;
    function reportSessionErrors(st: SessionStatus | null | undefined) {
      if (!roomFullNotified && String(st?.syncError ?? st?.signalError ?? '').includes('ROOM_FULL')) {
        roomFullNotified = true;
        toast('This Shared VM is at its 10-person limit (returning participants can rejoin). Open Shared VMs to launch your own or join another!', { tone: 'warn' });
      }
      // Updating access keys is a pending state: one quiet note, no failure (the write goes out by itself)
      if (pendingSync(st?.syncError) && !pendingSync(previousStatus?.syncError)) {
        const note = friendlyError(st?.syncError);
        toast(`${note?.title ?? 'Updating access keys…'} ${note?.next ?? ''}`.trim());
      }
      for (const [field, operation] of [['contentPublishError', 'Publishing local content'], ['lastPrefetchError', 'Background download'], ['syncError', 'Workspace sync']] as const) {
        if (field === 'syncError' && pendingSync(st?.syncError)) continue;
        if (st?.[field] && st[field] !== previousStatus?.[field]) backgroundError(Error(st[field]), operation);
      }
      previousStatus = st;
    }
    reportSessionErrors(session.status);
    session.onStatus?.((st: SessionStatus) => {
      reportSessionErrors(st);
      const nextMember = Boolean(st?.canAuthor);
      member = nextMember;
      // Avoid firing name.state + admission.state RPCs on every routine push/pull sync tick.
      // Only re-fetch access when authoring capability, connection readiness, or authority changes.
      const key = accessKey(st);
      if (key === lastAccessStatusKey) return;
      lastAccessStatusKey = key;
      void refreshAccess().catch(warnOn('Refreshing workspace access'));
    });

    async function refreshAccess() {
      (admissionCache as NonNullable<typeof admissionCache>).set(null);
      if (accessRefreshInFlight) {
        accessRefreshPending = true;
        return accessRefreshInFlight;
      }
      accessRefreshInFlight = (async () => {
        const [pageName, ensured] = await Promise.all([
          session.extensions.call('name.state', []).catch(warnOn('Refreshing display name')),
          (admissionCache as NonNullable<typeof admissionCache>).ensure().catch(warnOn('Refreshing room permissions')),
        ]);
        if (accessRefreshPending) return;
        const admission = ensured as Exclude<typeof ensured, void> | undefined;
        names = pageName ?? null;
        nameHome?.update(names);
        // What waits for this account is due, and only now may it be known
        scheduleProcesses();
        egress?.setOwner(myPrincipal());
        administrator = Boolean(admission?.administrator);
        welcomeCopy?.syncRole();
        rebasing.update(admission ?? null);
        publicWorkspace = Boolean(admission?.canOpenAccess);
        if (publicWorkspace && accountHolder() && !cloudChecked) {
          cloudChecked = true;
          void roomAgent.checkCloud();
        }
        pageAccess = admission?.access ?? null;
        anonymousWrite = admission?.access === 'write-anonymous' || admission?.guests?.who === 'anyone';
        syncWindows();
        renderStatus();
        syncRoomChat();
        accessSettled = true;
        accessReady();
        maybeRunInitialDesktopLaunch();
        if (announcedLabel !== shortWho()) {
          announcedLabel = shortWho();
          announceSelf('online', { summary: 'in workspace' });
        }
      })().finally(() => {
        accessRefreshInFlight = null;
        if (accessRefreshPending) {
          accessRefreshPending = false;
          return refreshAccess();
        }
        if (!accessSettled) {
          accessSettled = true;
          accessReady();
          maybeRunInitialDesktopLaunch();
        }
      });
      return accessRefreshInFlight;
    }
    window.addEventListener('online', () => { if (publicWorkspace && accountHolder()) void roomAgent.checkCloud(); });
    void refreshAccess().catch(warnOn('Refreshing workspace access'));
    syncWindows();
    renderStatus();
    await initialDesktopSnapshot(live, session, {
      timeoutMs: 45_000,
      onStatus: msg => showOpening(msg),
      lastError: () => lastSnapshotError,
    });
  } catch (error) {
    bootActivity.done();
    if (workspaceReady) { reportError(error); return; }
    failed = true;
    const discarded = startup.size;
    startup.clear();
    const info = describeBootFailure(error);
    if ((error as OpenFailure)?.limit?.kind === 'hard-quota' || (error as OpenFailure)?.code === 'do_daily_quota_exceeded') {
      document.removeEventListener('click', queueLaunch, true);
      showOpening('service quota reached · local personal apps remain available');
      reportError(error);
    } else {
      showOpening(discarded ? 'workspace unavailable · queued launches cancelled' : `workspace unavailable · ${info.title.replace(/\.$/u, '').toLowerCase()}`);
    }
    showBootError(error);
    status.title = (error as OpenFailure)?.message ?? String(error);
  }
};

whenEngineReady(() => {
  void boot().catch(err => {
    const el = $('status');
    if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
  });
});
