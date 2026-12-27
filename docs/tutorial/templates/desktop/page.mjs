// First: a browser without what the OS needs gets a card that says so, and the Desktop does not boot.
import { engineSupport } from './engine-support.mjs';
import { resolveDesktopDomain } from './domain-id.mjs';
import { agentActivityWord, renderAgentPresenceBar, renderPresenceListEl } from './desktop-agent-presence.mjs';
import { desktopIndex, initialDesktopSnapshot, readDesktopProcess } from './startup.mjs';
import { shouldUpdateMountedWindow } from './window-update.mjs';
import { createProcsWindowMounter, createShellWindowMounter } from './shell-window.mjs';
import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { rebasePreference } from './rebase.mjs';
import { processScheduler, wakeableHere } from '@tendriller/kit/helpers/process-scheduler';
import { createSilenceWatch, silenceKey } from '@tendriller/kit/helpers/silent-steps';
import { stepUpdate, submitPrivate } from './process-submit.mjs';
import { loadCachedPrivateMeta, mountAppearance, saveCachedPrivateMeta } from './appearance.mjs';
import { animateMinimize, mountDesktopA11y, removeWindowAnimated, sessionChipLabel, sessionChipName } from './desktop-a11y.mjs';
import { reopenWindowArgs, windowClosePlan } from './window-close.mjs';
import { deliveryProblem, slowConfirmation } from './saving-status.mjs';
import { announce, reducedMotion, sound, toast } from './desktop-design.mjs';
import { builtin, warmLinkedApp } from './app-assets.mjs';
import { connectLocalApps, mountLocalApp, mountPuzzlePicker } from './local-apps.mjs';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { presencePeople } from '@tendriller/kit/helpers/presence';
import { describeOsProgram, isProcessTreeTopic, processGroupRoot, processTreeTopic as resolveProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import { stepOutputReader } from '@chronolog/wasm-os/run-output';
import { closeDesktopDock, mountDesktopDock } from './dock.mjs';
import { minimizeWelcome, mountDesktopShell, openWelcome, welcomeTabState } from './desktop-shell.mjs';
import { renderTasks } from './task-stacks.mjs';
import { createIcon, displayTitle, iconKey } from './desktop-icons.mjs';
import { formatRouteHash, parseRouteHash } from '@tendriller/kit/helpers/router';
import { arrivalPlan, desktopLink, desktopLinkPath } from './desktop-links.mjs';
import {
  FIFTEEN_SEED, FORK_HINT, PRIMARY_SCENE, REPORT_COMMAND, REPORT_PATH, REPORT_SCRIPT, availableScene, forkSceneUpdates,
  reportScriptUpdate, resolveLauncher,
} from './desktop-scenes.mjs';
import { createSceneWarm } from './scene-warm.mjs';
import { catalog as guiCatalog } from './gui-catalog.mjs';
import { INLINE_APP_IDS, appManifestOf } from './app-manifest.mjs';
import { mountObservedWindow, mountWhenShown, partOfWindow, rememberedOpens } from './observed-window.mjs';
import { alreadyTold, followRefusals, mountRefusals, refusalLog, refusalWords } from './refused-writes.mjs';
import { createDemand, savesData } from '@tendriller/kit/helpers/demand';
import { sessionBuilds } from '@tendriller/kit/helpers/builds-session';
import { sessionPreviews } from '@tendriller/kit/helpers/previews';
import { createDesktopTrust, keyName } from './trust-ui.mjs';
import { guestName } from './guest-name.mjs';
// Time travel (UX1): the machine timeline, its write guard and deep links
import { createTimeTravel } from './time-travel.mjs';
import { forkSaves, forkWindows, inForkError, mountForkBar } from './private-fork.mjs';
import { readPoint, record as pointsOf } from './shared-points.mjs';
import { addWindowMenuItem, openMenu, refreshWindowMenus, windowCommands, windowMenuButton } from './window-menu.mjs';
import { arrivalNotice, arrivalPlace, windowInUse } from './stage-arrivals.mjs';
import { deepLinkUrl, parseDeepLink } from '@tendriller/kit/helpers/deep-link';
import { osUpdateAvailable, mountOsUpdate } from './os-update.mjs';
import { hostDock } from './page-options.mjs';
import { createLaunchQueue } from './launch-queue.mjs';
import { hasAccount, mayAuthor, showSignIn } from './visitor-access.mjs';
import { desktopBuildClaims } from './build-note.mjs';
import { focusesInput, mountTouchWm, tileDropSide } from './touch-wm.mjs';
import { mountKeyBar } from './key-bar.mjs';
import { friendlyError, pendingSync, showFailure, wheelhouseReader } from './friendly-failures.mjs';
import { createActivityTracker, mountActivityHud } from '@tendriller/kit/helpers/activity-progress';
import { loadSavedPrivateWindows, savePrivateWindows } from './private-windows.mjs';
import { lazyModule } from './lazy-loader.mjs';

// Lazy-loaded heavy desktop modules (kept off the initial boot bundle until opened).
const loadPkgRegistry = lazyModule(() => import('@tendriller/kit/helpers/pkg-registry'));
const loadWorkspaceApps = lazyModule(() => import('./workspace-apps.mjs'));
const loadLivePreview = lazyModule(() => import('./live-preview.mjs'));
const loadSharedRooms = lazyModule(() => import('./shared-rooms.mjs'));
const loadInlineCopy = lazyModule(() => import('@tendriller/kit/helpers/inline-copy'));
const loadForksView = lazyModule(() => import('@tendriller/kit/helpers/forks-view'));
const loadSimulationView = lazyModule(() => import('./simulation-view.mjs'));
const loadTogether = lazyModule(() => import('./together.mjs'));
const loadModeration = lazyModule(() => import('./moderation.mjs'));
const loadEgress = lazyModule(() => import('./egress-approval.mjs'));
const loadRootRuns = lazyModule(() => import('./root-runs.mjs'));
const loadInvite = lazyModule(() => import('./invite.mjs'));
const loadSharedBrowser = lazyModule(() => import('./shared-browser.mjs'));
const loadNixPackages = lazyModule(() => import('./nix-packages.mjs'));

// The shapes the Desktop passes around. Modules take `Pick<DesktopContext, …>` of what they use.
/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/**
 * A window as the page holds it: `isLocal` says which side, and a private one carries what opened it.
 * @typedef {DesktopWindow & { isLocal?: boolean, app?: Parameters<typeof mountLocalApp>[1]['app'], initialDir?: string, onReady?: (() => unknown) | null }} PageWindow
 */
/** The page's session, with what the page session serves beside the log's own. @typedef {DesktopSession & Pick<import('@tendriller/core/browser-owner').BrowserPageSession, 'presence' | 'refusedWrites' | 'status' | 'onStatus' | 'extensions' | 'command'>} PageSession */
/** @typedef {{ kind?: string, tty?: import('@chronolog/wasm-os/shapes').Tty | null, args?: string[], forceLocal?: boolean, forceShared?: boolean }} LaunchOptions */
/** An installed program as the window manager lists it. @typedef {{ descriptorRef: string }} AppSpec */
/** @typedef {import('./process-views.mjs').ProcWindow} ProcWindow */
/** @typedef {NonNullable<Parameters<NonNullable<NonNullable<Window['tendril']>['chat']>['configure']>[0]>['relays']} ChatRelays */
/** The session status, with what a failing sync says. @typedef {PageSession['status'] & { canAuthor?: boolean, network?: unknown, connected?: unknown, signalStream?: unknown, signalError?: unknown, syncError?: string | null, contentPublishError?: string | null, lastPrefetchError?: string | null }} SessionStatus */
/** @typedef {{ message?: string, code?: unknown, limit?: { kind?: unknown } } | null | undefined} OpenFailure */
/** @typedef {Parameters<Runtime['desktopProcessViews']>[0]} ProcessViewOptions */
/** @typedef {NonNullable<Parameters<Runtime['notebookKernels']>[0]>} NotebookOptions */
/** @typedef {import('@tendriller/kit/helpers/deep-link').DeepLinkResult} DeepLinkResult */
/** @typedef {Parameters<NonNullable<NonNullable<Window['tendril']>['application']['install']>>[0]} ApplicationBackend */
/** @typedef {(text: string) => unknown} Report a step of what is starting, as its status shows it */
/** @typedef {typeof import('./desktop-session.mjs')} Runtime what loads once the page is configured */
/** @typedef {Parameters<NonNullable<WindowController['update']>>} UpdateArgs */
/** @typedef {NonNullable<ReturnType<Runtime['joinWindowGroup']>>} WindowGroup */
/** @typedef {NonNullable<ReturnType<Runtime['joinProcessGroup']>>} ProcessGroup */
/**
 * A window on screen.
 * @typedef {object} MountedWindow
 * @property {HTMLElement} el
 * @property {HTMLElement} titleSpan
 * @property {HTMLElement} agentBadge
 * @property {WindowController} controller
 * @property {HTMLButtonElement | null} forkBtn
 * @property {HTMLButtonElement} maxBtn
 * @property {HTMLButtonElement} closeBtn
 * @property {WindowGroup | null} group
 * @property {ProcessGroup | null} processGroup
 * @property {HTMLElement} viewersEl
 * @property {ReturnType<typeof slowConfirmation>} slowSave
 * @property {ForkSource['run']} [forkRun]
 * @property {{ destroy(): unknown } | null} [presenceUi]
 * @property {boolean} [shown]
 * @property {boolean} [closing]
 * @property {PageWindow} [closeWindow] what the Close button closes
 */
/** What a window's Fork button does. @typedef {{ label: string, title?: string, enabled?: unknown, highlight?: unknown, run: () => unknown }} ForkSource */
/** @typedef {import('./gui-catalog.mjs').CatalogApp} CatalogApp */
/**
 * The session the page writes through. A log finds a write's domain by its topics; the Desktop names
 * it as well (`OsSubmission`).
 * @typedef {import('@chronolog/peer-session').LogApplicationSession & { submit(submission: import('@chronolog/wasm-os/shapes').OsSubmission, options?: { expected?: ((code: string) => unknown) | null }): Promise<import('@chronolog/peer-session').LogOperation>, extensions?: { call?: (name: string, ...args: unknown[]) => Promise<unknown> } }} DesktopSession
 */
/** @typedef {ReturnType<typeof import('@tendriller/kit/helpers/local-sandbox').localProcessBranch>} DesktopBranch the private, device-only branch */
/** @typedef {ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>} DesktopOs the OS handle */
/** @typedef {{ topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }} DesktopUpdate */
/** A process with the proc-tree topic that holds it. @typedef {import('@chronolog/wasm-os/shapes').ProcRecord & { procTopic: string }} ListedProc */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcMap} ProcMap */
/**
 * What the page renders from: the snapshot reader's answer, or the empty one before the first read.
 * @typedef {Partial<import('./desktop-store.mjs').DesktopSnapshot> & Pick<import('./desktop-store.mjs').DesktopSnapshot, 'wm' | 'trees'> & { mail?: unknown[] }} PageSnapshot
 */
/**
 * A mounted window body. Each kind implements what it can.
 * @typedef {object} WindowController
 * @property {(win?: DesktopWindow, extra?: { vfsLastOpId?: string | null }) => unknown} [update]
 * @property {() => unknown} [destroy]
 * @property {(options?: { requireSaved?: boolean, background?: boolean }) => Promise<unknown>} [flush]
 * @property {() => unknown} [focus]
 * @property {() => unknown} [fit]
 * @property {(visible: boolean) => unknown} [visibility]
 * @property {() => unknown} [start] mounts a window shown only as a summary (observed-window.mjs)
 * @property {boolean} [live] false while only the summary is shown
 * @property {(cell: number | string) => unknown} [reveal]
 * @property {() => unknown} [dismissRefusal]
 * @property {(path: string) => unknown} [openPath]
 * @property {(dir: string) => unknown} [setDir]
 * @property {(tab: string) => unknown} [selectTab]
 * @property {(command: string) => unknown} [runCommand] terminals
 * @property {(text: string) => unknown} [note] terminals
 */
/**
 * Starts and ends processes on this device's private branch.
 * @typedef {object} LocalJob
 * @property {(options: { pid: string, descriptorRef: string, tty?: import('@chronolog/wasm-os/shapes').Tty | null, maxFuel?: number, quantumFuel?: number, args?: string[], env?: Record<string, string> }) => Promise<unknown>} spawn
 * @property {DesktopContext['submitLocalProcBatch']} submitBatch
 * @property {(pid: string, topic?: string, place?: string | null) => Promise<unknown>} kill `place`: the private fork it runs in, or null
 */
/**
 * What page.mjs hands the modules it mounts.
 * @typedef {object} DesktopContext
 * @property {string} OS_TOPIC
 * @property {typeof import('@chronolog/wasm-os/effect-jobs').classifyEffectCommand} classifyEffectCommand
 * @property {typeof import('@tendriller/kit/helpers/xterm-terminal').createTerminalWidget} createTerminalWidget
 * @property {typeof import('@chronolog/wasm-os/jobs').foregroundArgv} foregroundArgv
 * @property {typeof import('@chronolog/wasm-os/jobs').processTreeTopic} processTreeTopic
 * @property {typeof import('@tendriller/kit/helpers/provisional-proc').roomProcessPermissions} roomProcessPermissions
 * @property {typeof import('@tendriller/kit/helpers/provisional-proc').templateForkUpdates} templateForkUpdates
 * @property {typeof import('@tendriller/kit/helpers/provisional-proc').terminalJobUpdates} terminalJobUpdates
 * @property {ReturnType<typeof import('./process-views.mjs').desktopProcessViews>['mountTuiBody']} mountTuiBody
 * @property {() => { ready: boolean, activeCount: number }} nudgeEgress
 * @property {ReturnType<typeof wheelhouseReader>} wheelNames
 * @property {ReturnType<typeof createActivityTracker>} activity
 * @property {ReturnType<typeof import('./desktop-store.mjs').createAdmissionCache> | null} admissionCache
 * @property {() => DesktopWindow[]} allWindows shared and private ones
 * @property {(error: unknown, operation: string) => void} backgroundError
 * @property {ReturnType<typeof desktopBuildClaims>} buildClaims
 * @property {(bytes: Uint8Array) => string} bytesToBase64
 * @property {() => boolean} canWrite
 * @property {(topic: string, name: string, args: Record<string, unknown>) => DesktopUpdate} command
 * @property {(updates: DesktopUpdate[], options?: { expected?: ((code: string) => unknown) | null }) => Promise<unknown>} submitShared
 * @property {(name: string, args: unknown) => Promise<unknown>} wmCommand
 * @property {import('@tendriller/kit/helpers/boot-fetch').PageConfiguration} configuration
 * @property {ReturnType<typeof createDesktopTrust>} desktopTrust
 * @property {(place?: string | null) => DesktopBranch} ensureLocalSandboxBranch
 * @property {(win: DesktopWindow) => void} focusAnyWindow
 * @property {() => { refresh(): Promise<unknown> }} getLive
 * @property {() => boolean} getMember
 * @property {() => DesktopOs} getOs
 * @property {() => ReturnType<typeof import('./terminal-launcher.mjs').createProcessPrefetcher> | null} getPrefetchProcess
 * @property {() => DesktopSession} getSession
 * @property {() => ReturnType<typeof import('./terminal-launcher.mjs').createShellWarmer> | null} getShellWarmer
 * @property {() => PageSnapshot} getSnapshot
 * @property {() => Promise<typeof import('@tendriller/kit/helpers/pkg-registry')>} loadPkgRegistry
 * @property {LocalJob} localJob
 * @property {Map<string, DesktopWindow>} localWindows
 * @property {(base: string, path: string) => string} normalizeMountPath
 * @property {(path: string) => unknown} openFileInWorkspace
 * @property {(win: Pick<DesktopWindow, 'isLocal' | 'pid' | 'procTopic' | 'forkId'>) => import('@chronolog/wasm-os/shapes').ProcRecord | null | undefined} procOf
 * @property {<T>(title: string, task: (...args: Parameters<Parameters<ReturnType<typeof createActivityTracker>['track']>[1]>) => T | Promise<T>) => Promise<T>} progress
 * @property {(error: unknown) => void} reportError
 * @property {(branch?: DesktopBranch | Promise<DesktopBranch> | null, options?: { prefetchOnly?: boolean }) => void} scheduleShellWarm
 * @property {(priority?: 'idle' | 'high') => void} scheduleWarmTemplatePrefetch
 * @property {(appName: string, options: { kind?: string, tty?: import('@chronolog/wasm-os/shapes').Tty | null, args?: string[], forceLocal?: boolean, forceShared?: boolean }, report?: unknown) => Promise<unknown>} startProcApp
 * @property {(updates: (DesktopUpdate | ReturnType<DesktopContext['terminalJobUpdates']>[number])[], options?: { authorTimeMs?: number, signal?: AbortSignal, operationId?: string }, place?: string | null) => Promise<unknown>} submitLocalProcBatch
 * @property {() => unknown} syncWindows
 * @property {(win: Pick<DesktopWindow, 'pid' | 'kind' | 'isLocal' | 'procTopic'> & Partial<DesktopWindow>, step?: import('@chronolog/wasm-os/shapes').ProcStep | null) => Promise<unknown>} forkProcWindow
 * @property {() => unknown[]} runningIndex the room's index of shared processes
 * @property {() => number} unlistedCount processes the full index dropped
 * @property {() => boolean} showingAll
 * @property {(on: boolean, options?: { refresh?: boolean }) => Promise<unknown>} setShowAll
 * @property {(entry: import('./window-close.mjs').RunningEntry) => Promise<unknown>} openRunningWindow
 * @property {() => ListedProc[]} localProcesses
 * @property {() => ListedProc[]} sharedProcesses
 * @property {(proc: { status?: string } | null | undefined) => boolean} procRunning
 */

/**
 * A controller for a body whose module is still loading; what it is told meanwhile reaches it after.
 * @param {HTMLElement} body
 * @param {() => Promise<WindowController | null | undefined>} loader
 * @param {string} [label]
 * @param {DesktopContext['activity'] | null} [activity]
 * @returns {WindowController}
 */
function mountLazyController(body, loader, label = 'Loading…', activity = null) {
  let destroyed = false;
  /** @type {WindowController | null | undefined} */
  let inner = null;
  /** @type {string | null} */
  let pendingTab = null;
  /** @type {string | null} */
  let pendingPath = null;
  /** @type {string | null} */
  let pendingDir = null;
  /** @type {UpdateArgs | null} */
  let pendingUpdateArgs = null;
  const placeholder = document.createElement('div');
  placeholder.className = 'pane-pad';
  placeholder.textContent = label;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let placeholderTimer = setTimeout(() => {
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
    update(/** @type {UpdateArgs} */ ...args) {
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

/** @param {string} id @returns {PageElement} */
const $ = id => /** @type {PageElement} */ (document.getElementById(id));
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'proc-tree';
const bytesToBase64 = (/** @type {Uint8Array} */ bytes) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

// Tokens and accent for the kit parts inside the desktop; the desktop keeps its own chrome.
adoptTokens(document, { page: false });
// The name question lives in the session popover (name-prompt.mjs). Tendriller's own dock appears
// once the page knows its visitor is signed in (page-options.mjs, `renderStatus`).
/** What the host puts on the page. */
const host = /** @type {{ tendril?: Window['tendril'], __TENDRIL__?: { id?: string, application?: { id?: string } } }} */ (/** @type {unknown} */ (globalThis));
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
const boot = async () => {
  if (!engineSupport.ok) return; // engine-support.mjs shows what this browser lacks
  await untilLocalOpen();
  const status = $('status');
  const activity = createActivityTracker({ delayMs: 1000 });
  mountActivityHud(activity);
  const bootActivity = activity.start('Chronolog OS', { detail: 'Connecting to workspace…' });
  // Set when the workspace opens: what uses them waits for that (`workspaceReady`)
  /** @type {PageSession} */
  let session;
  /** @type {DesktopOs} */
  let os;
  /** @type {DesktopContext['configuration']} */
  let configuration;
  /** @type {string | null | undefined} */
  let signInUrl;
  /** @type {ReturnType<typeof openPageStorage>} */
  let processStorage;
  /** @type {import('@tendriller/core/browser-owner').BrowserOwnerAttachment['rtc'] | null} other members' direct links, for the Shared Browser */
  let directLinks = null;
  /** @type {Runtime['terminalJobUpdates']} */
  let terminalJobUpdates;
  /** @type {Runtime['templateForkUpdates']} */
  let templateForkUpdates;
  /** @type {Runtime['roomProcessPermissions']} */
  let roomProcessPermissions;
  /** @type {Runtime['submitProcessWindow']} */
  let submitProcessWindow;
  /** @type {Runtime['writeRefusal']} */
  let writeRefusal;
  /** @type {Runtime['createTerminalWidget']} */
  let createTerminalWidget;
  /** @type {Runtime['foregroundArgv']} */
  let foregroundArgv;
  /** @type {Runtime['processTreeTopic']} */
  let processTreeTopic;
  /** @type {Runtime['classifyEffectCommand']} */
  let classifyEffectCommand;
  /** @type {DesktopContext['mountTuiBody']} */
  let mountTuiBody;
  /** @type {ReturnType<Runtime['desktopProcessViews']>['mountCanvasBody']} */
  let mountCanvasBody;
  /** @type {ReturnType<Runtime['desktopProcessViews']>['mountViewBody']} */
  let mountViewBody;
  /** @type {ReturnType<Runtime['sharedGui']>} */
  let gui;
  /** @type {ReturnType<Runtime['createLiveView']>} */
  let live;
  /** @type {ReturnType<Runtime['roomAgents']>} */
  let roomAgent;
  /** @type {((pkg: Parameters<ReturnType<Runtime['sharedGui']>['launch']>[0] & import('./portable-apps.mjs').InstalledPackage & { id: string }) => Promise<unknown>) | undefined} */
  let launchRoomPackage;
  let syncRoomChat = () => {};
  let workspaceReady = false;
  /** @type {() => void} */
  let workspaceOpened = () => {};
  const workspaceOpen = new Promise(resolve => { workspaceOpened = () => resolve(undefined); });
  // Launches asked for before the workspace opens: their controls pulse and a toast offers Cancel (launch-queue.mjs)
  const startup = createLaunchQueue({
    notify(_id, button, cancel) {
      const name = button.querySelector('.app-name')?.textContent?.trim() || button.getAttribute('aria-label') || button.textContent.trim() || 'The app';
      return toast(`${name} opens as soon as the workspace is ready.`, { tone: 'info', duration: 10_000,
        actions: [{ text: 'Cancel', id: 'cancel-launch', onClick: () => { cancel(); showOpening(); } }] });
    },
  });
  // While an earlier moment is shown, the session the page writes through refuses shared writes
  // The private fork this tab holds (private-fork.mjs), and whether the Desktop shows it now
  /** @type {{ id: string, label: string, branch: DesktopBranch, trees: Map<string, ProcMap>, left: number, kernels: ReturnType<Runtime['notebookKernels']> | null } | null} */
  let privateFork = null;
  let showsFork = false;
  // Where private windows and programs belong: a fork's id, or null for the visitor's own workspace
  const herePlace = () => (showsFork && privateFork ? privateFork.id : null);
  const timeTravel = createTimeTravel({ blocked: () => (herePlace() ? inForkError() : null), fork: options => forkPrivately(options), leaveFork: () => showPlace(false) });
  const applicationId = host.__TENDRIL__?.application?.id;
  const index = desktopIndex(/^[a-f0-9]{64}$/.test(applicationId ?? '') ?
    openPageStorage({profileId:browserProfileId(applicationId)}).storage : null);
  const lastWindows = index.read();
  /** @type {string | undefined} */
  let restoreFocus;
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
  function showOpening(next = opening) {
    opening = next;
    const queued = startup.size ? ` · ${startup.size} queued` : '';
    status.textContent = 'Private desktop · ' + opening + queued;
    if (!workspaceReady && !failed) bootActivity.update(opening + queued);
  }
  function queueLaunch(/** @type {Event} */ event) {
    const button = /** @type {Element} */ (event.target).closest?.('button');
    if (!button || !queuedControls.has(button.id)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (failed) return;
    if (button.id === 'launch-demo') {
      $('computer-section').scrollIntoView({block: 'start'});
    }
    /** @type {Record<string, string>} */
    const aliases = { 'deck-open-shell': 'open-local-shell',
      'open-connect-agent-side': 'open-connect-agent' };
    startup.set(aliases[button.id] || button.id, button);
    showOpening();
  }
  document.addEventListener('click', queueLaunch, true);
  showOpening();
  const tabId = crypto.randomUUID().slice(0, 8);
  /** @type {import('./name-prompt.mjs').NameState | null} */
  let names = null;
  let administrator = false;
  /** @type {Awaited<ReturnType<Awaited<ReturnType<typeof loadInlineCopy>>['mountInlineCopy']>> | null} */
  let welcomeCopy = null;
  /** @type {import('./vm-hub-controller.mjs').RoomMeta | null} */
  let roomMeta = null;
  /** @type {ReturnType<typeof import('./vm-hub-controller.mjs').createVmHubController> | null} */
  let vmHub = null;
  /** @type {typeof import('./desktop-session.mjs').slimProcessRecord} */
  let slimProcessRecord;
  /** @type {typeof import('./desktop-session.mjs').findWarmProcessTemplate} */
  let findWarmProcessTemplate;
  /** @type {typeof import('./desktop-session.mjs').localProcessBranch} */
  let localProcessBranch;
  /** @type {typeof import('./desktop-session.mjs').localVfsAdapter} */
  let localVfsAdapter;
  /** @type {typeof import('./desktop-session.mjs').createProcessPrefetcher} */
  let createProcessPrefetcher;
  /** @type {typeof import('./desktop-session.mjs').createShellWarmer} */
  let createShellWarmer;
  /** @type {typeof import('./desktop-session.mjs').createVmHubController} */
  let createVmHubController;
  /** @type {typeof import('./desktop-session.mjs').mountStoppedNotice} */
  let mountStoppedNotice;
  /** @type {typeof import('./desktop-session.mjs').mountNameHome} */
  let mountNameHome;
  /** @type {typeof import('./desktop-session.mjs').mountProcessScrubber} */
  let mountProcessScrubber;
  let roomFullNotified = false;
  // An administrator sees when the log's OS is older than the image this page ships.
  let osUpdate = false;
  // …shown as the status bar's "OS update" button, whose popover says what updating does (os-update.mjs)
  const osUpdateUi = mountOsUpdate({ button: $('sb-os-update'), pop: $('os-update-pop') });
  let publicWorkspace = false;
  let anonymousWrite = false;
  /** @type {string | null} */
  let pageAccess = null;
  /** @type {(value?: unknown) => void} */
  let accessReady;
  const accessKnown = new Promise(resolve => { accessReady = resolve; });
  let member = false;
  /** @type {PageSnapshot} */
  let snapshot = {
    wm: { windows: {}, list: [], apps: {} },
    os: null,
    trees: {},
    mail: [],
    sudo: [],
  };
  const isTransitoryRoom = () => Boolean(
    configuration?.transitoryRoom === true
    || configuration?.params?.transitoryRoom === true
    || configuration?.params?.initialScope === 'shared',
  );
  const isPrivateFirstDemo = () => configuration?.params?.demoMode === true && !isTransitoryRoom();
  // An account and the right to write are different things (visitor-access.mjs): an anonymous
  // collaborator in a Shared VM writes without an account, and a signed-in reader has one
  const accountHolder = () => hasAccount(names);
  const mayWrite = () => mayAuthor({ member, names, anonymousWrite });
  const canWrite = () => workspaceReady && mayWrite();
  // A visitor without a name shows a name from its device key, like "Calm Otter 3f", on every visit
  const shortWho = () => (names?.name || names?.account)?.slice(0, 14) || guestName(names?.alias) || 'Visitor';
  // The VM's scope, set from the page (renderStatus): in a Shared VM new windows open shared, in a
  // private VM they stay in this browser. A launch may choose otherwise (launchPrivately: the Apps
  // drawer's and palette's "Open privately"), and each window keeps the scope it opened with, shown
  // by its title-bar badge. Queued pre-connect launches use the scope once the workspace opens.
  let vmScope = 'private';
  const sharedScope = () => canWrite() && vmScope === 'shared' && !herePlace();
  const isPrivateMode = () => !sharedScope();

  // Per-client ephemeral windows & zero-sign-in local sandbox procs (0 log writes!)
  /** @type {Map<string, PageWindow>} */
  const localWindows = new Map();
  /** @type {DesktopBranch | null} */
  let localSandboxBranch = null;
  /** @type {Map<string, ProcMap>} */
  const localTrees = new Map();
  const goneTrees = new Map();
  const treesAt = (/** @type {string | null} */ place) => (place === null ? localTrees : privateFork?.id === place ? privateFork.trees : goneTrees);
  const localTopicFor = (/** @type {string} */ pid, place = herePlace()) => {
    for (const [topic, tree] of treesAt(place)) if (Object.hasOwn(tree, pid)) return topic;
    return processTreeTopic(pid);
  };
  const localProcesses = (place = herePlace()) => [...treesAt(place)].flatMap(([procTopic, tree]) =>
    Object.values(tree).map(proc => ({ ...proc, procTopic })));
  const sharedProcesses = () => Object.entries(snapshot.trees ?? {}).flatMap(([procTopic, tree]) =>
    Object.values(tree).map(proc => ({ ...proc, procTopic })));
  /** @type {string | null} */
  let localFocusedId = null;
  let forceTour = false;
  let autoDemoStarted = welcomeOnArrival;
  /** @type {Map<string, MountedWindow>} */
  const mounted = new Map();

  /** @returns {DesktopBranch} the private branch of `place`; a window passes its own, so what it does stays where it is */
  function ensureLocalSandboxBranch(/** @type {string | null} */ place = herePlace()) {
    if (place !== null) return privateFork?.id === place ? privateFork.branch : localProcessBranch(session, null, { fork: place });
    return localSandboxBranch ??= localProcessBranch(session);
  }
  // Anything the person opens or starts: the fork scene's warm (below) yields to it
  let yieldSceneWarm = () => {};

  /**
   * @param {Parameters<DesktopContext['submitLocalProcBatch']>[0]} updates
   * @param {Parameters<typeof submitPrivate>[2]} [options]
   */
  async function submitLocalProcBatch(updates, options, place = herePlace()) {
    yieldSceneWarm();
    const branch = await ensureLocalSandboxBranch(place);
    const res = await submitPrivate(branch, /** @type {Parameters<typeof submitPrivate>[1]} terminal job updates are the same records */ (updates), options);
    for (const topic of new Set(updates.map(u => u.topic).filter(isProcessTreeTopic))) {
      const tree = /** @type {{ procs?: unknown } | undefined} */ (res.states?.[topic])?.procs ?? /** @type {{ procs?: unknown }} */ (await branch.query(topic, { query: 'list', arguments: {} })).procs;
      treesAt(place).set(topic, /** @type {ProcMap} a process topic lists its processes */ (tree));
    }
    syncWindows();
    renderStatus();
    return res;
  }

  async function submitLocalProc(/** @type {string} */ command, /** @type {{ pid: string } & Record<string, unknown>} */ args, topic = processTreeTopic(args.pid), place = herePlace()) {
    return submitLocalProcBatch(
      [{ topic, command, input: { command, arguments: args } }], undefined, place,
    );
  }

  /** @type {LocalJob} */
  const localJob = {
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
  const localJobAt = (/** @type {string | null} */ place) => ({ ...localJob, submitBatch: (/** @type {Parameters<typeof submitLocalProcBatch>[0]} */ updates, /** @type {Parameters<typeof submitLocalProcBatch>[1]} */ options) => submitLocalProcBatch(updates, options, place) });

  // A program that only computes pauses here after many steps: its window asks (process-views.mjs)
  const silence = createSilenceWatch({
    unseen: () => toast('A program with no open window has been computing for a while without any output, and is paused. Open its window to keep it running or stop it.', { tone: 'warn' }),
  });
  silence.onChange(() => { queueMicrotask(scheduleProcesses); });
  async function dispatchWake(/** @type {Record<string, unknown>} */ args,/** @type {boolean} */ isLocal,/** @type {string} */ topic){
    const updates=[stepUpdate(topic,args)], options={operationId:'wake.'+crypto.randomUUID()};
    const key=silenceKey({isLocal,procTopic:topic},String(args.pid));
    if(isLocal)await submitLocalProcBatch(updates);
    else await os.job.submitBatch(updates,options);
    silence.stepped(key);
    if(!isLocal)await live.refresh();
  }
  const localClock = processScheduler({
    dispatch:(args,_signal,topic)=>dispatchWake(args,true,/** @type {string} the scheduler names a process's tree */ (topic)),
    onError:e=>console.warn('Private continuation',e.message)
  });
  const sharedClock = processScheduler({
    delay:450,
    dispatch:(args,_signal,topic)=>dispatchWake(args,false,/** @type {string} */ (topic)),
    onError:e=>{if(!/continuation_fenced|deadline_not_due|terminated/.test(e.message))console.warn('Shared continuation',e.message);}
  });
  // The shared processes whose windows this tab shows (syncWindows keeps it).
  /** @type {Map<string, Set<string>>} by proc-tree topic */
  let shownPids = new Map();
  // Views that step their shared process themselves (process-views.mjs). When one ends, also without
  // a page update (Back to shell), the scheduler goes on with its process.
  /** @type {Set<ProcWindow>} */
  const steppedByWindow = new Set();
  function onStepping(/** @type {ProcWindow} */ win, /** @type {boolean} */ stepping) {
    if (stepping) steppedByWindow.add(win); else steppedByWindow.delete(win);
    queueMicrotask(scheduleProcesses);
  }
  function scheduleProcesses(){
    const visible=document.visibilityState==='visible';
    localClock.update(visible ? Object.fromEntries(localProcesses().filter(p => silence.mayStep(silenceKey({ isLocal: true, procTopic: p.procTopic }, String(p.pid)), p)).map(p => [p.procTopic + '/' + p.pid, p])) : {});
    // Lazy by default: a shared process steps on the device that shows it or started it. Others'
    // background processes are folded from their signed steps and never run here.
    /** @type {Record<string, ListedProc>} */
    const mine = Object.create(null);
    for (const [procTopic, tree] of Object.entries(snapshot.trees ?? {})) {
      const active = wakeableHere(tree, { shown: shownPids.get(procTopic), stepped: [...steppedByWindow].filter(w => w.procTopic === procTopic).map(w => String(w.pid)), publicKeyHex: session?.publicKeyHex ?? null, principal: names?.account ?? null });
      for (const proc of Object.values(active)) if (silence.mayStep(silenceKey({ procTopic }, String(proc.pid)), proc)) mine[procTopic + '/' + proc.pid] = { ...proc, procTopic };
    }
    sharedClock.update(visible && canWrite()?mine:{});
  }
  // A window with no process or no tree names none
  const treeOf = (/** @type {Pick<PageWindow, 'isLocal' | 'procTopic' | 'forkId'> | null | undefined} */ win) => (win?.isLocal ? treesAt(win.forkId ?? null).get(win.procTopic ?? '') : snapshot.trees?.[win?.procTopic ?? '']);
  const procOf = (/** @type {Pick<PageWindow, 'isLocal' | 'procTopic' | 'pid' | 'forkId'> | null | undefined} */ win) => treeOf(win)?.[win?.pid ?? ''];
  const jobFor = (/** @type {PageWindow} */ win) => (win?.isLocal ? /** @type {DesktopOs['job']} the private sandbox takes what the process views ask of a job */ (/** @type {unknown} */ (localJobAt(win.forkId ?? null))) : os.job);
  async function refreshProc(/** @type {PageWindow} */ win) {
    if (!win || win.isLocal) return;
    const pid = /** @type {string} only process windows refresh */ (win.pid);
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
  const refreshFor = (/** @type {PageWindow} */ win) => (win?.isLocal ? Promise.resolve() : refreshProc(win));

  const desktop = $('desktop');
  const presenceEl = $('presence-list');

  const warningTimes = new Map();
  function backgroundError(/** @type {unknown} */ thrown, /** @type {string} */ operation) {
    const error = /** @type {Error & { code?: string } | null | undefined} */ (thrown);
    if (error?.name === 'AbortError' || error?.code === 'kernel:interrupted') return;
    console.warn(operation, error);
    // Repeated change notifications can encounter the same offline worker.
    const now = Date.now();
    if (now - (warningTimes.get(operation) ?? 0) < 30_000) return;
    warningTimes.set(operation, now);
    const detail = friendlyError(error)?.title ?? error?.message ?? String(error);
    toast(`${operation} failed. ${String(detail).slice(0, 240)}`, { tone: 'warn' });
  }
  const warnOn = (/** @type {string} */ operation) => (/** @type {unknown} */ error) => backgroundError(error, operation);

  const editMode = $('shared-edit-mode');
  const previewUntilDone = () => editMode.value === 'preview';
  /** @type {import('./startup.mjs').FileVersionCache} */
  const draftCache = {};
  try { if (sessionStorage.getItem('desktop.shared-edits') === 'preview') editMode.value = 'preview'; } catch (error) { backgroundError(error, 'Reading editor preferences'); }
  // Mounted views retain their mode until they close. Keep serving their file versions.
  let needFileVersions = previewUntilDone();
  editMode.onchange = () => {
    try { sessionStorage.setItem('desktop.shared-edits', /** @type {string} a select */ (editMode.value)); } catch (error) { backgroundError(error, 'Saving editor preferences'); }
    if (previewUntilDone()) {
      needFileVersions = true;
      void live?.refresh().catch(reportError);
    }
  };
  /** @type {ReturnType<Runtime['createDesktopSnapshotReader']> | null} */
  let snapshotReader = null;
  // Process Manager's Show all: read every process tree while it lasts (desktop-store.mjs allTrees)
  let showAllProcesses = false;
  /** @type {ReturnType<Runtime['createAdmissionCache']> | null} */
  let admissionCache = null;
  /** @type {Runtime['createAdmissionCache']} */
  let createAdmissionCache;
  /** @type {Runtime['createDesktopSnapshotReader']} */
  let createDesktopSnapshotReader;
  /** @type {Runtime['joinWindowGroup']} */
  let joinWindowGroup;
  /** @type {Runtime['joinProcessGroup']} */
  let joinProcessGroup;
  /** @type {ReturnType<typeof import('./terminal-launcher.mjs').createShellWarmer> | null} */
  let shellWarmer = null;
  /** @type {ReturnType<typeof import('./terminal-launcher.mjs').createProcessPrefetcher> | null} */
  let prefetchProcess = null;
  /** @type {string | null} */
  let lastWelcomeVfsKey = null;
  const derive = (/** @type {Parameters<ReturnType<Runtime['createDesktopSnapshotReader']>['read']>[0]} */ view) => {
    snapshotReader ??= createDesktopSnapshotReader({ osTopic: OS_TOPIC, draftCache, session, onError: backgroundError });
    return snapshotReader.read(view, { inspect: $('workspace-inspector').open, needFileVersions, needVotes: member, allTrees: showAllProcesses });
  };

  // A refused shared write is told once, by the Desktop's toast and tray (refused-writes.mjs)
  const reportError = (/** @type {unknown} */ error) => { if (!alreadyTold(error)) void showFailure(error, { status: $('status') }); };
  const command = (/** @type {string} */ topic, /** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => ({ topic, command: name, input: { command: name, arguments: args } });
  // `expected(code)`: refusals the caller handles itself (refused-writes.mjs does not tell them)
  /** @param {DesktopUpdate[]} updates @param {{ expected?: ((code: string) => unknown) | null }} [options] */
  async function submitShared(updates, { expected = null } = {}) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    return activity.track('Workspace', async () => {
      const op = await session.submit({ domain: resolveDesktopDomain(session), operationId: crypto.randomUUID(), updates, attest: true }, { expected });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op, fallback: 'Shared update refused.' });
      await live.refresh();
    }, { detail: 'Syncing change…' });
  }

  async function submitProcAndWindow(/** @type {Parameters<Runtime['submitProcessWindow']>[1]} */ procCmd, /** @type {Parameters<Runtime['submitProcessWindow']>[2]} */ windowArgs) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    yieldSceneWarm();
    await submitProcessWindow(session, procCmd, windowArgs, `proc.${procCmd.command}.${windowArgs.pid}`);
    await live.refresh();
  }

  async function wmCommand(/** @type {string} */ name, /** @type {unknown} */ args) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    if (name === 'openWindow') yieldSceneWarm();
    return activity.track('Workspace', async () => {
      const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw writeRefusal(done, { operation: op, fallback: 'wm_refused' });
      await live.refresh();
    }, { detail: 'Updating desktop…' });
  }

  async function forkProcWindow(/** @type {Parameters<DesktopContext['forkProcWindow']>[0]} */ win, /** @type {Parameters<DesktopContext['forkProcWindow']>[1]} */ step = null) {
    if (!win.pid || (!win.isLocal && !canWrite())) return;
    return activity.track(win.title || win.appName || 'Process', async () => {
      await mounted.get(/** @type {string} a shown window */ (win.id))?.controller?.flush?.({ requireSaved: true });
      const childPid = `${/** @type {string} */ (win.pid).slice(0, 40)}-f${crypto.randomUUID().slice(0, 5)}`;
      const args = { pid: /** @type {string} checked above */ (win.pid), childPid, ...(step ? { fromStep: step.step, fromCheckpointRoot: step.checkpointRoot } : {}) };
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
  const procRunning = (/** @type {{ status?: string } | null | undefined} */ proc) => Boolean(proc) && !['exited', 'killed'].includes(proc?.status ?? '');
  const myDeviceId = () => /** @type {{ id?: string } | undefined} */ (session?.identity)?.id ?? /** @type {{ id?: string } | undefined} */ (session)?.id ?? session?.publicKeyHex;
  const myPrincipal = () => names?.account || myDeviceId();
  // What the room may know this person by: a member admitted by device key owns windows as that key, signed in or not
  /** @returns {Set<unknown>} */
  const myKeys = () => new Set([myPrincipal(), myDeviceId(), session?.publicKeyHex, session?.identity?.publicKey].filter(Boolean));
  function closeRestriction(/** @type {PageWindow} */ win) {
    if (win.isLocal) return '';
    if (!canWrite()) return 'You need write access to close a shared window';
    if (administrator) return '';
    if (win.pinned) return 'Only a room administrator can close a pinned window';
    if (win.guests === 'read' && !member) return 'Guests can only watch this window';
    if (!snapshot.wm?.demoMode && win.owner && !myKeys().has(win.owner))
      return 'Only the person who opened this window or a room administrator can close it';
    return '';
  }
  function ownsWindowAndJob(/** @type {PageWindow} */ win) {
    const proc = procOf(win);
    const mine = myKeys();
    return Boolean(mine.has(win.owner) && proc && (mine.has(proc.owner) || mine.has(proc.ownerKey)));
  }
  async function closeWindowAndProcess(/** @type {PageWindow} */ clicked) {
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
      if (ends) void localJob.kill(/** @type {string} a window that ends has a process */ (win.pid), win.procTopic, win.forkId ?? null).catch(reportError);
      return;
    }
    const target = { id: win.id, order: win.order };
    if (!ends || !ownsWindowAndJob(win)) return wmCommand('closeWindow', target);
    // Someone else's process may not be ours to end: then the window closes alone, the process
    // runs on in the room's running index and Process Manager lists it ("running · no window"),
    // and the refusal that says so is no news to tell. The signal comes first, so the window
    // manager sees the process ended and takes it off the index in the same fact.
    const denied = (/** @type {string | null | undefined} */ code) => /denied|permission|unauthori[sz]ed/iu.test(code ?? '');
    try {
      await submitShared([command(win.procTopic ?? processTreeTopic(/** @type {string} */ (win.pid)), 'signal', { pid: win.pid, signal: 'SIGKILL' }), command('wm', 'closeWindow', { ...target, pid: win.pid })],
        { expected: denied });
    } catch (error) {
      if (!denied(/** @type {Error} */ (error).message)) throw error;
      await wmCommand('closeWindow', target);
    }
  }

  // The link that opens shared window `id` (desktop-links.mjs), on this page and branch
  function windowLinkUrl(/** @type {string} */ id) {
    const url = new URL(location.href);
    url.searchParams.delete('demo');
    const { branch } = parseRouteHash(location.hash, { defaultPath: '/' });
    url.hash = formatRouteHash(desktopLinkPath({ kind: 'window', id }), { branch, defaultPath: '/' });
    return url.href;
  }
  const inviteNote = () => /** @type {Record<string, string>} */ ({
    'write-anonymous': 'Anyone with this link opens this window and can use it with you. No account needed.',
    write: 'Anyone with this link can watch. People who sign in can use it with you.',
    read: 'Anyone with this link can watch this window. Only members of this page can change it.',
  })[pageAccess ?? ''] ?? 'Only people with access to this page can open this link.';

  async function shareProcWindow(/** @type {PageWindow & { pid: string }} */ win) {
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
  const canShareCopy = (/** @type {PageWindow | null | undefined} */ win) => {
    if (!win?.isLocal || win.forkId || !win.pid || !publicWorkspace || !canWrite()) return false;
    const proc = procOf(win);
    return Boolean(proc?.checkpointRoot) && !(proc?.httpRequest || (proc?.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request));
  };
  addWindowMenuItem(win => canShareCopy(win)
    ? { id: 'share-copy', text: 'Share a copy with the Shared VM', run: () => shareProcWindow(/** @type {PageWindow & { pid: string }} only a window with a process is offered this */ (win)).catch(reportError) } : null);

  // Every window has one Fork action in its title bar. It copies what the window shows:
  // the latest state, or the step selected in its history. Apps with their own
  // timeline (GUI apps, simulations) report that point through setFork.
  /** @type {Map<string, ForkSource>} */
  const forkSources = new Map();
  /** @type {Map<string, NonNullable<Parameters<DesktopContext['forkProcWindow']>[1]>>} */
  const historicalSteps = new Map();
  /** @type {Map<string, { fromStep: number | null | undefined, fromTitle?: string }>} */
  const forkedWindows = new Map();
  function renderFork(/** @type {PageWindow} */ win) {
    const entry = mounted.get(win.id);
    const button = entry?.forkBtn;
    if (!button || button.dataset.busy) return;
    let source = forkSources.get(win.id);
    if (!source && win.pid) {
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
  const forkSetter = (/** @type {PageWindow} */ win) => (/** @type {ForkSource | null | undefined} */ source) => {
    if (source) forkSources.set(win.id, source); else forkSources.delete(win.id);
    renderFork(win);
  };

  // A process window's history bar (scrubber.mjs) stays hidden until its ⋯ menu's History opens
  // it, as in app windows (app-timeline.mjs); it shows by itself while an earlier step is on screen.
  /** @type {Map<string, ReturnType<typeof import('./scrubber.mjs').mountProcessScrubber>>} */
  const processHistories = new Map();
  addWindowMenuItem(win => {
    const history = processHistories.get(win?.id);
    return history?.available
      ? { id: 'history', text: history.open ? 'Hide history' : 'History', run: () => history.setOpen(!history.open) } : null;
  });
  const scrubberFor = (/** @type {PageWindow} */ win, /** @type {HTMLElement} */ body, /** @type {(proc: import('@chronolog/wasm-os/shapes').ProcRecord) => unknown} */ render) => {
    const history = mountProcessScrubber(body, {
      render: /** @type {Parameters<typeof mountProcessScrubber>[1]['render']} the views update it with whole records */ (render),
      loadFullHistory: () => (win.isLocal ? procOf(win) : readDesktopProcess(session, /** @type {string} a window with history has a process */ (win.pid), win.procTopic)),
      onSelect: step => {
        if (step) historicalSteps.set(win.id, step); else historicalSteps.delete(win.id);
        renderFork(win);
      },
    });
    processHistories.set(win.id, history);
    return history;
  };

  const forkOf = (/** @type {{ forkId?: string } | undefined} */ win) => (win?.forkId ? { fork: win.forkId } : {});
  const previewProvisional = (/** @type {Record<string, unknown>} */ params, /** @type {{ forkId?: string } | undefined} */ win) => session.extensions.call('sandbox.previewProvisional', [{ domain: resolveDesktopDomain(session), ...params, ...forkOf(win) }]);
  const resolveConflict = (/** @type {Record<string, unknown>} */ params, /** @type {{ forkId?: string } | undefined} */ win) => session.extensions.call('sandbox.resolveConflict', [{ domain: resolveDesktopDomain(session), ...params, ...forkOf(win) }]);

  // A port cannot carry an AbortSignal through an extension call: abortable member shared runs go
  // to session.simulate directly, while guest/extension runs use an explicit abortToken + sandbox.abort.
  const abortableSandboxSimulate = (/** @type {Record<string, unknown>} */ args, /** @type {AbortSignal | undefined} */ signal) => {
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
  /** @typedef {{ signal?: AbortSignal, selectProcess?: unknown }} Simulation */
  const simulateSubmission = (/** @type {'private' | 'shared'} */ mode, /** @type {Simulation} */ { signal, ...submission }, /** @type {{ forkId?: string } | undefined} */ win = undefined) => mode === 'shared' && signal && member
    ? session.simulate(/** @type {Parameters<PageSession['simulate']>[0]} named for the domain, as a write is */ (/** @type {unknown} */ ({ domain: resolveDesktopDomain(session), ...submission, signal })))
    : mode === 'private' && submission.selectProcess
      ? ensureLocalSandboxBranch(win?.forkId ?? null).simulate(/** @type {Parameters<DesktopBranch['simulate']>[0]} the caller's updates */ (/** @type {unknown} */ ({ ...submission, ...(signal ? { signal } : {}) })))
      : abortableSandboxSimulate({ domain: resolveDesktopDomain(session), mode, ...submission, ...(mode === 'private' ? forkOf(win) : {}) }, signal);
  // Notebook windows run cells in a kernel process (notebook-host.mjs), once the workspace is open.
  /** @type {ReturnType<Runtime['notebookKernels']> | null} */
  let notebookKernel = null;
  // A private fork's notebooks run on the fork
  /** @type {((place: string | null) => ReturnType<Runtime['notebookKernels']>) | null} */
  let makeKernels = null;
  const kernelsAt = (/** @type {{ forkId?: string }} */ win) => (win.forkId && makeKernels && privateFork?.id === win.forkId
    ? privateFork.kernels ??= makeKernels(win.forkId) : notebookKernel);
  /** @type {ReturnType<Awaited<ReturnType<typeof loadEgress>>['desktopEgress']> | null} */
  let egress = null;
  const egressList = document.createElement('button');
  egressList.type = 'button';
  egressList.className = 'os-btn sm';
  egressList.textContent = 'Network access you allowed…';
  egressList.hidden = true;
  egressList.onclick = () => void egress?.showApprovals();
  // The image's wheels, read once, for `pip install` suggestions.
  const wheelNames = wheelhouseReader(() => os?.file('/pkg/wheels/wheelhouse.json').readText());
  /** @typedef {ReturnType<ReturnType<Runtime['notebookKernels']>>} Kernel */
  const kernelOf = (/** @type {PageWindow} */ win, /** @type {'private' | 'shared'} */ mode) => (/** @type {Parameters<Kernel>[0]} */ request, /** @type {Parameters<Kernel>[1]} */ options) => kernelsAt(win)
    ? /** @type {NonNullable<typeof notebookKernel>} */ (kernelsAt(win))(win, mode)(request, options) : Promise.reject(Error('The workspace is still opening.'));

  function normalizeMountPath(/** @type {string} */ base, /** @type {string} */ rawTarget) {
    const joined = rawTarget.startsWith('/') ? rawTarget : `${base.replace(/\/$/u, '')}/${rawTarget}`;
    /** @type {string[]} */
    const parts = [];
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
  // helpers/presence.mjs). This device publishes who it is and what it is doing; Chronolog
  // republishes it and withdraws it when the tab closes, so there is no heartbeat here.
  /** @type {ReturnType<typeof presencePeople>} */
  let people = [];
  /** @type {{ label?: string } | null} */
  let networkDegraded = null; // the network summary while the connection is degraded, else null (together.mjs)
  let followAgent = false;
  /** @type {Map<string, string | null>} */
  const followed = new Map(); // device -> the window it last focused
  /** @type {Map<string, string>} */
  const followedAgentPath = new Map(); // agent device -> last path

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
  /** @type {Map<string, string>} */
  const agentPathSeen = new Map(); // agent device -> its last path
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
        { text: 'Review', id: 'agent-review', onClick: () => reviewAgentPath(/** @type {string} checked above */ (p.path)) },
        { text: 'Rewind', id: 'agent-rewind', onClick: () => openTimeTravel() },
      ] });
    }
  }
  function reviewAgentPath(/** @type {string} */ path) {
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

  function announceSelf(phase = 'online', /** @type {{ path?: string | null, summary?: string }} */ { path = localFocusedId, summary = '' } = {}) {
    // What someone does in a private fork is theirs
    if (!workspaceReady || herePlace()) return;
    void session.presence.set('who', { label: shortWho(), kind: 'human' }).catch(warnOn('Updating presence'));
    void session.presence.set('activity', { phase, ...(path ? { path: String(path).slice(0, 256) } : {}),
      ...(summary ? { summary: String(summary).slice(0, 128) } : {}) }).catch(warnOn('Sharing workspace activity'));
  }

  function renderPresenceList() {
    renderPresenceListEl(presenceEl, people);
  }

  // Who else has a shared window open: the window group's viewers, as avatars in its titlebar
  // (ringed for whoever has it focused), and their pointers and typing over it (together.mjs)
  /** @type {ReturnType<Awaited<ReturnType<typeof loadTogether>>['mountTogether']> | null} */
  let together = null;
  let togetherLoading = false;
  function renderViewers(/** @type {MountedWindow} */ entry) {
    if (!entry.viewersEl) return;
    const viewers = entry.group?.isOpen ? entry.group.viewers() : [];
    if (together && entry.group && !entry.presenceUi) {
      entry.presenceUi = together.attachWindow({ id: /** @type {string} set when made */ (entry.el.dataset.winId), kind: /** @type {string} */ (entry.el.dataset.winKind) },
        { body: /** @type {HTMLElement} */ (entry.el.querySelector('.wm-body')), group: entry.group });
    }
    if (together) together.renderAvatars(entry.viewersEl, viewers, /** @type {string} */ (entry.el.dataset.winId));
    else {
      entry.viewersEl.hidden = !viewers.length;
      // data-count as the avatars keep it (together.mjs renderAvatars), whichever shows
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
  async function runInSharedTerminal(/** @type {string} */ cmd) {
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
          // The sites programs here may reach, as the owner allowed them (egress-approval.mjs)
          networkExtras: [egressList],
          // A public log is readable by its host; otherwise nothing is claimed either way
          hostCanRead: () => configuration?.privateLog === false ? true : null,
          isPrivateMode,
          tour: {
            openScene: id => { minimizeWelcome(); return startScene(id); },
            openApp: id => { minimizeWelcome(); return openAppById(id); },
            has: id => Boolean(resolveLauncher(id, launcherContext())),
            runShared: cmd => { minimizeWelcome(); return runInSharedTerminal(cmd); },
            state: () => ({ windows: allWindows(), canWrite: canWrite(), me: shortWho(), shellLast: lastShellRun() }),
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

  function activeWindowId(/** @type {PageWindow[]} */ all) {
    if (localFocusedId && all.some(w => w.id === localFocusedId)) return localFocusedId;
    return all.findLast(w => !minimized.has(w.id))?.id ?? null;
  }

  // A touch screen's caret goes in a terminal only when the person taps it (touch-wm.mjs focusesInput)
  const touchScreen = () => Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches);
  function revealWindow(/** @type {string} */ id, { focusInput = false } = {}) {
    const entry = mounted.get(id);
    if (!entry?.el) return;
    entry.el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
    if (focusesInput(focusInput, { touch: touchScreen() })) entry.controller?.focus?.();
  }

  // Shared app windows this visitor chose to open here (a tab, Open, a link), kept across reloads.
  // Others show their latest signed step without loading the app (observed-window.mjs).
  const openedHere = rememberedOpens({ storage: () => processStorage?.storage ?? null, viewer: () => session?.publicKeyHex ?? null });
  const refusals = refusalLog();
  mountRefusals({ log: refusals, dismiss: id => session.refusedWrites.dismiss(id), sendAgain: id => session.refusedWrites.sendAgain(id), button: /** @type {HTMLButtonElement} */ (/** @type {HTMLElement} */ ($('sb-refused'))), count: $('refused-count'), list: $('refused-list'), clear: $('refused-clear'), toast });
  const minimized = new Set(); // off stage until focused again (Alt+Shift+H, desktop-a11y.mjs)
  let privateWorkspaceHydrated = false;
  const partHere = (/** @type {PageWindow} */ win) => partOfWindow(win, { opened: openedHere, inlineApps: INLINE_APP_IDS,
    me: [names?.account, session?.publicKeyHex, /** @type {{ publicKey?: string } | undefined} a page session's is its hex */ (/** @type {unknown} */ (session?.identity))?.publicKey] });
  // What this visitor does with each window: shown (read its state), acting on it (run steps here),
  // Verify. A shown window holds a lease on its topic (demand.mjs).
  const demand = createDemand({ session: () => /** @type {import('@tendriller/kit/helpers/demand').DemandSession} its `verify` takes a target or none */ (/** @type {unknown} */ (session)) });
  // Pictures signed into others' writes, read only while a summary shows one (previews.mjs)
  /** @type {NonNullable<Parameters<typeof mountObservedWindow>[2]['previews']>} */
  const signedPictures = { list: (topic, options) => sessionPreviews(session).list(topic, options), read: preview => sessionPreviews(session).read(preview) };
  // Trust and provenance (trust-ui.mjs): badges, Verify, "Where from?", "What my browser did"
  const desktopTrust = createDesktopTrust({ session: () => session, demand, windows: () => [
    { id: 'os', title: 'Shared terminal commands', target: { topic: 'os/desktop' } },
    ...demand.views(v => v.visible && v.target).map(v => ({ id: v.id, title: mounted.get(v.id)?.titleSpan?.textContent || v.id, target: v.target })),
  ] });
  $('sb-settings')?.before(desktopTrust.trayButton());
  // A compile is claimed as a build of its inputs on the OS topic (build-note.mjs), when the line is
  // the compile alone and its run kept its read set; the toast names who claimed the same build.
  /** @type {{ session: PageSession, builds: ReturnType<typeof sessionBuilds> } | null} */
  let buildsHeld = null;
  const buildsNow = () => (buildsHeld?.session === session ? buildsHeld
    : (buildsHeld = { session, builds: sessionBuilds(session, { domain: resolveDesktopDomain(session), topic: OS_TOPIC }) })).builds;
  const buildClaims = desktopBuildClaims({
    builds: { key: spec => buildsNow().key(spec), find: key => buildsNow().find(key), built: (...args) => buildsNow().built(...args),
      claims: key => buildsNow().claims(key) },
    image: async () => {
      const view = await session.readView();
      try { return await view.query(OS_TOPIC, { query: 'image' }); } finally { view.release?.(); }
    },
  });
  const windowTarget = (/** @type {PageWindow} */ win) => (win.isLocal ? null
    : win.pid ? { topic: win.procTopic ?? processTreeTopic(win.pid) }
    : win.kind === 'gui' ? { topic: 'wm' }
    : null);
  const windowView = (/** @type {PageWindow} */ win) => {
    const target = windowTarget(win);
    const existing = demand.get(win.id);
    return existing ? existing.update({ pid: win.pid, target }) : demand.view(win.id, { pid: win.pid, target });
  };
  function focusAnyWindow(/** @type {PageWindow} */ win) {
    if (win.kind === 'gui') openedHere.add(win.id);
    minimized.delete(win.id);
    localFocusedId = win.id;
    announceSelf('focused', { path: win.id, summary: win.title });
    syncWindows();
    revealWindow(win.id, { focusInput: win.kind === 'terminal' });
  }

  /** @type {DesktopContext['scheduleShellWarm']} */
  function scheduleShellWarm(branch = null, options = undefined) {
    shellWarmer?.(branch, options);
  }

  let demoAssetsPrefetched = false;
  function scheduleDemoAssetPrefetch() {
    if (demoAssetsPrefetched || document.hidden || savesData()) return;
    demoAssetsPrefetched = true;
    const run = () => {
      if (document.hidden || savesData()) { demoAssetsPrefetched = false; return; }
      for (const id of ['life', 'fifteen']) void builtin(id).catch(warnOn('Demo asset prefetch'));
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2_500 });
    else setTimeout(run, 800);
  }

  /** @type {Map<string, number>} */
  const prefetchedWarmTemplates = new Map();
  function scheduleWarmTemplatePrefetch(priority = 'idle') {
    if (document.hidden || savesData() || !prefetchProcess) return;
    // Collect all installed interpreted/interactive runtimes that declare a warm CoW template
    // (python3, js, sqlite3, or any future language registered in the OS image).
    /** @type {Map<string, { program: string, desc: string }>} */
    const candidates = new Map();
    const record = (/** @type {unknown} */ name, /** @type {unknown} */ desc) => {
      if (typeof name !== 'string' || typeof desc !== 'string' || !desc.startsWith('cas:sha256-')) return;
      const profile = describeOsProgram(name);
      if (!profile.warmTemplate) return;
      const key = `${profile.warmTemplate}:${desc}`;
      if (!candidates.has(key)) candidates.set(key, { program: profile.warmTemplate, desc });
    };
    for (const entry of snapshot.jobs ?? []) {
      const job = /** @type {string | { name: string, descriptor?: unknown }} a job is its name */ (entry);
      const name = typeof job === 'string' ? job : job?.name;
      const desc = snapshot.jobDescriptors?.[name] ?? (typeof job === 'string' ? undefined : job?.descriptor) ?? snapshot.os?.packages?.[name]?.job ?? null;
      record(name, /** @type {string | null} a package's job names its descriptor */ (desc));
    }
    for (const [name, desc] of Object.entries(snapshot.jobDescriptors ?? {})) record(name, desc);
    for (const [name, pkg] of Object.entries(snapshot.os?.packages ?? {})) record(name, pkg?.job);
    const rank = priority === 'high' ? 2 : 1;
    const pending = [...candidates.entries()].filter(([key]) => (prefetchedWarmTemplates.get(key) ?? 0) < rank);
    if (pending.length === 0) return;
    for (const [key] of pending) prefetchedWarmTemplates.set(key, rank);
    const warm = () => {
      if (document.hidden || savesData()) {
        for (const [key] of pending) if (prefetchedWarmTemplates.get(key) === rank) prefetchedWarmTemplates.delete(key);
        return;
      }
      for (const [, { program, desc }] of pending) {
        void findWarmProcessTemplate({
          program,
          descriptorRef: desc,
          trees: snapshot.trees,
          session,
        })
          .then(found => { if (found?.proc) prefetchProcess?.(found.proc, { priority }); })
          .catch(() => {});
      }
    };
    if (priority === 'high') warm();
    else if (typeof requestIdleCallback === 'function') requestIdleCallback(warm, { timeout: 600 });
    else setTimeout(warm, 150);
  }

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
    getMember: () => member,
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
      const curOwner = names?.account || session?.publicKeyHex;
      if (curOwner) egress?.setOwner?.(curOwner);
      return egress?.nudge?.() ?? { ready: false, activeCount: 0 };
    },
    openFileInWorkspace: path => openFileInWorkspace(path),
    procOf: (...args) => procOf(...args),
    get processTreeTopic() { return processTreeTopic; },
    progress,
    reportError,
    get roomProcessPermissions() { return roomProcessPermissions; },
    scheduleShellWarm,
    scheduleWarmTemplatePrefetch,
    startProcApp: (name, options, report) => startProcApp(name, options, /** @type {Report} */ (report)),
    submitLocalProcBatch,
    submitShared,
    syncWindows: () => syncWindows(),
    get templateForkUpdates() { return templateForkUpdates; },
    get terminalJobUpdates() { return terminalJobUpdates; },
    wheelNames,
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
    submitShared,
  });

  const allWindows = /** @returns {PageWindow[]} */ () => [
    ...(herePlace() || (isPrivateFirstDemo() && !sharedScope()) ? [] : (snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false }))),
    ...[...localWindows.values()].filter(w => (w.forkId ?? null) === herePlace()).map(w => ({ ...w, isLocal: true })),
  ];
  // Windows of the place not shown (the shared computer while in a private fork, or that fork): kept
  // as they are, out of sight
  const parkedIds = () => new Set([...(herePlace() ? snapshot.wm?.list ?? [] : []), ...[...localWindows.values()].filter(w => (w.forkId ?? null) !== herePlace())].map(w => w.id));
  /** @type {string[]} */
  let mruWindowIds = [];
  /** @type {string[]} */
  let stageSlots = []; // explicit visual left/right ordering for drag-to-swap & tab-drop
  /** @type {Set<string>} */
  const knownWinIds = new Set();
  const touchMru = (/** @type {string | null | undefined} */ id) => {
    if (!id) return;
    mruWindowIds = [id, ...mruWindowIds.filter(x => x !== id)].slice(0, 24);
  };
  /** @type {string | null} */
  let dragWinId = null;
  function clearDrop(/** @type {HTMLElement} */ el) {
    el.classList.remove('drag-over');
    delete el.dataset.dropSide;
  }
  function finishDrag() {
    dragWinId = null;
    for (const el of desktop.querySelectorAll('.drag-over')) clearDrop(el);
  }
  function dropSide(/** @type {HTMLElement} */ el, /** @type {number} */ x) {
    return tileDropSide(x, el.getBoundingClientRect(), getComputedStyle(desktop).getPropertyValue('--split-left'),
      desktop.classList.contains('layout-single') && !narrow());
  }
  function placeWindowIntoSlot(/** @type {string} */ sourceId, /** @type {string} */ targetId, side = '') {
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
      [current[srcIdx], current[dstIdx]] = [current[dstIdx], current[srcIdx]];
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
  /** @type {string[]} */
  let lastStage = [];
  /** @type {string | null} */
  let lastFocused = null;
  /** @type {boolean | null} */
  let readsRoom = null;
  // A shared window someone else opens (an app, a fork, a take-over) takes a stage place only when
  // one is free or held by someone else's window this person is not using: the focused one, one they play in,
  // or one focused or typed into lately (stage-arrivals.mjs). Otherwise it waits in the taskbar,
  // minimized until shown, and one notice says who opened what. Windows this person opens, and
  // links they follow (both focus the window), take the stage as before. Arrivals count only once
  // the room's windows have loaded, and only for windows this page never listed before. Admission
  // is a load too: the windows that were in the room before this person could read it are caught
  // up with, not news. They fill free places and the rest wait in the taskbar without a notice.
  // Catching up starts when the room becomes readable and ends with the first look at its windows
  // (in a room with none yet, the first window to come is caught up with too).
  let arrivalsLive = false, catchingUp = false;
  /** @type {Set<string>} */
  const everListed = new Set();
  /** @type {Map<string, number>} */
  const focusedAt = new Map();
  /** @type {Map<string, number>} */
  const inputAt = new Map();
  /** @type {Set<string>} */
  const noticedArrivals = new Set();
  for (const type of ['keydown', 'pointerdown']) {
    desktop?.addEventListener(type, event => {
      const id = /** @type {Partial<Element> | null} */ (event.target)?.closest?.('.wm-window')?.dataset?.winId;
      if (id) inputAt.set(id, performance.now());
    }, true);
  }
  const ownWindow = (/** @type {PageWindow} */ win) => win.isLocal || !win.owner || myKeys().has(win.owner);
  const playingIn = (/** @type {PageWindow | null | undefined} */ win) => Array.isArray(win?.seats) && win.seats.some(seat => seat && myKeys().has(seat.author));
  // One notice at a time: arrivals while it shows join it ("Ada opened Chess and 1 more")
  /** @type {ReturnType<typeof toast> | null} */
  let arrivalToast = null;
  /** @type {PageWindow[]} */
  let arrivalsNoticed = [];
  function noticeArrivals(/** @type {PageWindow[]} */ waiting) {
    const fresh = waiting.filter(win => !noticedArrivals.has(win.id));
    if (!fresh.length) return;
    for (const win of fresh) noticedArrivals.add(win.id);
    arrivalsNoticed = arrivalToast?.element.isConnected ? [...arrivalsNoticed, ...fresh] : fresh;
    arrivalToast?.dismiss();
    const latest = /** @type {PageWindow} just added */ (arrivalsNoticed.at(-1));
    const who = people.find(p => p.device === latest.owner)?.label || keyName(latest.owner, { me: myPrincipal() });
    arrivalToast = toast(arrivalNotice(who, displayTitle(latest), arrivalsNoticed.length), { tone: 'info', actions: [{ text: 'Show', id: 'show-arrival',
      onClick: () => {
        const win = allWindows().find(w => w.id === latest.id);
        if (win) focusAnyWindow(win);
      } }] });
  }
  function syncWindows(/** @type {ReadonlySet<string> | null} */ changedTopics = null) {
    const topics = changedTopics instanceof Set ? changedTopics : null;
    const all = allWindows();
    const activeIds = new Set(all.map(w => w.id));
    const parked = parkedIds();
    /** @type {PageWindow[]} */
    const newlyArrived = [];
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
      const inUse = (/** @type {string} */ id) => windowInUse({ now, playing: playingIn(before.find(w => w.id === id)), focusedAt: focusedAt.get(id) ?? -Infinity,
        inputAt: inputAt.get(id) ?? -Infinity });
      const mine = (/** @type {string} */ id) => before.some(w => w.id === id && ownWindow(w));
      let stage = lastStage.filter(id => before.some(w => w.id === id));
      /** @type {PageWindow[]} */
      const waiting = [];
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
    /** @type {string[]} */
    const stageOrder = [];
    const arrivedOnStage = newlyArrived.filter(w => !minimized.has(w.id)).map(w => w.id);
    // Only someone else's windows arrived: the places stage-arrivals.mjs gave them, never one in use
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
      const using = (/** @type {string} */ id) => windowInUse({ now: usedAt, playing: playingIn(all.find(w => w.id === id)),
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
    const visibleIds = new Set(readingWelcome ? [] : stageOrder);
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

    const navSig = `${welcomeState}:${workspaceReady}:${focused ?? ''}|${stageOrder.join(',')}|${all.map(w => `${w.id}:${w.isLocal ? 'L' : 'S'}:${w.title}:${w.appName}:${w.pid}:${minimized.has(w.id)}`).join('\n')}`;
    if (navSig !== lastNavSig) {
      lastNavSig = navSig;
      const bindDrag = (/** @type {HTMLElement} */ tab, /** @type {PageWindow} */ win) => {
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
        running: win => procRunning(procOf(win)), bindDrag: /** @type {Parameters<typeof renderTasks>[2]['bindDrag']} */ (bindDrag),
        welcomeState,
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
        entry.slowSave?.dispose();
        removeWindowAnimated(entry.el);
        processHistories.delete(id);
        mounted.delete(id);
      }
    }

    for (const win of all) {
      // Made below when this is a new window
      let entry = /** @type {MountedWindow} */ (mounted.get(win.id));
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
          if (/** @type {Element} */ (ev.target).closest('button')) { ev.preventDefault(); return; }
          dragWinId = win.id;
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
          if (!el.contains(/** @type {Node} */ (ev.relatedTarget))) clearDrop(el);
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
        badge.textContent = win.isLocal ? 'Private' : 'Shared';
        const scopeTitle = win.isLocal ? 'Private · only you can see this window' : 'Shared · everyone in this Shared VM sees this window';
        badge.title = scopeTitle;
        badge.hidden = tool;
        // A shared window's live group: drafts, cursors and previews go to whoever else has it open
        let group = null;
        if (!win.isLocal && !tool) {
          try { group = joinWindowGroup(session, { id: win.id }); } catch (error) { backgroundError(error, 'Joining window signals'); }
        }
        let processGroup = null;
        if (!win.isLocal && !tool && win.pid && ['tui', 'canvas', 'view', 'terminal', 'notebook'].includes(win.kind)) {
          try { processGroup = joinProcessGroup(session, processGroupRoot(win.pid, snapshot.trees?.[/** @type {string} */ (win.procTopic)], win.procTopic)); } catch (error) { backgroundError(error, 'Joining process signals'); }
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
          if (syncPill.dataset.refused === 'true' && controller?.dismissRefusal?.()) return;
          void controller?.flush?.();
        };
        // Input is saved once this device holds it: the title bar says nothing while the shared log
        // confirms it, and a quiet "Saving…" only if that takes noticeably long (saving-status.mjs)
        const savingEl = document.createElement('span');
        savingEl.className = 'wm-saving';
        savingEl.setAttribute('role', 'status');
        savingEl.title = 'Saved on this device. The Shared VM is still confirming it; you can keep working.';
        savingEl.textContent = 'Saving…';
        savingEl.hidden = true;
        const slowSave = slowConfirmation(shown => { savingEl.hidden = !shown; });
        const onSyncStatus = /** @type {(status: unknown) => unknown} */ ((/** @type {Parameters<typeof deliveryProblem>[0] & { phase?: string, text?: string, awaitingConfirmation?: boolean, heldLine?: unknown, canFlushNow?: boolean, refused?: boolean } | null | undefined} */ st) => {
          if (!win.isLocal && !tool) slowSave.update(Boolean(st?.phase === 'idle' && st.awaitingConfirmation));
          if (!st || st.phase === 'idle' || !st.text) {
            syncPill.hidden = true;
            syncPill.textContent = '';
            delete syncPill.dataset.phase;
            delete syncPill.dataset.refused;
            return;
          }
          syncPill.hidden = false;
          syncPill.dataset.phase = st.phase;
          const line = st.phase === 'provisional' && st.heldLine;
          // A failure in plain words: what happened and what a click does
          const problem = deliveryProblem(st);
          const text = problem?.text ?? st.text;
          const hint = problem ? problem.title :
            st.refused ? 'Dismiss this notice' : line ? 'This line is on your device. Press Enter to run it.' :
            st.canFlushNow ? 'Submit the current draft' : '';
          syncPill.title = problem ? hint : hint ? st.text + ' · ' + hint : st.text;
          if (syncPill.textContent !== text) syncPill.textContent = text;
          // Sending only part of a line is different from pressing Enter.
          syncPill.disabled = Boolean(line || (!st.canFlushNow && !st.refused));
          if (st.refused) syncPill.dataset.refused = 'true';
          else delete syncPill.dataset.refused;
        });

        /** @type {HTMLButtonElement | null} */
        let forkBtn = null;
        /** @type {HTMLElement | null} */
        let forkNotice = null;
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
              const error = /** @type {{ message?: string } | null | undefined} */ (caught);
              // A refusal in plain words (the OS's, or the page service's: refused-writes.mjs)
              const plain = friendlyError(error);
              const service = /^[A-Za-z_:]+$/u.test(error?.message ?? '') ? refusalWords(/** @type {{ message: string }} the test matched it */ (error).message) : null;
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
          if (/** @type {Element} */ (ev.target).closest('button')) return;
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
            await closeWindowAndProcess(/** @type {PageWindow} set each time the window renders */ (clicked));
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
        titlebar.append(createIcon(iconKey(win), displayTitle(win)), titleSpan, agentBadge, badge, savingEl, viewersEl, syncPill, ...(inviteBtn ? [inviteBtn] : []), ...(forkBtn ? [forkBtn] : []), windowMenuButton(win), minBtn, maxBtn, closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller;
        if (win.kind === 'gui') {
          el.dataset.sharedApp = String(win.appName);
          const live = () => gui.mount(body,win,onSyncStatus,forkSetter(win),{visible:visibleIds.has(win.id),demand:windowView(win),link:cell => copyCellLink(win, cell)});
          controller = partHere(win) ? /** @type {WindowController} */ (/** @type {unknown} */ (live())) : /** @type {WindowController} updated with its window each render */ (/** @type {unknown} */ (mountObservedWindow(body, win, {
            live: /** @type {() => import('./observed-window.mjs').Pane} an app is always updated with its window */ (/** @type {unknown} */ (live)), isPart: partHere, previews: signedPictures,
            who: id => keyName(id, { me: session?.publicKeyHex }),
            sizeBytes: appManifestOf(win.appName ?? '')?.assetBytes ?? null,
            open: () => { openedHere.add(win.id); mounted.get(win.id)?.controller.start?.(); focusAnyWindow(win); },
          })));
        } else if (win.isLocal && win.kind === 'local-app') {
          const app = /** @type {NonNullable<PageWindow['app']>} a local app window carries its catalog entry */ (win.app);
          el.dataset.localApp = app.id;
          if (win.app?.runtime === 'fixed') {
            controller = mountLazyController(body, async () => {
              const { mountLocalSimulation } = await loadSimulationView();
              return mountLocalSimulation(body, {
                app: /** @type {import('./simulation-view.mjs').SimApp} a fixed app is a simulation */ (/** @type {unknown} */ (app)),
                visible: visibleIds.has(win.id),
                onReady: win.onReady,
                onStartCoop: () => openSharedVms(),
              });
            }, `Loading ${win.app?.title ?? 'simulation'}…`, activity);
          } else {
            controller = mountLocalApp(body, /** @type {Parameters<typeof mountLocalApp>[1]} */ (/** @type {unknown} */ ({...win,setFork:forkSetter(win),link:(/** @type {string | number} */ cell) => copyCellLink(win, cell),...(app.kernel && {kernel:kernelOf(win,'private')})})), () => {
              if (localFocusedId !== win.id) focusAnyWindow(win);
            });
          }
        }
        // Process windows mount when first shown (observed-window.mjs)
        else if (win.kind === 'terminal') controller = mountWhenShown(() => mountShellBody(win, body, onSyncStatus));
        else if (win.kind === 'tui') controller = mountWhenShown(() => mountTuiBody(/** @type {ProcWindow} */ (win), body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'canvas') controller = mountWhenShown(() => mountCanvasBody(/** @type {ProcWindow} */ (win), body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'view') controller = mountWhenShown(() => mountViewBody(/** @type {ProcWindow} a process window has its pid */ (win), body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'forks-gallery') controller = mountLazyController(body, async () => {
          const { mountPageForks } = await loadForksView();
          const pad = document.createElement('div');
          pad.className = 'pane-pad';
          body.replaceChildren(pad);
          const panel = mountPageForks({ root: pad, session, configuration: /** @type {import('@tendriller/core/browser-forks').BrowserForkConfiguration} the host's configuration.json states page_url */ (configuration) });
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
              onPromoteToShared: () => /** @type {NonNullable<typeof vmHub>} mounted with the session, before a window asks */ (vmHub).promoteToSharedVm(),
              onCreateAgentInvite: () => /** @type {NonNullable<typeof vmHub>} */ (vmHub).createAgentInvite(),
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
          const onPreview = (/** @type {string} */ target) => {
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
            const localSession = /** @type {import('./workspace-apps.mjs').ExplorerSession} the branch answers the explorer's queries */ (/** @type {unknown} */ ({
              applicationId: configuration?.applicationId ?? 'private-os',
              content: session?.content,
              query: (/** @type {Parameters<DesktopBranch['query']>[0]} */ topic, /** @type {Parameters<DesktopBranch['query']>[1]} */ input) =>
                (topic === 'source' || topic === 'source/desktop' || topic === '$publications') && session
                  ? session.query(topic, input)
                  : branch.query(topic, input),
            }));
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
          const onTelemetry = (/** @type {import('./live-preview.mjs').Telemetry} */ payload) => {
            if (!canWrite()) return;
            const isProblem = payload.status !== 'ok' || (payload.consoleErrors?.length ?? 0) > 0;
            if (!isProblem && !reportedErrorBefore) return;
            reportedErrorBefore = isProblem;
            void wmCommand('reportPreviewStatus', payload).catch(() => {});
          };
          const publishBranch = (/** @type {Record<string, unknown>} */ args) => /** @type {Promise<import('./live-preview.mjs').Staged>} */ (session.extensions.call('branches.publish', [args]));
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
          // A window restored from last time, or opened early, is there before the session is
          const [{ createSharedBrowser }] = await Promise.all([loadSharedBrowser(), workspaceOpen]);
          return createSharedBrowser(body, {
            session, links: directLinks, canWrite,
            label: people.find(p => p.device === session.id)?.label ?? '',
            nameOf: device => people.find(p => p.device === device)?.label ?? keyName(device, { me: session.id }),
          });
        }, 'Loading Shared Browser…', activity);
        else if (win.kind === 'puzzles') controller = mountPuzzlePicker(body, /** @type {Parameters<typeof mountPuzzlePicker>[1]} its opener passes these */ (/** @type {unknown} */ (win)));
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
        entry = { el, titleSpan, agentBadge, controller, forkBtn, maxBtn, closeBtn, group, processGroup, viewersEl, slowSave };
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
          try { desiredTopic = processGroupRoot(win.pid, snapshot.trees?.[/** @type {string} */ (win.procTopic)], win.procTopic); } catch (error) { backgroundError(error, 'Finding process signals'); desiredTopic = null; }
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
      entry.el.setAttribute('aria-label', `${displayTitle(win)} · ${win.isLocal ? 'Private' : 'Shared'} window`);
      renderFork(win);
      if (isNew || wasHidden !== shouldHide || wasFocused !== isFocused || shouldUpdateMountedWindow(win, topics, { osTopic: OS_TOPIC })) {
        entry.controller.update?.(win, { vfsLastOpId: snapshot.vfsLastOpId ?? null });
      }
    }
    // An item may apply now that did not before (a process's first checkpoint): show its ⋯ button
    refreshWindowMenus();
    renderInspector(all.find(w => w.id === focused));
    if (isPrivateMode() && !herePlace() && privateWorkspaceHydrated) {
      savePrivateWindows(all, localFocusedId ?? undefined);
    }
    shownPids = new Map();
    for (const w of all) if (!w.isLocal && w.pid && visibleIds.has(w.id)) {
      const topic = /** @type {string} a window with a process has its tree */ (w.procTopic);
      const pids = shownPids.get(topic) ?? new Set();
      shownPids.set(topic, pids);
      pids.add(w.pid);
    }
    scheduleProcesses();
    scheduleProcIdleTrim();
  }

  function renderInspector(/** @type {PageWindow | undefined} */ win) {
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
  /** @type {(() => unknown) | undefined} */
  let renderPackages;
  let drawerNoteShown = '';
  const syncScopeButtons = () => {
    renderPackages?.();
    const isShared = vmScope === 'shared';
    document.documentElement.dataset.osMode = isShared ? 'shared' : 'private';
    const scopeNote = $('welcome-scope');
    const note = isShared ? 'New windows open for everyone in this Shared VM. Right-click an app to open it privately.' :
      'Your private VM is saved locally in this browser. Launch a Shared VM anytime to collaborate live.';
    if (scopeNote && scopeNote.textContent !== note) scopeNote.textContent = note;
    const drawerNote = $('local-app-status');
    if (drawerNote) {
      const nextDrawerNote = isShared
        ? 'Apps open in this Shared VM. Right-click (or long-press) an app to open it privately in this browser.'
        : '';
      // Written when the scope changes only: local-apps.mjs reports results and errors in this line too
      if (drawerNoteShown !== nextDrawerNote) drawerNote.textContent = drawerNoteShown = nextDrawerNote;
    }
    const nameLbl = $('instance-name-label');
    if (nameLbl) nameLbl.textContent = isShared ? 'VM name' : 'Desktop name';
    const resetPrivateBtn = $('instance-reset-private');
    if (resetPrivateBtn) resetPrivateBtn.hidden = isShared;
    const visBtn = $('instance-vis-toggle');
    if (visBtn) visBtn.hidden = !isShared || !isTransitoryRoom();
    // Keeping a private desktop or a temporary Shared VM as an owned VM (vm-hub-controller.mjs)
    const claimVmBtn = $('instance-claim-vm');
    if (claimVmBtn) claimVmBtn.hidden = !(isPrivateMode() || isTransitoryRoom());
    const sessionInvBtn = $('session-copy-invite');
    if (sessionInvBtn) sessionInvBtn.hidden = !isShared || !roomMeta?.inviteUrl;
  };
  // "Open privately", the launch-time scope choice. In a Shared VM a launcher opens shared; this opens
  // the same app in this browser instead. In a private VM every window is private already. Null for
  // a launcher with no private form (Files, Workspace apps, the Puzzles picker).
  const PI_LAUNCH = { kind: 'tui', tty: { cols: 72, rows: 16, raw: true }, args: ['pi', '/mnt/shared'] }; // dock.mjs's open-pi
  function privateLaunch(/** @type {HTMLElement | null | undefined} */ button) {
    const target = button?.dataset?.launch ? $(button.dataset.launch) : button;
    if (!target) return null;
    if (target.id === 'open-local-shell') return () => openTerminal({ shared: false, forceNew: true });
    if (target.id === 'open-pi') return () => launchProcApp('pi', { ...PI_LAUNCH, forceLocal: true });
    const app = target.dataset.app;
    if (app && guiCatalog.some(spec => spec.id === app)) return () => localApps.open(app, { privately: true });
    return null;
  }
  function launchPrivately(/** @type {HTMLElement & { disabled?: boolean }} */ button) {
    const run = sharedScope() && !button.disabled ? privateLaunch(button) : null;
    if (!run) return false;
    closeDesktopDock();
    minimizeWelcome();
    void Promise.resolve(run()).catch(reportError);
    return true;
  }
  // Right-click, long-press, the Menu key or Shift+F10 on a launcher in a Shared VM: where to open it
  /** @type {((options?: { refocus?: boolean }) => unknown) | null} */
  let closeLaunchMenu = null;
  function launchMenu(/** @type {MouseEvent} */ event) {
    const button = /** @type {HTMLButtonElement | null | undefined} */ (/** @type {Partial<Element>} */ (event.target).closest?.('#sidebar .dock-grid > button[id^="open-"], .tb-pinned [data-launch]'));
    if (!button || button.disabled) return;
    // A pinned app that runs is its window button (task-stacks.mjs): its launcher opens another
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
      { id: 'open-private', text: running ? 'New private window' : 'Open privately', run: () => launchPrivately(button) },
    ] : [
      { id: 'open-new', text: `New ${name} window`, run: () => launcher.click() },
    ], { anchor, label: `Open ${name}`, returnFocus: button, onClose: () => { closeLaunchMenu = null; } });
  }
  $('sidebar').addEventListener('contextmenu', launchMenu);
  document.querySelector('.tb-pinned')?.addEventListener('contextmenu', launchMenu);

  /** @type {{ openVms?: number | null, totalOnline?: number | null } | null} */
  let sharedVmDirectoryStats = null;
  // The public Shared VMs directory (vm-hub-controller.mjs) as a hint on the session popover's launch buttons
  function renderSharedVmStats() {
    const openVms = sharedVmDirectoryStats?.openVms ?? null;
    const totalOnline = sharedVmDirectoryStats?.totalOnline ?? null;
    const hint = (totalOnline ?? 0) > 0 ? `${totalOnline} online across ${openVms} public Shared VM${openVms === 1 ? '' : 's'}`
      : (openVms ?? 0) > 0 ? `${openVms} open public Shared VM${openVms === 1 ? '' : 's'}` : 'Launch a live Shared VM or join a public one';
    for (const id of ['session-share', 'session-switch-vm']) if ($(id)) /** @type {HTMLElement} */ ($(id)).title = hint;
  }

  // The status bar's one session chip: "Private VM · Share", or "Shared VM" with who is here, and a
  // warning dot only while the connection is degraded. Its popover holds people, invite, chat and the
  // connection's detail (together.mjs).
  const avatarHue = (/** @type {unknown} */ text) => { let h = 0; for (const ch of String(text)) h = (h * 31 + /** @type {number} a character has a code point */ (ch.codePointAt(0))) % 360; return h; };
  function renderSessionChip() {
    const chip = $('sb-session');
    if (!chip) return;
    const shared = sharedScope();
    const online = remotePeerCount + 1;
    const cap = roomMeta?.participantCap ?? (isTransitoryRoom() ? 10 : null);
    const mode = shared ? 'shared' : 'private';
    if (chip.dataset.mode !== mode) chip.dataset.mode = mode;
    const label = sessionChipLabel(shared);
    if ($('sb-session-label').textContent !== label) $('sb-session-label').textContent = label;
    const net = networkDegraded ? 'warn' : '';
    if ((chip.dataset.net ?? '') !== net) { if (net) chip.dataset.net = net; else delete chip.dataset.net; }
    const here = shared ? `${online}${cap ? ` of ${cap}` : ''} here` : '';
    // The name starts with the words the chip shows (Label in Name, WCAG 2.5.3): see sessionChipName
    chip.setAttribute('aria-label', sessionChipName({ shared, online, cap, degraded: networkDegraded?.label ?? '' }));
    chip.title = shared
      ? `Shared VM · ${here}${networkDegraded ? ` · ${networkDegraded.label}` : ''}`
      : 'Private VM · saved in this browser. Choose Share to launch or join a Shared VM.';
    const avatars = $('sb-session-avatars');
    if (avatars) {
      const humans = shared ? [{ label: shortWho(), device: session?.publicKeyHex ?? 'me' }, ...people.filter(p => p.kind !== 'agent')] : [];
      const key = humans.map(p => `${p.device}:${p.label ?? ''}`).join('|');
      if (avatars.dataset.key !== key) {
        avatars.dataset.key = key;
        // The initial is drawn by CSS (data-initial): it is decoration, not a word of the chip's label
        const avatar = (/** @type {string} */ initial, className = 'sb-avatar') => {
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
    if (popName) popName.textContent = shared ? ($('title')?.textContent?.trim() || 'Shared VM') : 'Private VM';
    const popSub = $('session-pop-sub');
    if (popSub) popSub.textContent = shared
      ? `Shared VM · ${here} · you are ${shortWho()}`
      : 'Saved in this browser. Only you see it.';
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
    vmScope = !canWrite()
      ? 'private'
      : isTransitoryRoom()
        ? 'shared'
        // A private-first demo opens private windows for visitors; its administrators curate the
        // shared windows and apps, so theirs open shared ("Open privately" is one right-click away).
        : isPrivateFirstDemo() && !administrator
          ? 'private'
          : 'shared';
    syncScopeButtons();
    showHostDock(signed);
    syncRoomChat();
    // A visitor who has not signed in always has a Sign in link: it is the one way in once the
    // status bar keeps no scope switch. Who you are shows in the session popover; the status bar
    // keeps no other standing text.
    showSignIn(statusEl, { url: signed ? null : signInUrl, writer: canWrite() });
    osUpdateUi.set(osUpdate);
    // Pi runs as soon as the machine has it, signed out too (a private sandbox process)
    const noPi = !snapshot.wm?.apps?.pi;
    for (const launch of [$('open-pi'), ...document.querySelectorAll('[data-quick-exp="pi"]')]) {
      if (launch && launch.disabled !== noPi) launch.disabled = noPi;
    }

    updateRoomPills();
    renderScenes();
  }

  /**
   * @template T
   * @param {string} title
   * @param {(...args: Parameters<Parameters<typeof activity.track>[1]>) => T | Promise<T>} task
   * @returns {Promise<T>}
   */
  function progress(title, task) {
    return activity.track(title, task, { detail: 'Opening…' });
  }
  function launchProcApp(/** @type {string} */ name,/** @type {LaunchOptions} */ options) {
    return progress(name, report=>startProcApp(name,options,report)).catch(error=>{ reportError(error); return null; });
  }
  // Errors go to the caller, which tells them once (launchProcApp's report, or the terminal that ran it)
  async function startProcApp(/** @type {string} */ appName, /** @type {LaunchOptions} */ { kind, tty = null, args = [], forceLocal = false, forceShared = false },/** @type {Report} */ report) {
    const appSpec = /** @type {AppSpec | undefined} */ (snapshot.wm?.apps?.[appName]);
    if (!appSpec) throw Error('This program is unavailable on the current machine.');
    forceTour = false;
    closeDesktopDock();
    const prefix = appName.split('-')[0];
    const pid = `${prefix}-${crypto.randomUUID().slice(0, 5)}`;
    const isLocal = forceLocal || (!forceShared && !sharedScope());
    report(isLocal ? 'Starting private process…' : 'Starting shared process…');
    if (isLocal) {
      await localJob.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty, args });
      openLocalWorkspaceApp(`local-${pid}`, appName, /** @type {string} each launcher states it */ (kind), { appName, pid, procTopic: processTreeTopic(pid) });
      return { pid, isLocal: true };
    }
    const id = `win-${pid}`;
    localFocusedId = id;
    const guests = await /** @type {NonNullable<typeof admissionCache>} a shared window exists only with a session */ (admissionCache).guests();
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

  // One launcher by id (desktop-scenes.mjs): the desktop's own windows, bundled GUI apps and the
  // programs the machine registered. Scenes and app links go through it.
  function launcherContext() { return { gui: new Set(guiCatalog.map(app => app.id)), procs: snapshot.wm?.apps ?? {} }; }
  async function openAppById(/** @type {string} */ id, /** @type {NonNullable<Parameters<ReturnType<typeof connectLocalApps>['open']>[1]>} */ options = {}) {
    const target = resolveLauncher(id, launcherContext());
    if (!target) throw Error('This app is not on this desktop.');
    forceTour = false;
    closeDesktopDock();
    if (target.type === 'builtin') return openTerminal();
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
      revealWindow(target.id, { focusInput: true });
      return target.id;
    }
    const id = `sh-${crypto.randomUUID().slice(0, 6)}`;
    const title = existingShared.length ? `Terminal ${existingShared.length + 1}` : 'Terminal';
    localFocusedId = id;
    await wmCommand('openWindow', { id, title, kind: 'terminal' });
    return id;
  }

  async function untilMounted(/** @type {string} */ id, timeoutMs = 15_000) {
    for (const end = Date.now() + timeoutMs; Date.now() < end;) {
      const controller = mounted.get(id)?.controller;
      if (controller) return controller;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('The window did not open in time.');
  }

  // The fork scene's program on the drive it runs from: this browser's copy for a private terminal
  async function ensureReportScript(/** @type {boolean} */ shared) {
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

  async function startScene(/** @type {string} */ id) {
    const scene = availableScene(id, launcherContext());
    if (!scene) throw Error('This scene needs an app that is not on this desktop.');
    if (scene.run === 'fork') return startForkScene();
    yieldSceneWarm();
    if (scene.run === 'terminal') return openTerminal();
    if (scene.run === 'rewind') return localApps.open('fifteen', { seed: FIFTEEN_SEED });
    return openAppById(scene.app);
  }
  let sceneRunning = false;
  function runScene(/** @type {string} */ id, /** @type {Element | null} */ button = null) {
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
  // The fork scene's first Python start, warmed before its click (scene-warm.mjs): its own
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
        updates: /** @type {Parameters<DesktopBranch['submit']>[0]['updates']} */ (forkSceneUpdates({ pid, procTopic, osTopic: OS_TOPIC, tty: { cols: 80, rows: 24 }, jobUpdates: terminalJobUpdates, argvOf: /** @type {(line: string) => string[]} the report command is one program */ (foregroundArgv) })),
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
  yieldSceneWarm = () => forkSceneWarm.yieldTo();
  // Someone about to start it warms it at once
  for (const target of [$('launch-demo'), ...document.querySelectorAll('[data-scene="fork"]')]) {
    for (const type of ['pointerenter', 'focus', 'touchstart']) target?.addEventListener(type, () => forkSceneWarm.now(), { passive: true });
  }
  // A scene card shows while its app is on this desktop
  function renderScenes() {
    const context = launcherContext();
    for (const card of document.querySelectorAll('[data-scene]')) {
      const available = Boolean(availableScene(/** @type {string} */ (card.dataset.scene), context));
      if (card.hidden === available) card.hidden = !available;
    }
  }
  for (const card of document.querySelectorAll('[data-scene]')) {
    card.onclick = () => runScene(/** @type {string} a scene card names one */ (card.dataset.scene), card);
    queuedControls.add(card.id);
  }

  // Tools open once, by a fixed id: a private fork has its own (Files there shows the fork's files)
  const TOOL_IDS = new Set(['local-files', 'local-preview', 'local-procs', 'local-browser', 'local-forks-gallery', 'local-connect-agent', 'local-puzzles']);
  const placeId = (/** @type {string} */ id) => (TOOL_IDS.has(id) && herePlace() ? `${id}-${herePlace()}` : id);
  /**
   * @param {string} id
   * @param {string} title
   * @param {string} kind
   * @param {{ replaces?: string, appName?: string | null, app?: PageWindow['app'], branch?: { app?: string }, [key: string]: unknown }} [options]
   */
  function openLocalWorkspaceApp(id, title, kind, { replaces, ...extra } = {}) {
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
    localWindows.set(id, /** @type {PageWindow} */ ({ id, title, kind, ...(resolvedAppName ? { appName: resolvedAppName } : {}), ...extra }));
    localFocusedId = id;
    syncWindows();
    renderStatus();
    revealWindow(id, { focusInput: kind === 'terminal' });
  }

  // ─────────────────────────────── a private fork of this computer (private-fork.mjs)
  // What the place not shown had in focus and on stage, to come back to
  let elsewhere = { focused: /** @type {string | null} */ (null), slots: /** @type {string[]} */ ([]), mru: /** @type {string[]} */ ([]) };
  const forkBar = mountForkBar({ onBack: () => void showPlace(false).catch(reportError), onOpen: () => void showPlace(true).catch(reportError),
    onDiscard: () => void discardFork().catch(reportError), onCompare: () => privateFork && timeTravel.compareFork(privateFork, { open: path => void showPlace(true).then(() => openFileInWorkspace(path)).catch(reportError) }) });
  const renderForkBar = () => forkBar.render(privateFork && { label: privateFork.label, left: privateFork.left, home: vmScope === 'shared' ? 'Back to shared' : 'Back to my VM' }, showsFork);

  /** Show the private fork, or go back. The windows of each side stay as they are while the other shows. */
  async function showPlace(/** @type {boolean} */ fork) {
    if (fork === showsFork || (fork && !privateFork)) return;
    // Typed input and edits still waiting to be saved belong to the side they were made on
    const saving = await Promise.allSettled([...mounted.values()].filter(entry => entry.shown).map(entry => entry.controller.flush?.()));
    const failed = saving.find(result => result.status === 'rejected');
    if (failed && fork) throw Error(`A window could not save its last change, so the fork did not open: ${/** @type {Error | undefined} */ (/** @type {PromiseRejectedResult} */ (failed).reason)?.message ?? 'unknown reason'}`);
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
    announce(fork ? 'Showing your private fork. Only you see it.' : 'Back to shared');
  }

  /** Fork the computer as it was at `at`, or as it is now, and show the fork. */
  async function forkPrivately(/** @type {{ at?: { factId: string } | null, label: string }} */ { at = null, label }) {
    if (privateFork && !confirm(`You have a private fork already: this computer ${privateFork.label}. Replace it? What you did there is deleted.`)) return false;
    const id = `fork-${crypto.randomUUID().slice(0, 8)}`;
    const domain = resolveDesktopDomain(session);
    await activity.track('Private fork', async () => {
      await session.extensions.call('sandbox.fork', [{ domain, fork: id, at }]);
      try {
        const branch = localProcessBranch(session, null, { fork: id });
        const [wm, journals] = await Promise.all([
          /** @type {Promise<Partial<PageSnapshot['wm']> | null>} */ (branch.query('wm', { query: 'wm', arguments: {} })),
          /** @type {Promise<import('./private-fork.mjs').Journal[] | null>} */ (branch.query('os/journals', null)).catch(error => { warnOn('What the terminals had printed')(error); return null; }),
        ]);
        const { windows, apps, left } = forkWindows(wm?.list, Array.isArray(journals) ? journals : null, id);
        /** @type {Map<string, ProcMap>} */
        const trees = new Map();
        await Promise.all([...new Set(windows.flatMap(w => (w.procTopic ? [w.procTopic] : [])))].map(async topic => {
          const list = /** @type {{ procs?: ProcMap } | null} */ (await branch.query(topic, { query: 'list', arguments: {} }));
          trees.set(topic, list?.procs ?? {});
        }));
        await discardFork({ show: false });
        privateFork = { id, label, branch, trees, left: left.length, kernels: null };
        for (const win of windows) localWindows.set(win.id, /** @type {PageWindow} */ ({ ...win, isLocal: true }));
        elsewhere = { focused: windows.at(-1)?.id ?? null, slots: [], mru: [] };
        await showPlace(true);
        // App windows open from their last point; one that cannot is told and stays in shared
        const saves = forkSaves({ readShared: (copy, entry) => readPoint(copy.build, copy, entry, /** @type {import('./shared-points.mjs').PointSession} */ (/** @type {unknown} */ (session))) });
        for (const win of apps) {
          if (herePlace() !== id) break;
          await localApps.openForked(/** @type {Parameters<typeof localApps.openForked>[0]} */ (pointsOf(win)), saves).catch(error => {
            if (privateFork?.id === id) { privateFork.left++; renderForkBar(); }
            toast(`${win.title ?? 'An app'} did not open in the fork: ${error.message}`, { tone: 'warn' });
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
    if (show && !confirm('Discard this private fork? What you did in it is deleted.')) return;
    await showPlace(false);
    privateFork = null;
    for (const [id, win] of localWindows) if (win.forkId === gone.id) localWindows.delete(id);
    renderForkBar();
    syncWindows();
    await session.extensions.call('sandbox.forkClose', [{ fork: gone.id }]);
    if (show) toast('Private fork discarded');
  }

  async function openFileInWorkspace(/** @type {string} */ filePath) {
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
  // Intent-driven prefetch of an app's warm WASI runtime + pre-booted template checkpoint when the
  // user opens the app (never on page boot, preserving lazy-replica conformance). Works identically
  // in both Private Persisted and Shared VM workspaces, bundling descriptor + checkpointRoot into
  // one parallel `active`-priority prefetch job.
  function prefetchAppWarmTemplate(/** @type {string} */ appName, { mode = 'shared' } = {}) {
    const openedManifest = appManifestOf(appName);
    if (openedManifest?.warmTemplate !== 'python-kernel' || savesData()) return;
    const kernelDesc = /** @type {AppSpec | undefined} */ (snapshot.wm?.apps?.['python-kernel'])?.descriptorRef;
    if (!kernelDesc) return;
    if (kernelDesc.startsWith('cas:sha256-')) {
      const tplPid = `tpl-python-kernel-${kernelDesc.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
      const tplTopic = processTreeTopic(tplPid);
      const cachedTpl = snapshot.trees?.[tplTopic]?.[tplPid];
      if (cachedTpl?.checkpointRoot) {
        prefetchProcess?.({ descriptorRef: kernelDesc, checkpointRoot: cachedTpl.checkpointRoot }, { priority: 'high' });
      } else {
        prefetchProcess?.({ descriptorRef: kernelDesc }, { priority: 'high' });
        void /** @type {Promise<{ checkpointRoot?: string } | null>} */ (session.query(tplTopic, { query: 'get', arguments: { pid: tplPid, history: 'refs' } }))
          .then(tpl => {
            if (tpl?.checkpointRoot) prefetchProcess?.({ descriptorRef: kernelDesc, checkpointRoot: tpl.checkpointRoot }, { priority: 'high' });
          })
          .catch(() => {});
      }
    } else {
      prefetchProcess?.({ descriptorRef: kernelDesc }, { priority: 'high' });
    }
    // Only an administrator boots a shared template; anyone else's notebook starts cold.
    // In Private mode, warming the local CoW template makes Cell 1 start near-instant.
    if (mode === 'private' && kernelDesc) {
      void notebookKernel?.warmTemplate?.('private')?.catch(warnOn('Notebook warm-up'));
    } else if (mode === 'shared' && administrator && canWrite() && kernelDesc) {
      void notebookKernel?.warmTemplate?.('shared')?.catch(warnOn('Notebook warm-up'));
    }
  }

  const localApps = connectLocalApps({progress,
    // A game with seats opens shared whenever this visitor may write: it has no private mode
    shared: (/** @type {{ force?: boolean }} */ { force = false } = {}) => (force ? canWrite() && !herePlace() : sharedScope()) ? gui : null,
    page: pageId,
    open(id, title, kind, options) {
      forceTour = false;
      const props = /** @type {NonNullable<Parameters<typeof openLocalWorkspaceApp>[3]> & { source?: unknown, branch?: { recovery?: unknown } }} what local-apps.mjs passes */ (options);
      if (props.branch?.recovery) localLayout = 'focus';
      else if (props.source) localLayout = 'grid';
      openLocalWorkspaceApp(id, title, kind, props);
      const appName = props?.appName ?? props?.app?.id ?? props?.branch?.app ?? null;
      if (appName) prefetchAppWarmTemplate(appName, { mode: 'private' });
    },
    close(id) {
      if (!localWindows.delete(id)) return;
      if (localFocusedId === id) localFocusedId = null;
      syncWindows();
      renderStatus();
    },
    windows: allWindows, focus: focusAnyWindow,
  });
  // Links (desktop-links.mjs): a replay plays at once in this browser, privately. Windows, apps
  // and scenes wait for the workspace, then open in the visitor's default scope. desktop-shell.mjs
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
  // the window's app to scroll to the cell and mark it (app-frame.mjs `reveal`)
  function copyCellLink(/** @type {PageWindow} */ win, /** @type {string | number} */ cell) {
    const what = typeof cell === 'number' ? `cell ${cell + 1}` : `cell ${cell}`;
    if (win.isLocal) { toast(`This window is only in this tab, so ${what} has no link yet. Share the window to link to it.`); return; }
    void timeTravel.copyLink({ window: win.id, cell }, `${what} of ${win.title || 'this window'}`);
  }
  /** @returns {Promise<DeepLinkResult>} */
  async function revealCell(/** @type {string | null | undefined} */ id, /** @type {string | number} */ cell) {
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

  async function followLink(/** @type {NonNullable<ReturnType<typeof readLink>>} */ link) {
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
  const warmLink = (/** @type {ReturnType<typeof readLink>} */ link) => {
    if (!document.hidden && !savesData()) void warmLinkedApp(link).catch(warnOn('Linked app prefetch'));
  };
  let arrivingLink = readLink();
  warmLink(arrivingLink);
  if (arrivalPlan(arrivingLink).when === 'now') { autoDemoStarted = true; void followLink(/** @type {NonNullable<typeof arrivingLink>} acted on now, so there is one */ (arrivingLink)); arrivingLink = null; }
  else if (arrivalPlan(arrivingLink).when !== 'workspace') arrivingLink = null;
  addEventListener('hashchange', () => {
    const link = readLink();
    warmLink(link);
    const { when } = arrivalPlan(link);
    if (when === 'now' || (when === 'workspace' && workspaceReady)) void followLink(/** @type {NonNullable<typeof link>} */ (link));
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
    splitResizer.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      draggingSplit = true;
      splitResizer.classList.add('dragging');
      splitResizer.setPointerCapture?.(ev.pointerId);
    });
    splitResizer.addEventListener('pointermove', ev => {
      if (!draggingSplit) return;
      const rect = desktop.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.max(25, Math.min(75, ((ev.clientX - rect.left) / rect.width) * 100));
      desktop.style.setProperty('--split-left', `${pct.toFixed(1)}%`);
    });
    const finishSplit = () => {
      if (!draggingSplit) return;
      draggingSplit = false;
      splitResizer.classList.remove('dragging');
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
  /** @type {ReturnType<typeof setTimeout> | null} */
  let vpResizeTimer = null;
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
  /** @type {ReturnType<typeof setTimeout> | null} */
  let hideTrimTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let idleProcTrimTimer = null;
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
      hideTrimTimer = setTimeout(() => {
        hideTrimTimer = null;
        if (document.visibilityState === 'hidden' && session?.extensions?.call) {
          void session.extensions.call('worker.trimIdle', []).catch(() => {});
        }
      }, 15_000);
    } else if (hideTrimTimer !== null) {
      clearTimeout(hideTrimTimer ?? undefined);
      hideTrimTimer = null;
    }
  });
  // The Shared VMs launcher (vm-hub-controller.mjs), once the desktop is connected
  function openSharedVms() {
    closeDesktopDock();
    if (vmHub) void vmHub.openSharedRoomsHub().catch(reportError);
    else toast('Shared VMs open once this desktop connects.', { tone: 'info' });
  }
  function openChat() {
    closeDesktopDock();
    if (!sharedScope() || !window.tendril?.chat) { toast('Chat is available inside Shared VMs.', { tone: 'info' }); return; }
    window.tendril.chat.open();
  }
  function toggleFollowAgent() {
    followAgent = !followAgent;
    renderAgentPresence();
    toast(followAgent ? 'Following the agent across windows and files' : 'Stopped following the agent', { tone: 'ok' });
  }
  const openPopover = (/** @type {string} */ id) => {
    for (const pop of document.querySelectorAll('.sb-pop:popover-open')) if (pop.id !== id) pop.hidePopover?.();
    try { $(id)?.showPopover?.(); } catch { /* Already open */ }
  };
  // Everything the status bar keeps in popovers is one search away in the command palette (dock.mjs)
  function paletteCommands() {
    const shared = sharedScope();
    const agents = people.filter(p => p.kind === 'agent');
    const cmd = (/** @type {string} */ icon, /** @type {string} */ label, /** @type {string} */ hint, /** @type {() => unknown} */ run, extra = {}) => ({ cat: 'Action', icon, label, hint, run, ...extra });
    // The focused window's own actions (a game's Stop playing), named with the window's title
    const focusedWin = allWindows().find(w => w.id === activeWindowId(allWindows()));
    const windowActions = focusedWin ? windowCommands(focusedWin).map(item => cmd(iconKey(focusedWin), item.text, displayTitle(focusedWin), item.run)) : [];
    return [
      ...windowActions,
      cmd('history', 'Time travel · Rewind this computer', 'History', openTimeTravel),
      cmd('shield', 'What my browser did', 'Trust', () => $('sb-browser-work')?.click()),
      ...herePlace() ? [cmd('rooms', vmScope === 'shared' ? 'Back to shared' : 'Back to my VM', 'Session', () => void showPlace(false).catch(reportError))] : [cmd('rooms', shared ? 'Shared VM · People, invite & connection' : 'Private VM · Share it', 'Session', () => openPopover('people-pop'))],
      shared && roomMeta?.inviteUrl ? cmd('link', 'Copy invite link', 'Shared VM', () => $('session-copy-invite')?.click()) : null,
      shared && together ? cmd('rooms', 'Invite people · QR code and link', 'Shared VM', () => together?.invite()) : null,
      shared ? cmd('chat', 'Chat with this Shared VM', 'Chat & voice', openChat) : null,
      shared ? cmd('rooms', followPeers ? 'Stop following others' : 'Follow others', 'Shared VM', () => { followPeers = !followPeers; syncWindows(); }) : null,
      agents.length ? cmd('agent', followAgent ? 'Stop following the agent' : 'Follow the agent', 'Agent', toggleFollowAgent) : null,
      agents.length ? cmd('history', 'Review & rewind the agent\'s changes', 'Agent', openTimeTravel) : null,
      cmd('agent', agents.length ? 'Connect another agent' : 'Connect an agent', 'Agent', () => openConnectAgent()),
      cmd('palette', 'Settings', 'Settings', () => { setSettingsPanel('settings'); openPopover('settings-pop'); }),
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

  const setSettingsPanel = (/** @type {string} */ panel) => {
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
    tab.addEventListener('click', () => setSettingsPanel(/** @type {string} */ (tab.dataset.popTab)));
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
      // A touch screen would raise its keyboard over the popover: there focus stays on the tab (desktop-a11y.mjs)
      if (!matchMedia('(pointer: coarse)').matches) $('instance-name')?.focus?.({ preventScroll: true });
    });
  };
  const minimizeWindow = (/** @type {string} */ id) => {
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

  const dock = mountDesktopDock({ getOs: () => os, launchProcApp, launchDemoWorkspace: startPrimaryScene, openTerminal,
    openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, reportError,
    openConnectAgent,
    // The palette lists "· private" rows for launchers that can also open privately here
    openPrivately: button => (sharedScope() && privateLaunch(button) ? () => launchPrivately(button) : null),
    openCustomize: openCustomizePanel,
    openEditDesktop,
    openNixPackages,
    openSharedRooms: () => openSharedVms(),
    commands: paletteCommands,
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
  const tried = () => { try { return new Set(JSON.parse(localStorage.getItem(TRIED) ?? '[]')); } catch { return new Set(); } };
  const markTried = (/** @type {string} */ key, set = tried()) => {
    set.add(key);
    try { localStorage.setItem(TRIED, JSON.stringify([...set])); } catch { /* Private mode: this view only */ }
    for (const btn of document.querySelectorAll(`[data-try="${CSS.escape(key)}"]`)) btn.dataset.tried = 'true';
  };
  for (const key of tried()) for (const btn of document.querySelectorAll(`[data-try="${CSS.escape(key)}"]`)) btn.dataset.tried = 'true';
  for (const btn of document.querySelectorAll('[data-try]')) {
    btn.addEventListener('click', () => {
      markTried(/** @type {string} */ (btn.dataset.try));
      if (btn.dataset.try === 'rewind') openTimeTravel();
      else if (btn.dataset.try === 'invite') { if (sharedScope() && together) together.invite(); else openSharedVms(); }
      else if (btn.dataset.try === 'verify') $('sb-browser-work')?.click();
      else if (btn.dataset.try === 'build') $('build-your-own')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    });
  }
  // Welcome, scrolled to one of its sections (the palette's Use it in your own app)
  const openWelcomeAt = (/** @type {string} */ id) => {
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
      if (/** @type {Element} */ (ev.target).closest('.wm-window, input, textarea, [contenteditable]')) return;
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
      const btn = /** @type {Element} */ (ev.target).closest('button[data-ctx]');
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
      else if (act === 'welcome') openWelcome();
    });
    document.addEventListener('pointerdown', ev => {
      if (!ctxMenu.hidden && !ctxMenu.contains(/** @type {Node} */ (ev.target))) closeCtxMenu();
    }, true);
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !ctxMenu.hidden) { ev.preventDefault(); closeCtxMenu(); }
    });
    window.addEventListener('resize', closeCtxMenu);
  }
  // Keyboard access to the window manager: Alt+Shift keys, help, split divider (desktop-a11y.mjs)
  const narrow = () => matchMedia('(max-width: 860px)').matches;
  const wmFocus = (/** @type {string} */ id) => {
    const win = allWindows().find(w => w.id === id);
    if (!win) return;
    minimizeWelcome();
    focusAnyWindow(win);
    const entry = mounted.get(id);
    if (!entry) return;
    if (focusesInput(true, { touch: touchScreen() })) entry.controller?.focus?.();
    if (!entry.el.contains(document.activeElement)) entry.el.focus({ preventScroll: true });
  };
  mountDesktopA11y({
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

  for (const id of queuedControls) {
    const button = $(id);
    if (button && !button.hidden) button.disabled = false;
  }
  for (const launch of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[data-quick-exp="pi"]'))) launch.disabled = false;
  $('welcome').addEventListener('welcomechange', () => syncWindows());
  syncWindows();
  performance.mark('desktop.interactive');
  // Nothing warms at start: a launcher warms its app on hover or focus (local-apps.mjs)

  try {
    const [openedConfiguration, runtime] = await Promise.all([configurationReady, import('./desktop-session.mjs')]);
    ({
      createAdmissionCache, createDesktopSnapshotReader, joinWindowGroup, joinProcessGroup,
      slimProcessRecord, findWarmProcessTemplate, localProcessBranch, localVfsAdapter,
      createProcessPrefetcher, createShellWarmer, createVmHubController,
      mountStoppedNotice, mountNameHome, mountProcessScrubber,
    } = runtime);
    await untilLocalOpen();
    configuration = openedConfiguration;
    if (configuration.params?.demoMode === true) for (const link of document.querySelectorAll('[data-demo-only]')) link.hidden = false;
    const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
    signInUrl = configuration.serviceOrigin && configuration.pageId
      ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;
    const profileId = browserProfileId(configuration.applicationId);
    const {
      openBrowserOwner, createApplicationBackend, createOsBridge, createLiveView, desktopProcessViews,
      packageShelf, enablePackage, sharedGui, roomAgents, reviewedSharedFile, notebookKernels,
    } = /** @type {Runtime & { createApplicationBackend: (session: PageSession) => ApplicationBackend }} the backend over the page session */ (runtime);
    const attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      configuration,
      timeoutMs: 90_000,
      onRetry: ({delayMs}) => showOpening(`retry in ${Math.ceil(delayMs / 1000)}s`),
    });
    await untilLocalOpen();
    // A write the log refuses, at once or after this device showed it, is told and kept in the tray
    directLinks = attachment.rtc ?? null;
    session = /** @type {PageSession} the page session, its writes guarded */ (/** @type {unknown} */ (followRefusals(timeTravel.guard(attachment.session), { explain: friendlyError, onRefused: refusals.add, onGone: refusals.remove })));
    mountStoppedNotice({ stopped: attachment.session.stopped, button: $('sb-stopped'), pop: $('stopped-pop'), explain: friendlyError, toast });
    activity.attachContentProgress(listener => session.onContentProgress?.(listener) ?? (() => {}), { label: 'Loading workspace data' });
    window.tendril?.application?.install?.(createApplicationBackend(session));
    window.tendril?.transport?.install?.(attachment.session);
    ({terminalJobUpdates, templateForkUpdates, roomProcessPermissions, submitProcessWindow, writeRefusal, createTerminalWidget, foregroundArgv, processTreeTopic, classifyEffectCommand} = runtime);
    processStorage = openPageStorage({profileId});
    const rebasing = rebasePreference(/** @type {HTMLSelectElement} */ (/** @type {HTMLElement} */ ($('rebase-mode'))), $('rebase-help'), processStorage.storage,
      configuration.applicationId, configuration.params?.demoMode === true);
    member = Boolean(session.status?.canAuthor);
    os = createOsBridge(session, {
      topic: OS_TOPIC, procTopic: PROCS_TOPIC, procTopicFor: /** @type {(pid?: string) => string} asked for one process's tree */ (processTreeTopic), vfsTopic: 'vfs',
      writeTopics: ['db', 'source', 'wm', 'mail', 'sudo'], domain: resolveDesktopDomain(session),
    });
    admissionCache = createAdmissionCache(session);
    shellWarmer = createShellWarmer({ session, savesData, onError: backgroundError });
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
      allowOrdered: rebasing.enabled, previewUntilDone, draftCache, getDraftReads: () => /** @type {import('@chronolog/wasm-os/proc-interactions').DriveReads | null | undefined} */ (snapshot.processReads),
      session, pageId: /** @type {string} a page's configuration.json names it */ (configuration.pageId), tabId, shortWho, canWrite, isFocused: id => localFocusedId === id,
      procOf, treeOf, jobFor, refreshFor, scrubberFor,
      previewProvisional: /** @type {ProcessViewOptions['previewProvisional']} the Worker's answer */ (previewProvisional),
      resolveConflict: /** @type {ProcessViewOptions['resolveConflict']} */ (resolveConflict),
      simulateSubmission: /** @type {ProcessViewOptions['simulateSubmission']} */ (/** @type {unknown} */ (simulateSubmission)), processStorage, activity, onStepping, silence,
    }));
    const kernelTopics = new Map();
    makeKernels = place => {
      const kernelTopic = (/** @type {'private' | 'shared'} */ mode, /** @type {string} */ pid) => mode === 'private' ? localTopicFor(pid, place) :
        kernelTopics.get(pid) ?? Object.keys(snapshot.trees ?? {}).find(t => Object.hasOwn(snapshot.trees[t], pid)) ?? processTreeTopic(pid);
      return notebookKernels({
      topicFor: /** @type {(mode: 'private' | 'shared', pid: unknown) => string} a kernel's pid */ (kernelTopic),
      onError: backgroundError,
      onTree(mode, pid, topic) { if (mode === 'shared') kernelTopics.set(pid, topic); },
      rootPidFor: pid => processGroupRoot(pid, snapshot.trees?.[kernelTopic('shared', pid)], kernelTopic('shared', pid)),
      topic: PROCS_TOPIC,
      programs: () => snapshot.wm?.apps ?? {},
      simulate: /** @type {NotebookOptions['simulate']} */ (/** @type {unknown} */ ((/** @type {'private' | 'shared'} */ mode, /** @type {Simulation} */ submission) => activity.track('Notebook', () => simulateSubmission(mode, submission, place ? { forkId: place } : undefined), { detail: 'Running cell…' }))),
      submit: /** @type {NotebookOptions['submit']} */ (/** @type {unknown} */ ((/** @type {'private' | 'shared'} */ mode, /** @type {DesktopUpdate[]} */ updates, /** @type {Parameters<typeof submitLocalProcBatch>[1]} */ options) => activity.track('Notebook', () => /** @type {Promise<unknown>} */ (mode === 'private' ? submitLocalProcBatch(updates, options, place) : os.job.submitBatch(updates, options)), { detail: 'Saving output…' }))),
      permissions: async () => roomProcessPermissions(await /** @type {NonNullable<typeof admissionCache>} made with the session */ (admissionCache).guests()),
      // Plots: files on the shared or private persisted drive, read when a cell shows them.
      writeFiles: (mode, files) => mode === 'private'
        ? Promise.all(files.map(({ path, bytes, mediaType }) =>
            localVfsAdapter(ensureLocalSandboxBranch(place), 'vfs').file(path).writeBytes(bytes, { mediaType })))
        : os.writeFiles(files.map(({ path, bytes, mediaType }) => ({ path, bytes, mediaType }))),
      readFile: async (mode, path) => mode === 'private'
        ? localVfsAdapter(ensureLocalSandboxBranch(place), 'vfs').file(path).readBytes().catch(() => null)
        : os.file(path).readBytes(),
      printed: mode => stepOutputReader(/** @type {Parameters<typeof stepOutputReader>[0]} what reads content */ (/** @type {unknown} */ (mode === 'private' ? ensureLocalSandboxBranch(place) : session)), { domain: resolveDesktopDomain(session) }),
      who: () => shortWho(),
      // Comparison forks left running are found among this device's forks (notebook-host.mjs).
      list: async mode => Object.fromEntries((mode === 'private' ? localProcesses(place) : sharedProcesses()).map(p => [p.pid, p])),
      deviceKey: () => session?.publicKeyHex ?? null,
      // Bytes of the Python image and packages a cold kernel start downloads (shown under the cell).
      onContentProgress: (_mode, listener) => session.onContentProgress?.(listener) ?? (() => {}),
      signals: /** @type {NotebookOptions['signals']} the page session's */ (/** @type {unknown} */ (session.signals ?? null)),
      autoCoprocess: () => canWrite(),
      // A cell's badge, as the terminal's: who signed it, whether this tab ran it, what was checked
      // of that run and whether the cell shows what it printed. The run is one fact in its kernel's
      // process tree (notebook-host.mjs reads its record): no topic's counts speak for it
      // (trust-ui.mjs `runBadge`); a private kernel runs here.
      async trust(mode, { signerKey, factId, mine, output }) {
        const b = await desktopTrust.runBadge({ signerKey, factId, mine: mine || mode === 'private', output: /** @type {Parameters<typeof import('./trust-ui.mjs').runOutput>[1]} notebook-host.mjs names how they compare */ (output) });
        return { state: b.state, label: b.text, tone: b.tone, detail: b.detail, signer: b.signers };
      },
      // The notebook asks for its badges again when this browser checks something (a Verify, a proof)
      // or the log folds a step it ran, checked or proved: the answers read that evidence (notebook-host.mjs)
      checks: { costs: () => demand.costs(), onChecked: fn => demand.onChecked(fn) },
      async read(mode, pid) {
        const readOne = async (/** @type {string} */ topic, /** @type {(topic: string) => Promise<unknown>} */ queryFn) => {
          try { return slimProcessRecord(/** @type {Parameters<typeof slimProcessRecord>[0]} a `get` answer */ (await queryFn(topic))); }
          catch (error) {
            if (/^(?:SESSION_TOPIC_NOT_QUERYABLE|UNKNOWN_TOPIC):/u.test(String(/** @type {Error | undefined} */ (error)?.message ?? ''))) return null;
            throw error;
          }
        };
        if (mode === 'private') {
          const cached = treesAt(place).get(localTopicFor(pid, place))?.[pid];
          if (cached) return { proc: cached };
          // Query the private persisted branch (which clones the hydrated shared templates
          // read-only, plus retains persisted private kernels across page reloads).
          const branch = ensureLocalSandboxBranch(place);
          const queryLocal = (/** @type {string} */ topic) => branch.query(topic, { query: 'get', arguments: { pid, history: 'refs' } });
          const topic = localTopicFor(pid, place);
          const found = await readOne(topic, queryLocal);
          if (found) return { proc: found };
          const kernelDesc = /** @type {AppSpec | undefined} */ (snapshot.wm?.apps?.['python-kernel'])?.descriptorRef;
          const tplPid = typeof kernelDesc === 'string' && notebookKernel?.templatePidFor?.(kernelDesc);
          const tplTopic = tplPid ? processTreeTopic(tplPid) : null;
          if (tplTopic && tplTopic !== topic) {
            const fromTpl = await readOne(tplTopic, queryLocal);
            if (fromTpl) return { proc: fromTpl };
          }
          return { proc: null };
        }
        const queryShared = (/** @type {string} */ topic) => readDesktopProcess(session, pid, topic, { history: 'refs' });
        const topic = kernelTopic(mode, pid);
        const found = await readOne(topic, queryShared);
        if (found) return { proc: found };
        // A shared notebook kernel forked from the warm CPython template lives in the
        // template's `proc-tree/tpl-python-kernel-*` topic rather than `proc-tree/<childPid>`.
        const kernelDesc = /** @type {AppSpec | undefined} */ (snapshot.wm?.apps?.['python-kernel'])?.descriptorRef;
        const tplPid = typeof kernelDesc === 'string' && notebookKernel?.templatePidFor?.(kernelDesc);
        const tplTopic = tplPid ? processTreeTopic(tplPid) : null;
        if (tplTopic && tplTopic !== topic) {
          const fromTpl = await readOne(tplTopic, queryShared);
          if (fromTpl) {
            kernelTopics.set(pid, tplTopic);
            return { proc: fromTpl };
          }
        }
        return { proc: null };
      },
    });
    };
    notebookKernel = makeKernels(null);
    // Network access for this device's own processes in the shared workspace, asked here (egress-approval.mjs).
    void loadEgress().then(({ desktopEgress }) => {
      egress = desktopEgress({ session, simulate: /** @type {import('./egress-approval.mjs').PageSimulate} */ (/** @type {unknown} */ (simulateSubmission)), storage: processStorage.storage, procTopic: PROCS_TOPIC,
        onError: error => {
          console.warn('Network access:', error);
          const plain = friendlyError(error);
          toast(plain ? `${plain.title} ${plain.next}` : `Network access failed: ${/** @type {Error | undefined} */ (error)?.message ?? error}`, { tone: 'warn', duration: 6000 });
        } });
      const initialOwner = names?.account || session.publicKeyHex;
      if (initialOwner) egress.setOwner(initialOwner);
      if (snapshot?.trees) egress.setTrees(snapshot.trees);
      window.addEventListener('pagehide', () => egress?.stop?.());
    }).catch(err => console.warn('Network access setup failed:', err));
    egressList.hidden = false;
    gui = sharedGui({os,session:/** @type {Parameters<Runtime['sharedGui']>[0]['session']} the page session */ (/** @type {unknown} */ (session)),tabId,processStorage,previewUntilDone,allowOrdered:rebasing.enabled,canWrite,activity:/** @type {Parameters<Runtime['sharedGui']>[0]['activity']} the same tracker */ (/** @type {unknown} */ (activity)),windowOf:id=>snapshot.wm?.list?.find(w=>w.id===id)??null,kernelFor:(win,mode)=>kernelOf(win,mode),subscribeKernelStatus:(mode,pid,fn)=>notebookKernel?.subscribeStatus?.(mode,pid,fn)??(()=>{}),setSeat:args=>wmCommand('setSeat',args),refresh:()=>live.refresh(),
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
        // A shared kernel spawn writes to the room. Only the device that
        // opened this app should request its warm template, never a joining reader.
        prefetchAppWarmTemplate(args.appName, { mode: 'shared' });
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
      shared:sharedScope,packages:()=>/** @type {Record<string, import('./portable-apps.mjs').InstalledPackage>} */ (snapshot.wm?.packages??{})});
    $('package-install').onclick=()=>$('package-file').click();
    // Chat is the Shared VM's conversation (the agent pipe in `os`), shown by the runtime chat:
    // @cloud / @local are relays this tab asks, and a file in a message saves to /shared/proposals/.
    const chat = window.tendril?.chat ?? null;
    roomAgent = roomAgents({ configuration, onChange(relays) { chat?.configure({ relays: /** @type {ChatRelays} */ (relays) }); } });
    let cloudChecked = false;
    chat?.configure({
      title: 'Chat',
      relays: /** @type {ChatRelays} a relay this tab asks */ (roomAgent.relays()),
      saveFile: reviewedSharedFile({session, submit: submitShared, canWrite}),
      connectAgent() { chat.close(); openConnectAgent(); },
      resolveAuthor(publicKeyHex, { self }) {
        if (self) return shortWho();
        const peer = people.find(p => p.device === publicKeyHex);
        if (peer?.label) return peer.label;
        return guestName(String(publicKeyHex ?? '').slice(0, 4)) || null;
      },
    });
    /** @type {'private' | 'loading' | 'signin' | 'open' | 'no-agent' | undefined} */
    let roomNotice;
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
    const showRoomPings = (/** @type {{ pingIds?: readonly unknown[] | null, unreadCount?: number | null }} */ { pingIds, unreadCount }) => {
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
      showRoomPings(window.tendril.chat.snapshot());
      window.tendril.chat.onChange(showRoomPings);
    }
    $('open-room-chat').onclick = () => { if (!sharedScope()) return; closeDesktopDock(); window.tendril?.chat?.open(); };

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
    /** @type {string | null} */
    let warmedPiDescriptor = null;
    const warmPi = () => {
      const descriptorRef = /** @type {AppSpec | undefined} */ (snapshot.wm?.apps?.pi)?.descriptorRef;
      if (warmedPiDescriptor === descriptorRef || !workspaceReady || !descriptorRef || savesData()) return;
      warmedPiDescriptor = descriptorRef;
      void session.extensions.call('sandbox.warm', [{ domain: resolveDesktopDomain(session), casRefs: [descriptorRef] }]).catch(error => {
        if (warmedPiDescriptor === descriptorRef) warmedPiDescriptor = null;
        backgroundError(error, 'Pi warm-up');
      });
    };
    for (const launcher of [$('open-pi'), ...document.querySelectorAll('[data-quick-exp="pi"]')]) {
      launcher?.addEventListener('pointerenter', warmPi);
      launcher?.addEventListener('focus', warmPi);
    }
    // Notebook's CPython kernel descriptor and CoW template warm on hover/focus so Cell 1 starts fast.
    /** @type {string | null} */
    let warmedNotebookDescriptor = null;
    const warmNotebook = () => {
      const descriptorRef = /** @type {AppSpec | undefined} */ (snapshot.wm?.apps?.['python-kernel'])?.descriptorRef;
      if (warmedNotebookDescriptor === descriptorRef || !workspaceReady || !descriptorRef || savesData()) return;
      warmedNotebookDescriptor = descriptorRef;
      prefetchAppWarmTemplate('notebook', { mode: sharedScope() ? 'shared' : 'private' });
      void session.extensions.call('sandbox.warm', [{ domain: resolveDesktopDomain(session), casRefs: [descriptorRef] }]).catch(error => {
        if (warmedNotebookDescriptor === descriptorRef) warmedNotebookDescriptor = null;
        backgroundError(error, 'Notebook warm-up');
      });
    };
    for (const launcher of [$('open-notebook'), $('scene-notebook'), ...document.querySelectorAll('[data-launch="open-notebook"]')]) {
      launcher?.addEventListener('pointerenter', warmNotebook);
      launcher?.addEventListener('focus', warmNotebook);
    }
    /** @type {ReturnType<Awaited<ReturnType<typeof loadRootRuns>>['desktopRootRuns']> | null} */
    let rootRuns = null;
    // `sudo` and `pkg add` in a terminal ask this page's members (root-runs.mjs)
    const watchRootRequests = async () => {
      const { desktopRootRuns } = await loadRootRuns();
      rootRuns ??= desktopRootRuns({ session, os, domain: resolveDesktopDomain(session), osTopic: OS_TOPIC,
        me: () => ({ principals: [names?.account, session.publicKeyHex], administrator }) });
      await rootRuns.update(snapshot.sudo ?? [], snapshot.os?.packages ?? {});
    };
    live = createLiveView({
      onChange: listener => session.onChange(listener),
      onStatus: listener => session.onStatus(st => {
        const peers = Number(/** @type {{ connectedPeers?: number } | null | undefined} */ (st)?.connectedPeers ?? 0);
        if (peers !== directPeerCount) {
          directPeerCount = peers;
          renderSessionChip();
        }
        listener(st);
      }),
      readView: () => session.readView(),
    }, derive, {
      pauseWhenHidden: true,
      onError(/** @type {unknown} */ caught) {
        const err = /** @type {Error | undefined} */ (caught);
        if (!workspaceReady && /(?:UNKNOWN_TOPIC|SESSION_TOPIC_NOT_QUERYABLE):/u.test(String(err?.message ?? err))) return;
        console.error('Desktop snapshot failed', err);
        if (!workspaceReady) showOpening('workspace sync interrupted');
        else { const plain = friendlyError(err); status.textContent = plain ? plain.title : `Sync error: ${err?.message ?? err}`; }
      },
    });
    /** @type {Promise<unknown> | null} */
    let accessRefreshInFlight = null;
    let accessRefreshPending = false;
    /** @type {string | undefined} */
    let announcedLabel;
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
        const changedAuthority = workspaceReady && snapshot.authorityRoot !== /** @type {PageSnapshot} */ (snap.value).authorityRoot;
        snapshot = /** @type {PageSnapshot} what `derive` answered */ (snap.value);
        if (changedAuthority) void refreshAccess().catch(warnOn('Refreshing workspace access'));
        egress?.setTrees(snapshot.trees);
        if (snapshot.sudo?.length) void watchRootRequests().catch(warnOn('Following root requests'));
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
              void session.extensions.call('sandbox.warm', [{ domain: resolveDesktopDomain(session) }]).catch(warnOn('Sandbox warm-up'));
              shellWarmer?.(null, { prefetchOnly: false });
            });
          }
          if (!localWindows.size && restoreFocus && snapshot.wm?.list?.some(w=>w.id===restoreFocus))
            localFocusedId = restoreFocus;
          localApps.setMergeRecovery(record => {
            // A window shown as a picture opens its app first, as Open does
            const id = record.recovery?.window, controller = mounted.get(/** @type {string} no window, no entry */ (id))?.controller;
            if (controller?.live === false) { openedHere.add(/** @type {string} */ (id)); controller.start?.(); }
            return gui.reconcileRecovery(record);
          });
          $('open-room-chat').disabled = !window.tendril?.chat;
          document.removeEventListener('click', queueLaunch, true);
          performance.mark('desktop.session-ready');
          startPresence();
          // Who can do what, and administrators' moderation (reads the page's rules only when opened)
          void loadModeration().then(({ mountModeration }) => {
            mountModeration({ session, people: () => people, wm: () => snapshot.wm, procs: () => Object.fromEntries(sharedProcesses().map(p => [p.procTopic + '/' + p.pid, p])), onChanged: () => void live.refresh() });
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
              if (/** @type {HTMLButtonElement} */ (button).disabled) reportError(Error('A queued app is unavailable on the current machine.'));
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
        // Resolve scope (`private` vs `shared`) first so initial room meta, windows, and chat
        // hydrate with the live Shared Room state on reload and cold latecomer joins.
        renderStatus();
        if ((sharedScope() || isTransitoryRoom()) && snapshot.wm?.desktopMeta) {
          applyDesktopMeta(snapshot.wm.desktopMeta);
        }
        syncWindows(wasReady && !changedAuthority ? (snapshot.changedTopics ?? null) : null);
        syncRoomChat();
        // Hydrate live room-meta (shared rooms) or persisted private customization once connected.
        if (workspaceReady && !roomMeta && isTransitoryRoom()) {
          void fetchRoomMeta().then(meta => {
            if (meta && !snapshot.wm?.desktopMeta) {
              applyDesktopMeta({ name: meta.name, description: meta.description, style: meta.style });
            }
          });
        } else if (workspaceReady && isPrivateMode() && !herePlace() && !loadCachedPrivateMeta()) {
          void ensureLocalSandboxBranch().topicState('wm').then(localWm => {
            const meta = /** @type {{ privateMeta?: unknown, desktopMeta?: unknown } | null | undefined} */ (localWm);
            const restored = meta?.privateMeta ?? meta?.desktopMeta;
            if (restored) {
              saveCachedPrivateMeta(restored);
              applyDesktopMeta(restored);
            }
          }).catch(() => {});
        }
        // Restore a returning visitor's open private workspace windows once after connect.
        // The primary scene warms once the desktop is idle
        if (workspaceReady && isPrivateMode() && !herePlace()) forkSceneWarm.whenIdle();
        if (workspaceReady && isPrivateMode() && !herePlace() && !privateWorkspaceHydrated) {
          privateWorkspaceHydrated = true;
          if (!autoDemoStarted && localWindows.size === 0) {
            const saved = loadSavedPrivateWindows();
            if (saved.windows.length > 0) {
              autoDemoStarted = true;
              for (const item of saved.windows) {
                if (item.kind === 'local-app') {
                  if (guiCatalog.some(a => a.id === item.appId)) void localApps.open(/** @type {string} in the catalog */ (item.appId));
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
            if (isPrivateMode()) void openTerminal({ shared: false }).catch(reportError);
            else if (isTransitoryRoom()) void openTerminal({ shared: true }).catch(reportError);
            else startPrimaryScene();
          }
        }
      }
    });

    const accessKey = (/** @type {SessionStatus | null | undefined} */ st) => `${Boolean(st?.canAuthor)}|${st?.network ?? st?.connected ?? st?.online}|${Boolean(st?.signalStream)}`;
    let lastAccessStatusKey = accessKey(session.status);
    /** @type {SessionStatus | null | undefined} */
    let previousStatus;
    function reportSessionErrors(/** @type {SessionStatus | null | undefined} */ st) {
      if (!roomFullNotified && String(st?.syncError ?? st?.signalError ?? '').includes('ROOM_FULL')) {
        roomFullNotified = true;
        toast('This Shared VM is at its 10-person limit (returning participants can rejoin). Open Shared VMs to launch your own or join another!', { tone: 'warn' });
      }
      // Updating access keys is a pending state: one quiet note, no failure (the write goes out by itself)
      if (pendingSync(st?.syncError) && !pendingSync(previousStatus?.syncError)) {
        const note = friendlyError(st?.syncError);
        toast(`${note?.title ?? 'Updating access keys…'} ${note?.next ?? ''}`.trim());
      }
      for (const [field, operation] of /** @type {const} */ ([['contentPublishError', 'Publishing local content'], ['lastPrefetchError', 'Background download'], ['syncError', 'Workspace sync']])) {
        if (field === 'syncError' && pendingSync(st?.syncError)) continue;
        if (st?.[field] && st[field] !== previousStatus?.[field]) backgroundError(Error(st[field]), operation);
      }
      previousStatus = st;
    }
    reportSessionErrors(session.status);
    session.onStatus?.((/** @type {SessionStatus} */ st) => {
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
      /** @type {NonNullable<typeof admissionCache>} made with the session */ (admissionCache).set(null);
      if (accessRefreshInFlight) {
        accessRefreshPending = true;
        return accessRefreshInFlight;
      }
      accessRefreshInFlight = (async () => {
        const [pageName, ensured] = await Promise.all([
          session.extensions.call('name.state', []).catch(warnOn('Refreshing display name')),
          /** @type {NonNullable<typeof admissionCache>} */ (admissionCache).ensure().catch(warnOn('Refreshing room permissions')),
        ]);
        if (accessRefreshPending) return;
        const admission = /** @type {Exclude<typeof ensured, void> | undefined} a failed read was only warned about */ (ensured);
        names = pageName ?? null;
        nameHome?.update(names);
        egress?.setOwner(names?.account || session.publicKeyHex);
        administrator = Boolean(admission?.administrator);
        welcomeCopy?.syncRole();
        if (!administrator) osUpdate = false;
        else void osUpdateAvailable(session).then(available => {
          if (available !== osUpdate) { osUpdate = available; renderStatus(); }
        }).catch(warnOn('Checking for OS updates'));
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
        accessReady();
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
      });
      return accessRefreshInFlight;
    }
    window.addEventListener('online', () => { if (publicWorkspace && accountHolder()) void roomAgent.checkCloud(); });
    void refreshAccess().catch(warnOn('Refreshing workspace access'));
    syncWindows();
    renderStatus();
    await initialDesktopSnapshot(live, session);
  } catch (error) {
    bootActivity.done();
    if (workspaceReady) { reportError(error); return; }
    failed = true;
    const discarded = startup.size;
    startup.clear();
    if (/** @type {OpenFailure} */ (error)?.limit?.kind === 'hard-quota' || /** @type {OpenFailure} */ (error)?.code === 'do_daily_quota_exceeded') {
      document.removeEventListener('click', queueLaunch, true);
      showOpening('service quota reached · local private apps remain available');
      reportError(error);
    } else {
      showOpening(discarded ? 'workspace unavailable · queued launches cancelled' : 'workspace unavailable');
    }
    status.title = /** @type {OpenFailure} */ (error)?.message ?? String(error);
  }
};

void boot().catch(err => {
  const el = $('status');
  if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
});
