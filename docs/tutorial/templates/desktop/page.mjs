// First: a browser without what the OS needs gets a card that says so, and the Desktop does not boot.
import { engineSupport } from './engine-support.mjs';
import { resolveDesktopDomain } from './domain-id.mjs';
import { renderAgentPresenceBar, renderPresenceListEl } from './desktop-agent-presence.mjs';
import { desktopIndex, initialDesktopSnapshot, readDesktopProcess, shouldFocusJob } from './startup.mjs';
import { slimProcessRecord } from '@chronolog/wasm-os/proc-interactions';
import { createProcessPrefetcher, createShellWarmer, launchSharedTerminalJob } from './terminal-launcher.mjs';
import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { rebasePreference } from './rebase.mjs';
import { localProcessBranch, localVfsAdapter } from '@tendriller/kit/helpers/local-sandbox';
import { processScheduler, wakeableHere } from '@tendriller/kit/helpers/process-scheduler';
import { loadCachedPrivateMeta, mountAppearance, saveCachedPrivateMeta } from './appearance.mjs';
import { animateMinimize, mountDesktopA11y, removeWindowAnimated } from './desktop-a11y.mjs';
import { windowClosePlan } from './window-close.mjs';
import { reducedMotion, sound, toast } from './desktop-design.mjs';
import { builtin, warmLinkedApp } from './app-assets.mjs';
import { connectLocalApps, mountLocalApp, mountPuzzlePicker } from './local-apps.mjs';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { presencePeople } from '@tendriller/kit/helpers/presence';
import { describeOsProgram, isProcessTreeTopic, processGroupRoot, processTreeTopic as resolveProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import { findWarmProcessTemplate } from '@chronolog/wasm-os/proc-templates';
import { closeDesktopDock, mountDesktopDock } from './dock.mjs';
import { mountProcessScrubber } from './scrubber.mjs';
import { closeWelcome, minimizeWelcome, mountDesktopShell, openWelcome, welcomeTabState } from './desktop-shell.mjs';
import { renderTasks } from './task-stacks.mjs';
import { createIcon, displayTitle, iconKey } from './desktop-icons.mjs';
import { formatRouteHash, parseRouteHash } from '@tendriller/kit/helpers/router';
import { arrivalPlan, desktopLink, desktopLinkPath } from './desktop-links.mjs';
import {
  FIFTEEN_SEED, FORK_HINT, PRIMARY_SCENE, REPORT_COMMAND, REPORT_PATH, REPORT_SCRIPT, availableScene, resolveLauncher,
} from './desktop-scenes.mjs';
import { catalog as guiCatalog } from './gui-catalog.mjs';
import { INLINE_APP_IDS, appManifestOf } from './app-manifest.mjs';
import { mountObservedWindow, mountWhenShown, partOfWindow, rememberedOpens } from './observed-window.mjs';
import { followRefusals, mountRefusals, refusalLog, refusalWords } from './refused-writes.mjs';
import { createDemand, savesData } from '@tendriller/kit/helpers/demand';
import { sessionBuilds } from '@tendriller/kit/helpers/builds-session';
import { sessionPreviews } from '@tendriller/kit/helpers/previews';
import { createDesktopTrust } from './trust-ui.mjs';
import { trustBadge } from '@tendriller/kit/helpers/trust';
import { guestName } from './guest-name.mjs';
// Time travel (UX1): the machine timeline, its write guard and deep links
import { createTimeTravel } from './time-travel.mjs';
import { windowMenuButton } from './window-menu.mjs';
import { deepLinkUrl, parseDeepLink } from '@tendriller/kit/helpers/deep-link';
import { osUpdateAvailable, osUpdateNote } from './os-update.mjs';
import { buildEnv, compileNote, desktopBuildClaims, pipNote, readBranchBytes } from './build-note.mjs';
import { mountTouchWm, tileDropSide } from './touch-wm.mjs';
import { mountKeyBar, registerTerminal } from './key-bar.mjs';
import { SHELL_BUILTINS, formatBytes, friendlyError, friendlyTerminal, jobFailure, procFailureReason, showFailure, wheelhouseReader } from './friendly-failures.mjs';
import { createActivityTracker, mountActivityHud } from '@tendriller/kit/helpers/activity-progress';
import { clearSavedPrivateWindows, loadSavedPrivateWindows, savePrivateWindows } from './private-windows.mjs';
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
const loadInvite = lazyModule(() => import('./invite.mjs'));
const loadSeatInvites = lazyModule(() => import('./seat-invites.mjs'));

function mountLazyController(body, loader, label = 'Loading…', activity = null) {
  let destroyed = false;
  let inner = null;
  let pendingTab = null;
  let pendingPath = null;
  let pendingUpdateArgs = null;
  const placeholder = document.createElement('div');
  placeholder.className = 'pane-pad';
  placeholder.textContent = label;
  body.replaceChildren(placeholder);
  const loadHandle = activity?.start(label.replace(/^Loading\s+/u, '').replace(/…$/u, '') || 'Loading', { detail: label }) ?? null;
  void loader().then(ctrl => {
    loadHandle?.done();
    if (destroyed) {
      ctrl?.destroy?.();
      return;
    }
    inner = ctrl;
    if (pendingTab !== null) inner?.selectTab?.(pendingTab);
    if (pendingPath !== null) void inner?.openPath?.(pendingPath);
    if (pendingUpdateArgs !== null) inner?.update?.(...pendingUpdateArgs);
  }).catch(err => {
    loadHandle?.done();
    if (!destroyed) placeholder.textContent = `Load error: ${err?.message ?? err}`;
  });
  return {
    update(...args) {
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
    fit() { inner?.fit?.(); },
    flush(options) { return inner?.flush?.(options) ?? Promise.resolve(); },
    destroy() {
      destroyed = true;
      loadHandle?.done();
      inner?.destroy?.();
    },
  };
}

const $ = id => document.getElementById(id);
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'proc-tree';
const bytesToBase64 = bytes => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

// Tokens and accent for the kit parts inside the desktop; the desktop keeps its own chrome.
adoptTokens(document, { page: false });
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
  let session, os, configuration, signInUrl, processStorage;
  let terminalJobUpdates, templateForkUpdates, roomProcessPermissions, submitProcessWindow, createTerminalWidget, createChronologView, foregroundArgv, processTreeTopic, classifyEffectCommand, mountTuiBody, mountCanvasBody, mountViewBody;
  let gui, live, roomAgent, launchRoomPackage, syncRoomChat = () => {};
  let workspaceReady = false;
  const startup = new Map();
  // While an earlier moment is shown, the session the page writes through refuses shared writes
  const timeTravel = createTimeTravel();
  const applicationId = globalThis.__TENDRIL__?.application?.id;
  const index = desktopIndex(/^[a-f0-9]{64}$/.test(applicationId ?? '') ?
    openPageStorage({profileId:browserProfileId(applicationId)}).storage : null);
  const lastWindows = index.read();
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
    $('room-pill').textContent = (failed ? 'Workspace unavailable' : 'Connecting…') + queued;
    if (!workspaceReady && !failed) bootActivity.update(opening + queued);
  }
  function queueLaunch(event) {
    const button = event.target.closest?.('button');
    if (!queuedControls.has(button?.id)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (failed) return;
    if (button.id === 'launch-demo') {
      $('computer-section').scrollIntoView({block: 'start'});
    }
    const aliases = { 'deck-open-shell': 'open-local-shell',
      'open-connect-agent-side': 'open-connect-agent' };
    startup.set(aliases[button.id] || button.id, button);
    showOpening();
  }
  document.addEventListener('click', queueLaunch, true);
  showOpening();
  const tabId = crypto.randomUUID().slice(0, 8);
  let names = null;
  let syncHttpEgress = () => {};
  let administrator = false;
  let welcomeCopy = null;
  let roomMeta = null;
  let sharedRoomsHub = null;
  let roomFullNotified = false;
  // An administrator sees when the log's OS is older than the image this page ships.
  let osUpdate = false;
  let publicWorkspace = false;
  let anonymousWrite = false;
  let pageAccess = null;
  let accessReady;
  const accessKnown = new Promise(resolve => { accessReady = resolve; });
  let member = false;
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
  const signedIn = () => member || Boolean(names?.signedIn);
  const canWrite = () => workspaceReady && (signedIn() ? (member || names?.mode === 'guest' || anonymousWrite) : anonymousWrite);
  // A visitor without a name shows a name from its device key, like "Calm Otter 3f", on every visit
  const shortWho = () => (names?.name || names?.account)?.slice(0, 14) || guestName(names?.alias) || 'Visitor';
  // Queued pre-connect launches honor the user's selected scope once the workspace opens.
  const sharedScope = () => canWrite() && $('app-scope').value === 'shared';
  const isPrivateMode = () => !sharedScope();

  // Per-client ephemeral windows & zero-sign-in local sandbox procs (0 log writes!)
  const localWindows = new Map();
  let localSandboxBranch = null;
  const localTrees = new Map();
  const localTopicFor = pid => {
    for (const [topic, tree] of localTrees) if (Object.hasOwn(tree, pid)) return topic;
    return processTreeTopic(pid);
  };
  const localProcesses = () => [...localTrees].flatMap(([procTopic, tree]) =>
    Object.values(tree).map(proc => ({ ...proc, procTopic })));
  const sharedProcesses = () => Object.entries(snapshot.trees ?? {}).flatMap(([procTopic, tree]) =>
    Object.values(tree).map(proc => ({ ...proc, procTopic })));
  let localFocusedId = null;
  let forceTour = false;
  let autoDemoStarted = welcomeOnArrival;
  let resolveInitialSnapshot = null;
  const initialSnapshotReady = new Promise(resolve => { resolveInitialSnapshot = resolve; });
  const mounted = new Map();

  function ensureLocalSandboxBranch() {
    return localSandboxBranch ??= localProcessBranch(session);
  }

  async function submitLocalProcBatch(updates, { authorTimeMs, signal } = {}) {
    const branch = await ensureLocalSandboxBranch();
    const runBatch = async batch => {
      const res = await branch.submit({ updates: batch, authorTimeMs, ...(signal ? { signal } : {}) });
      if (!res.accepted) {
        const reason = procFailureReason(res.outcomes);
        throw Object.assign(new Error(reason), { outcome: 'rejected' });
      }
      for (const topic of new Set(batch.map(u => u.topic).filter(isProcessTreeTopic))) {
        const tree = res.states?.[topic]?.procs ?? (await branch.query(topic, { query: 'list', arguments: {} })).procs;
        localTrees.set(topic, tree);
      }
      return res;
    };
    const res = await runBatch(updates);
    syncWindows();
    renderStatus();
    return res;
  }

  async function submitLocalProc(command, args, topic = processTreeTopic(args.pid)) {
    return submitLocalProcBatch(
      [{ topic, command, input: { command, arguments: args } }],
    );
  }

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
    kill: (pid, topic) => submitLocalProc('signal', { pid, signal: 'SIGKILL', step: true }, topic),
  };

  const wake = (args,topic) => [{topic,command:'step',input:{command:'step',arguments:args}}];
  async function dispatchWake(args,isLocal,topic){
    const updates=wake(args,topic), options={authorTimeMs:Date.now(),operationId:'wake.'+crypto.randomUUID()};
    if(isLocal)await submitLocalProcBatch(updates,options);
    else {
      await os.job.submitBatch(updates,options);
      await live.refresh();
    }
  }
  const localClock = processScheduler({
    dispatch:(args,signal,topic)=>dispatchWake(args,true,topic),
    onError:e=>console.warn('Private continuation',e.message)
  });
  const sharedClock = processScheduler({
    delay:450,
    dispatch:(args,signal,topic)=>dispatchWake(args,false,topic),
    onError:e=>{if(!/continuation_fenced|deadline_not_due|terminated/.test(e.message))console.warn('Shared continuation',e.message);}
  });
  // The shared processes whose windows this tab shows (syncWindows keeps it).
  let shownPids = new Map();
  function scheduleProcesses(){
    const visible=document.visibilityState==='visible';
    localClock.update(visible ? Object.fromEntries(localProcesses().map(p => [p.procTopic + '/' + p.pid, p])) : {});
    // Lazy by default: a shared process steps on the device that shows it or started it. Others'
    // background processes are folded from their signed steps and never run here.
    const mine = Object.create(null);
    for (const [procTopic, tree] of Object.entries(snapshot.trees ?? {})) {
      const active = wakeableHere(tree, { shown: shownPids.get(procTopic), publicKeyHex: session?.publicKeyHex ?? null, principal: names?.account ?? null });
      for (const proc of Object.values(active)) mine[procTopic + '/' + proc.pid] = { ...proc, procTopic };
    }
    sharedClock.update(visible && canWrite()?mine:{});
  }
  const procOf = win => (win?.isLocal ? localTrees.get(win.procTopic)?.[win.pid] : snapshot.trees?.[win?.procTopic]?.[win?.pid]);
  const jobFor = win => (win?.isLocal ? localJob : os.job);
  async function refreshProc(win) {
    if (!win || win.isLocal) return;
    const raw = await readDesktopProcess(session, win.pid, win.procTopic, { history: 'refs' });
    const proc = slimProcessRecord(raw);
    if (proc && typeof proc === 'object') {
      if (win.procTopic) {
        snapshot.trees = { ...snapshot.trees, [win.procTopic]: { ...snapshot.trees?.[win.procTopic], [win.pid]: proc } };
      }
      mounted.get(win.id)?.controller?.update?.();
      return;
    }
    await live.refresh();
  }
  const refreshFor = win => (win?.isLocal ? Promise.resolve() : refreshProc(win));

  const desktop = $('desktop');
  const presenceEl = $('presence-list');

  const warningTimes = new Map();
  function backgroundError(error, operation) {
    if (error?.name === 'AbortError' || error?.code === 'kernel:interrupted') return;
    console.warn(operation, error);
    // Repeated change notifications can encounter the same offline worker.
    const now = Date.now();
    if (now - (warningTimes.get(operation) ?? 0) < 30_000) return;
    warningTimes.set(operation, now);
    const detail = friendlyError(error)?.title ?? error?.message ?? String(error);
    toast(`${operation} failed. ${String(detail).slice(0, 240)}`, { tone: 'warn' });
  }
  const warnOn = operation => error => backgroundError(error, operation);

  const editMode = $('shared-edit-mode');
  const previewUntilDone = () => editMode.value === 'preview';
  const draftCache = {};
  try { if (sessionStorage.getItem('desktop.shared-edits') === 'preview') editMode.value = 'preview'; } catch (error) { backgroundError(error, 'Reading editor preferences'); }
  // Mounted views retain their mode until they close. Keep serving their file versions.
  let needFileVersions = previewUntilDone();
  editMode.onchange = () => {
    try { sessionStorage.setItem('desktop.shared-edits', editMode.value); } catch (error) { backgroundError(error, 'Saving editor preferences'); }
    if (previewUntilDone()) {
      needFileVersions = true;
      void live?.refresh().catch(reportError);
    }
  };
  let snapshotReader = null;
  let admissionCache = null;
  let createAdmissionCache = null;
  let createDesktopSnapshotReader = null;
  let joinWindowGroup = null;
  let joinProcessGroup = null;
  let shellWarmer = null;
  let prefetchProcess = null;
  let lastWelcomeVfsKey = null;
  const derive = view => {
    snapshotReader ??= createDesktopSnapshotReader({ osTopic: OS_TOPIC, draftCache, session, onError: backgroundError });
    return snapshotReader.read(view, { inspect: $('workspace-inspector').open, needFileVersions });
  };

  const reportError = error => void showFailure(error, { status: $('status') });
  const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });
  async function submitShared(updates) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    return activity.track('Workspace', async () => {
      const op = await session.submit({ domain: resolveDesktopDomain(session), attest: true, updates });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'Shared update refused.');
      await live.refresh();
    }, { detail: 'Syncing change…' });
  }

  async function submitProcAndWindow(procCmd, windowArgs) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    await submitProcessWindow(session, procCmd, windowArgs, `proc.${procCmd.command}.${windowArgs.pid}`);
    await live.refresh();
  }

  async function wmCommand(name, args) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    return activity.track('Workspace', async () => {
      const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'wm_refused');
      await live.refresh();
    }, { detail: 'Updating desktop…' });
  }

  async function forkProcWindow(win, step = null) {
    if (!win.pid || (!win.isLocal && !canWrite())) return;
    return activity.track(win.title || win.appName || 'Process', async () => {
      await mounted.get(win.id)?.controller?.flush?.({ requireSaved: true });
      const childPid = `${win.pid.slice(0, 40)}-f${crypto.randomUUID().slice(0, 5)}`;
      const args = { pid: win.pid, childPid, ...(step ? { fromStep: step.step, fromCheckpointRoot: step.checkpointRoot } : {}) };
      const window = {
        id: `${win.isLocal ? 'local' : 'win'}-${childPid}`,
        title: `${win.appName || win.kind} · fork${step ? ` at step ${step.step}` : ''}`,
        kind: win.kind, appName: win.appName, pid: childPid,
      };
      const forkedInfo = { fromStep: step?.step ?? null, fromTitle: win.title };
      forkedWindows.set(window.id, forkedInfo);
      // Show the original and forked process side by side (matching GUI app forks).
      localLayout = 'grid';
      if (win.isLocal) {
        await submitLocalProc('fork', args, win.procTopic);
        openLocalWorkspaceApp(window.id, window.title, win.kind, { ...window, procTopic: win.procTopic });
      } else {
        localFocusedId = window.id;
        await submitProcAndWindow(command(win.procTopic ?? processTreeTopic(win.pid), 'fork', args), window);
      }
      toast(step ? `Forked from step ${step.step} — both copies run independently!` : 'Forked live process — try two different answers side-by-side!', { tone: 'ok' });
    }, { detail: 'Forking live process…' });
  }

  // Check the current record again after saves. A terminal may have started a
  // job, or someone may have closed it and opened a new window with the same ID.
  const procRunning = proc => Boolean(proc) && !['exited', 'killed'].includes(proc.status);
  const myPrincipal = () => names?.account || session?.publicKeyHex;
  function closeRestriction(win) {
    if (win.isLocal) return '';
    if (!canWrite()) return 'You need write access to close a shared window';
    if (administrator) return '';
    if (win.pinned) return 'Only a room administrator can close a pinned window';
    if (win.guests === 'read' && !member) return 'Guests can only watch this window';
    if (!snapshot.wm?.demoMode && win.owner && win.owner !== myPrincipal())
      return 'Only the person who opened this window or a room administrator can close it';
    return '';
  }
  function ownsWindowAndJob(win) {
    const proc = procOf(win);
    const me = myPrincipal();
    return Boolean(me && win.owner === me && proc &&
      (proc.owner === me || proc.ownerKey === session.publicKeyHex));
  }
  async function closeWindowAndProcess(clicked) {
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
      if (ends) void localJob.kill(win.pid, win.procTopic).catch(reportError);
      return;
    }
    const target = { id: win.id, order: win.order };
    if (!ends || !ownsWindowAndJob(win)) return wmCommand('closeWindow', target);
    try {
      await submitShared([command('wm', 'closeWindow', { ...target, pid: win.pid }), command(win.procTopic ?? processTreeTopic(win.pid), 'signal', { pid: win.pid, signal: 'SIGKILL' })]);
    } catch (error) {
      // Someone else's process: close the window only. Process Manager lists the process without one.
      if (!/denied|permission|unauthori[sz]ed/i.test(error.message)) throw error;
      await wmCommand('closeWindow', target);
    }
  }

  // The link that opens shared window `id` (desktop-links.mjs), on this page and branch
  function windowLinkUrl(id) {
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
  })[pageAccess] ?? 'Only people with access to this page can open this link.';

  async function shareProcWindow(win) {
    await mounted.get(win.id)?.controller?.flush?.({ requireSaved: true });
    const pid = `${win.pid.slice(0, 40)}-s${crypto.randomUUID().slice(0, 5)}`;
    localFocusedId = `win-${pid}`;
    await session.extensions.call('sandbox.shareDesktopProcess', [{ sourcePid: win.pid, sourceTopic: win.procTopic, control: 'room', window: {
      pid, appName: win.appName, kind: win.kind, title: `${win.appName || win.kind} · shared copy`,
    } }]);
    await live.refresh();
  }

  // Every window has one Fork action in its title bar. It copies what the window shows:
  // the latest state, or the step selected in its history. Apps with their own
  // timeline (GUI apps, simulations) report that point through setFork.
  const forkSources = new Map();
  const historicalSteps = new Map();
  const forkedWindows = new Map();
  function renderFork(win) {
    const entry = mounted.get(win.id);
    const button = entry?.forkBtn;
    if (!button || button.dataset.busy) return;
    let source = forkSources.get(win.id);
    if (!source && win.pid) {
      const step = historicalSteps.get(win.id) ?? null;
      const proc = procOf(win);
      const root = step ? step.checkpointRoot : proc?.checkpointRoot;
      source = {
        label: step ? `Fork step ${step.step}` : 'Fork',
        title: step ? `Open an independent copy from step ${step.step}` : 'Open an independent copy of this app as it is now',
        enabled: (win.isLocal || canWrite()) && Boolean(root),
        highlight: Boolean(step || proc?.status === 'waiting'),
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
  const forkSetter = win => source => {
    if (source) forkSources.set(win.id, source); else forkSources.delete(win.id);
    renderFork(win);
  };

  const scrubberFor = (win, body, render) => mountProcessScrubber(body, {
    render,
    loadFullHistory: () => (win.isLocal ? procOf(win) : readDesktopProcess(session, win.pid, win.procTopic)),
    onSelect: step => {
      if (step) historicalSteps.set(win.id, step); else historicalSteps.delete(win.id);
      renderFork(win);
    },
  });

  const previewProvisional = params => session.extensions.call('sandbox.previewProvisional', [{ domain: resolveDesktopDomain(session), ...params }]);
  const resolveConflict = params => session.extensions.call('sandbox.resolveConflict', [{ domain: resolveDesktopDomain(session), ...params }]);

  // A port cannot carry an AbortSignal through an extension call, so an abortable shared preview by
  // a member goes to the session's own simulate (its run stops at once on the Worker's run lane).
  const simulateSubmission = (mode, { signal, ...submission }) => mode === 'shared' && signal && member
    ? session.simulate({ domain: resolveDesktopDomain(session), ...submission, signal })
    : mode === 'private' && submission.selectProcess
      ? ensureLocalSandboxBranch().simulate(submission)
      : session.extensions.call('sandbox.simulate', [{ domain: resolveDesktopDomain(session), mode, ...submission }]);
  // Notebook windows run cells in a kernel process (notebook-host.mjs), once the workspace is open.
  let notebookKernel = null;
  let egress = null;
  const egressList = document.createElement('button');
  egressList.type = 'button';
  egressList.className = 'os-btn sm';
  egressList.textContent = 'Network access you allowed…';
  egressList.hidden = true;
  egressList.onclick = () => void egress?.showApprovals();
  // The image's wheels, read once, for `pip install` suggestions.
  const wheelNames = wheelhouseReader(() => os?.file('/pkg/wheels/wheelhouse.json').readText());
  const kernelOf = (win, mode) => (request, options) => notebookKernel
    ? notebookKernel(win, mode)(request, options) : Promise.reject(Error('The workspace is still opening.'));

  function normalizeMountPath(base, rawTarget) {
    const joined = rawTarget.startsWith('/') ? rawTarget : `${base.replace(/\/$/u, '')}/${rawTarget}`;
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
  let remoteAgentCount = 0;
  let revision;

  // Who is here: the page's one presence (`session.presence`, read with the kit's
  // helpers/presence.mjs). This device publishes who it is and what it is doing; Chronolog
  // republishes it and withdraws it when the tab closes, so there is no heartbeat here.
  let people = [];
  let followAgent = false;
  const followed = new Map(); // device -> the window it last focused
  const followedAgentPath = new Map(); // agent device -> last path

  function renderAgentPresence() {
    renderAgentPresenceBar({
      people,
      sharedScope: sharedScope(),
      followAgent,
      mounted,
      pill: $('agent-activity-pill'),
      textEl: $('agent-activity-text'),
      followBtn: $('agent-follow-btn'),
    });
  }

  function announceSelf(phase = 'online', { path = localFocusedId, summary = '' } = {}) {
    if (!workspaceReady) return;
    void session.presence.set('who', { label: shortWho(), kind: 'human' }).catch(warnOn('Updating presence'));
    void session.presence.set('activity', { phase, ...(path ? { path: String(path).slice(0, 256) } : {}),
      ...(summary ? { summary: String(summary).slice(0, 128) } : {}) }).catch(warnOn('Sharing workspace activity'));
  }

  function renderPresenceList() {
    renderPresenceListEl(presenceEl, people);
  }

  // Who else has a shared window open: the window group's viewers, as avatars in its titlebar
  // (ringed for whoever has it focused), and their pointers and typing over it (together.mjs)
  let together = null;
  let togetherLoading = false;
  function renderViewers(entry) {
    if (!entry.viewersEl) return;
    const viewers = entry.group?.isOpen ? entry.group.viewers() : [];
    if (together && entry.group && !entry.presenceUi) {
      entry.presenceUi = together.attachWindow({ id: entry.el.dataset.winId, kind: entry.el.dataset.winKind },
        { body: entry.el.querySelector('.wm-body'), group: entry.group });
    }
    if (together) together.renderAvatars(entry.viewersEl, viewers, entry.el.dataset.winId);
    else {
      entry.viewersEl.hidden = !viewers.length;
      entry.viewersEl.textContent = viewers.length ? `👥 ${viewers.length}` : '';
      entry.viewersEl.title = viewers.length ? `Also here: ${viewers.map(p => p.label ?? (p.kind === 'agent' ? 'Agent' : 'Member')).join(', ')}` : '';
    }
  }

  function showPeople() {
    people = presencePeople(session.presence.entries());
    renderPresenceList();
    renderAgentPresence();
    for (const entry of mounted.values()) renderViewers(entry);
    const agentCount = people.filter(p => p.kind === 'agent').length;
    if (people.length !== remotePeerCount || agentCount !== remoteAgentCount) {
      remotePeerCount = people.length;
      remoteAgentCount = agentCount;
      updateRoomPills();
      syncRoomChat();
    }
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
  async function runInSharedTerminal(cmd) {
    const existing = allWindows().find(w => w.kind === 'terminal' && !w.isLocal);
    const id = existing?.id ?? await openTerminal({ shared: true });
    localFocusedId = id;
    syncWindows();
    (await untilMounted(id)).runCommand(cmd);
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
          tray: document.querySelector('#topbar .sb-tray'), before: $('room-pill'),
          pageUrl: pageLinkUrl, inviteNote,
          // The sites programs here may reach, as the owner allowed them (egress-approval.mjs)
          networkExtras: [egressList],
          // A public log is readable by its host; otherwise nothing is claimed either way
          hostCanRead: () => configuration?.privateLog === false ? true : null,
          isPrivateMode,
          tour: {
            openScene: id => { closeWelcome(); return startScene(id); },
            openApp: id => { closeWelcome(); return openAppById(id); },
            has: id => Boolean(resolveLauncher(id, launcherContext())),
            runShared: cmd => { closeWelcome(); return runInSharedTerminal(cmd); },
            state: () => ({ windows: allWindows(), canWrite: canWrite(), me: shortWho(), shellLast: lastShellRun() }),
          },
        });
        for (const entry of mounted.values()) renderViewers(entry);
        together.changed();
      }).catch(err => { togetherLoading = false; console.warn('Together tray failed:', err); });
    }
    session.presence.onChange(showPeople);
    showPeople();
  }

  function activeWindowId(all) {
    if (localFocusedId && all.some(w => w.id === localFocusedId)) return localFocusedId;
    return all.findLast(w => !minimized.has(w.id))?.id ?? null;
  }

  function revealWindow(id, { focusInput = false } = {}) {
    const entry = mounted.get(id);
    if (!entry?.el) return;
    entry.el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
    if (focusInput) entry.controller?.focus?.();
  }

  // Shared app windows this visitor chose to open here (a tab, Open, a link), kept across reloads.
  // Others show their latest signed step without loading the app (observed-window.mjs).
  const openedHere = rememberedOpens({ storage: () => processStorage?.storage ?? null, viewer: () => session?.publicKeyHex ?? null });
  const refusals = refusalLog();
  mountRefusals({ log: refusals, button: $('sb-refused'), count: $('refused-count'), list: $('refused-list'), toast });
  const minimized = new Set(); // off stage until focused again (Alt+Shift+H, desktop-a11y.mjs)
  let privateWorkspaceHydrated = false;
  const partHere = win => partOfWindow(win, { opened: openedHere, inlineApps: INLINE_APP_IDS,
    me: [names?.account, session?.publicKeyHex, session?.identity?.publicKey] });
  // What this visitor does with each window: shown (read its state), acting on it (run steps here),
  // Verify. A shown window holds a lease on its topic (demand.mjs).
  const demand = createDemand({ session: () => session });
  // Pictures signed into others' writes, read only while a summary shows one (previews.mjs)
  const signedPictures = { list: (topic, options) => sessionPreviews(session).list(topic, options), read: preview => sessionPreviews(session).read(preview) };
  // Trust and provenance (trust-ui.mjs): badges, Verify, "Where from?", "What my browser did"
  const desktopTrust = createDesktopTrust({ session: () => session, demand, windows: () => [
    { id: 'os', title: 'Shared terminal commands', target: { topic: 'os/desktop' } },
    ...demand.views(v => v.visible && v.target).map(v => ({ id: v.id, title: mounted.get(v.id)?.titleSpan?.textContent || v.id, target: v.target })),
  ] });
  (document.getElementById('sb-customize') ?? document.getElementById('sb-settings'))?.before(desktopTrust.trayButton());
  // A compile is claimed as a build of its inputs on the OS topic (build-note.mjs), when the line is
  // the compile alone and its run kept its read set; the toast names who claimed the same build.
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
  const windowTarget = win => (win.isLocal ? null
    : win.pid ? { topic: win.procTopic ?? processTreeTopic(win.pid) }
    : win.kind === 'gui' ? { topic: 'wm' }
    : null);
  const windowView = win => {
    const target = windowTarget(win);
    const existing = demand.get(win.id);
    return existing ? existing.update({ pid: win.pid, target }) : demand.view(win.id, { pid: win.pid, target });
  };
  function focusAnyWindow(win) {
    if (win.kind === 'gui') openedHere.add(win.id);
    minimized.delete(win.id);
    localFocusedId = win.id;
    announceSelf('focused', { path: win.id, summary: win.title });
    syncWindows();
    revealWindow(win.id, { focusInput: win.kind === 'terminal' });
  }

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

  const prefetchedWarmTemplates = new Map();
  function scheduleWarmTemplatePrefetch(priority = 'idle') {
    if (document.hidden || savesData() || !prefetchProcess) return;
    // Collect all installed interpreted/interactive runtimes that declare a warm CoW template
    // (python3, js, sqlite3, or any future language registered in the OS image).
    const candidates = new Map();
    const record = (name, desc) => {
      if (typeof name !== 'string' || typeof desc !== 'string' || !desc.startsWith('cas:sha256-')) return;
      const profile = describeOsProgram(name);
      if (!profile.warmTemplate) return;
      const key = `${profile.warmTemplate}:${desc}`;
      if (!candidates.has(key)) candidates.set(key, { program: profile.warmTemplate, desc });
    };
    for (const entry of snapshot.jobs ?? []) {
      const name = typeof entry === 'string' ? entry : entry?.name;
      const desc = snapshot.jobDescriptors?.[name] ?? entry?.descriptor ?? snapshot.os?.packages?.[name]?.job ?? null;
      record(name, desc);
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
          .then(found => { if (found?.proc) prefetchProcess(found.proc, { priority }); })
          .catch(() => {});
      }
    };
    if (priority === 'high') warm();
    else if (typeof requestIdleCallback === 'function') requestIdleCallback(warm, { timeout: 600 });
    else setTimeout(warm, 150);
  }

  function mountShellBody(win, body, onSyncStatus) {
    let cwd = '/mnt/shared';
    const branch = win.isLocal ? ensureLocalSandboxBranch() : null;
    // Warm chronolog-shell.wasm, the OS image root and the run-lane Worker while the user reads or types.
    scheduleShellWarm(branch);
    if (!win.isLocal) scheduleWarmTemplatePrefetch('high');
    // Each run already has a signed operation ID and a bounded result in the
    // OS fold. Scope that stream to this window incarnation. Never execute
    // incoming commands, copy drafts into the log or echo our own result twice.
    const stream = `sh:${win.order}:${win.id}:`;
    let pending = null;
    let displayed = new Set();
    const plain = value => String(value ?? '')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
      .replace(/\r\n/gu, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '');
    function receive() {
      if (win.isLocal) return;
      const rows = snapshot.journals?.find(s => s.id === stream)?.rows ?? [];
      if (rows.length) cwd = rows.at(-1).result.cwd;
      const retained = new Set();
      for (const {operationId, command, user, result} of rows) {

        retained.add(operationId);
        if (operationId === pending || displayed.has(operationId)) continue;
        const line = `[${plain(user)}] shared:${plain(command.cwd)}$ ${plain(command.cmd)}`;
        const output = plain(result.stdout) + plain(result.stderr);
        term.appendBlock({ text: line + '\n' + (output || (result.exitCode ? 'exit ' + result.exitCode : '(ok)')), error: !!result.exitCode });
      }
      displayed = retained;
      trustStrip?.update();
    }
    async function runShell(cmd, options) {
      shellWarmer?.abort?.();
      if (win.isLocal) return os.run(cmd, { ...options, mode: 'ephemeral', branch });
      const operationId = stream + crypto.randomUUID();
      pending = operationId;
      desktopTrust.submitted(operationId);
      try {
        const res = await os.run(cmd, { ...options, operationId, mode: 'commit', journal:{topic:'os/journals',stream} });
        if (res.accepted) {
          displayed.add(operationId);
          cwd = res.cwd;
        } else if (res.reason === 'journal:directory_changed') {
          res.reason = 'Someone changed directories. Check the prompt and run the command again.';
        }
        void live.refresh().catch(reportError);
        return res;
      } finally {
        pending = null;
      }
    }
    const quickBar = document.createElement('div');
    quickBar.className = 'shell-quickbar';
    const quickLabel = document.createElement('span');
    quickLabel.textContent = 'Try:';
    quickBar.append(quickLabel);
    const termHost = document.createElement('div');
    termHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    // A terminal program (nano, sqlite3, bc) runs as a foreground job: a process on this
    // window's tty. Its view replaces the shell until it exits or you detach.
    const jobHost = document.createElement('div');
    jobHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    jobHost.hidden = true;
    body.replaceChildren(quickBar, termHost, jobHost);
    // The latest result's badge and "Who ran what", read only while shown (trust-ui.mjs)
    const trustStrip = win.isLocal ? null : desktopTrust.shellStrip(body, { windowId: win.id, visible: () => !document.hidden,
      rows: () => snapshot.journals?.find(s => s.id === stream)?.rows ?? [] });
    // Ctrl-C while a command runs aborts it: a one-shot run stops at once on the Worker's run lane,
    // and nothing is signed or recorded.
    let running = null;
    const term = createTerminalWidget(termHost, {
      mode: 'shell',
      onInterrupt: () => running?.abort(),
      historyKey: `desktop-shell:${configuration.pageId}:${win.isLocal ? 'local' : 'shared'}`,
      placeholder: win.isLocal ? 'Type a command (private to this browser)…' : 'Type a command (everyone here sees it)…',
      prompt: () => `${win.isLocal ? 'local' : 'shared'}:${cwd}$`,
      onOpenPath: path => void openFileInWorkspace(path),
      onDropFiles: files => activity.track('Upload', async report => {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const safe = f.name.replace(/[^A-Za-z0-9._-]/gu, '_');
          const dest = `/shared/assets/${safe}`;
          report(`Uploading ${safe}…`, files.length > 1 ? { fraction: i / files.length } : undefined);
          if (branch) {
            const base64 = bytesToBase64(new Uint8Array(await f.arrayBuffer()));
            const result = await branch.submit({ updates: [command('vfs', 'writeFile', { path: dest, base64, mediaType: f.type })] });
            if (!result.accepted) throw new Error(result.outcomes?.[0]?.reason ?? 'File import refused.');
          } else await os.importFile(f, dest);
          term.appendBlock({ text: `\x1b[32m✓ Uploaded ${f.name} -> /mnt${dest} (${f.size} B)\x1b[0m` });
        }
        await live.refresh();
      }, { detail: `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…` }),
      onComplete: async prefix => {
        const lastSpace = prefix.lastIndexOf(' ');
        const token = prefix.slice(lastSpace + 1);
        const candidates = new Set(['ls', 'll', 'la', 'cat', 'echo', 'mkdir', 'pwd', 'cd', 'git', 'chronolog', 'npm', 'npx', 'pip', 'pytest', 'node', 'js', 'py', 'python', 'python3', 'curl', 'wget', 'make', 'zip', 'unzip', 'chmod', 'ln', 'file', 'dd', 'timeout', 'jq', 'sqlite3', 'rg', 'fd', 'tree-sitter', 'wasm-tools', 'wcc', 'oxc', 'ast', 'clear', 'help']);
        for (const name of Object.keys(snapshot.os?.packages ?? {})) candidates.add(name);
        for (const name of snapshot.jobs ?? []) candidates.add(name);
        try {
          const vfsPath = cwd.startsWith('/mnt') ? (cwd.slice(4) || '/') : '/';
          const entries = branch ? await branch.query('vfs', { query: 'readdir', arguments: { path: vfsPath } }) : await os.tree(vfsPath).list();
          for (const entry of entries) candidates.add(entry.name ?? entry.path.split('/').pop());
        } catch (error) { backgroundError(error, 'Reading terminal completions'); }
        return [...candidates].filter(c => c.startsWith(token)).sort().slice(0, 12);
      },
      onSubmit: raw => progress('Terminal', async report => {
        const cmd = raw.trim();
        const prog = cmd.split(/\s+/u)[0] || 'command';
        report(win.isLocal ? `Running ${prog}…` : `Running ${prog} in the shared shell…`);
        const beforePrompt = `${win.isLocal ? 'local' : 'shared'}:${cwd}$`;
        const say = text => term.appendBlock({ command: raw, text, promptLabel: beforePrompt });
        const stop = running = new AbortController();
        try {
          const availableJobs = snapshot.jobs ?? [];
          const effect = classifyEffectCommand
            ? classifyEffectCommand(cmd, availableJobs)
            : (() => {
                const a = foregroundArgv(cmd);
                const p = a?.[0]?.replace(/^\/pkg\//u, '') ?? null;
                return a && availableJobs.includes(p) ? { mode: 'job', effects: ['tty'], program: p, argv: a } : { mode: 'oneshot', effects: [], program: p, argv: a };
              })();
          if (/^help(?:\s+--?\w+)?$/u.test(cmd)) {
            const pkgs = Object.keys(snapshot.os?.packages ?? {}).sort();
            const jobs = [...(snapshot.jobs ?? [])].sort();
            const lines = [
              '\x1b[1mChronolog OS terminal\x1b[0m (Wasm POSIX sandbox)',
              '  Files:     ls, ll, la, cd, pwd, cat, head, tail, mkdir, touch, cp, mv, rm, find, stat, file, chmod, ln',
              '  Text:      echo, printf, grep, rg, awk, sed, jq, sort, uniq, wc, cut, tr, diff, patch, tee, xargs',
              '  Packages:  npm install <pkg>, pip install <pkg>, cargo add <crate>',
              ...(pkgs.length ? [`  Installed: ${pkgs.join(', ')}`] : []),
              ...(jobs.length ? [`  Terminal:  ${jobs.join(', ')} (foreground jobs · fg to reattach)`] : []),
              '  Shortcuts: clear, fg, Tab to complete, Ctrl+C to stop a running command',
              '  Tip:       run `ls /pkg` for installed binaries or `<cmd> --help` for usage.',
            ];
            term.appendBlock({ command: cmd, text: lines.join('\n'), meta: 'help', promptLabel: beforePrompt });
            return;
          }
          if (cmd === 'fg') {
            const pid = jobPid();
            if (!pid || !jobRunning(pid)) return say('No job is running in this terminal.');
            detached.delete(pid);
            focusJobPid = pid;
            return followJob();
          }
          if (effect.mode === 'job' && effect.argv) {
            const program = effect.program || effect.argv[0].split('/').pop();
            const needsHttp = effect.effects?.includes('http');
            report(needsHttp
              ? `Starting ${program} (network approval if needed)…`
              : (win.isLocal ? `Starting ${program}…` : `Starting ${program} in the shared terminal…`));
            return await startJob(effect.argv, raw, beforePrompt, { signal: stop.signal });
          }
          if (Object.hasOwn(snapshot.wm?.apps ?? {},cmd) && snapshot.wm.apps[cmd].kind === 'tui') {
            const existing = allWindows().find(w=>w.isLocal===win.isLocal && w.appName===cmd && w.kind==='tui');
            if (existing) return focusAnyWindow(existing);
            const launched = await startProcApp(cmd, {kind:'tui', tty:{cols:72,rows:16,raw:true},
              args:[cmd],forceLocal:win.isLocal,forceShared:!win.isLocal},report);
            if (!launched) say('Could not start this terminal app.');
            return;
          }
          if (win.isLocal && (cmd === 'cd' || cmd.startsWith('cd '))) {
            const target = cmd.slice(2).trim() || '/mnt/shared';
            cwd = normalizeMountPath(cwd, target);
            term.appendBlock({ command: cmd, text: cwd, meta: 'cwd', promptLabel: beforePrompt });
            return;
          }
          // Network package fetches (`npm install` / `cargo add`) use the browser bridge into shared CAS VFS
          // because one-shot shell runs have no HTTP egress; `npm --help`, `npm init`, `npm run`, `npm test`,
          // `npm ls`, `npm uninstall`, and `npx` run directly inside the native WASI `chronolog-tools` guest.
          const npmBare = /^npm\s+(?:i|install)$/u.exec(cmd);
          if (npmBare) {
            try {
              const { installNpmFromManifest } = await loadPkgRegistry();
              const out = await installNpmFromManifest(os);
              const text = out.installed.length
                ? out.installed.map(i => `\x1b[32m+ ${i.name}@${i.version}\x1b[0m (${i.fileCount} files)`).join('\n')
                : (out.message || 'Up to date.');
              await live.refresh();
              term.appendBlock({ command: cmd, text, meta: 'npm -> CAS VFS', promptLabel: beforePrompt });
            } catch (err) {
              term.appendBlock({ command: cmd, text: `\x1b[31mnpm ERR!\x1b[0m ${err?.message ?? err}`, error: true, meta: 'npm', promptLabel: beforePrompt });
            }
            return;
          }
          const npmMatch = /^npm\s+(?:i|install|add)\s+(.+)$/u.exec(cmd);
          if (npmMatch) {
            const specs = npmMatch[1].split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
            if (specs.length === 0) {
              term.appendBlock({ command: cmd, text: 'Usage: npm install <package> [package2 ...]', error: true, meta: 'npm', promptLabel: beforePrompt });
              return;
            }
            const { installNpmPackage } = await loadPkgRegistry();
            const lines = [];
            let failed = false;
            for (const spec of specs) {
              try {
                const info = await installNpmPackage(os, spec);
                const extra = info.transitive?.length ? ` (+${info.transitive.length} deps)` : '';
                lines.push(`\x1b[32m+ ${info.name}@${info.version}${extra}\x1b[0m (${info.fileCount} files, ${(info.totalBytes / 1024).toFixed(1)} KiB -> /mnt/shared/node_modules/${info.name})`);
                lines.push(`  Try: node -e "import * as m from '${info.name}'; console.log(Object.keys(m))"`);
              } catch (err) {
                failed = true;
                lines.push(`\x1b[31mnpm ERR!\x1b[0m ${spec}: ${err?.message ?? err}`);
              }
            }
            await live.refresh();
            term.appendBlock({ command: cmd, text: lines.join('\n'), error: failed, meta: 'npm -> CAS VFS', promptLabel: beforePrompt });
            return;
          }
          const cargoFetch = /^cargo\s+(?:fetch|vendor)$/u.exec(cmd);
          if (cargoFetch) {
            try {
              const { installCargoFromManifest } = await loadPkgRegistry();
              const out = await installCargoFromManifest(os);
              const text = out.installed.map(i => `\x1b[32m+ crate ${i.name}@${i.version}\x1b[0m (sha256:${i.sha256.slice(0, 12)} -> ${i.vendorDir})`).join('\n') || 'No [dependencies] in /shared/Cargo.toml.';
              await live.refresh();
              term.appendBlock({ command: cmd, text, meta: 'cargo FOD -> CAS VFS', promptLabel: beforePrompt });
            } catch (err) {
              term.appendBlock({ command: cmd, text: `\x1b[31mcargo ERR!\x1b[0m ${err?.message ?? err}`, error: true, meta: 'cargo', promptLabel: beforePrompt });
            }
            return;
          }
          const cargoAddMatch = /^cargo\s+add\s+(.+)$/u.exec(cmd);
          if (cargoAddMatch) {
            const specs = cargoAddMatch[1].split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
            if (specs.length === 0) {
              term.appendBlock({ command: cmd, text: 'Usage: cargo add <crate[@version]> [crate2 ...]', error: true, meta: 'cargo', promptLabel: beforePrompt });
              return;
            }
            const { installCargoCrate } = await loadPkgRegistry();
            const lines = [];
            let failed = false;
            for (const spec of specs) {
              try {
                const info = await installCargoCrate(os, spec);
                const extra = info.transitive?.length ? ` (+${info.transitive.length} deps)` : '';
                lines.push(`\x1b[32m+ ${info.name}@${info.version}${extra}\x1b[0m (SHA-256 ${info.sha256.slice(0, 12)} verified -> ${info.vendorDir})`);
                lines.push('  Updated /mnt/shared/Cargo.toml, Cargo.lock & .cargo/config.toml (offline Nix/Cargo ready)');
              } catch (err) {
                failed = true;
                lines.push(`\x1b[31mcargo ERR!\x1b[0m ${spec}: ${err?.message ?? err}`);
              }
            }
            await live.refresh();
            term.appendBlock({ command: cmd, text: lines.join('\n'), error: failed, meta: 'cargo FOD -> CAS VFS', promptLabel: beforePrompt });
            return;
          }
          // Common interactive aliases (`ll`, `la`, `node` -> `/pkg/js`); `python`, `python3` and `py`
          // are the image's CPython, which finds what pip installed in `/mnt/shared/.venv` by itself.
          let execCmd = cmd === 'cd' ? 'cd /mnt/shared' : cmd;
          if (/^ll(?:\s|$)/u.test(execCmd)) execCmd = `ls -la${execCmd.slice(2)}`;
          else if (/^la(?:\s|$)/u.test(execCmd)) execCmd = `ls -a${execCmd.slice(2)}`;
          else if (/^node(?:\s|$)/u.test(execCmd)) execCmd = `js${execCmd.slice(4)}`;
          const extraEnv = { ...buildEnv(cmd) };
          if (/\b(?:js|node)\b/u.test(cmd)) {
            const mapText = await os.file('/shared/.chronolog/js-modules.json').readText();
            if (mapText && mapText.trim().startsWith('{')) extraEnv.CHRONOLOG_JS_MODULES = mapText.trim();
          }
          stop.signal.throwIfAborted();
          const envOpt = Object.keys(extraEnv).length ? extraEnv : null;
          // A compile's note: how long it took in this browser and the sha256 of what it made (build-note.mjs).
          const runCwd = cwd, started = performance.now();
          const noteBuild = res => void compileNote({ line: cmd, cwd: runCwd, ms: performance.now() - started, result: res,
            readBytes: win.isLocal ? path => readBranchBytes(branch, path) : path => os.file(path).readBytes(),
            claims: buildClaims, onBuild: build => desktopTrust.onBuild(build) })
            .then(text => text && term.appendBlock({ text, meta: 'build' })).catch(reportError);

          const res = win.isLocal
            ? await os.run(execCmd, { cwd, env: envOpt, mode: 'ephemeral', branch, signal: stop.signal })
            : await runShell(execCmd, { cwd, env: envOpt, signal: stop.signal });
          if (win.isLocal) {
            if (res.cwd) cwd = res.cwd;
            term.appendBlock({
              command: cmd,
              text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
              error: !res.ok,
              meta: 'private',
              promptLabel: beforePrompt,
            });
            noteBuild(res);
            return;
          }
          if (res.cwd) cwd = res.cwd;

          term.appendBlock({
            command: cmd,
            text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
            error: !res.ok,
            meta: res.accepted ? 'shared' : 'refused',
            promptLabel: beforePrompt,
          });
          noteBuild(res);
        } catch (error) {
          if (!stop.signal.aborted) throw error;
          return say('^C Stopped. Nothing was recorded.');
        } finally {
          if (running === stop) running = null;
        }
      }),
    });
    registerTerminal(term); // the touch key bar (key-bar.mjs)
    // Failures in plain words, with real suggestions (friendly-failures.mjs).
    const appendPlain = term.appendBlock;
    term.appendBlock = block => friendlyTerminal(block, appendPlain, {
      commands: () => [...new Set([...SHELL_BUILTINS, ...Object.keys(snapshot.os?.packages ?? {}), ...(snapshot.jobs ?? [])])],
      wheels: wheelNames, canInstall: () => canWrite(),
    });
    const starterCmds = win.title.includes('QuickJS')
      ? ['js -e "console.log(6 * 7)"', 'npm install marked', 'node -e "import { marked } from \'marked\'; console.log(marked(\'# Hi\'))"']
      : win.title.includes('Python')
        ? ['py -c "print([x*x for x in range(6)])"', 'pip install asciichartpy', 'py -c "import asciichartpy as a; print(a.plot([1,4,2,7,5,9], {\'height\':4}))"']
        : win.isLocal
          ? ['ls /mnt/shared', 'python3 -c "print(2**100)"', 'nano /mnt/shared/notes.txt', 'sqlite3 --version', 'rg Wasm /mnt/shared', 'help']
          : ['ls /mnt/shared', 'python3 -c "print(2**100)"', 'nano /mnt/shared/notes.txt', 'rg Wasm /mnt/shared', 'npm install marked', 'help'];
    for (const cmd of starterCmds) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.textContent = cmd;
      chip.onclick = () => void term.runCommand(cmd);
      quickBar.append(chip);
    }
    term.appendBlock({
      text: win.banner
        ? win.banner
        : win.isLocal
          ? '\x1b[36mPrivate terminal · runs in this browser, and nobody else sees it. Try nano notes.txt, sqlite3 or rg.\x1b[0m'
          : '\x1b[33mShared terminal · everyone on this page sees the commands, their output and the folder. What you type stays yours until you press Enter.\x1b[0m',
    });

    // The window's foreground job is its `pid`: a shared window records it, so every peer sees the
    // same screen, and either kind of window can fork it while it waits.
    let job = null;
    let jobPidHere = win.pid ?? null;
    let procTopic = win.procTopic;
    // A peer can start a job in this same window. Only transfer the keyboard
    // for a local launch while the initiating shell still owns it.
    let focusJobPid = null;
    const detached = new Set();
    const jobPid = () => jobPidHere;
    const jobProc = pid => pid ? procOf({ isLocal: win.isLocal, pid, procTopic }) : null;
    const jobRunning = pid => { const p = jobProc(pid); return Boolean(p && p.status !== 'exited' && p.status !== 'killed'); };
    const reportedExited = new Set(jobPidHere && jobProc(jobPidHere) && !jobRunning(jobPidHere) ? [jobPidHere] : []);
    const startedLocally = new Set();
    function closeJobView() {
      if (!job) return;
      const returnFocus = jobHost.contains(document.activeElement);
      job.view.destroy();
      onSyncStatus(null);
      job = null;
      jobHost.hidden = true;
      jobHost.replaceChildren();
      quickBar.hidden = termHost.hidden = false;
      term.fit();
      if (returnFocus) term.focus();
    }
    function openJobView(pid) {
      closeJobView();
      if (!win.isLocal) {
        const curProc = jobProc(pid);
        if (curProc) prefetchProcess?.(curProc, { priority: 'high' });
      }
      const bar = document.createElement('div');
      bar.className = 'shell-quickbar';
      const label = document.createElement('span');
      label.textContent = `${pid} is running in this terminal.`;
      const detach = document.createElement('button');
      detach.type = 'button';
      detach.textContent = 'Back to shell';
      detach.title = 'The program keeps running. Type fg to return to it.';
      detach.onclick = async () => {
        try { await job?.view.flush({ requireSaved:true }); } catch (error) { reportError(error); return; }
        if (job?.pid !== pid) return;
        detached.add(pid);
        closeJobView();
        term.appendBlock({ text: `[${pid}] keeps running. Type fg to return to it.`, meta: 'job' });
      };
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.textContent = 'Stop';
      stop.onclick = async () => {
        try {
          await job?.view.flush({ requireSaved:true });
          if (job?.pid !== pid) return;
          if (win.isLocal) await localJob.kill(pid, procTopic);
          else {
            try {
              await submitShared([command(procTopic, 'signal', { pid, signal: 'SIGKILL' })]);
            } catch (err) {
              if (!/kill_denied/iu.test(String(err?.message ?? err))) throw err;
              // Another peer started this job: send cooperative Ctrl+C (`SIGINT`) and inform the user.
              await submitShared([command(procTopic, 'stdin', { pid, data: '\x03' })]).catch(() => {});
              toast('Sent Ctrl+C to this shared program (only its starter or an admin can force-stop it). Click Back to shell to return to your prompt.');
            }
          }
          if (!win.isLocal) await live.refresh();
        } catch (error) { reportError(error); }
      };
      bar.append(label, detach, stop);
      const inner = document.createElement('div');
      inner.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
      jobHost.replaceChildren(bar, inner);
      const transfer = shouldFocusJob(focusJobPid, pid, termHost.contains(document.activeElement));
      if (focusJobPid === pid) focusJobPid = null;
      quickBar.hidden = termHost.hidden = true;
      jobHost.hidden = false;
      const proc = jobProc(pid);
      const view = mountTuiBody({ id: win.id, isLocal: win.isLocal, pid, procTopic, kind: 'tui', job: true,
        appName: proc?.argv?.[0] ?? null, title: win.title }, inner, {onSyncStatus});
      job = { pid, view };
      view.fit?.();
      if (transfer) view.focusFromShell();
    }
    function followJob() {
      const pid = jobPid();
      if (pid && jobRunning(pid) && !detached.has(pid)) {
        if (job?.pid !== pid) openJobView(pid);
        job.view.update();
        return;
      }
      if (job) {
        const proc = jobProc(job.pid);
        const ended = job.pid;
        closeJobView();
        if (proc && !jobRunning(ended)) {
          reportedExited.add(ended);
          term.appendBlock({ text: proc.status === 'killed' ? `[${ended}] stopped` : `[${ended}] exited with status ${proc.exitCode ?? 0}`,
            error: Boolean(proc.exitCode), meta: 'job' });
          const built = pipNote(proc.argv, proc); // the wheels pip built from source, with their sha256
          if (built) term.appendBlock({ text: built, meta: 'build' });
        }
        return;
      }
      if (!pid || reportedExited.has(pid)) return;
      const proc = jobProc(pid);
      if (!proc || jobRunning(pid)) return;
      reportedExited.add(pid);
      // A foreground job that exited in its initial step (e.g. `python -c ...`) never mounted an xterm view:
      // surface its stdout and non-zero exit status directly in the shell transcript on every peer.
      const out = typeof proc.stdout === 'string' ? proc.stdout.replace(/\r?\n$/u, '') : '';
      const cmdLabel = !startedLocally.has(pid) && Array.isArray(proc.argv) ? proc.argv.join(' ') : undefined;
      if (out) {
        term.appendBlock({ ...(cmdLabel ? { command: cmdLabel } : {}), text: out, error: Boolean(proc.exitCode), meta: 'job' });
      }
      if (proc.exitCode || !out) {
        term.appendBlock({
          ...(!out && cmdLabel ? { command: cmdLabel } : {}),
          text: proc.status === 'killed' ? `[${pid}] stopped` : `[${pid}] exited with status ${proc.exitCode ?? 0}`,
          error: Boolean(proc.exitCode),
          meta: 'job',
        });
      }
      const built = pipNote(proc.argv, proc);
      if (built) term.appendBlock({ text: built, meta: 'build' });
    }
    // `os/<name> exec` picks the program's job build and the account's environment and spawns it
    // in the same operation; a shared window also records the job so peers attach to it.
    async function startJob(argv, raw, promptLabel, { signal } = {}) {
      if (jobPidHere && jobRunning(jobPidHere)) {
        detached.delete(jobPidHere);
        focusJobPid = jobPidHere;
        followJob();
        return;
      }
      const pid = `${argv[0].split('/').pop().replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 16) || 'job'}-${crypto.randomUUID()}`;
      const size = term.getSize();
      const tty = { cols: Math.min(512, Math.max(20, size.cols || 80)), rows: Math.min(512, Math.max(5, size.rows || 24)) };
      // `pip` is a job too: it waits for the owner's approval of each origin it fetches from.
      const job = {topic:OS_TOPIC,procTopic:processTreeTopic(pid),pid,argv,cwd,tty};
      focusJobPid = pid;
      startedLocally.add(pid);
      term.appendBlock({ command: raw, text: '', meta: 'job', promptLabel });
      if (win.isLocal) {
        try { await submitLocalProcBatch(terminalJobUpdates(job), { signal }); }
        catch (error) {
          if (error?.outcome === 'rejected') throw jobFailure(error.message);
          throw error;
        }
        jobPidHere = pid;
        procTopic = job.procTopic;
        const local = localWindows.get(win.id);
        if (local) localWindows.set(win.id, { ...local, pid, procTopic, appName: argv[0].slice(0, 64) });
        syncWindows();
      } else {
        const result = await launchSharedTerminalJob({
          session,
          snapshot,
          win,
          osTopic: OS_TOPIC,
          processTreeTopic,
          pid,
          argv,
          cwd,
          tty,
          expectedPid: jobPidHere ?? null,
          member,
          getGuests: () => admissionCache.guests(),
          roomProcessPermissions,
          terminalJobUpdates,
          templateForkUpdates,
          jobFailure,
          signal,
        });
        if (result.status === 'started') {
          startedLocally.add(result.pid);
          jobPidHere = result.pid;
          procTopic = result.procTopic;
        }
        await live.refresh();
      }
      followJob();
    }
    followJob();

    return {
      focus: () => (job ? null : term.focus()),
      runCommand: cmd => void term.runCommand(cmd),
      note: text => term.appendBlock({ text: `\x1b[36m${text}\x1b[0m` }),
      update(next) {
        if (next && (next.pid !== jobPidHere || next.procTopic !== procTopic)) {
          const hadLive = Boolean(job && jobPidHere && jobRunning(jobPidHere));
          closeJobView();
          jobPidHere = next.pid ?? null;
          procTopic = next.procTopic;
          if (hadLive && jobPidHere) {
            toast(`Terminal attached to ${jobPidHere}.`, 'info');
          }
        }
        receive();
        followJob();
      },
      fit: () => job?.view.fit?.(),
      flush: options => job?.view.flush(options),
      destroy() {
        job?.view.destroy();
        term.destroy();
      },
    };
  }

  function mountProcsBody(body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    const table = document.createElement('table');
    table.className = 'proc-table';
    table.innerHTML = '<thead><tr><th>Process</th><th>Where</th><th>Status</th><th>Step</th><th>Waiting for</th><th>Window</th><th>Actions</th></tr></thead><tbody></tbody>';
    const tbody = table.querySelector('tbody');
    const ended = document.createElement('p');
    ended.className = 'cterm-meta';
    pad.append(table, ended);
    body.replaceChildren(pad);
    return {
      update() {
        const all = [
          ...sharedProcesses().map(p => ({ ...p, isLocal: false })),
          ...localProcesses().map(p => ({ ...p, isLocal: true })),
        ];
        // Ended processes keep their history for forks, but are no longer running
        const procs = all.filter(procRunning);
        const done = all.length - procs.length;
        ended.textContent = done ? `${done} ended ${done === 1 ? 'process is' : 'processes are'} not listed.` : '';
        ended.hidden = !done;
        const windows = allWindows();
        const rows = procs.map(p => {
          const tr = document.createElement('tr');
          const shown = windows.find(w => w.pid === p.pid && w.procTopic === p.procTopic && w.isLocal === p.isLocal);
          for (const val of [String(p.pid ?? ''), p.isLocal ? 'Private' : 'Shared', String(p.status ?? ''), String(p.step ?? 0),
            String(p.waitReason ?? '—'), shown ? displayTitle(shown) : 'None']) {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          }
          const cell = document.createElement('td');
          tr.appendChild(cell);
          if (p.status === 'waiting' || p.status === 'suspended' || p.status === 'running') {
            const forkBtn = document.createElement('button');
            forkBtn.type = 'button'; forkBtn.textContent = 'Fork';
            const kind = p.frame?.format === 'chronolog-view/v1' ? 'view' : p.frame ? 'canvas' : 'tui';
            forkBtn.onclick = () => void forkProcWindow({ pid: p.pid, procTopic: p.procTopic, kind, isLocal: p.isLocal });
            const killBtn = document.createElement('button');
            killBtn.type = 'button'; killBtn.textContent = 'End';
            killBtn.title = 'Stop this process now';
            killBtn.onclick = () => void (p.isLocal ? localJob.kill(p.pid, p.procTopic) : submitShared([command(p.procTopic, 'signal', { pid:p.pid, signal:'SIGKILL', step:true })])).then(() => (p.isLocal ? null : live.refresh()));
            cell.append(forkBtn, ' ', killBtn);
          }
          return tr;
        });
        tbody.replaceChildren(...rows);
      },
      destroy() {},
    };
  }

  const allWindows = () => [
    ...(isPrivateFirstDemo() && !sharedScope() ? [] : (snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false }))),
    ...[...localWindows.values()].map(w => ({ ...w, isLocal: true })),
  ];
  let mruWindowIds = [];
  let stageSlots = []; // explicit visual left/right ordering for drag-to-swap & tab-drop
  const knownWinIds = new Set();
  const touchMru = id => {
    if (!id) return;
    mruWindowIds = [id, ...mruWindowIds.filter(x => x !== id)].slice(0, 24);
  };
  let dragWinId = null;
  function clearDrop(el) {
    el.classList.remove('drag-over');
    delete el.dataset.dropSide;
  }
  function finishDrag() {
    dragWinId = null;
    for (const el of desktop.querySelectorAll('.drag-over')) clearDrop(el);
  }
  function dropSide(el, x) {
    return tileDropSide(x, el.getBoundingClientRect(), getComputedStyle(desktop).getPropertyValue('--split-left'),
      desktop.classList.contains('layout-single') && !narrow());
  }
  function placeWindowIntoSlot(sourceId, targetId, side = '') {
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
  function syncWindows() {
    const all = allWindows();
    const activeIds = new Set(all.map(w => w.id));
    const newlyArrived = [];
    for (const w of all) {
      if (!knownWinIds.has(w.id)) {
        knownWinIds.add(w.id);
        touchMru(w.id);
        newlyArrived.push(w.id);
      }
    }
    // A window this visitor just opened (a click or key moments ago), not a room loading or a peer's window.
    if (newlyArrived.length && lastNavSig && navigator.userActivation?.isActive) sound('open');
    for (const id of [...knownWinIds]) {
      if (!activeIds.has(id)) knownWinIds.delete(id);
    }
    mruWindowIds = mruWindowIds.filter(id => activeIds.has(id));
    stageSlots = stageSlots.filter(id => activeIds.has(id));

    const layout = localLayout;
    const focused = activeWindowId(all);
    if (focused) touchMru(focused);
    const narrowViewport = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 860px)')?.matches;
    const focusedWide = Boolean(focused && mounted.get(focused)?.el?.classList.contains('wide'));
    const maxVisible = (layout === 'focus' || narrowViewport || focusedWide) ? 1 : 2;
    const stageOrder = [];
    // When a brand-new window arrives (from this tab or a remote peer), place it on stage alongside the focused window.
    if (newlyArrived.length > 0 && maxVisible === 2) {
      const latestNew = newlyArrived.at(-1);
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
      for (const id of [focused, ...stageSlots, ...mruWindowIds, ...all.map(w => w.id).reverse()]) {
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

    desktop.classList.toggle('layout-focus', layout === 'focus' || narrowViewport);
    desktop.classList.toggle('layout-single', visibleIds.size <= 1);
    if ($('follow-toggle')) $('follow-toggle').textContent = followPeers ? 'Follow: On' : 'Follow: Off';
    $('empty-hint').hidden = stageOrder.length > 0 && !forceTour;
    if ($('close-tour')) $('close-tour').hidden = true;
    if ($('workspace-inspector').open) renderInspector(all.find(w => w.id === focused));

    const navSig = `${welcomeState}:${workspaceReady}:${focused ?? ''}|${stageOrder.join(',')}|${all.map(w => `${w.id}:${w.isLocal ? 'L' : 'S'}:${w.title}:${w.appName}:${w.pid}:${minimized.has(w.id)}`).join('\n')}`;
    if (navSig !== lastNavSig) {
      lastNavSig = navSig;
      const bindDrag = (tab, win) => {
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
        running: win => procRunning(procOf(win)), bindDrag,
        welcomeOpen: readingWelcome, welcomeState,
        onWelcome: () => { if (welcomeTabState() === 'open') minimizeWelcome(); else openWelcome(); },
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
      if (!activeIds.has(id)) {
        demand.get(id)?.close();
        entry.controller.destroy?.();
        entry.presenceUi?.destroy();
        entry.processGroup?.close();
        entry.group?.close();
        removeWindowAnimated(entry.el);
        mounted.delete(id);
      }
    }

    for (const win of all) {
      let entry = mounted.get(win.id);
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
          if (ev.target.closest('button')) { ev.preventDefault(); return; }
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
          if (!el.contains(ev.relatedTarget)) clearDrop(el);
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
        const tool = ['connect-agent', 'file-explorer', 'live-preview', 'forks-gallery', 'procs', 'puzzles'].includes(win.kind);
        const badge = document.createElement('span');
        badge.className = `wm-badge ${win.isLocal ? 'local' : 'shared'}`;
        badge.textContent = win.isLocal ? 'Private' : 'Shared';
        const scopeTitle = win.isLocal ? 'Only you can see this window' : 'Everyone in the workspace sees this window';
        badge.title = scopeTitle;
        badge.hidden = tool;
        // A shared window's live group: drafts, cursors and previews go to whoever else has it open
        let group = null;
        if (!win.isLocal && !tool) {
          try { group = joinWindowGroup(session, { id: win.id }); } catch (error) { backgroundError(error, 'Joining window signals'); }
        }
        let processGroup = null;
        if (!win.isLocal && !tool && win.pid && ['tui', 'canvas', 'view', 'terminal', 'notebook'].includes(win.kind)) {
          try { processGroup = joinProcessGroup(session, processGroupRoot(win.pid, snapshot.trees?.[win.procTopic], win.procTopic)); } catch (error) { backgroundError(error, 'Joining process signals'); }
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
        const onSyncStatus = st => {
          if (!win.isLocal && !tool) {
            const confirming = st?.phase === 'idle' && st.awaitingConfirmation;
            const label = confirming ? 'Shared · Confirming' : 'Shared';
            if (badge.textContent !== label) {
              badge.textContent = label;
              badge.title = confirming ? 'Input saved on this device. Waiting for the shared log to confirm it.' : scopeTitle;
            }
          }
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
          const hint = st.receiptUnknown ? 'Check and retry the original operation' :
            st.refused ? 'Dismiss this notice' : line ? 'This line is on your device. Press Enter to run it.' :
            st.canFlushNow ? 'Submit the current draft' : '';
          syncPill.title = hint ? st.text + ' · ' + hint : st.text;
          if (syncPill.textContent !== st.text) syncPill.textContent = st.text;
          // Sending only part of a line is different from pressing Enter.
          syncPill.disabled = line || (!st.canFlushNow && !st.refused);
          if (st.refused) syncPill.dataset.refused = 'true';
          else delete syncPill.dataset.refused;
        };

        let shareBtn = null;
        let forkBtn = null;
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
          forkBtn.onclick = async () => {
            const run = mounted.get(win.id)?.forkRun;
            if (!run) return;
            forkNotice.hidden = true;
            forkBtn.disabled = true;
            forkBtn.dataset.busy = '1';
            try {
              await run();
            } catch (error) {
              // A refusal in plain words (the OS's, or the page service's: refused-writes.mjs)
              const plain = friendlyError(error);
              const service = /^[A-Za-z_:]+$/u.test(error?.message ?? '') ? refusalWords(error.message) : null;
              forkNotice.textContent = plain ? `${plain.title} ${plain.next}` : service ? `${service.title} ${service.next}` : error?.message ?? String(error);
              forkNotice.hidden = false;
            } finally {
              delete forkBtn.dataset.busy;
              renderFork(win);
            }
          };
          if (win.isLocal && win.pid) {
            shareBtn = document.createElement('button');
            shareBtn.type = 'button';
            shareBtn.className = 'primary';
            shareBtn.textContent = 'Share';
            shareBtn.title = 'Copy this app into the shared workspace so others can use it';
            shareBtn.dataset.action = 'share';
            shareBtn.onclick = async () => {
              shareBtn.disabled = true;
              try { await shareProcWindow(win); }
              catch (error) { reportError(error); }
              finally { shareBtn.disabled = false; }
            };
          }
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
          if (ev.target.closest('button')) return;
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
            await closeWindowAndProcess(clicked);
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
          inviteBtn.textContent = 'Invite';
          inviteBtn.dataset.action = 'invite';
          inviteBtn.title = 'Copy a link that opens this window';
          inviteBtn.onclick = () => void loadInvite().then(({ showInvite }) => showInvite({ url: windowLinkUrl(win.id), title: displayTitle(win), note: inviteNote() }));
        }

        const agentBadge = document.createElement('span');
        agentBadge.className = 'wm-agent-badge';
        agentBadge.hidden = true;
        titlebar.append(createIcon(iconKey(win), displayTitle(win)), titleSpan, agentBadge, badge, viewersEl, syncPill, ...(shareBtn ? [shareBtn] : []), ...(inviteBtn ? [inviteBtn] : []), ...(forkBtn ? [forkBtn] : []), windowMenuButton(win), minBtn, maxBtn, closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller;
        if (win.kind === 'gui') {
          el.dataset.sharedApp = win.appName;
          const live = () => gui.mount(body,win,onSyncStatus,forkSetter(win),{visible:visibleIds.has(win.id),demand:windowView(win),link:cell => copyCellLink(win, cell)});
          controller = partHere(win) ? live() : mountObservedWindow(body, win, { live, isPart: partHere, previews: signedPictures,
            open: () => { openedHere.add(win.id); mounted.get(win.id)?.controller.start(); focusAnyWindow(win); } });
        } else if (win.isLocal && win.kind === 'local-app') {
          el.dataset.localApp = win.app.id;
          if (win.app?.runtime === 'fixed') {
            controller = mountLazyController(body, async () => {
              const { mountLocalSimulation } = await loadSimulationView();
              return mountLocalSimulation(body, {
                app: win.app,
                visible: visibleIds.has(win.id),
                onReady: win.onReady,
                onStartCoop: () => $('open-shared-rooms')?.click(),
              });
            }, `Loading ${win.app?.title ?? 'simulation'}…`, activity);
          } else {
            controller = mountLocalApp(body, {...win,setFork:forkSetter(win),link:cell => copyCellLink(win, cell),...(win.app.kernel && {kernel:kernelOf(win,'private')})}, () => {
              if (localFocusedId !== win.id) focusAnyWindow(win);
            });
          }
        }
        // Process windows mount when first shown (observed-window.mjs)
        else if (win.kind === 'terminal') controller = mountWhenShown(() => mountShellBody(win, body, onSyncStatus));
        else if (win.kind === 'tui') controller = mountWhenShown(() => mountTuiBody(win, body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'canvas') controller = mountWhenShown(() => mountCanvasBody(win, body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'view') controller = mountWhenShown(() => mountViewBody(win, body, { onSyncStatus, group: processGroup }));
        else if (win.kind === 'forks-gallery') controller = mountLazyController(body, async () => {
          const { mountPageForks } = await loadForksView();
          const pad = document.createElement('div');
          pad.className = 'pane-pad';
          body.replaceChildren(pad);
          const panel = mountPageForks({ root: pad, session, configuration });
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
              isSignedIn: () => signedIn(),
              isOwner: () => administrator,
              isTransitory: () => isTransitoryRoom(),
              getPageUrl: () => roomMeta?.bareUrl || roomMeta?.inviteUrl || location.href,
              getPageId: () => configuration?.pageId ?? window.tendril?.identity?.page ?? null,
              getServiceOrigin: () => configuration?.serviceOrigin || 'https://tendriller.dev',
              getSignInUrl: () => signInUrl || null,
              onBeforeSignIn: () => {
                try { sessionStorage.setItem('chronolog.desktop.pendingAction', 'connect-agent'); } catch {}
              },
              onPromoteToShared: () => promoteToSharedVm(),
              onClaimPermanent: () => claimPermanentVm(),
              onCreateAgentInvite: () => createAgentInvite(),
            },
            onOpenChat: () => window.tendril?.chat?.open(),
            onLaunchPi: () => $('open-pi')?.click(),
            onOpenForks: () => $('open-forks')?.click(),
          });
          pad.append(guide.element);
          body.replaceChildren(pad);
          return { update: () => guide.update(), destroy: () => guide.destroy() };
        }, 'Loading…', activity);
        else if (win.kind === 'file-explorer') controller = mountLazyController(body, async () => {
          const { createFileExplorer } = await loadWorkspaceApps();
          const onPreview = target => openLocalWorkspaceApp('local-preview', 'Live Preview', 'live-preview', {
            initialDir: target === '/src' ? '/src' : '/shared/app',
          });
          if (isPrivateMode()) {
            const branch = ensureLocalSandboxBranch();
            const localOs = localVfsAdapter(branch, 'vfs');
            const localSession = {
              applicationId: configuration?.applicationId ?? 'private-os',
              query: (topic, input) => branch.query(topic, input),
            };
            return createFileExplorer(body, { os: localOs, session: localSession, canWrite: () => true, onPreview, activity });
          }
          return createFileExplorer(body, { os, session, canWrite, whereFrom: path => desktopTrust.openFile(path),
            copyLink: path => timeTravel.copyLink({ file: path }, path), onPreview, activity });
        }, 'Loading File Explorer…', activity);
        else if (win.kind === 'live-preview') controller = mountLazyController(body, async () => {
          const { createLivePreview } = await loadLivePreview();
          const initialDir = win.initialDir === '/src' ? '/src' : '/shared/app';
          if (isPrivateMode()) {
            const localOs = localVfsAdapter(ensureLocalSandboxBranch(), 'vfs');
            return createLivePreview(body, { os: localOs, initialDir, canWrite: () => true, onOpenFile: path => openFileInWorkspace(path) });
          }
          let reportedErrorBefore = false;
          const onTelemetry = payload => {
            if (!canWrite()) return;
            const isProblem = payload.status !== 'ok' || (payload.consoleErrors?.length ?? 0) > 0;
            if (!isProblem && !reportedErrorBefore) return;
            reportedErrorBefore = isProblem;
            void wmCommand('reportPreviewStatus', payload).catch(() => {});
          };
          const publishBranch = args => session.extensions.call('branches.publish', [args]);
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
        else if (win.kind === 'puzzles') controller = mountPuzzlePicker(body, win);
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
        entry = { el, titleSpan, agentBadge, controller, shareBtn, forkBtn, maxBtn, closeBtn, group, processGroup, viewersEl };
        mounted.set(win.id, entry);
      }

      const wasHidden = entry.el.hidden;
      const shouldHide = !visibleIds.has(win.id);
      entry.el.classList.toggle('focused', win.id === focused);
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
          try { desiredTopic = processGroupRoot(win.pid, snapshot.trees?.[win.procTopic], win.procTopic); } catch (error) { backgroundError(error, 'Finding process signals'); desiredTopic = null; }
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
        const leavesJob = win.pid ? !ownsWindowAndJob(win) : win.kind === 'terminal' && win.owner !== myPrincipal();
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
      const proc = procOf(win);
      if (entry.shareBtn) entry.shareBtn.hidden = !publicWorkspace || !canWrite() || !proc?.checkpointRoot ||
        Boolean(proc.httpRequest || (proc.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request));
      renderFork(win);
      entry.controller.update?.(win, { vfsLastOpId: snapshot.vfsLastOpId ?? null });
    }
    renderInspector(all.find(w => w.id === focused));
    if (isPrivateMode() && privateWorkspaceHydrated) {
      savePrivateWindows(all, localFocusedId);
    }
    shownPids = new Map();
    for (const w of all) if (!w.isLocal && w.pid && visibleIds.has(w.id)) {
      if (!shownPids.has(w.procTopic)) shownPids.set(w.procTopic, new Set());
      shownPids.get(w.procTopic).add(w.pid);
    }
    scheduleProcesses();
    scheduleProcIdleTrim();
  }

  function renderInspector(win) {
    const proc = procOf(win);
    $('inspector-data').textContent = [
      `Database Merkle root: ${snapshot.dbRoot ?? '—'}`,
      ...(proc ? [`Checkpoint: ${proc.checkpointRoot ?? '—'}`, `RAM root: ${proc.ramRoot ?? '—'}`,
        `Package CAS reference: ${proc.descriptorRef ?? '—'}`, `Fuel used: ${proc.fuelUsed ?? '0'}`] : []),
    ].join('\n');
  }
  $('workspace-inspector').ontoggle = () => {
    if (!$('workspace-inspector').open) return;
    renderInspector(allWindows().find(w => w.id === localFocusedId));
    // Refresh from one coherent view even when no further changes arrive.
    void live?.refresh().catch(reportError);
  };
  let renderPackages, scopeChosen = false;
  const syncScopeButtons = () => {
    const scope = $('app-scope');
    renderPackages?.();
    const isShared = scope.value === 'shared';
    document.documentElement.dataset.osMode = isShared ? 'shared' : 'private';
    const scopeNote = $('welcome-scope');
    const note = isShared ? 'Shared windows open for everyone in this Shared VM. Choose Private to work on your own.' :
      'Your private VM is saved locally in this browser. Launch a Shared VM anytime to collaborate live.';
    if (scopeNote && scopeNote.textContent !== note) scopeNote.textContent = note;
    const drawerNote = $('local-app-status');
    if (drawerNote) {
      const nextDrawerNote = isShared
        ? 'Shared windows are visible to everyone in this Shared VM. Private windows stay in this browser.'
        : 'Private VM mode — apps and files stay in this browser. Launch a Shared VM to collaborate live.';
      if (drawerNote.textContent !== nextDrawerNote) drawerNote.textContent = nextDrawerNote;
    }
    const ctxText = $('settings-context-text');
    if (ctxText) {
      ctxText.textContent = isShared
        ? 'Shared VM · Customizations & edits sync for everyone here'
        : 'Private VM · Saved locally in this browser';
    }
    const nameLbl = $('instance-name-label');
    if (nameLbl) nameLbl.textContent = isShared ? 'VM name' : 'Desktop name';
    const saveBtn = $('instance-save');
    if (saveBtn) saveBtn.textContent = isShared ? 'Save for VM' : 'Save locally';
    const topSharedBtn = $('open-shared-rooms');
    if (topSharedBtn) {
      const nextLabel = isShared ? 'Shared VMs' : '⚡ Try a Shared VM';
      if (topSharedBtn.textContent !== nextLabel) topSharedBtn.textContent = nextLabel;
      topSharedBtn.title = isShared
        ? 'Switch to another Shared VM or invite peers'
        : 'Launch a live multiplayer Shared VM or join a public one';
    }
    const privBtn = $('scope-btn-private');
    const sharedBtn = $('scope-btn-shared');
    if (privBtn) {
      privBtn.classList.toggle('active', !isShared);
      privBtn.setAttribute('aria-pressed', String(!isShared));
      privBtn.title = 'Windows stay private and saved in this browser';
    }
    if (sharedBtn) {
      sharedBtn.disabled = !canWrite();
      sharedBtn.classList.toggle('active', isShared);
      sharedBtn.setAttribute('aria-pressed', String(isShared));
      sharedBtn.title = canWrite() ? 'Everyone in this Shared VM sees shared windows and can collaborate live'
        : !workspaceReady ? 'Shared windows open once the workspace connects'
          : signInUrl && !signedIn() ? 'Sign in to open shared windows here'
            : 'You can watch this workspace, but not change it';
    }
    const resetPrivateBtn = $('instance-reset-private');
    if (resetPrivateBtn) resetPrivateBtn.hidden = isShared;
    const scopeWrap = document.querySelector('.scope-wrap');
    if (scopeWrap) scopeWrap.hidden = isPrivateFirstDemo() && !administrator;
    const visBtn = $('instance-vis-toggle');
    if (visBtn) visBtn.hidden = !isShared || !isTransitoryRoom();
    const copyInvBtn = $('instance-copy-invite');
    if (copyInvBtn) copyInvBtn.hidden = !isShared || !roomMeta?.inviteUrl;
    const topInvBtn = $('copy-room-invite');
    if (topInvBtn) topInvBtn.hidden = !isShared || !roomMeta?.inviteUrl;
  };
  $('app-scope').onchange = () => { scopeChosen = true; syncScopeButtons(); syncWindows(); syncRoomChat(); together?.changed(); updateRoomPills(); };
  if ($('scope-btn-private')) $('scope-btn-private').onclick = () => {
    scopeChosen = true; $('app-scope').value = 'private'; syncScopeButtons(); syncWindows(); syncRoomChat(); together?.changed(); updateRoomPills();
  };
  if ($('scope-btn-shared')) $('scope-btn-shared').onclick = () => {
    if (!canWrite()) return;
    scopeChosen = true; $('app-scope').value = 'shared'; syncScopeButtons(); syncWindows(); syncRoomChat(); together?.changed(); updateRoomPills();
  };

  let sharedVmDirectoryStats = null;
  function renderSharedVmStats() {
    const isShared = sharedScope();
    const onlineHere = remotePeerCount + 1;
    const cap = roomMeta?.participantCap ?? (isTransitoryRoom() ? 10 : null);
    const openVms = sharedVmDirectoryStats?.openVms ?? null;
    const totalOnline = sharedVmDirectoryStats?.totalOnline ?? null;

    const tbBtn = $('tb-vm-switcher');
    const tbLabel = $('tb-vm-label');
    const tbStats = $('tb-vm-stats');
    if (tbBtn && tbLabel && tbStats) {
      if (isShared) {
        tbLabel.textContent = 'Shared VM';
        tbStats.textContent = cap ? `${onlineHere}/${cap} online` : `${onlineHere} online`;
        tbBtn.dataset.live = 'true';
        const dirExtra = openVms !== null ? ` · ${openVms} public VM${openVms === 1 ? '' : 's'} (${totalOnline} online)` : '';
        tbBtn.title = `Switch Shared VM · ${onlineHere} online here${dirExtra}`;
      } else {
        tbLabel.textContent = 'Shared VMs';
        if (totalOnline > 0) {
          tbStats.textContent = `${totalOnline} online · ${openVms} VM${openVms === 1 ? '' : 's'}`;
          tbBtn.dataset.live = 'true';
          tbBtn.title = `${totalOnline} online across ${openVms} public Shared VM${openVms === 1 ? '' : 's'} · Click to join or launch`;
        } else if (openVms > 0) {
          tbStats.textContent = `${openVms} open`;
          tbBtn.dataset.live = 'false';
          tbBtn.title = `${openVms} open public Shared VM${openVms === 1 ? '' : 's'} · Click to join or launch your own`;
        } else {
          tbStats.textContent = 'Try live';
          tbBtn.dataset.live = 'false';
          tbBtn.title = 'Launch a live multiplayer Shared VM or join a public one';
        }
      }
    }
    const welcomeStats = $('welcome-vm-stats');
    if (welcomeStats && openVms !== null) {
      if (totalOnline > 0) {
        welcomeStats.textContent = `● ${openVms} public Shared VM${openVms === 1 ? '' : 's'} · ${totalOnline} online now`;
        welcomeStats.dataset.live = 'true';
      } else if (openVms > 0) {
        welcomeStats.textContent = `● ${openVms} open Shared VM${openVms === 1 ? '' : 's'} · Launch yours in 1 click`;
        welcomeStats.dataset.live = 'false';
      } else {
        welcomeStats.textContent = '● Instant P2P Shared VMs · up to 10 online';
        welcomeStats.dataset.live = 'false';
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
    const roomPill = $('room-pill');
    if (roomPill) {
      if (sharedScope()) {
        const online = remotePeerCount + 1;
        const cap = roomMeta?.participantCap ?? (isTransitoryRoom() ? 10 : null);
        roomPill.className = '';
        roomPill.textContent = cap
          ? `● Shared VM · ${online} / ${cap}`
          : `● Shared VM · ${online} online`;
        roomPill.title = cap
          ? `Shared VM (${online} of ${cap} soft cap · returning participants can rejoin)`
          : 'You can open shared windows in this workspace';
      } else {
        roomPill.className = 'local';
        roomPill.textContent = '● Private VM · Saved locally';
        roomPill.title = 'Your private VM is saved locally in this browser and never shared';
      }
    }
    renderSharedVmStats();
  }

  function renderStatus() {
    if (!workspaceReady) return;
    const statusEl = $('status');
    const signed = signedIn();
    const sandboxPill = $('sandbox-pill');
    if (sandboxPill) sandboxPill.hidden = canWrite();
    if (!canWrite() && !signed && signInUrl) {
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren(a, ' to collaborate');
    } else if (!signed && isPrivateMode() && isPrivateFirstDemo()) {
      statusEl.replaceChildren();
    } else if (!signed && anonymousWrite && signInUrl) {
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren(shortWho() + ' · ', a);
    } else {
      statusEl.textContent = shortWho();
    }
    if (osUpdate) statusEl.append(statusEl.textContent ? ' · ' : '', osUpdateNote());
    const apps = snapshot.wm?.apps ?? {};
    const bindAppBtn = (id, appName, optional = false) => {
      const btn = $(id);
      if (!btn) return;
      const present = Boolean(apps[appName]);
      if (optional) btn.hidden = !present;
      // Playable immediately even signed out (runs on local ephemeral session.branch)!
      btn.disabled = !present;
    };
    bindAppBtn('open-pi', 'pi');
    for (const launch of document.querySelectorAll('[data-quick-exp="pi"]')) launch.disabled = $('open-pi').disabled;

    const scope = $('app-scope');
    const prevScope = scope.value;
    scope.querySelector('[value=shared]').disabled = !canWrite();
    if (!scopeChosen || !canWrite()) {
      scope.value = !canWrite()
        ? 'private'
        : isTransitoryRoom()
          ? 'shared'
          : isPrivateFirstDemo()
            ? 'private'
            : 'shared';
    }
    syncScopeButtons();
    if (scope.value !== prevScope) syncRoomChat();
    updateRoomPills();
    renderScenes();
  }

  function progress(title, task) {
    return activity.track(title, task, { detail: 'Opening…' });
  }
  function launchProcApp(name,options) {
    return progress(name, report=>startProcApp(name,options,report)).catch(error=>{ reportError(error); return null; });
  }
  async function startProcApp(appName, { kind, tty = null, args = [], forceLocal = false, forceShared = false },report) {
    const appSpec = snapshot.wm?.apps?.[appName];
    if (!appSpec) throw Error('This program is unavailable on the current machine.');
    forceTour = false;
    closeDesktopDock();
    const prefix = appName.split('-')[0];
    const pid = `${prefix}-${crypto.randomUUID().slice(0, 5)}`;
    const isLocal = forceLocal || (!forceShared && !sharedScope());
    report(isLocal ? 'Starting private process…' : 'Starting shared process…');
    if (isLocal) {
      const id = `local-${pid}`;
      try {
        await localJob.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty, args });
        openLocalWorkspaceApp(id, appName, kind, { appName, pid, procTopic: processTreeTopic(pid) });
        return { pid, isLocal: true };
      } catch (err) {
        console.error('[sandbox launch failed]', appName, err);
        $('status').textContent = `Could not start ${appName}: ${err?.message ?? err}`;
        throw err;
      }
    }
    const id = `win-${pid}`;
    localFocusedId = id;
    try {
      const guests = await admissionCache.guests();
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
    } catch (err) {
      console.error('[shared launch failed]', appName, err);
      reportError(err);
      throw err;
    }
  }

  // One launcher by id (desktop-scenes.mjs): the desktop's own windows, bundled GUI apps and the
  // programs the machine registered. Scenes and app links go through it.
  function launcherContext() { return { gui: new Set(guiCatalog.map(app => app.id)), procs: snapshot.wm?.apps ?? {} }; }
  async function openAppById(id, options = {}) {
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
      const existingCount = [...localWindows.values()].filter(w => w.kind === 'terminal').length;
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

  async function untilMounted(id, timeoutMs = 15_000) {
    for (const end = Date.now() + timeoutMs; Date.now() < end;) {
      const controller = mounted.get(id)?.controller;
      if (controller) return controller;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('The window did not open in time.');
  }

  // The fork scene's program on the drive it runs from: this browser's copy for a private terminal
  async function ensureReportScript(shared) {
    if (!shared) {
      const result = await ensureLocalSandboxBranch().submit({ updates: [
        command('vfs', 'writeFile', { path: REPORT_PATH, text: REPORT_SCRIPT, mediaType: 'text/x-python' }),
      ] });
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
  async function startForkScene() {
    const shared = sharedScope();
    await ensureReportScript(shared);
    const id = await openTerminal({ shared });
    const terminal = await untilMounted(id);
    terminal.note?.(FORK_HINT);
    terminal.runCommand(REPORT_COMMAND);
  }

  async function startScene(id) {
    const scene = availableScene(id, launcherContext());
    if (!scene) throw Error('This scene needs an app that is not on this desktop.');
    if (scene.run === 'fork') return startForkScene();
    if (scene.run === 'terminal') return openTerminal();
    if (scene.run === 'rewind') return localApps.open('fifteen', { seed: FIFTEEN_SEED });
    return openAppById(scene.app);
  }
  let sceneRunning = false;
  function runScene(id, button = null) {
    if (sceneRunning) return;
    sceneRunning = true;
    button?.setAttribute('aria-busy', 'true');
    void startScene(id).catch(reportError).finally(() => {
      sceneRunning = false;
      button?.removeAttribute('aria-busy');
    });
  }
  const startPrimaryScene = () => runScene(PRIMARY_SCENE, $('launch-demo'));
  // A scene card shows while its app is on this desktop
  function renderScenes() {
    const context = launcherContext();
    for (const card of document.querySelectorAll('[data-scene]')) {
      const available = Boolean(availableScene(card.dataset.scene, context));
      if (card.hidden === available) card.hidden = !available;
    }
  }
  for (const card of document.querySelectorAll('[data-scene]')) {
    card.onclick = () => runScene(card.dataset.scene, card);
    queuedControls.add(card.id);
  }

  function openLocalWorkspaceApp(id, title, kind, { replaces, ...extra } = {}) {
    // A window that replaces another, like a game chosen in Puzzles, takes its place.
    if (replaces && localWindows.delete(replaces)) {
      stageSlots = stageSlots.map(slot => slot === replaces ? id : slot);
      mruWindowIds = mruWindowIds.map(slot => slot === replaces ? id : slot);
      knownWinIds.add(id);
    }
    const resolvedAppName = extra.appName ?? extra.app?.id ?? extra.branch?.app ?? null;
    localWindows.set(id, { id, title, kind, ...(resolvedAppName ? { appName: resolvedAppName } : {}), ...extra });
    localFocusedId = id;
    syncWindows();
    renderStatus();
    revealWindow(id, { focusInput: kind === 'terminal' });
  }

  async function openFileInWorkspace(filePath) {
    const clean = filePath.startsWith('/mnt/') ? filePath.slice(4) : filePath;
    const id = 'local-files';
    if (localWindows.has(id) && mounted.get(id)?.controller?.openPath) {
      localFocusedId = id;
      syncWindows();
      await mounted.get(id).controller.openPath(clean);
      return;
    }
    openLocalWorkspaceApp(id, 'File Explorer', 'file-explorer');
    await mounted.get(id)?.controller?.openPath(clean);
  }

  // The host injects the page ID in the HTML, before the configuration or owner is needed.
  const pageId = globalThis.__TENDRIL__?.id || configurationReady.then(value => value.pageId || value.applicationId);
  const localApps = connectLocalApps({progress,
    // A game with seats opens shared whenever this visitor may write: it has no private mode
    shared: ({ force = false } = {}) => (force ? canWrite() : sharedScope()) ? gui : null,
    page: pageId,
    open(...args) {
      forceTour = false;
      if (args[3].branch?.recovery) localLayout = 'focus';
      else if (args[3].source) localLayout = 'grid';
      openLocalWorkspaceApp(...args);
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
  function copyCellLink(win, cell) {
    const what = typeof cell === 'number' ? `cell ${cell + 1}` : `cell ${cell}`;
    if (win.isLocal) { toast(`This window is only in this tab, so ${what} has no link yet. Share the window to link to it.`); return; }
    void timeTravel.copyLink({ window: win.id, cell }, `${what} of ${win.title || 'this window'}`);
  }
  async function revealCell(id, cell) {
    if (id === undefined) return { status: 'invalid', message: 'A link to a cell names its window too.' };
    const win = allWindows().find(w => w.id === id);
    if (!win) return { status: 'gone', message: 'That window has been closed, and its cells with it.' };
    const controller = mounted.get(win.id)?.controller;
    // A shared app window shown as a picture opens its app first, as Open does
    if (controller?.live === false) { openedHere.add(win.id); controller.start(); focusAnyWindow(win); }
    if (typeof controller?.reveal !== 'function') return { status: 'unsupported', message: 'This window cannot show a single cell.' };
    const found = await Promise.race([controller.reveal(cell), new Promise(resolve => setTimeout(() => resolve(null), 20000))]);
    if (found === true) return { status: 'ok' };
    if (found === null) return { status: 'not-yet', message: 'The app in that window has not opened yet. The window is here.' };
    return { status: 'gone', message: `That cell is no longer in ${win.title || 'this window'}. The rest of it is here.` };
  }

  async function followLink(link) {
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
        // A seat invite: the window's match offers that seat; taking it is still a click
        if (link.seat !== undefined) void loadSeatInvites().then(({ offerSeat }) => offerSeat(win.id, link.seat));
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
  const warmLink = link => {
    if (!document.hidden && !savesData()) void warmLinkedApp(link).catch(warnOn('Linked app prefetch'));
  };
  let arrivingLink = readLink();
  warmLink(arrivingLink);
  if (arrivalPlan(arrivingLink).when === 'now') { autoDemoStarted = true; void followLink(arrivingLink); arrivingLink = null; }
  else if (arrivalPlan(arrivingLink).when !== 'workspace') arrivingLink = null;
  addEventListener('hashchange', () => {
    const link = readLink();
    warmLink(link);
    const { when } = arrivalPlan(link);
    if (when === 'now' || (when === 'workspace' && workspaceReady)) void followLink(link);
    else if (when === 'workspace') arrivingLink = link;
  });
  renderScenes();
  desktop.addEventListener('pointerdown', () => closeDesktopDock());
  // Touch: drag a title bar to swap panes, swipe it to switch windows on a phone, the soft keyboard, the terminal key bar.
  mountTouchWm({ desktop, swap: placeWindowIntoSlot });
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
  let vpResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(vpResizeTimer);
    vpResizeTimer = setTimeout(() => {
      syncWindows();
      fitVisibleWindows();
    }, 120);
  });
  const flushAllProvisional = () => {
    for (const entry of mounted.values()) void entry.controller?.flush?.({ background: true }).catch(warnOn('Saving pending edits'));
  };
  window.addEventListener('pagehide', flushAllProvisional);
  let hideTrimTimer = null;
  let idleProcTrimTimer = null;
  let hadProcWin = false;
  function scheduleProcIdleTrim() {
    const hasProcWin = allWindows().some(w => w.kind === 'terminal' || w.kind === 'tui' || w.kind === 'canvas' || w.kind === 'view');
    if (hasProcWin) {
      hadProcWin = true;
      if (idleProcTrimTimer !== null) { clearTimeout(idleProcTrimTimer); idleProcTrimTimer = null; }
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
      clearTimeout(hideTrimTimer);
      hideTrimTimer = setTimeout(() => {
        hideTrimTimer = null;
        if (document.visibilityState === 'hidden' && session?.extensions?.call) {
          void session.extensions.call('worker.trimIdle', []).catch(() => {});
        }
      }, 15_000);
    } else if (hideTrimTimer !== null) {
      clearTimeout(hideTrimTimer);
      hideTrimTimer = null;
    }
  });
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

  const setSettingsPanel = panel => {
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
    tab.addEventListener('click', () => setSettingsPanel(tab.dataset.popTab));
  }
  $('sb-customize')?.addEventListener('click', () => setSettingsPanel('customize'));
  $('sb-settings')?.addEventListener('click', () => setSettingsPanel('settings'));

  const openCustomizePanel = () => {
    closeDesktopDock();
    setSettingsPanel('customize');
    const pop = $('settings-pop');
    if (pop?.showPopover) {
      try { pop.showPopover(); } catch { $('sb-customize')?.click(); }
    } else $('sb-customize')?.click();
    requestAnimationFrame(() => {
      if (pop) pop.scrollTop = 0;
      $('instance-name')?.focus?.({ preventScroll: true });
    });
  };
  const minimizeWindow = id => {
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

  const dock = mountDesktopDock({ getOs: () => os, canWrite, launchProcApp, launchDemoWorkspace: startPrimaryScene, openTerminal,
    wmCommand, openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, syncWindows, reportError,
    openConnectAgent,
    openCustomize: openCustomizePanel,
    openSharedRooms: () => $('open-shared-rooms')?.click(),
    toggleTheme: () => {
      const next = appearance.toggleTheme();
      toast(`Switched to ${next} theme`, { tone: 'ok' });
    },
    showDesktop,
    getTour: () => forceTour, setTour: value => { forceTour = value; }, setFocused: id => { localFocusedId = id; },
    getWindows: allWindows,
    onFullscreenToggle: fitVisibleWindows,
    toggleLayout: () => { localLayout = localLayout === 'focus' ? 'grid' : 'focus'; syncWindows(); fitVisibleWindows(); },
    toggleFollow: () => { followPeers = !followPeers; syncWindows(); },
  });

  // Standby card quick actions & desktop right-click context menu
  if ($('widget-customize')) $('widget-customize').onclick = openCustomizePanel;
  if ($('widget-connect-agent')) $('widget-connect-agent').onclick = () => openConnectAgent();
  if ($('open-connect-agent-top')) $('open-connect-agent-top').onclick = () => { minimizeWelcome(); openConnectAgent(); };
  if ($('welcome-connect-agent')) $('welcome-connect-agent').onclick = () => { minimizeWelcome(); openConnectAgent(); };
  if ($('agent-follow-btn')) $('agent-follow-btn').onclick = () => {
    followAgent = !followAgent;
    renderAgentPresence();
    toast(followAgent ? 'Following active agent across windows & files' : 'Stopped following agent', { tone: 'ok' });
  };
  if ($('agent-rewind-btn')) $('agent-rewind-btn').onclick = () => {
    document.querySelector('.tt-trigger')?.click();
  };
  if ($('widget-shared-rooms')) $('widget-shared-rooms').onclick = () => $('open-shared-rooms')?.click();
  if ($('widget-shared-rooms-alt')) $('widget-shared-rooms-alt').onclick = () => $('open-shared-rooms')?.click();
  const ctxMenu = $('desk-context-menu');
  const closeCtxMenu = () => { if (ctxMenu && !ctxMenu.hidden) ctxMenu.hidden = true; };
  if (ctxMenu) {
    desktop.addEventListener('contextmenu', ev => {
      if (ev.target.closest('.wm-window, input, textarea, [contenteditable]')) return;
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
      const btn = ev.target.closest('button[data-ctx]');
      if (!btn) return;
      const act = btn.dataset.ctx;
      closeCtxMenu();
      if (act === 'terminal') $('open-local-shell')?.click();
      else if (act === 'files') $('open-files')?.click();
      else if (act === 'preview') $('open-preview')?.click();
      else if (act === 'customize') openCustomizePanel();
      else if (act === 'rooms') $('open-shared-rooms')?.click();
      else if (act === 'palette') dock.togglePalette();
      else if (act === 'welcome') openWelcome();
    });
    document.addEventListener('pointerdown', ev => {
      if (!ctxMenu.hidden && !ctxMenu.contains(ev.target)) closeCtxMenu();
    }, true);
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !ctxMenu.hidden) { ev.preventDefault(); closeCtxMenu(); }
    });
    window.addEventListener('resize', closeCtxMenu);
  }
  // Keyboard access to the window manager: Alt+Shift keys, help, split divider (desktop-a11y.mjs)
  const narrow = () => matchMedia('(max-width: 860px)').matches;
  const wmFocus = id => {
    const win = allWindows().find(w => w.id === id);
    if (!win) return;
    closeWelcome();
    focusAnyWindow(win);
    const entry = mounted.get(id);
    if (!entry) return;
    entry.controller?.focus?.();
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
  for (const launch of document.querySelectorAll('[data-quick-exp="pi"]')) launch.disabled = false;
  $('welcome').addEventListener('welcomechange', syncWindows);
  syncWindows();
  performance.mark('desktop.interactive');
  // Nothing warms at start: a launcher warms its app on hover or focus (local-apps.mjs)

  try {
    const [openedConfiguration, runtime] = await Promise.all([configurationReady, import('./desktop-session.mjs')]);
    ({ createAdmissionCache, createDesktopSnapshotReader, joinWindowGroup, joinProcessGroup } = runtime);
    await untilLocalOpen();
    configuration = openedConfiguration;
    const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
    signInUrl = configuration.serviceOrigin && configuration.pageId
      ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;
    const profileId = browserProfileId(configuration.applicationId);
    const {
      openBrowserOwner, createApplicationBackend, createOsBridge, createLiveView, desktopProcessViews,
      packageShelf, enablePackage, sharedGui, roomAgents, reviewedSharedFile, notebookKernels,
    } = runtime;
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
    session = followRefusals(timeTravel.guard(attachment.session), { explain: friendlyError, onRefused: refusals.add });
    activity.attachContentProgress(listener => session.onContentProgress?.(listener) ?? (() => {}), { label: 'Loading workspace data' });
    window.tendril?.application?.install?.(createApplicationBackend(session));
    ({terminalJobUpdates, templateForkUpdates, roomProcessPermissions, submitProcessWindow, createTerminalWidget, createChronologView, foregroundArgv, processTreeTopic, classifyEffectCommand} = runtime);
    processStorage = openPageStorage({profileId});
    // Internet access for this account's own programs: asked here, fetched by this browser.
    const httpOrigins = runtime.rememberedOrigins(processStorage.storage);
    const askHttp = runtime.httpPrompter($('http-prompt'), { origins: httpOrigins });
    const renderHttpOrigins = () => {
      const rows = httpOrigins.list();
      $('http-origins').replaceChildren(...rows.map(({ origin }) => {
        const item = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = origin;
        const revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.textContent = 'Revoke';
        revoke.setAttribute('aria-label', 'Stop allowing ' + origin);
        revoke.onclick = () => { httpOrigins.revoke(origin); renderHttpOrigins(); };
        item.append(label, revoke);
        return item;
      }));
      $('http-origins-empty').hidden = rows.length > 0;
    };
    renderHttpOrigins();
    $('settings-pop').addEventListener('toggle', renderHttpOrigins);
    let httpGateway = null, httpOwner = null;
    syncHttpEgress = () => {
      const owner = names?.account || session.publicKeyHex;
      // Anyone who may run processes here releases their own requests.
      const able = signedIn() ? (member || names?.mode === 'guest' || anonymousWrite) : anonymousWrite;
      if (httpGateway && (!able || owner !== httpOwner)) { httpGateway.stop(); httpGateway = null; }
      if (httpGateway || !able || !owner) return;
      httpOwner = owner;
      httpGateway = runtime.startHttpEgress({
        session, owner, origins: httpOrigins, procTopic: PROCS_TOPIC, driveTopic: 'vfs', domain: resolveDesktopDomain(session),
        prompt: async request => { const answer = await askHttp(request); renderHttpOrigins(); return answer; },
        programOf: proc => {
          const win = allWindows().find(w => !w.isLocal && w.pid === proc.pid);
          return win ? displayTitle(win) : proc.argv?.[0] || proc.pid;
        },
        onReceipt: receipt => {
          if (receipt.error) status.textContent = `Request to ${receipt.origin} ${receipt.error === 'denied' ? 'denied' : 'failed: ' + receipt.error}`;
          void live.refresh().catch(reportError);
        },
        onError: error => { status.textContent = `Internet request did not complete: ${error?.message ?? error}`; },
      });
    };
    const rebasing = rebasePreference($('rebase-mode'), $('rebase-help'), processStorage.storage,
      configuration.applicationId, configuration.params?.demoMode === true);
    member = Boolean(session.status?.canAuthor);
    os = createOsBridge(session, {
      topic: OS_TOPIC, procTopic: PROCS_TOPIC, procTopicFor: processTreeTopic, vfsTopic: 'vfs',
      writeTopics: ['db', 'source', 'wm', 'mail', 'sudo'], domain: resolveDesktopDomain(session),
    });
    admissionCache = createAdmissionCache(session);
    shellWarmer = createShellWarmer({ session, os, savesData, onError: backgroundError });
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
      allowOrdered: rebasing.enabled, previewUntilDone, draftCache, getDraftReads: () => snapshot.processReads,
      session, pageId: configuration.pageId, tabId, shortWho, canWrite, isFocused: id => localFocusedId === id,
      procOf, jobFor, refreshFor, scrubberFor, previewProvisional, resolveConflict, simulateSubmission, processStorage, activity,
    }));
    const kernelTopics = new Map();
    const kernelTopic = (mode, pid) => mode === 'private' ? localTopicFor(pid) :
      kernelTopics.get(pid) ?? Object.keys(snapshot.trees ?? {}).find(t => Object.hasOwn(snapshot.trees[t], pid)) ?? processTreeTopic(pid);
    notebookKernel = notebookKernels({
      topicFor: kernelTopic,
      onError: backgroundError,
      onTree(mode, pid, topic) { if (mode === 'shared') kernelTopics.set(pid, topic); },
      rootPidFor: pid => processGroupRoot(pid, snapshot.trees?.[kernelTopic('shared', pid)], kernelTopic('shared', pid)),
      topic: PROCS_TOPIC,
      programs: () => snapshot.wm?.apps ?? {},
      simulate: (mode, submission) => activity.track('Notebook', () => simulateSubmission(mode, submission), { detail: 'Running cell…' }),
      submit: (mode, updates, options) => activity.track('Notebook', () => (mode === 'private' ? submitLocalProcBatch(updates, options) : os.job.submitBatch(updates, options)), { detail: 'Saving output…' }),
      permissions: async () => roomProcessPermissions(await admissionCache.guests()),
      // Plots: files on the shared or private persisted drive, read when a cell shows them.
      writeFiles: (mode, files) => mode === 'private'
        ? Promise.all(files.map(({ path, bytes, mediaType }) =>
            localVfsAdapter(ensureLocalSandboxBranch(), 'vfs').file(path).writeBytes(bytes, { mediaType })))
        : os.writeFiles(files.map(({ path, bytes, mediaType }) => ({ path, bytes, mediaType })), { settle: true }),
      readFile: async (mode, path) => mode === 'private'
        ? localVfsAdapter(ensureLocalSandboxBranch(), 'vfs').file(path).readBytes().catch(() => null)
        : os.file(path).readBytes(),
      who: () => shortWho(),
      // Comparison forks left running are found among this device's forks (notebook-host.mjs).
      list: async mode => Object.fromEntries((mode === 'private' ? localProcesses() : sharedProcesses()).map(p => [p.pid, p])),
      deviceKey: () => session?.publicKeyHex ?? null,
      // Bytes of the Python image and packages a cold kernel start downloads (shown under the cell).
      onContentProgress: (mode, listener) => session.onContentProgress?.(listener) ?? (() => {}),
      signals: session.signals ?? null,
      autoCoprocess: () => canWrite(),
      // A cell's badge, as the terminal's: who signed it, whether this tab ran it, what was checked.
      async trust(mode, { by, mine }) {
        const attestation = mode === 'shared' ? await Promise.resolve(demand.attestation({ topic: PROCS_TOPIC })).catch(error => { backgroundError(error, 'Reading process attestation'); return null; }) : null;
        const b = trustBadge({ signer: by, mine: mine || mode === 'private', attestation }, { name: desktopTrust.name });
        return { state: b.state, label: b.text, tone: b.tone, detail: b.detail };
      },
      async read(mode, pid) {
        if (mode === 'private') return { proc: localTrees.get(localTopicFor(pid))?.[pid] ?? null };
        const readOne = async topic => {
          try { return slimProcessRecord(await readDesktopProcess(session, pid, topic, { history: 'refs' })); }
          catch (error) {
            if (error.message === 'SESSION_TOPIC_NOT_QUERYABLE:' + topic || error.message === 'UNKNOWN_TOPIC:' + topic) return null;
            throw error;
          }
        };
        const topic = kernelTopic(mode, pid);
        const found = await readOne(topic);
        if (found) return { proc: found };
        // A shared notebook kernel forked from the warm CPython template lives in the
        // template's `proc-tree/tpl-python-kernel-*` topic rather than `proc-tree/<childPid>`.
        const kernelDesc = snapshot.wm?.apps?.['python-kernel']?.descriptorRef;
        const tplPid = typeof kernelDesc === 'string' && notebookKernel?.templatePidFor?.(kernelDesc);
        const tplTopic = tplPid ? processTreeTopic(tplPid) : null;
        if (tplTopic && tplTopic !== topic) {
          const fromTpl = await readOne(tplTopic);
          if (fromTpl) {
            kernelTopics.set(pid, tplTopic);
            return { proc: fromTpl };
          }
        }
        return { proc: null };
      },
    });
    // Network access for this device's own processes in the shared workspace, asked here (egress-approval.mjs).
    void loadEgress().then(({ desktopEgress }) => {
      egress = desktopEgress({ session, simulate: simulateSubmission, storage: processStorage.storage, procTopic: PROCS_TOPIC,
        onError: error => console.warn('Network access:', error) });
      window.addEventListener('pagehide', () => egress?.stop?.());
    }).catch(err => console.warn('Network access setup failed:', err));
    egressList.hidden = false;
    gui = sharedGui({os,session,tabId,processStorage,previewUntilDone,allowOrdered:rebasing.enabled,canWrite,activity,kernelFor:(win,mode)=>kernelOf(win,mode),subscribeKernelStatus:(mode,pid,fn)=>notebookKernel?.subscribeStatus?.(mode,pid,fn)??(()=>{}),setSeat:args=>wmCommand('setSeat',args),refresh:()=>live.refresh(),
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
        const openedManifest = appManifestOf(args.appName);
        if (openedManifest?.warmTemplate === 'python-kernel' && !savesData()) {
          const kernelDesc = snapshot.wm?.apps?.['python-kernel']?.descriptorRef;
          if (kernelDesc) {
            prefetchProcess?.({ descriptorRef: kernelDesc }, { priority: 'high' });
            if (kernelDesc.startsWith('cas:sha256-')) {
              const tplPid = `tpl-python-kernel-${kernelDesc.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
              const tplTopic = processTreeTopic(tplPid);
              const cachedTpl = snapshot.trees?.[tplTopic]?.[tplPid];
              if (cachedTpl) prefetchProcess?.(cachedTpl, { priority: 'high' });
              else void session.query(tplTopic, { query: 'get', arguments: { pid: tplPid, history: 'refs' } })
                .then(tpl => { if (tpl) prefetchProcess?.(tpl, { priority: 'high' }); })
                .catch(() => {});
            }
          }
          if (canWrite() && kernelDesc) {
            void notebookKernel?.warmTemplate?.('shared').catch(warnOn('Notebook warm-up'));
          }
        }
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
      shared:sharedScope,packages:()=>snapshot.wm?.packages??{}});
    $('package-install').onclick=()=>$('package-file').click();
    // Room Chat is the room's conversation (the agent pipe in `os`), shown by the runtime chat:
    // @cloud / @local are relays this tab asks, and a file in a message saves to /shared/proposals/.
    const chat = window.tendril?.chat ?? null;
    roomAgent = roomAgents({ configuration, onChange(relays) { chat?.configure({ relays }); } });
    let cloudChecked = false;
    chat?.configure({
      title: 'Room Chat',
      relays: roomAgent.relays(),
      saveFile: reviewedSharedFile({session, submit: submitShared, canWrite}),
      connectAgent() { chat.close(); openConnectAgent(); },
    });
    let roomNotice;
    const hasAnsweringAgent = () => people.some(p => p.kind === 'agent')
      || Boolean(roomAgent?.relays?.()?.cloud || roomAgent?.relays?.()?.local);
    syncRoomChat = () => {
      if (!sharedScope()) {
        if (roomNotice !== 'private') {
          roomNotice = 'private';
          chat?.close?.();
          chat?.configure({ hidden: true, notice: { message: 'Chat is available inside Shared VMs.', disableComposer: true } });
        }
        return;
      }
      const next = !workspaceReady
        ? 'loading'
        : !(signedIn() || anonymousWrite)
          ? 'signin'
          : hasAnsweringAgent()
            ? 'open'
            : 'no-agent';
      if (next === roomNotice) return;
      roomNotice = next;
      chat?.configure({
        hidden: false,
        notice: next === 'loading'
          ? { message: 'Loading room…', disableComposer: true }
          : next === 'signin'
            ? { message: 'Sign in to join the room chat.', ...(signInUrl ? { actionLabel: 'Sign in', actionUrl: signInUrl } : {}), disableComposer: true }
            : next === 'no-agent'
              ? {
                  message: 'No agent is connected to this Shared VM yet. Connect your local agent (Claude Code, Antigravity, or Codex) to chat with an AI here.',
                  actionLabel: 'Connect Agent',
                  actionKind: 'connect-agent',
                }
              : null,
      });
    };
    syncRoomChat();
    let customPageTitle = document.title;
    const showRoomPings = ({ pingIds }) => {
      const count = sharedScope() ? (pingIds?.length ?? 0) : 0;
      const label = count === 1 ? '1 ping' : count + ' pings';
      const title = count ? '(' + label + ') ' + customPageTitle : customPageTitle;
      if (document.title !== title) document.title = title;
      $('room-chat-tag').textContent = count ? String(count) : '';
    };
    if (window.tendril?.chat) {
      showRoomPings(window.tendril.chat.snapshot());
      window.tendril.chat.onChange(showRoomPings);
    }
    $('open-room-chat').onclick = () => { if (!sharedScope()) return; closeDesktopDock(); window.tendril?.chat?.open(); };

    // --- Instance Customization (Private Persisted & Shared Rooms) + Shared Rooms Hub ---
    const linkPrefixMatch = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(window.location.pathname);
    const tendrilBase = linkPrefixMatch ? `/s/${linkPrefixMatch[1]}/_tendril/` : '/_tendril/';
    let metaFormDirty = false;
    for (const fieldId of ['instance-name', 'instance-description']) {
      $(fieldId)?.addEventListener('input', () => { metaFormDirty = true; });
    }
    const applyDesktopMeta = meta => {
      if (!meta || typeof meta !== 'object') return;
      appearance.applyMeta(meta);
      const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : '';
      const desc = typeof meta.description === 'string' ? meta.description.trim() : '';
      if (name) {
        const titleEl = $('title');
        if (titleEl) {
          titleEl.textContent = name;
          const heading = titleEl.closest('.sb-workspace');
          if (heading) heading.hidden = name.toLowerCase() === 'chronolog os';
        }
        if ($('widget-title')) $('widget-title').textContent = name;
        customPageTitle = name.toLowerCase() === 'chronolog os' ? 'Chronolog OS' : `${name} · Chronolog OS`;
        document.title = customPageTitle;
      }
      if ($('widget-desc')) {
        $('widget-desc').textContent = desc || (isPrivateMode()
          ? 'Your private browser VM — files, terminals & theme persist locally.'
          : 'Live multiplayer Shared VM — collaborate in real time with everyone here.');
      }
      const nameEl = $('instance-name');
      if (nameEl && !metaFormDirty && document.activeElement !== nameEl && name) nameEl.value = name;
      const descEl = $('instance-description');
      if (descEl && !metaFormDirty && document.activeElement !== descEl) descEl.value = desc;
    };
    const updateRoomMetaControls = () => {
      const visBtn = $('instance-vis-toggle');
      if (visBtn && roomMeta) {
        visBtn.textContent = roomMeta.visibility === 'closed' ? 'Visibility: Closed (Invite only)' : 'Visibility: Open (Public)';
      }
      const copyUrl = () => roomMeta?.visibility === 'closed'
        ? (roomMeta.inviteUrl || location.href)
        : (roomMeta?.bareUrl || roomMeta?.inviteUrl || location.href);
      for (const btnId of ['copy-room-invite', 'instance-copy-invite']) {
        const btn = $(btnId);
        if (!btn) continue;
        btn.onclick = () => {
          const prev = btn.textContent;
          void navigator.clipboard?.writeText(copyUrl()).then(() => {
            btn.textContent = 'Copied ✓';
            setTimeout(() => { btn.textContent = prev; }, 1800);
          }).catch(() => {});
        };
      }
      syncScopeButtons();
      updateRoomPills();
    };
    const fetchRoomMeta = async () => {
      try {
        const res = await fetch(`${tendrilBase}room-meta`, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) return null;
        roomMeta = await res.json();
        updateRoomMetaControls();
        return roomMeta;
      } catch { return null; }
    };
    const persistDesktopMeta = async partial => {
      const statusEl = $('instance-meta-status');
      const cur = appearance.currentMeta();
      const draftName = metaFormDirty ? $('instance-name')?.value : undefined;
      const draftDesc = metaFormDirty ? $('instance-description')?.value : undefined;
      const next = {
        name: (partial.name ?? draftName ?? cur.name ?? $('title')?.textContent ?? 'Chronolog OS').trim().slice(0, 100) || 'Chronolog OS',
        description: (partial.description ?? draftDesc ?? cur.description ?? '').trim().slice(0, 240),
        style: { ...(cur.style ?? {}), ...(partial.style ?? {}) },
      };
      if (partial.name !== undefined || partial.description !== undefined || metaFormDirty) metaFormDirty = false;
      applyDesktopMeta(next);
      if (isPrivateMode()) {
        saveCachedPrivateMeta(next);
        if (workspaceReady) {
          void ensureLocalSandboxBranch().submit({
            updates: [{ topic: 'wm', command: 'setDesktopMeta', input: { command: 'setDesktopMeta', arguments: { ...next, scope: 'private' } } }],
          }).catch(warnOn('Saving private desktop customization'));
        }
        if (statusEl) { statusEl.textContent = 'Saved locally ✓'; setTimeout(() => { if (statusEl.textContent === 'Saved locally ✓') statusEl.textContent = ''; }, 2000); }
        return;
      }
      try {
        if (canWrite()) await wmCommand('setDesktopMeta', next);
        const res = await fetch(`${tendrilBase}room-meta`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: next.name, description: next.description, style: next.style }),
        });
        if (res.ok) {
          roomMeta = await res.json();
          updateRoomMetaControls();
        }
        if (statusEl) { statusEl.textContent = 'Synced to VM ✓'; setTimeout(() => { if (statusEl.textContent === 'Synced to VM ✓') statusEl.textContent = ''; }, 2000); }
      } catch (err) {
        if (statusEl) statusEl.textContent = err?.message ?? 'Could not save VM details';
      }
    };
    appearance.onStyleChange(style => { void persistDesktopMeta({ style }); });
    const metaForm = $('instance-meta-form');
    if (metaForm) {
      metaForm.addEventListener('submit', event => {
        event.preventDefault();
        void persistDesktopMeta({
          name: $('instance-name')?.value ?? '',
          description: $('instance-description')?.value ?? '',
        });
      });
    }
    const visToggleBtn = $('instance-vis-toggle');
    if (visToggleBtn) {
      visToggleBtn.addEventListener('click', async () => {
        if (!roomMeta) return;
        const nextVis = roomMeta.visibility === 'closed' ? 'open' : 'closed';
        visToggleBtn.disabled = true;
        try {
          const res = await fetch(`${tendrilBase}room-meta`, {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ visibility: nextVis }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          roomMeta = await res.json();
          updateRoomMetaControls();
          toast(nextVis === 'open' ? 'Shared VM is now open and listed publicly' : 'Shared VM is now invite-only (private link)', { tone: 'ok' });
        } catch (err) {
          toast(err?.message ?? 'Could not change Shared VM visibility', { tone: 'warn' });
        } finally {
          visToggleBtn.disabled = false;
        }
      });
    }
    const resetPrivateBtn = $('instance-reset-private');
    if (resetPrivateBtn) {
      resetPrivateBtn.addEventListener('click', async () => {
        if (!confirm('Reset your Private VM? This clears your local persisted files, terminal state, and customizations in this browser.')) return;
        resetPrivateBtn.disabled = true;
        try {
          await activity.track('Private VM', () => ensureLocalSandboxBranch().reset(), { detail: 'Resetting local workspace…' });
          saveCachedPrivateMeta(null);
          clearSavedPrivateWindows();
          metaFormDirty = false;
          localTrees.clear();
          for (const id of [...localWindows.keys()]) localWindows.delete(id);
          appearance.applyMeta({ name: configuration?.params?.title ?? 'Chronolog OS Demo', description: '', style: { wallpaper: 'default', accent: 'emerald', theme: 'system', chrome: 'glass' } });
          if ($('title')) $('title').textContent = configuration?.params?.title ?? 'Chronolog OS Demo';
          if ($('instance-name')) $('instance-name').value = configuration?.params?.title ?? 'Chronolog OS Demo';
          if ($('instance-description')) $('instance-description').value = '';
          syncWindows();
          toast('Private VM reset to a fresh state', { tone: 'ok' });
        } catch (err) {
          toast(err?.message ?? 'Reset failed', { tone: 'warn' });
        } finally {
          resetPrivateBtn.disabled = false;
        }
      });
    }
    const directoryUrlForVms = () => {
      const parentOrigin = roomMeta?.parentOrigin ?? configuration?.params?.parentOrigin;
      if (parentOrigin && parentOrigin !== location.origin) return `${parentOrigin}/_tendril/forks`;
      return `${tendrilBase}forks`;
    };
    const applyDirectoryForks = forks => {
      const list = Array.isArray(forks) ? forks.filter(f => f && f.publicRead !== false && f.visibility !== 'closed') : [];
      const totalOnline = list.reduce((sum, f) => sum + Math.max(0, Number(f.participants) || 0), 0);
      sharedVmDirectoryStats = { openVms: list.length, totalOnline };
      renderSharedVmStats();
    };
    let lastDirFetchAt = 0;
    const refreshSharedVmStats = async ({ force = false } = {}) => {
      if (document.hidden && !force) return;
      const now = Date.now();
      if (!force && now - lastDirFetchAt < 30_000) return;
      lastDirFetchAt = now;
      try {
        const url = directoryUrlForVms();
        const sameOrigin = new URL(url, location.href).origin === location.origin;
        const res = await fetch(url, { credentials: sameOrigin ? 'same-origin' : 'omit', cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        applyDirectoryForks(data.forks ?? []);
      } catch { /* silent background stats refresh */ }
    };
    setTimeout(() => { void refreshSharedVmStats(); }, 900);
    setInterval(() => { void refreshSharedVmStats(); }, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void refreshSharedVmStats();
    });
    let forkProviderPromise = null;
    const getForkProvider = async () => {
      forkProviderPromise ??= import('@tendriller/core/browser-forks')
        .then(({ createBrowserPageForkProvider }) => createBrowserPageForkProvider({ session, configuration }))
        .catch(err => { forkProviderPromise = null; throw err; });
      return forkProviderPromise;
    };
    const promoteToSharedVm = async () => {
      const forkProvider = await getForkProvider();
      const name = ($('title')?.textContent?.trim() || 'My Shared VM').slice(0, 80);
      const style = appearance.currentStyle();
      const res = await activity.track('Shared VM', () => forkProvider({
        requestId: `agent-vm-${crypto.randomUUID()}`,
        name: name === 'Chronolog Workspace' || name === 'Chronolog OS Demo' ? 'Agent Sandbox VM' : `${name} (Shared)`,
        description: 'Invite-only Shared VM ready for local coding agents.',
        mode: 'closed',
        starter: 'state',
        announce: false,
        publicRead: false,
        publicWrite: true,
        keepParentWriters: false,
        lifetime: 'ephemeral',
        transitory: true,
        carryPrivateState: isPrivateMode(),
        cleanWindows: true,
        visibility: 'closed',
        participantCap: 10,
        ...(style ? { style } : {}),
      }), { detail: 'Launching invite-only VM with your Private files…' });
      return res;
    };
    const claimPermanentVm = async () => {
      const forkProvider = await getForkProvider();
      const baseName = ($('title')?.textContent?.trim() || 'My Chronolog OS').slice(0, 80);
      const style = appearance.currentStyle();
      const res = await activity.track('Claim Permanent VM', () => forkProvider({
        requestId: `claim-vm-${crypto.randomUUID()}`,
        name: baseName === 'Chronolog Workspace' || baseName === 'Chronolog OS Demo' ? 'My Chronolog OS' : baseName,
        description: appearance.currentMeta()?.description || 'My permanent Chronolog OS VM.',
        mode: 'closed',
        starter: 'state',
        announce: false,
        publicRead: false,
        keepParentWriters: false,
        lifetime: 'ad_hoc',
        carryPrivateState: isPrivateMode(),
        cleanWindows: true,
        ...(style ? { style } : {}),
      }), { detail: 'Allocating permanent owned VM & carrying over files…' });
      return res;
    };
    const createAgentInvite = async () => {
      const res = await fetch(`${tendrilBase}agents/join`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: administrator ? 'owner' : 'writer' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `Could not create agent invite (HTTP ${res.status})`);
      return data;
    };
    const openSharedRoomsHub = async () => {
      closeDesktopDock();
      if (!sharedRoomsHub) {
        const [{ mountSharedRooms }, forkProvider] = await activity.track('Shared VMs', () => Promise.all([
          loadSharedRooms(),
          getForkProvider(),
        ]), { detail: 'Opening Shared VMs…' });
        sharedRoomsHub = mountSharedRooms({
          getDirectoryUrl: directoryUrlForVms,
          createSharedFork: request => forkProvider(request),
          currentStyle: () => appearance.currentStyle(),
          currentName: () => $('title')?.textContent ?? configuration?.params?.title ?? 'Chronolog OS',
          isInSharedRoom: () => isTransitoryRoom(),
          isPrivateMode: () => isPrivateMode(),
          getRoomMeta: () => roomMeta,
          onClaimPermanent: () => claimPermanentVm(),
          isSignedIn: () => signedIn(),
          getSignInUrl: () => signInUrl,
          onDirectoryUpdate: applyDirectoryForks,
          activity,
        });
      }
      sharedRoomsHub.open();
    };
    for (const triggerId of ['open-shared-rooms', 'tb-vm-switcher', 'open-shared-rooms-drawer', 'hero-try-shared-vm', 'welcome-choose-shared-vm', 'hero-shared-rooms', 'welcome-start-shared', 'settings-open-rooms']) {
      const btn = $(triggerId);
      if (btn) btn.addEventListener('click', () => {
        if (triggerId === 'hero-try-shared-vm' || triggerId === 'welcome-choose-shared-vm' || triggerId === 'hero-shared-rooms' || triggerId === 'welcome-start-shared') minimizeWelcome();
        if (triggerId === 'settings-open-rooms') try { $('settings-pop')?.hidePopover?.(); } catch {}
        void openSharedRoomsHub().catch(reportError);
      });
    }
    // Entering a transitory shared room fork skips the welcome splash and lands directly in the live room.
    if (isTransitoryRoom()) {
      closeWelcome();
      if (configuration?.params?.roomStyle || configuration?.params?.title || configuration?.params?.description) {
        applyDesktopMeta({
          name: configuration.params.title,
          description: configuration.params.description ?? '',
          style: configuration.params.roomStyle,
        });
      }
    } else if (loadCachedPrivateMeta()) {
      applyDesktopMeta(loadCachedPrivateMeta());
    }


    // Pi's private scratchpad and descriptor load when someone reaches for Pi, not for every visitor.
    let warmedPiDescriptor = null;
    const warmPi = () => {
      const descriptorRef = snapshot.wm?.apps?.pi?.descriptorRef;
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
    live = createLiveView({
      onChange: listener => session.onChange(listener),
      onStatus: listener => session.onStatus(listener),
      readView: options => session.readView(workspaceReady ? options : { ...options, provisional: false }),
    }, derive, {
      pauseWhenHidden: true,
      onError(err) {
        if (!workspaceReady && /UNKNOWN_TOPIC:/u.test(String(err?.message ?? err))) return;
        console.error('Desktop snapshot failed', err);
        if (!workspaceReady) showOpening('workspace sync interrupted');
        else { const plain = friendlyError(err); status.textContent = plain ? plain.title : `Sync error: ${err?.message ?? err}`; }
      },
    });
    let accessRefreshInFlight = null;
    let accessRefreshPending = false;
    let announcedLabel;
    live.subscribe(snap => {
      if (snap?.value) {
        const changedAuthority = workspaceReady && snapshot.authorityRoot !== snap.value.authorityRoot;
        snapshot = snap.value;
        if (changedAuthority) void refreshAccess().catch(warnOn('Refreshing workspace access'));
        egress?.setTrees(snapshot.trees);
        revision = snap.revision;
        index.record(snapshot.wm?.list);
        together?.changed();
        notebookKernel?.notifyProcessChange?.();
        if (welcomeCopy && (lastWelcomeVfsKey === null || snapshot.vfsLastOpId === null || snapshot.vfsLastOpId !== lastWelcomeVfsKey)) {
          lastWelcomeVfsKey = snapshot.vfsLastOpId ?? null;
          void Promise.resolve(welcomeCopy.refresh()).catch(warnOn('Refreshing welcome text'));
        }
        if (!workspaceReady) {
          workspaceReady = true;
          bootActivity.done();
          // Warm the OS shell reducer, WASI shell descriptor, VFS /shared dentries & run-lane Worker
          // during browser idle time so the very first cold `ls` runs with 0 cold-download latency.
          if (!savesData()) {
            const scheduleIdle = globalThis.requestIdleCallback ?? (fn => setTimeout(fn, 150));
            scheduleIdle(() => {
              void session.extensions.call('sandbox.warm', [{ domain: resolveDesktopDomain(session) }]).catch(warnOn('Sandbox warm-up'));
              shellWarmer?.(null, { prefetchOnly: false });
              if (!isPrivateFirstDemo()) scheduleWarmTemplatePrefetch('idle');
            });
          }
          if (!localWindows.size && restoreFocus && snapshot.wm?.list?.some(w=>w.id===restoreFocus))
            localFocusedId = restoreFocus;
          localApps.setMergeRecovery(record => gui.reconcileRecovery(record));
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
            openFile: path => openFileInWorkspace(path), signedIn, openForks: () => $('open-forks')?.click(),
          });
          dock.updateConfiguration(configuration);
          // Launches asked for before the workspace opened stay private across the handoff;
          // later ones open in the default scope. A link or a queued launch decides what opens.
          if (startup.size || arrivingLink) autoDemoStarted = true;
          const launches = [...startup.values()];
          startup.clear();
          queueMicrotask(() => {
            for (const button of launches) {
              if (button.disabled) reportError(Error('A queued app is unavailable on the current machine.'));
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
        if (resolveInitialSnapshot && Object.keys(snapshot.wm?.apps ?? {}).length > 0) {
          resolveInitialSnapshot();
          resolveInitialSnapshot = null;
        }
        // Resolve scope (`private` vs `shared`) first so initial room meta, windows, and chat
        // hydrate with the live Shared Room state on reload and cold latecomer joins.
        renderStatus();
        if ((sharedScope() || isTransitoryRoom()) && snapshot.wm?.desktopMeta) {
          applyDesktopMeta(snapshot.wm.desktopMeta);
        }
        syncWindows();
        syncRoomChat();
        // Hydrate live room-meta (shared rooms) or persisted private customization once connected.
        if (workspaceReady && !roomMeta && isTransitoryRoom()) {
          void fetchRoomMeta().then(meta => {
            if (meta && !snapshot.wm?.desktopMeta) {
              applyDesktopMeta({ name: meta.name, description: meta.description, style: meta.style });
            }
          });
        } else if (workspaceReady && isPrivateMode() && !loadCachedPrivateMeta()) {
          void ensureLocalSandboxBranch().topicState('wm').then(localWm => {
            const restored = localWm?.privateMeta ?? localWm?.desktopMeta;
            if (restored) {
              saveCachedPrivateMeta(restored);
              applyDesktopMeta(restored);
            }
          }).catch(() => {});
        }
        // Restore a returning visitor's open private workspace windows once after connect.
        if (workspaceReady && isPrivateMode() && !privateWorkspaceHydrated) {
          privateWorkspaceHydrated = true;
          if (!autoDemoStarted && localWindows.size === 0) {
            const saved = loadSavedPrivateWindows();
            if (saved.windows.length > 0) {
              autoDemoStarted = true;
              for (const item of saved.windows) {
                if (item.kind === 'local-app') {
                  if (guiCatalog.some(a => a.id === item.appId)) void localApps.open(item.appId);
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
          if (!autoDemoStarted && localWindows.size === 0 && (!sharedScope() || (snapshot.wm?.list?.length ?? 0) === 0)) {
            autoDemoStarted = true;
            if (isPrivateMode()) void openTerminal({ shared: false }).catch(reportError);
            else if (isTransitoryRoom()) void openTerminal({ shared: true }).catch(reportError);
            else startPrimaryScene();
          }
        }
      }
    });

    const accessKey = st => `${Boolean(st?.canAuthor)}|${st?.network ?? st?.connected ?? st?.online}|${Boolean(st?.signalStream)}`;
    let lastAccessStatusKey = accessKey(session.status);
    let previousStatus = {};
    function reportSessionErrors(st) {
      if (!roomFullNotified && String(st?.syncError ?? st?.signalError ?? '').includes('ROOM_FULL')) {
        roomFullNotified = true;
        toast('This Shared VM is at its 10-person limit (returning participants can rejoin). Open Shared VMs to launch your own or join another!', { tone: 'warn' });
      }
      for (const [field, operation] of [['contentPublishError', 'Publishing local content'], ['lastPrefetchError', 'Background download'], ['syncError', 'Workspace sync']]) {
        if (st?.[field] && st[field] !== previousStatus?.[field]) backgroundError(Error(st[field]), operation);
      }
      previousStatus = st;
    }
    reportSessionErrors(session.status);
    session.onStatus?.(st => {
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
      admissionCache.set(null);
      if (accessRefreshInFlight) {
        accessRefreshPending = true;
        return accessRefreshInFlight;
      }
      accessRefreshInFlight = (async () => {
        const [pageName, admission] = await Promise.all([
          session.extensions.call('name.state', []).catch(warnOn('Refreshing display name')),
          admissionCache.ensure().catch(warnOn('Refreshing room permissions')),
        ]);
        if (accessRefreshPending) return;
        names = pageName ?? null;
        egress?.setOwner(names?.account || session.publicKeyHex);
        administrator = Boolean(admission?.administrator);
        welcomeCopy?.syncRole();
        if (!administrator) osUpdate = false;
        else void osUpdateAvailable(session).then(available => {
          if (available !== osUpdate) { osUpdate = available; renderStatus(); }
        }).catch(warnOn('Checking for OS updates'));
        rebasing.update(admission ?? null);
        publicWorkspace = Boolean(admission?.canOpenAccess);
        if (publicWorkspace && signedIn() && !cloudChecked) {
          cloudChecked = true;
          void roomAgent.checkCloud();
        }
        pageAccess = admission?.access ?? null;
        anonymousWrite = admission?.access === 'write-anonymous' || admission?.guests?.who === 'anyone';
        syncHttpEgress();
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
    window.addEventListener('online', () => { if (publicWorkspace && signedIn()) void roomAgent.checkCloud(); });
    window.addEventListener('pagehide', () => { if (roomAgent.isPaired()) roomAgent.onDisconnect(); });
    void refreshAccess().catch(warnOn('Refreshing workspace access'));
    syncWindows();
    renderStatus();
    await initialDesktopSnapshot(live, session);
    if (resolveInitialSnapshot) { resolveInitialSnapshot(); resolveInitialSnapshot = null; }
  } catch (error) {
    bootActivity.done();
    if (workspaceReady) { reportError(error); return; }
    failed = true;
    const discarded = startup.size;
    startup.clear();
    if (error?.limit?.kind === 'hard-quota' || error?.code === 'do_daily_quota_exceeded') {
      document.removeEventListener('click', queueLaunch, true);
      showOpening('service quota reached · local private apps remain available');
      $('room-pill').textContent = 'Quota reached';
      reportError(error);
    } else {
      showOpening(discarded ? 'workspace unavailable · queued launches cancelled' : 'workspace unavailable');
    }
    status.title = error?.message ?? String(error);
  }
};

void boot().catch(err => {
  const el = $('status');
  if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
});
