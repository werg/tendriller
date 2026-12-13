import { desktopIndex } from './startup.mjs';
import { rebasePreference } from './rebase.mjs';
import { replayLab } from './replay-lab.mjs';
import { processScheduler, wakeObserver } from '@tendriller/kit/helpers/process-scheduler';
import { mountAppearance, mountMachineHistory } from './machine-history.mjs';
import { connectLocalApps, mountLocalApp, warmLocalApp } from './local-apps.mjs';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { closeDesktopDock, mountDesktopDock } from './dock.mjs';
import { mountProcessScrubber } from './scrubber.mjs';
import { renderDesktopInbox } from './inbox.mjs';
import { mountDesktopShell } from './desktop-shell.mjs';
import { createIcon, displayTitle, iconKey } from './desktop-icons.mjs';

// Lazy-loaded heavy desktop modules (kept off the initial boot bundle until opened).
let _pkgRegPromise = null;
const loadPkgRegistry = () => (_pkgRegPromise ??= import('@tendriller/kit/helpers/pkg-registry'));
let _workspaceAppsPromise = null;
const loadWorkspaceApps = () => (_workspaceAppsPromise ??= import('./workspace-apps.mjs'));
let _codeEditorPromise = null;
const loadCodeEditor = () => (_codeEditorPromise ??= import('@tendriller/kit/helpers/code-editor'));
let _forksViewPromise = null;
const loadForksView = () => (_forksViewPromise ??= import('@tendriller/kit/helpers/forks-view'));

function mountLazyController(body, loader, label = 'Loading…') {
  let destroyed = false;
  let inner = null;
  let pendingTab = null;
  let pendingUpdateArgs = null;
  const placeholder = document.createElement('div');
  placeholder.className = 'pane-pad';
  placeholder.textContent = label;
  body.replaceChildren(placeholder);
  void loader().then(ctrl => {
    if (destroyed) {
      ctrl?.destroy?.();
      return;
    }
    inner = ctrl;
    if (pendingTab !== null) inner?.selectTab?.(pendingTab);
    if (pendingUpdateArgs !== null) inner?.update?.(...pendingUpdateArgs);
  }).catch(err => {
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
    fit() { inner?.fit?.(); },
    flush() { return inner?.flush?.() ?? Promise.resolve(); },
    destroy() {
      destroyed = true;
      inner?.destroy?.();
    },
  };
}

const $ = id => document.getElementById(id);
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'procs';
const bytesToBase64 = bytes => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

mountAppearance();
mountDesktopShell();
requestAnimationFrame(() => requestAnimationFrame(() => performance.mark('desktop.shell-visible')));
const boot = async () => {
  await untilLocalOpen();
  const status = $('status');
  let session, os, configuration, signInUrl, processStorage;
  let roomProcessPermissions, submitProcessWindow, shellObservation, shellQuote, createTerminalWidget, createChronologView, mountTuiBody, mountCanvasBody, mountViewBody;
  let gui, live, roomAgent, launchRoomPackage, syncRoomChat = () => {};
  let workspaceReady = false;
  const startup = new Map();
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
    'launch-demo', 'deck-launch-demo', 'open-local-shell', 'deck-open-shell', 'open-js-repl',
    'open-py-repl', 'open-pi', 'open-canvas', 'open-life', 'open-data', 'open-tui', 'open-tui-edit',
    'open-files', 'open-connect-agent',
    'open-connect-agent-side', 'open-markdown', 'open-sqlite', 'open-git', 'open-forks',
  ]);
  let opening = 'connecting to workspace';
  let failed = false;
  function showOpening(next = opening) {
    opening = next;
    const queued = startup.size ? ` · ${startup.size} queued` : '';
    status.textContent = 'Private desktop · ' + opening + queued;
    $('room-pill').textContent = (failed ? 'Workspace unavailable' : 'Connecting…') + queued;
  }
  function queueLaunch(event) {
    const button = event.target.closest?.('button');
    if (!queuedControls.has(button?.id)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (failed) return;
    if (button.id === 'launch-demo' || button.id === 'deck-launch-demo') {
      $('computer-section').scrollIntoView({block: 'start'});
    }
    const aliases = { 'deck-launch-demo': 'launch-demo', 'deck-open-shell': 'open-local-shell',
      'open-connect-agent-side': 'open-connect-agent' };
    startup.set(aliases[button.id] || button.id, button);
    showOpening();
  }
  document.addEventListener('click', queueLaunch, true);
  showOpening();
  const tabId = crypto.randomUUID().slice(0, 8);
  let names = null;
  let administrator = false;
  let publicWorkspace = false;
  let anonymousWrite = false;
  let member = false;
  let snapshot = {
    wm: { windows: {}, list: [], apps: {} },
    os: null,
    procs: {},
    chat: null,
    mail: [],
    sudo: [],
  };
  const signedIn = () => member || Boolean(names?.signedIn);
  const canWrite = () => workspaceReady && (signedIn() ? (member || names?.mode === 'guest' || anonymousWrite) : anonymousWrite);
  const shortWho = () => (names?.name || names?.account || (anonymousWrite ? `guest-${tabId.slice(0, 4)}` : tabId)).slice(0, 14);

  // Per-client ephemeral windows & zero-sign-in local sandbox procs (0 log writes!)
  const localWindows = new Map();
  let localSandboxBranch = null;
  let localProcs = {};
  let localFocusedId = null;
  let forceTour = false;
  let autoDemoStarted = false;
  let demoLaunching = false;
  let resolveInitialSnapshot = null;
  const initialSnapshotReady = new Promise(resolve => { resolveInitialSnapshot = resolve; });
  const mounted = new Map();

  function openWorkerSandboxBranch(domain = 'os') {
    return {
      submit: submission => session.extensions.call('sandbox.submit', [{ domain, ...submission }]),
      query: (topic, input) => session.extensions.call('sandbox.query', [{ domain, topic, input }]),
    };
  }

  function ensureLocalSandboxBranch() {
    return localSandboxBranch ??= openWorkerSandboxBranch();
  }

  async function submitLocalProcBatch(updates, { authorTimeMs } = {}) {
    const branch = await ensureLocalSandboxBranch();
    const runBatch = async batch => {
      const res = await branch.submit({ updates: batch, authorTimeMs });
      if (!res.accepted) {
        const reason = res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? 'local_proc_refused';
        throw Object.assign(new Error(reason), { outcome: 'rejected' });
      }
      const nextProcs = res.states?.[PROCS_TOPIC]?.procs
        ?? (await branch.query(PROCS_TOPIC, { query: 'list', arguments: {} }).catch(() => null))?.procs;
      if (nextProcs) localProcs = nextProcs;
      return res;
    };
    const res = await runBatch(updates);
    syncWindows();
    renderStatus();
    return res;
  }

  async function submitLocalProc(command, args) {
    return submitLocalProcBatch(
      [{ topic: PROCS_TOPIC, command, input: { command, arguments: args } }],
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
    deliver: (pid, { kind = 'message', data, step = true } = {}) => submitLocalProc('deliver', {
      pid,
      kind,
      data: typeof data === 'string' ? data : JSON.stringify(data),
      step,
    }),
    flushVfs: () => submitLocalProcBatch([
      { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: PROCS_TOPIC } } },
    ]).catch(() => {}),
    deliverBatch: (pid, items) => submitLocalProcBatch(
      items.map(({ kind = 'message', data, step = true }) => ({
        topic: PROCS_TOPIC,
        command: 'deliver',
        input: { command: 'deliver', arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step } },
      })),
    ),
    submitBatch: submitLocalProcBatch,
    signal: (pid, signal = 'SIGINT', { step = true } = {}) => submitLocalProc('signal', { pid, signal, step }),
    resize: (pid, cols, rows, { step = true } = {}) => submitLocalProc('resize', { pid, cols, rows, step }),
    kill: pid => submitLocalProc('signal', { pid, signal: 'SIGKILL', step: true }),
  };

  const wake = args => [{topic: PROCS_TOPIC,command:'step',input:{command:'step',arguments:args}}];
  const wakeResults=new Map();
  const observeWake=wakeObserver({
    simulate:(scope,submission)=>simulateSubmission(scope,submission),
    onResult(result) {
      wakeResults.set(result.scope+'/'+result.pid,result);
      const win=allWindows().find(w=>w.pid===result.pid && w.isLocal===(result.scope==='private'));
      if(win)trials(win).note('Wake at step '+result.step+' · '+(result.outcome==='replayed'?'checkpoint, RAM and output matched':'simulation differed'));
      for(const entry of mounted.values())if(entry.el.dataset.winKind==='procs')entry.controller.update();
    }
  });
  async function dispatchWake(args,isLocal){
    const updates=wake(args), options={authorTimeMs:Date.now(),operationId:'wake.'+crypto.randomUUID()};
    const current=()=> (isLocal?localProcs:snapshot.procs)?.[args.pid];
    const check=observeWake(current(),{updates,...options},isLocal?'private':'shared');
    if(isLocal)await submitLocalProcBatch(updates,options);
    else {
      await os.job.submitBatch(updates,options);
      await live.refresh();
    }
    void check?.(current()).catch(e=>console.warn('Wake observation',e.message));
  }
  const localClock = processScheduler({
    dispatch:args=>dispatchWake(args,true),
    onError:e=>console.warn('Private continuation',e.message)
  });
  const sharedClock = processScheduler({
    delay:450,
    dispatch:args=>dispatchWake(args,false),
    onError:e=>{if(!/continuation_fenced|deadline_not_due|terminated/.test(e.message))console.warn('Shared continuation',e.message);}
  });
  function scheduleProcesses(){
    const visible=document.visibilityState==='visible';
    localClock.update(visible?localProcs:{});
    sharedClock.update(visible && canWrite()?snapshot.procs:{});
  }
  const procOf = win => (win?.isLocal ? localProcs[win.pid] : snapshot.procs?.[win?.pid]);
  const jobFor = win => (win?.isLocal ? localJob : os.job);
  async function refreshProc(win) {
    if (!win || win.isLocal) return;
    const readOne = async () => {
      const view = await session.readView();
      try {
        return await view.query(PROCS_TOPIC, { query: 'get', arguments: { pid: win.pid } });
      } finally {
        view.release?.();
      }
    };
    const proc = await readOne();
    if (proc && typeof proc === 'object') {
      snapshot.procs = { ...snapshot.procs, [win.pid]: proc };
      mounted.get(win.id)?.controller?.update?.();
      return;
    }
    await live.refresh();
  }
  const refreshFor = win => (win?.isLocal ? Promise.resolve() : refreshProc(win));

  const desktop = $('desktop');
  const presenceEl = $('presence-list');
  const inboxEl = $('inbox-list');
  const inboxCountEl = $('inbox-count');

  async function derive(view) {
    const [wmRaw, osState, procState, mail, sudo, db, journals] = await Promise.all([
      view.query('wm', { query: 'wm', arguments: {} }),
      view.query(OS_TOPIC, null),
      view.query(PROCS_TOPIC, { query: 'list', arguments: {} }),
      view.query('mail', null).catch(() => null),
      view.query('sudo', null).catch(() => null),
      view.query('db', null).catch(() => null),
      view.query('os/journals',null),
    ]);
    const wm = wmRaw ?? { windows: {}, list: [], apps: {} };
    const allMail = Array.isArray(mail?.messages) ? mail.messages : [];
    const roomChat = allMail.filter(m => m.to === 'room').slice(-300);
    const inboxMail = allMail.filter(m => m.to !== 'room').slice(-16).reverse();
    return { wm, journals, os: osState, procs: procState?.procs ?? {}, chat: roomChat, mail: inboxMail,
      sudo: Object.values(sudo?.requests ?? {}).slice(-16).reverse(), dbRoot: db?.dbRoot ?? null };
  }

  const reportError = error => { $('status').textContent = error?.message ?? String(error); };
  const renderInbox = () => {
    renderDesktopInbox({
      root: inboxEl, count: inboxCountEl, mail: snapshot.mail, sudo: snapshot.sudo,
      canDecide: administrator, onError: reportError,
      async decide(action, id) {
        const op = await session.write('sudo', action, { command: action, arguments: { id } });
        const done = await op.materialized();
        if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'Decision refused.');
        await live.refresh();
      },
    });
  };

  const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });
  async function submitShared(updates) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    const op = await session.submit({ domain: 'os', attest: true, updates });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'Shared update refused.');
    await live.refresh();
  }

  async function submitProcAndWindow(procCmd, windowArgs) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    await submitProcessWindow(session, procCmd, windowArgs, `proc.${procCmd.command}.${windowArgs.pid}`);
    await live.refresh();
  }

  async function wmCommand(name, args) {
    if (!workspaceReady) throw Error('The shared workspace is still opening.');
    const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'wm_refused');
    await live.refresh();
  }

  async function forkProcWindow(win, step = null) {
    if (!win.pid || (!win.isLocal && !canWrite())) return;
    await mounted.get(win.id)?.controller?.flush?.({ requireReceipt: true });
    const childPid = `${win.pid.slice(0, 40)}-f${crypto.randomUUID().slice(0, 5)}`;
    const args = { pid: win.pid, childPid, ...(step ? { fromStep: step.step, fromCheckpointRoot: step.checkpointRoot } : {}) };
    const window = {
      id: `${win.isLocal ? 'local' : 'win'}-${childPid}`,
      title: `${win.appName || win.kind} · split${step ? ` at step ${step.step}` : ''}`,
      kind: win.kind, appName: win.appName, pid: childPid,
    };
    if (win.isLocal) {
      await submitLocalProc('fork', args);
      openLocalWorkspaceApp(window.id, window.title, win.kind, window);
    } else {
      localFocusedId = window.id;
      await submitProcAndWindow(command('procs', 'fork', args), window);
    }
  }

  async function shareProcWindow(win) {
    await mounted.get(win.id)?.controller?.flush?.({ requireReceipt: true });
    const pid = `${win.pid.slice(0, 40)}-s${crypto.randomUUID().slice(0, 5)}`;
    localFocusedId = `win-${pid}`;
    await session.extensions.call('sandbox.shareDesktopProcess', [{ sourcePid: win.pid, control: 'room-writers', window: {
      pid, appName: win.appName, kind: win.kind, title: `${win.appName || win.kind} · shared copy`,
    } }]);
    await live.refresh();
  }

  // Every window has one Fork action in its title bar. It copies what the window shows:
  // the latest state, or the step selected in its history. Apps with their own
  // timeline (GUI apps, simulations) report that point through setFork.
  const forkSources = new Map();
  const historicalSteps = new Map();
  function renderFork(win) {
    const entry = mounted.get(win.id);
    const button = entry?.forkBtn;
    if (!button || button.dataset.busy) return;
    let source = forkSources.get(win.id);
    if (!source && win.pid) {
      const step = historicalSteps.get(win.id) ?? null;
      const root = step ? step.checkpointRoot : procOf(win)?.checkpointRoot;
      source = {
        label: step ? `Fork step ${step.step}` : 'Fork',
        title: step ? `Open an independent copy from step ${step.step}` : 'Open an independent copy of this app as it is now',
        enabled: (win.isLocal || canWrite()) && Boolean(root),
        run: () => forkProcWindow(win, step),
      };
    }
    button.hidden = !source;
    if (!source) return;
    button.textContent = source.label;
    button.title = source.title ?? '';
    button.disabled = !source.enabled;
    entry.forkRun = source.run;
  }
  const forkSetter = win => source => {
    if (source) forkSources.set(win.id, source); else forkSources.delete(win.id);
    renderFork(win);
  };

  const scrubberFor = (win, body, render) => mountProcessScrubber(body, {
    render,
    onSelect: step => {
      if (step) historicalSteps.set(win.id, step); else historicalSteps.delete(win.id);
      renderFork(win);
    },
  });

  const previewProvisional = params => session.extensions.call('sandbox.previewProvisional', [{ domain: 'os', ...params }]);
  const resolveConflict = params => session.extensions.call('sandbox.resolveConflict', [{ domain: 'os', ...params }]);

  const simulateSubmission = (mode, submission) => session.extensions.call('sandbox.simulate', [{ domain: 'os', mode, ...submission }]);
  const trials = replayLab({
    get session() { return session; },
    get processStorage() { return processStorage; },
    procOf, canWrite,
  });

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
  let revision;
  const machine = mountMachineHistory({
    read: () => ({snapshot,local:localProcs,windows:allWindows(),active:localFocusedId,revision,
      point:id => mounted.get(id)?.controller.machinePoint?.()}),
    forkProc: forkProcWindow, canWrite, demo: () => localApps.watch(),
  });

  // Shared checkpoints carry the same per-tab tag as presence signals.
  // Count newly observed edits even if ephemeral signals are unavailable.
  const writers = new Map();
  const sameProfilePeers = new Map();
  let signalPeers = [];
  let observed = false, expiry;
  const knownPresenceIds = new Set();
  let presenceChannel;
  let lastPresenceReplyAt = 0;

  function announceSelf(phase = 'online', { path = localFocusedId, summary = '' } = {}) {
    if (!workspaceReady) return;
    const label = shortWho();
    os.presence.announce(phase, { label, path, summary });
    try {
      presenceChannel?.postMessage({ from: tabId, label, kind: 'human', phase, path, summary, at: Date.now() });
    } catch {}
  }

  function renderPresenceList() {
    const now = Date.now();
    const byId = new Map();
    for (const p of signalPeers) {
      if (p.phase !== 'offline' && (p.from !== tabId || p.kind === 'agent')) byId.set(p.from, p);
    }
    for (const [id, p] of sameProfilePeers) {
      if (now - p.receivedAt > 65_000) { sameProfilePeers.delete(id); continue; }
      if (id !== tabId && !byId.has(id)) byId.set(id, p);
    }
    const visible = [...byId.values()];
    if (!visible.length) {
      presenceEl.textContent = 'No remote activity yet';
      return visible;
    }
    presenceEl.replaceChildren(...visible.map(p => {
      const div = document.createElement('div');
      div.className = `presence-pill${p.kind === 'agent' ? ' agent' : ''}`;
      div.textContent = `${p.kind === 'agent' ? '🤖' : '👤'} ${p.label}: ${p.phase}${p.summary ? ` · ${p.summary}` : ''}`;
      return div;
    }));
    return visible;
  }

  function countPeers() {
    clearTimeout(expiry);
    const now = Date.now();
    for (const [id, until] of writers) if (until <= now) writers.delete(id);
    for (const [id, p] of sameProfilePeers) if (now - p.receivedAt > 65_000) sameProfilePeers.delete(id);
    const nextExp = [
      ...writers.values(),
      ...[...sameProfilePeers.values()].map(p => p.receivedAt + 65_000),
    ];
    if (nextExp.length) expiry = setTimeout(countPeers, Math.max(100, Math.min(...nextExp) - now));
    const visible = renderPresenceList();
    const count = new Set([...visible.map(p => p.from), ...writers.keys()]).size;
    if (count !== remotePeerCount) {
      remotePeerCount = count;
      machine.presence(count + 1);
      updateRoomPills();
      syncRoomChat();
    }
  }
  function observeWriters(before, after) {
    if (observed) for (const w of after.list) {
      const p = w.points?.at(-1);
      if (p && p.tabId !== tabId && /^[a-f0-9]{8}$/.test(p.tabId) &&
          !p.id.startsWith('fork-') && before.windows?.[w.id]?.points?.at(-1)?.id !== p.id) {
        writers.set(p.tabId, Date.now() + 5 * 60000);
      }
    }
    observed = true;
    countPeers();
  }

  const replyIfNewPeers = peers => {
    let sawNew = false;
    for (const p of peers) {
      if (p.from && p.from !== tabId && p.phase !== 'offline' && !knownPresenceIds.has(p.from)) {
        knownPresenceIds.add(p.from);
        sawNew = true;
      }
    }
    if (sawNew && Date.now() - lastPresenceReplyAt > 2_000) {
      lastPresenceReplyAt = Date.now();
      announceSelf('online', { summary: 'in workspace' });
    }
  };

  function startPresence() {
    if (presenceChannel) {
      presenceChannel.onmessage = event => {
        const msg = event.data;
        if (!msg || typeof msg.from !== 'string' || msg.from === tabId) return;
        if (msg.phase === 'offline') {
          sameProfilePeers.delete(msg.from);
          knownPresenceIds.delete(msg.from);
        } else {
          sameProfilePeers.set(msg.from, { ...msg, receivedAt: Date.now() });
          replyIfNewPeers([msg]);
        }
        countPeers();
      };
    }

    // Live human & agent presence via os.presence (session.signals — 0 log facts!)
    os.presence.subscribe(peers => {
      signalPeers = peers.filter(p => p.from !== tabId || p.kind === 'agent');
      for (const id of [...knownPresenceIds]) {
        if (!signalPeers.some(p => p.from === id) && !sameProfilePeers.has(id)) knownPresenceIds.delete(id);
      }
      replyIfNewPeers(signalPeers);
      countPeers();
      if (followPeers) {
        const latestFocus = [...signalPeers]
          .filter(p => p.phase === 'focused' && p.path)
          .sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0))[0];
        if (latestFocus?.path && localFocusedId !== latestFocus.path) {
          localFocusedId = latestFocus.path;
          syncWindows();
        }
      }
    }, { ttlMs: 100_000 });

    // Announce presence immediately on boot, heartbeat only while visible peers are around, and clean up on close.
    announceSelf('online', { summary: 'in workspace' });
    const presenceHeartbeat = setInterval(() => {
      if ((signalPeers.some(p => p.phase !== 'offline') || sameProfilePeers.size > 0) && document.visibilityState !== 'hidden') {
        announceSelf('online', { summary: 'in workspace' });
      }
    }, 45_000);
    window.addEventListener('focus', () => announceSelf('online', { summary: 'in workspace' }));
    let offlineSent = false;
    const sendOfflineOnce = () => {
      if (offlineSent) return;
      offlineSent = true;
      clearInterval(presenceHeartbeat);
      announceSelf('offline');
      presenceChannel?.close?.();
    };
    // Fire on beforeunload and in capture phase of pagehide so the signal reaches the worker
    // BEFORE connectTabWorkerOwner's bubble-phase `pagehide: 'retire'` closes the worker port.
    window.addEventListener('beforeunload', sendOfflineOnce);
    window.addEventListener('pagehide', sendOfflineOnce, { capture: true });
  }

  function activeWindowId(all) {
    if (localFocusedId && all.some(w => w.id === localFocusedId)) return localFocusedId;
    return all.length ? all[all.length - 1].id : null;
  }

  function revealWindow(id, { focusInput = false } = {}) {
    const entry = mounted.get(id);
    if (!entry?.el) return;
    entry.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (focusInput) entry.controller?.focus?.();
  }

  function focusAnyWindow(win) {
    localFocusedId = win.id;
    announceSelf('focused', { path: win.id, summary: win.title });
    syncWindows();
    revealWindow(win.id, { focusInput: win.kind === 'terminal' });
  }

  function mountShellBody(win, body) {
    let cwd = '/mnt/shared';
    const branch = win.isLocal ? ensureLocalSandboxBranch() : null;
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
    }
    async function runShell(cmd, options) {
      if (win.isLocal) return os.run(cmd, { ...options, mode: 'ephemeral', branch });
      const operationId = stream + crypto.randomUUID();
      pending = operationId;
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
    body.replaceChildren(quickBar, termHost);
    let python = false, block = null;
    const term = createTerminalWidget(termHost, {
      mode: 'shell',
      historyKey: `desktop-shell:${configuration.pageId}:${win.isLocal ? 'local' : 'shared'}`,
      placeholder: win.isLocal ? 'Private Sandbox shell…' : 'Shared Workspace shell…',
      prompt: () => python ? (block ? '...' : '>>>') : `${win.isLocal ? 'local' : 'shared'}:${cwd}$`,
      onOpenPath: path => void openFileInWorkspace(path),
      onDropFiles: async files => {
        for (const f of files) {
          const safe = f.name.replace(/[^A-Za-z0-9._-]/gu, '_');
          const dest = `/shared/assets/${safe}`;
          if (branch) {
            const base64 = bytesToBase64(new Uint8Array(await f.arrayBuffer()));
            const result = await branch.submit({ updates: [command('vfs', 'writeFile', { path: dest, base64, mediaType: f.type })] });
            if (!result.accepted) throw new Error(result.outcomes?.[0]?.reason ?? 'File import refused.');
          } else await os.importFile(f, dest);
          term.appendBlock({ text: `\x1b[32m✓ Uploaded ${f.name} -> /mnt${dest} (${f.size} B)\x1b[0m` });
        }
        await live.refresh();
      },
      onComplete: async prefix => {
        const lastSpace = prefix.lastIndexOf(' ');
        const token = prefix.slice(lastSpace + 1);
        const candidates = new Set(['ls', 'cat', 'echo', 'mkdir', 'pwd', 'cd', 'git', 'chronolog', 'npm', 'pip', 'node', 'js', 'py', 'python', 'python3', 'jq', 'sqlite3', 'rg', 'fd', 'tree-sitter', 'wasm-tools', 'clear', 'help']);
        for (const name of Object.keys(snapshot.os?.packages ?? {})) candidates.add(name);
        try {
          const vfsPath = cwd.startsWith('/mnt') ? (cwd.slice(4) || '/') : '/';
          const entries = branch ? await branch.query('vfs', { query: 'readdir', arguments: { path: vfsPath } }) : await os.tree(vfsPath).list();
          for (const entry of entries) candidates.add(entry.name ?? entry.path.split('/').pop());
        } catch {}
        return [...candidates].filter(c => c.startsWith(token)).sort().slice(0, 12);
      },
      onSubmit: raw => progress('Terminal', async report => {
        report(win.isLocal ? 'Running…' : 'Running in the shared shell…');
        let cmd = raw.trim();
        const beforePrompt = python ? (block ? '...' : '>>>') : `${win.isLocal ? 'local' : 'shared'}:${cwd}$`;
        const say = text => term.appendBlock({ command: raw, text, promptLabel: beforePrompt });
        if (python) {
          if (['.exit','exit()','quit()'].includes(cmd)) {
            python = false;
            block = null;
            return say('Back in the shell.');
          }
          if (cmd === '.cancel') {
            block = null;
            return say('Draft discarded.');
          }
          if (!block && cmd === '.block') {
            block = [];
            return say('Enter a script. Type .run to execute or .cancel to discard.');
          }
          if (block && cmd !== '.run') {
            block.push(raw);
            return;
          }
          if (cmd === '.run' && !block?.length) return say('Use .block to start a script.');
          const code = block ? block.join('\n') : `exec(compile(${JSON.stringify(cmd)}, "<input>", "single"))`;
          block = null;
          cmd = 'py -c ' + shellQuote(code);
          report('Running Python…');
        } else if (/^(?:py|python3?)(?:\s+-i)?$/u.test(cmd)) {
          python = true;
          return say('Python · Each line runs in a fresh interpreter. Try 6 * 7. Use .block for a script with variables, .exit to leave.');
        } else if (Object.hasOwn(snapshot.wm?.apps ?? {},cmd) && snapshot.wm.apps[cmd].kind === 'tui') {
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
        // Native browser-bridge `npm`, `pip`, and `cargo` dependency commands -> SHA-256 FOD into shared CAS VFS!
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
        const npmRunMatch = /^npm\s+run\s+([A-Za-z0-9:_-]+)$/u.exec(cmd);
        if (npmRunMatch) {
          try {
            const pkgText = await os.file('/shared/package.json').readText();
            const script = JSON.parse(pkgText || '{}')?.scripts?.[npmRunMatch[1]];
            if (!script) throw new Error(`Missing script: "${npmRunMatch[1]}" in /shared/package.json`);
            const res = await runShell(script, { cwd });

            term.appendBlock({ command: cmd, text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'), error: !res.ok, meta: `npm run ${npmRunMatch[1]}`, promptLabel: beforePrompt });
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
        const pipReqMatch = /^pip3?\s+install\s+-r\s+(\S+)$/u.exec(cmd);
        if (pipReqMatch) {
          try {
            const { installPypiFromRequirements } = await loadPkgRegistry();
            const out = await installPypiFromRequirements(os, normalizeMountPath(cwd, pipReqMatch[1]));
            const text = out.installed.map(i => `\x1b[32m+ ${i.name}==${i.version}\x1b[0m (sha256:${(i.sha256 || '').slice(0, 12)})`).join('\n') || 'Nothing to install.';
            await live.refresh();
            term.appendBlock({ command: cmd, text, meta: 'pip -r -> CAS VFS', promptLabel: beforePrompt });
          } catch (err) {
            term.appendBlock({ command: cmd, text: `\x1b[31mpip ERR!\x1b[0m ${err?.message ?? err}`, error: true, meta: 'pip', promptLabel: beforePrompt });
          }
          return;
        }
        const pipMatch = /^pip3?\s+install\s+(.+)$/u.exec(cmd);
        if (pipMatch) {
          const specs = pipMatch[1].split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
          if (specs.length === 0) {
            term.appendBlock({ command: cmd, text: 'Usage: pip install <package> [package2 ...] | pip install -r requirements.txt', error: true, meta: 'pip', promptLabel: beforePrompt });
            return;
          }
          const { installPypiPackage } = await loadPkgRegistry();
          const lines = [];
          let failed = false;
          for (const spec of specs) {
            try {
              const info = await installPypiPackage(os, spec);
              const mod = info.name.toLowerCase().replace(/-/gu, '_');
              const extra = info.transitive?.length ? ` (+${info.transitive.length} deps)` : '';
              lines.push(`\x1b[32m+ ${info.name}==${info.version}${extra}\x1b[0m (sha256:${(info.sha256 || '').slice(0, 12)} -> ${info.sitePackages})`);
              lines.push(`  Try: py -c "import ${mod}; print(${mod})"`);
            } catch (err) {
              failed = true;
              lines.push(`\x1b[31mpip ERR!\x1b[0m ${spec}: ${err?.message ?? err}`);
            }
          }
          await live.refresh();
          term.appendBlock({ command: cmd, text: lines.join('\n'), error: failed, meta: 'pip -> CAS VFS', promptLabel: beforePrompt });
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
        const pkgMatch = /^pkg(?:\s+(.*))?$/u.exec(cmd);
        if (pkgMatch) {
          const rawArgs = (pkgMatch[1] ?? '').trim();
          const parts = rawArgs ? rawArgs.split(/\s+/u) : [];
          const sub = (parts[0] ?? 'help').toLowerCase();
          const installedPkgs = snapshot.os?.packages ?? {};
          try {
            const {
              TRUST_POLICIES,
              exportNixpkgsPort,
              getRegistryPackageInfo,
              installRegistryPackage,
              readEnvTrustPolicy,
              searchRegistryPackages,
              writeEnvTrustPolicy,
            } = await loadPkgRegistry();
            if (sub === 'search') {
              const query = parts.slice(1).join(' ');
              const hits = searchRegistryPackages(query, { installedPackages: installedPkgs });
              const lines = hits.length
                ? hits.slice(0, 20).map(item => {
                  const tag = item.installed ? '\x1b[32m[installed]\x1b[0m' : `\x1b[36m[tier ${item.tier}]\x1b[0m`;
                  const kb = item.sizeBytes ? `${(item.sizeBytes / 1024).toFixed(0)} KiB` : '?';
                  return `  ${item.name.padEnd(12)} ${item.version.padEnd(8)} ${tag} ${item.abi} (${kb}) — ${item.description}`;
                })
                : [`No packages matching "${query}" in chronolog/registry.`];
              term.appendBlock({ command: cmd, text: lines.join('\n'), meta: `chronolog/registry (${hits.length})`, promptLabel: beforePrompt });
              return;
            }
            if (sub === 'info') {
              const target = parts[1];
              if (!target) throw new Error('Usage: pkg info <name>');
              const info = getRegistryPackageInfo(target, { installedPackages: installedPkgs });
              if (!info) throw new Error(`Package "${target}" not found in chronolog/registry.`);
              const lines = [
                `\x1b[1m${info.name}@${info.version}\x1b[0m (${info.category})`,
                `  Description : ${info.description}`,
                `  ABI / Tier  : ${info.abi} · Tier ${info.tier}`,
                `  Publisher   : ${info.publisher}${info.publisherKey ? ` (${info.publisherKey})` : ''}`,
                `  Nixpkgs     : nixpkgs#${info.nixpkgsAttr || info.name}`,
                `  Attestations: ${info.attestations?.length ?? 0} builder signature(s) · verdict: ${info.verdict}`,
                `  Status      : ${info.installed ? `installed at /pkg/${info.name} (${info.installedRef || 'pinned'})` : 'available via chronolog/registry or `pkg port`'}`,
              ];
              term.appendBlock({ command: cmd, text: lines.join('\n'), meta: 'chronolog/registry', promptLabel: beforePrompt });
              return;
            }
            if (sub === 'policy') {
              const action = (parts[1] ?? 'get').toLowerCase();
              if (action === 'set' && parts[2]) {
                const valid = TRUST_POLICIES.map(p => p.id);
                if (!valid.includes(parts[2])) throw new Error(`Unknown policy "${parts[2]}". Choose one of: ${valid.join(', ')}`);
                const saved = await writeEnvTrustPolicy(os, parts[2]);
                await live.refresh();
                term.appendBlock({ command: cmd, text: `\x1b[32m✓ Trust policy set to "${saved.policy}"\x1b[0m in /shared/chronolog.env.json`, meta: 'trust-policy', promptLabel: beforePrompt });
                return;
              }
              const cur = await readEnvTrustPolicy(os);
              const lines = [
                `Active trust policy: \x1b[32m${cur.policy}\x1b[0m (quorum=${cur.quorum}, globalCache=${cur.globalCache})`,
                ...TRUST_POLICIES.map(p => `  ${p.id === cur.policy ? '*' : ' '} ${p.id.padEnd(20)} — ${p.summary}`),
                'Change with: pkg policy set <local-only|reproducible-quorum|signed-channel|optimistic-audit>',
              ];
              term.appendBlock({ command: cmd, text: lines.join('\n'), meta: 'trust-policy', promptLabel: beforePrompt });
              return;
            }
            if (sub === 'port') {
              const target = parts[1];
              if (!target) throw new Error('Usage: pkg port nixpkgs#<attr>');
              const curTrust = await readEnvTrustPolicy(os);
              const savedPort = await exportNixpkgsPort(os, target, { policy: curTrust.policy });
              await live.refresh();
              term.appendBlock({
                command: cmd,
                text: `\x1b[32m✓ Saved Nixpkgs WASI recipe\x1b[0m ${savedPort.drv.flakeTarget}\n  drv:${savedPort.drvHash.slice(0, 12)} → ${savedPort.drvPath}`,
                meta: 'nix-wasi-port',
                promptLabel: beforePrompt,
              });
              return;
            }
            if (sub === 'install') {
              const target = parts[1];
              if (!target) throw new Error('Usage: pkg install <name>');
              const res = await installRegistryPackage(os, target, { installedPackages: installedPkgs });
              await live.refresh();
              const msg = res.status === 'installed'
                ? `\x1b[32m✓ /pkg/${res.name}\x1b[0m ready (${res.ref || 'pinned'}) · policy: ${res.verdict.policy} (${res.verdict.reason})`
                : `\x1b[32m✓ Saved recipe for /pkg/${res.name}\x1b[0m (drv:${res.drvHash.slice(0, 12)}) · policy: ${res.verdict.policy}`;
              term.appendBlock({ command: cmd, text: msg, meta: 'chronolog/registry', promptLabel: beforePrompt });
              return;
            }
            term.appendBlock({
              command: cmd,
              text: [
                'Usage: pkg <command>',
                '  pkg search <query>        Search chronolog/registry WASI packages',
                '  pkg info <name>           Inspect package ABI, publisher & attestations',
                '  pkg install <name>        Verify under trust policy & install into /pkg/*',
                '  pkg port nixpkgs#<attr>   Export Nixpkgs pkgsCross.wasi32 port derivation',
                '  pkg policy [set <id>]     Show or set workspace global-cache trust policy',
              ].join('\n'),
              meta: 'pkg',
              promptLabel: beforePrompt,
            });
          } catch (err) {
            term.appendBlock({ command: cmd, text: `\x1b[31mpkg ERR!\x1b[0m ${err?.message ?? err}`, error: true, meta: 'pkg', promptLabel: beforePrompt });
          }
          return;
        }
        // Ergonomic aliases (`node` -> `/pkg/js`, `python`/`python3` -> `/pkg/py`) + auto module env!
        let execCmd = cmd === 'cd' ? 'cd /mnt/shared' : cmd;
        if (/^node(?:\s|$)/u.test(execCmd)) execCmd = `js${execCmd.slice(4)}`;
        else if (/^python3?(?:\s|$)/u.test(execCmd)) execCmd = `py${execCmd.replace(/^python3?/u, '')}`;
        const extraEnv = {};
        if (/\b(?:js|node)\b/u.test(cmd)) {
          const mapText = await os.file('/shared/.chronolog/js-modules.json').readText();
          if (mapText && mapText.trim().startsWith('{')) extraEnv.CHRONOLOG_JS_MODULES = mapText.trim();
        }
        if (/\b(?:py|python|python3)\b/u.test(cmd)) {
          extraEnv.PYTHONPATH = '/mnt/shared/.venv/site-packages';
        }
        const envOpt = Object.keys(extraEnv).length ? extraEnv : null;

        const checkShell = result=>shellObservation({lab:trials(win),topic:OS_TOPIC,cmd:execCmd,cwd,env:envOpt,result,
          simulate:input=>simulateSubmission(win.isLocal?'private':'shared',input)});
        if (win.isLocal) {
          const res = await os.run(execCmd, { cwd, env: envOpt, mode: 'ephemeral', branch });
          checkShell(res);
          if (res.cwd) cwd = res.cwd;
          term.appendBlock({
            command: python ? raw : cmd,
            text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
            error: !res.ok,
            meta: 'Private Sandbox',
            promptLabel: beforePrompt,
          });
          return;
        }
        const res = await runShell(execCmd, { cwd, env: envOpt });
        checkShell(res);
        if (res.cwd) cwd = res.cwd;

        term.appendBlock({
          command: python ? raw : cmd,
          text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
          error: !res.ok,
          meta: res.accepted ? 'shared fact' : 'refused',
          promptLabel: beforePrompt,
        });
      }),
    });
    const starterCmds = win.title.includes('QuickJS')
      ? ['js -e "console.log(6 * 7)"', 'npm install marked', 'node -e "import { marked } from \'marked\'; console.log(marked(\'# Hi\'))"']
      : win.title.includes('Python')
        ? ['py -c "print([x*x for x in range(6)])"', 'pip install asciichartpy', 'py -c "import asciichartpy as a; print(a.plot([1,4,2,7,5,9], {\'height\':4}))"']
        : ['npm install marked', 'pip install asciichartpy', 'cargo add itoa', 'wcc --help', 'rg Wasm /mnt/shared', 'ls /mnt/shared/apps'];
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
          ? '\x1b[36mPrivate Sandbox · runs locally in Wasm (~15 ms). Try npm install, pip install, node, py, rg, sqlite3.\x1b[0m'
          : '\x1b[33mCommands, output and the working directory are shared. Drafts and installer messages stay in this tab.\x1b[0m',
    });
    return {
      focus: () => term.focus(),
      runCommand: cmd => void term.runCommand(cmd),
      update: receive,
      destroy() {
        term.destroy();
      },
    };
  }

  function mountEditorBody(win, body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    pad.style.gridTemplateRows = 'auto 1fr auto auto';
    const row = document.createElement('div');
    row.className = 'pane-row';
    const pathIn = document.createElement('input');
    pathIn.value = win.path || '/shared/app/page.tsx';
    pathIn.style.flex = '1';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button'; loadBtn.textContent = 'Load';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button'; saveBtn.textContent = 'Save';
    const buildBtn = document.createElement('button');
    buildBtn.type = 'button'; buildBtn.className = 'primary'; buildBtn.textContent = 'Build (Oxc Wasm)';
    row.append(pathIn, loadBtn, saveBtn, buildBtn);

    const initialCode = [
      ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
      'const label: string = "Hello from Desktop Oxc Wasm!";',
      'document.body.innerHTML = `<h2 style="font-family:sans-serif;color-scheme:light dark;color:CanvasText">${label} (liveView=${typeof createLiveView})</h2>`;',
    ].join('\n');
    const editorHost = document.createElement('div');
    editorHost.className = 'code-area';
    editorHost.style.cssText = 'min-height:170px;height:100%;overflow:hidden;border:0;background:transparent;padding:0';

    const status = document.createElement('div');
    status.className = 'cterm-meta';
    status.textContent = 'CodeMirror 6 + direct VFS + in-browser /pkg/tendril-build (Oxc Wasm). Press Cmd/Ctrl+S to save.';

    const preview = document.createElement('iframe');
    preview.hidden = true;
    preview.sandbox = 'allow-scripts allow-forms';
    preview.style.cssText = 'width:100%;height:84px;border:1px solid var(--deck-line);border-radius:8px;background:var(--deck-surface)';

    let loaded, generation = 0;
    const saveCurrent = async () => {
      const p = pathIn.value.trim();
      const seq = ++generation;
      const draft = codeEditor.getValue();
      try {
        const done = await os.file(p).writeText(draft, loaded?.path === p ? loaded : {expectedVersion:0});
        if (seq !== generation) return;
        loaded = {path:p,expectedVersion:done.version};
        status.textContent = draft === codeEditor.getValue() ? 'Saved ' + p : 'Newer edits unsaved';
      } catch (e) {
        status.textContent = 'Save failed. Save under a new name or load the shared file. ' + e.message;
        throw e;
      }
    };
    let codeEditor = {
      _val: initialCode,
      _lang: pathIn.value,
      getValue() { return this._val; },
      setValue(v) { this._val = v; },
      setLanguage(l) { this._lang = l; },
      destroy() {},
    };
    let editorDestroyed = false;
    void loadCodeEditor().then(({ createCodeEditor }) => {
      if (editorDestroyed) return;
      const real = createCodeEditor(editorHost, {
        value: codeEditor.getValue(),
        language: codeEditor._lang || pathIn.value,
        onSave: () => void saveCurrent().catch(reportError),
      });
      codeEditor = real;
    }).catch(reportError);

    loadBtn.onclick = async () => {
      const p = pathIn.value.trim();
      const seq = ++generation, draft = codeEditor.getValue();
      try {
        const snap = await os.file(p).readSnapshot();
        if (seq !== generation || pathIn.value.trim() !== p || editorDestroyed) return;
        if (draft !== codeEditor.getValue()) { status.textContent = 'Kept your edits during load'; return; }
        loaded = {path:p,...snap};
        codeEditor.setLanguage(p);
        codeEditor.setValue(snap.text ?? '');
        status.textContent = (snap.text === null ? 'New file ' : 'Loaded ') + p;
      } catch (e) { if (seq === generation) status.textContent = 'Load failed. ' + e.message; }
    };
    saveBtn.onclick = () => void saveCurrent().catch(reportError);
    buildBtn.onclick = async () => {
      buildBtn.disabled = true;
      status.textContent = 'Compiling with /pkg/tendril-build (Oxc Wasm)…';
      try {
        const p = pathIn.value.trim();
        const dir = p.slice(0, p.lastIndexOf('/')) || '/shared/app';
        const entry = p.slice(p.lastIndexOf('/') + 1) || 'page.tsx';
        const filesToWrite = [

          {
            path: `${dir}/index.html`,
            text: '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>',
            mediaType: 'text/html',
          },
          {
            path: `${dir}/tendril.json`,
            text: JSON.stringify({ entry, html: 'index.html' }, null, 2),
            mediaType: 'application/json',
          },
        ];
        await saveCurrent();
        for (const f of filesToWrite) {
          const file = os.file(f.path);
          if (await file.stat() === null) await file.writeText(f.text,{expectedVersion:0,mediaType:f.mediaType});
        }
        const built = await os.buildPreview({ pageDir: `/mnt${dir}`, minify: true });
        if (!built.ok) {
          status.textContent = `Build failed (${built.stage ?? 'build'}): ${built.stderr || built.stdout}`;
        } else {
          status.textContent = `Built ${built.totalBytes} B · ${built.treeRoot.slice(0, 24)}…`;
          os.mountPreviewIframe(preview, built);
        }
      } catch (e) { status.textContent = `Build error: ${e?.message ?? e}`; }
      finally { buildBtn.disabled = false; }
    };

    pad.append(row, editorHost, status, preview);
    body.replaceChildren(pad);
    return { focus: () => codeEditor.focus?.(), update() {}, destroy() { editorDestroyed = true; codeEditor.destroy(); } };
  }

  function mountProcsBody(body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    const table = document.createElement('table');
    table.className = 'proc-table';
    table.innerHTML = '<thead><tr><th>PID</th><th>Status</th><th>Step</th><th>Wait</th><th>Wake check</th><th>Actions</th></tr></thead><tbody></tbody>';
    const tbody = table.querySelector('tbody');
    pad.append(table);
    body.replaceChildren(pad);
    return {
      update() {
        const procs = [
          ...Object.values(snapshot.procs ?? {}).map(p => ({ ...p, isLocal: false })),
          ...Object.values(localProcs).map(p => ({ ...p, isLocal: true })),
        ];
        const rows = procs.map(p => {
          const tr = document.createElement('tr');
          const check=wakeResults.get((p.isLocal?'private/':'shared/')+p.pid);
          const wakeStatus=check && check.build===p.descriptorRef && p.stepHistory?.some(r=>r.step===check.step&&r.checkpointRoot===check.point)
            ? 'Step '+check.step+' · '+check.outcome : '—';
          for (const val of [String(p.pid ?? '') + (p.isLocal ? ' (local)' : ''), String(p.status ?? ''), String(p.step ?? 0), String(p.waitReason ?? '—'),wakeStatus]) {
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
            forkBtn.onclick = () => void forkProcWindow({ pid: p.pid, kind, isLocal: p.isLocal });
            const killBtn = document.createElement('button');
            killBtn.type = 'button'; killBtn.textContent = 'Kill';
            killBtn.onclick = () => void (p.isLocal ? localJob : os.job).kill(p.pid).then(() => (p.isLocal ? null : live.refresh()));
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
    ...(snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false })),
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
  function placeWindowIntoSlot(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const all = allWindows();
    const activeIds = new Set(all.map(w => w.id));
    if (!activeIds.has(sourceId) || !activeIds.has(targetId)) return;
    const current = stageSlots.filter(id => activeIds.has(id)).slice(0, 2);
    const srcIdx = current.indexOf(sourceId);
    const dstIdx = current.indexOf(targetId);
    if (srcIdx >= 0 && dstIdx >= 0) {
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
    scheduleProcesses();
    machine.schedule();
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
        if (id && activeIds.has(id) && !stageOrder.includes(id)) {
          stageOrder.push(id);
          if (stageOrder.length >= maxVisible) break;
        }
      }
      if (maxVisible === 2) stageSlots = [...stageOrder];
    }
    const visibleIds = new Set(stageOrder);

    desktop.classList.toggle('layout-focus', layout === 'focus' || narrowViewport);
    desktop.classList.toggle('layout-single', visibleIds.size <= 1);
    if ($('follow-toggle')) $('follow-toggle').textContent = followPeers ? 'Follow: On' : 'Follow: Off';
    $('empty-hint').hidden = all.length > 0 && !forceTour;
    if ($('close-tour')) $('close-tour').hidden = true;
    if ($('workspace-inspector').open) renderInspector(all.find(w => w.id === focused));

    const navSig = `${workspaceReady}:${focused ?? ''}|${stageOrder.join(',')}|${all.map(w => `${w.id}:${w.isLocal ? 'L' : 'S'}:${w.title}`).join('\n')}`;
    if (navSig !== lastNavSig) {
      lastNavSig = navSig;
      const tabBar = $('window-tabs');
      if (tabBar) {
        if (!all.length) {
          const empty = document.createElement('span');
          empty.className = 'wtab-empty';
          empty.textContent = 'No open windows';
          if (!workspaceReady && lastWindows.length) {
            empty.textContent = 'Last session · reconnecting';
            tabBar.replaceChildren(empty,...lastWindows.map(({id,label}) => {
              const button = document.createElement('button');
              button.type = 'button';
              button.className = 'wtab';
              button.textContent = label;
              button.title = 'Focus when the room connects';
              button.onclick = () => {
                restoreFocus = id;
                for (const tab of tabBar.querySelectorAll('button')) tab.classList.toggle('active',tab===button);
              };
              return button;
            }));
          } else tabBar.replaceChildren(empty);
        } else {
          tabBar.replaceChildren(...all.map(win => {
            const tab = document.createElement('button');
            tab.type = 'button';
            const isActive = win.id === focused;
            const isStaged = !isActive && visibleIds.has(win.id);
            tab.className = `wtab ${win.isLocal ? 'local' : 'shared'}${isActive ? ' active' : ''}${isStaged ? ' staged' : ''}`;
            tab.dataset.tabWinId = win.id;
            tab.draggable = true;
            tab.ondragstart = ev => {
              dragWinId = win.id;
              ev.dataTransfer?.setData('text/chronolog-win', win.id);
              if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
            };
            tab.ondragend = () => { dragWinId = null; };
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
            const label = document.createElement('span');
            label.textContent = displayTitle(win);
            tab.title = `${displayTitle(win)} · ${win.isLocal ? 'Private' : 'Shared'}`;
            tab.append(createIcon(iconKey(win), label.textContent), label);
            tab.onclick = () => focusAnyWindow(win);
            return tab;
          }));
        }
      }
    }

    for (const [id, entry] of mounted.entries()) {
      if (!activeIds.has(id)) {
        entry.lab?.close();
        entry.controller.destroy?.();
        entry.el.remove();
        mounted.delete(id);
      }
    }

    for (const win of all) {
      let entry = mounted.get(win.id);
      // The window list and history live in the room snapshot. A spectator
      // need not load every iframe to see the tabs. Keep existing controllers
      // alive for pending saves, and let background package providers run.
      if (!entry && win.kind === 'gui' && !win.pkg && !visibleIds.has(win.id)) continue;
      if (!entry) {
        const el = document.createElement('section');
        el.className = `wm-window ${win.isLocal ? 'local' : 'shared'}`;
        el.dataset.winId = win.id;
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
        titlebar.ondragend = () => {
          dragWinId = null;
          for (const item of mounted.values()) item.el.classList.remove('drag-over');
        };
        el.addEventListener('dragover', ev => {
          const src = dragWinId || ev.dataTransfer?.types?.includes('text/chronolog-win');
          if (!src || dragWinId === win.id) return;
          ev.preventDefault();
          el.classList.add('drag-over');
        });
        el.addEventListener('dragleave', ev => {
          if (!el.contains(ev.relatedTarget)) el.classList.remove('drag-over');
        });
        el.addEventListener('drop', ev => {
          el.classList.remove('drag-over');
          const src = ev.dataTransfer?.getData('text/chronolog-win') || dragWinId;
          if (src && src !== win.id) {
            ev.preventDefault();
            placeWindowIntoSlot(src, win.id);
          }
        });
        const titleSpan = document.createElement('span');
        titleSpan.className = 'wm-title';
        titleSpan.textContent = displayTitle(win);
        // Workspace tools are local windows over the shared drive: no scope tag.
        const tool = ['sqlite-studio', 'connect-agent', 'markdown-studio', 'git-viewer', 'file-explorer', 'forks-gallery', 'procs'].includes(win.kind);
        const badge = document.createElement('span');
        badge.className = `wm-badge ${win.isLocal ? 'local' : 'shared'}`;
        badge.textContent = win.isLocal ? 'Private' : 'Shared';
        badge.title = win.isLocal ? 'Only you can see this window' : 'Everyone in the workspace sees this window';
        badge.hidden = tool;

        const syncPill = document.createElement('button');
        syncPill.type = 'button';
        syncPill.className = 'wm-sync-pill';
        syncPill.hidden = true;
        syncPill.title = 'Process input and delivery status';
        syncPill.onclick = () => void mounted.get(win.id)?.controller?.flush?.();
        const onSyncStatus = st => {
          if (!st || st.phase === 'idle' || !st.text) {
            syncPill.hidden = true;
            syncPill.textContent = '';
            delete syncPill.dataset.phase;
            return;
          }
          syncPill.hidden = false;
          syncPill.dataset.phase = st.phase;
          syncPill.title = st.receiptUnknown ? 'Check and retry the original operation' : 'Process input and delivery status';
          syncPill.textContent = st.text;
          syncPill.disabled = !st.canFlushNow;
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
              const reason = error?.message ?? String(error);
              forkNotice.textContent = reason.includes('proc:fork_denied')
                ? 'Ask the page owner for writer access to fork this app.'
                : reason;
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
        closeBtn.textContent = '×';
        closeBtn.dataset.action = 'close';
        closeBtn.setAttribute('aria-label', 'Close window');
        closeBtn.onclick = async () => {
          entry.closing = true;
          closeBtn.disabled = true;
          closeBtn.textContent = '…';
          closeBtn.title = 'Waiting for saves before closing';
          try {
            await mounted.get(win.id)?.controller?.flush?.({ requireReceipt: true });
            if (win.isLocal) {
              localWindows.delete(win.id);
              if (localFocusedId === win.id) localFocusedId = null;
              renderStatus();
            } else {
              await wmCommand('closeWindow', { id: win.id });
            }
          } catch (error) { reportError(error); }
          finally {
            entry.closing = false;
            closeBtn.textContent = '×';
            syncWindows();
          }
        };

        const lab = trials(win);
        const evidenceButton = document.createElement('button');
        evidenceButton.type='button';
        evidenceButton.dataset.action='evidence';
        evidenceButton.title='Inspect replay evidence';
        evidenceButton.setAttribute('aria-label','Evidence');
        // Only replayable apps collect comparisons.
        evidenceButton.hidden=!(win.kind==='gui'||win.kind==='local-app'||win.pkg);
        evidenceButton.onclick=()=>lab.open();
        titlebar.append(createIcon(iconKey(win), displayTitle(win)), titleSpan, badge, syncPill, evidenceButton, ...(shareBtn ? [shareBtn] : []), ...(forkBtn ? [forkBtn] : []), maxBtn, closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller;
        if (win.kind === 'gui') {
          el.dataset.sharedApp = win.appName;
          controller = gui.mount(body,win,onSyncStatus,forkSetter(win));
        } else if (win.isLocal && win.kind === 'local-app') {
          el.dataset.localApp = win.app.id;
          controller = mountLocalApp(body, {...win,lab,setFork:forkSetter(win)}, () => {
            if (localFocusedId !== win.id) focusAnyWindow(win);
          }, machine.schedule);
        }
        else if (win.kind === 'terminal') controller = mountShellBody(win, body);
        else if (win.kind === 'tui') controller = mountTuiBody(win, body, { onSyncStatus });
        else if (win.kind === 'canvas') controller = mountCanvasBody(win, body, { onSyncStatus });
        else if (win.kind === 'view') controller = mountViewBody(win, body, { onSyncStatus });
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
          const guide = createAgentConnectGuide({ document, roomAgent,
            onOpenChat: () => window.tendril?.chat?.open(),
            onLaunchPi: () => $('open-pi')?.click(),
            onOpenForks: () => $('open-forks')?.click() });
          pad.append(guide.element);
          body.replaceChildren(pad);
          return { update: () => guide.update(), destroy: () => guide.destroy() };
        }, 'Loading…');
        else if (win.kind === 'sqlite-studio') controller = mountLazyController(body, async () => {
          const { createSqliteStudio } = await loadWorkspaceApps();
          const studio = createSqliteStudio(body, { session, canWrite });
          return { ...studio, update: () => studio.update(snapshot.dbRoot) };
        }, 'Loading SQLite Studio…');
        else if (win.kind === 'git-viewer') controller = mountLazyController(body, async () => {
          const { createGitViewer } = await loadWorkspaceApps();
          return createGitViewer(body, { os });
        }, 'Loading Git History…');
        else if (win.kind === 'file-explorer') controller = mountLazyController(body, async () => {
          const { createFileExplorer } = await loadWorkspaceApps();
          return createFileExplorer(body, {
            os,
            session,
            canWrite,
            onOpenMarkdown: path => void openFileInWorkspace(path),
            onOpenInKilo: snapshot.wm?.apps?.kilo
              ? async filePath => {
                const clean = filePath.startsWith('/mnt/') ? filePath : `/mnt${filePath.startsWith('/') ? '' : '/'}${filePath}`;
                await launchProcApp('kilo', { kind: 'tui', tty: { cols: 72, rows: 15, raw: true }, args: ['kilo', clean] });
              }
              : null,
          });
        }, 'Loading File Explorer…');
        else if (win.kind === 'markdown-studio') controller = mountLazyController(body, async () => {
          const { createMarkdownStudio } = await loadWorkspaceApps();
          return createMarkdownStudio(body, {
            os,
            initialPath: win.path || '/shared/notes.txt',
            onOpenInTuiEdit: snapshot.wm?.apps?.['tui-edit']
              ? async filePath => {
                const launched = await launchProcApp('tui-edit', { kind: 'tui', tty: { cols: 80, rows: 24, raw: true } });
                if (launched?.pid) await (launched.isLocal ? localJob : os.job).deliver(launched.pid, { kind: 'stdin', data: `open /mnt${filePath}\n`, step: true }).catch(() => {});
              }
              : null,
          });
        }, 'Loading Markdown Studio…');
        else if (win.kind === 'editor') controller = mountEditorBody(win, body);
        else controller = mountProcsBody(body);

        if (forkNotice) body.prepend(forkNotice);
        entry = { el, lab, titleSpan, controller, shareBtn, forkBtn, maxBtn, closeBtn };
        mounted.set(win.id, entry);
      }

      if(entry.trialRevision!==snapshot.wm?.trialRevision){
        entry.trialRevision=snapshot.wm?.trialRevision;
        entry.lab.refresh();
      }
      const wasHidden = entry.el.hidden;
      const shouldHide = !visibleIds.has(win.id);
      entry.el.classList.toggle('focused', win.id === focused);
      entry.el.hidden = shouldHide;
      const slotIdx = stageOrder.indexOf(win.id);
      entry.el.style.order = slotIdx >= 0 ? String(slotIdx) : '';
      if (wasHidden && !shouldHide) {
        requestAnimationFrame(() => entry.controller.fit?.());
      }
      if (!entry.closing) {
        const restricted = !win.isLocal && !administrator && (win.pinned ||
          (win.owner && win.owner !== (names?.account || session?.publicKeyHex)));
        entry.closeBtn.disabled = Boolean(restricted);
        entry.closeBtn.title = restricted
          ? (win.pinned ? 'Only a room administrator can close a pinned window'
            : 'Only the person who opened this window or a room administrator can close it')
          : win.isLocal ? 'Close window' : 'Close shared window for everyone';
        entry.closeBtn.setAttribute('aria-label', entry.closeBtn.title);
      }
      if (entry.maxBtn) {
        entry.maxBtn.dataset.state = layout === 'focus' ? 'restore' : 'max';
        entry.maxBtn.title = layout === 'focus' ? 'Restore side-by-side tiles' : 'Maximize';
        entry.maxBtn.setAttribute('aria-label', entry.maxBtn.title);
      }
      entry.titleSpan.textContent = displayTitle(win);
      const proc = procOf(win);
      if (entry.shareBtn) entry.shareBtn.hidden = !publicWorkspace || !canWrite() || !proc?.checkpointRoot ||
        Boolean(proc.httpRequest || (proc.frame?.format === 'chronolog-virtual-http/v1' && proc.frame.request));
      renderFork(win);
      entry.controller.update?.(win);
    }
    renderInspector(all.find(w => w.id === focused));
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
    if ($('workspace-inspector').open) renderInspector(allWindows().find(w => w.id === localFocusedId));
  };
  let renderPackages, scopeChosen = false;
  const syncScopeButtons = () => {
    const scope = $('app-scope');
    renderPackages?.();
    const isShared = scope.value === 'shared';
    $('gui-scope').textContent = isShared
      ? 'Shared · Everyone in this room can see the window. Switch to Private for your own copy.'
      : 'Private · Runs in this browser. Choose Shared on the desktop to work together.';
    const privBtn = $('scope-btn-private');
    const sharedBtn = $('scope-btn-shared');
    if (privBtn) privBtn.classList.toggle('active', !isShared);
    if (sharedBtn) {
      sharedBtn.disabled = !canWrite();
      sharedBtn.classList.toggle('active', isShared);
    }
  };
  $('app-scope').onchange = () => { scopeChosen = true; syncScopeButtons(); };
  if ($('scope-btn-private')) $('scope-btn-private').onclick = () => {
    scopeChosen = true; $('app-scope').value = 'private'; syncScopeButtons();
  };
  if ($('scope-btn-shared')) $('scope-btn-shared').onclick = () => {
    if (!canWrite()) return;
    scopeChosen = true; $('app-scope').value = 'shared'; syncScopeButtons();
  };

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
      if (canWrite()) {
        roomPill.className = '';
        roomPill.textContent = `● Shared · ${remotePeerCount + 1} online`;
        roomPill.title = 'You can open shared windows in this workspace';
      } else {
        roomPill.className = 'local';
        roomPill.textContent = '● Private sandbox';
        roomPill.title = 'Windows you open stay in this browser';
      }
    }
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
    } else if (!signed && anonymousWrite && signInUrl) {
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren('Guest · ', a);
    } else {
      statusEl.textContent = shortWho();
    }
    const apps = snapshot.wm?.apps ?? {};
    const bindAppBtn = (id, appName, optional = false) => {
      const btn = $(id);
      if (!btn) return;
      const present = Boolean(apps[appName]);
      if (optional) btn.hidden = !present;
      // Playable immediately even signed out (runs on local ephemeral session.branch)!
      btn.disabled = !present;
    };
    bindAppBtn('open-canvas', 'canvas-paint');
    bindAppBtn('open-life', 'life-sim');
    bindAppBtn('open-data', 'data-explorer');
    bindAppBtn('open-tui', 'tui-repl');
    bindAppBtn('open-tui-edit', 'tui-edit');
    bindAppBtn('open-chip8', 'chip8', true);
    bindAppBtn('open-calc', 'calc-grid', true);
    bindAppBtn('open-diagram', 'canvas-diagram', true);
    bindAppBtn('open-kilo', 'kilo', true);
    bindAppBtn('open-pi', 'pi');
    for (const launch of document.querySelectorAll('[data-quick-exp="pi"]')) launch.disabled = $('open-pi').disabled;

    $('open-shared-shell').disabled = !canWrite();
    const scope = $('app-scope');
    scope.querySelector('[value=shared]').disabled = !canWrite();
    if (!scopeChosen || !canWrite()) scope.value = canWrite() ? 'shared' : 'private';
    syncScopeButtons();
    updateRoomPills();
    $('open-editor').disabled = !canWrite();

    const lockBtn = $('demo-lock-toggle');
    const resetBtn = $('demo-reset');
    if (lockBtn && resetBtn) {
      lockBtn.hidden = !administrator;
      resetBtn.hidden = !administrator;
      lockBtn.textContent = snapshot.wm?.demoLock ? '🔒 Demo Locked' : '🔓 Demo Unlocked';
      lockBtn.classList.toggle('on', Boolean(snapshot.wm?.demoLock));
    }
  }

  async function progress(title, task) {
    const note = document.createElement('div');
    note.setAttribute('role','status');
    note.style.cssText = 'position:fixed;bottom:1.6rem;left:50%;transform:translateX(-50%);z-index:9999;background:var(--deck-surface);color:var(--deck-text,inherit);padding:.8rem 1rem;border:1px solid var(--deck-line);border-radius:10px;box-shadow:0 6px 24px #0003;max-width:85vw;font:13px var(--mono)';
    const bar = document.createElement('progress'), label = document.createElement('span');
    bar.style.cssText='max-width:80px;margin-right:10px;accent-color:var(--accent)';
    note.append(bar,label);
    (document.fullscreenElement ?? document.body).append(note);
    let status = 'Opening…';
    const start = Date.now();
    const update = () => { label.textContent = title + ' · ' + status + ' · ' + Math.floor((Date.now()-start)/1000) + 's'; };
    update();
    const timer = setInterval(update,1000);
    try {
      const result = await task(text=>{ status=text; update(); });
      note.remove();
      return result;
    } catch (e) {
      bar.remove();
      label.textContent = title + ' · ' + e.message;
      setTimeout(()=>note.remove(),12000);
      throw e;
    } finally { clearInterval(timer); }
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
    const isLocal = forceLocal || (!forceShared && (!canWrite() || $('app-scope').value === 'private'));
    report(isLocal ? 'Starting private process…' : 'Starting shared process…');
    if (isLocal) {
      const id = `local-${pid}`;
      try {
        await localJob.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty, args });
        openLocalWorkspaceApp(id, appName, kind, { appName, pid });
        return { pid, isLocal: true };
      } catch (err) {
        console.error('[sandbox launch failed]', appName, err);
        $('status').textContent = `Sandbox error: ${err?.message ?? err}`;
        throw err;
      }
    }
    const id = `win-${pid}`;
    localFocusedId = id;
    try {
      const admission = await session.extensions.call('admission.state', []);
      await submitProcAndWindow(
        command(PROCS_TOPIC, 'spawn', {
          pid,
          descriptorRef: appSpec.descriptorRef,
          lifecycle: 'resident',
          ...(tty ? { tty } : {}),
          ...(args.length ? { args } : {}),
          halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 12_000_000, quantumFuel: 6_000_000 },
          permissions: roomProcessPermissions(admission.guests),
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

  async function launchDemoWorkspace() {
    if (demoLaunching) return;
    demoLaunching = true;
    const btn = $('launch-demo');
    const prevLabel = btn?.textContent ?? 'Try the demo';
    if (btn) { btn.disabled = true; btn.textContent = 'Launching…'; }
    try {
      forceTour = false;
      if (Object.keys(snapshot.wm?.apps ?? {}).length === 0) {
        await Promise.race([initialSnapshotReady, new Promise(r => setTimeout(r, 15_000))]);
      }
      const apps = snapshot.wm?.apps ?? {};
      const existing = allWindows();
      if (!existing.some(w => w.kind === 'terminal')) {
        openLocalWorkspaceApp(`local-sh-${crypto.randomUUID().slice(0, 6)}`, 'Private Shell', 'terminal');
      }
      let needsRefresh = false;
      const tasks = [];
      if (apps['canvas-paint'] && !existing.some(w => w.appName === 'canvas-paint')) {
        tasks.push((async () => {
          const launched = await launchProcApp('canvas-paint', { kind: 'canvas' });
          if (launched?.pid) {
            const seedShapes = [
              { kind: 'message', data: { type: 'circle', x: 180, y: 150, r: 46, color: '#f59e0b', label: 'Chronolog' }, step: false },
              { kind: 'message', data: { type: 'line', x1: 230, y1: 150, x2: 430, y2: 150, color: '#22d3ee', width: 3 }, step: true },
            ];
            if (launched.isLocal) {
              await localJob.deliverBatch(launched.pid, seedShapes).catch(() => {});
            } else {
              await submitShared(seedShapes.map(({ kind, data, step }) => command(PROCS_TOPIC, 'deliver', {
                pid: launched.pid, kind, data: JSON.stringify(data), step,
              }))).catch(() => {});
            }
          }
        })());
      }
      if (apps['life-sim'] && !existing.some(w => w.appName === 'life-sim')) {
        tasks.push((async () => {
          const launched = await launchProcApp('life-sim', { kind: 'canvas' });
          if (launched?.pid) {
            const job = launched.isLocal ? localJob : os.job;
            await job.deliver(launched.pid, { kind: 'message', data: { type: 'pulsar' }, step: true }).catch(() => {});
            if (!launched.isLocal) needsRefresh = true;
          }
        })());
      }
      await Promise.all(tasks);
      if (needsRefresh) await live.refresh();
    } catch (err) {
      console.error('[launchDemoWorkspace failed]', err);
      reportError(err);
    } finally {
      demoLaunching = false;
      if (btn) { btn.disabled = false; btn.textContent = prevLabel; }
    }
  }

  function openLocalWorkspaceApp(id, title, kind, extra = {}) {
    localWindows.set(id, { id, title, kind, ...extra });
    localFocusedId = id;
    syncWindows();
    renderStatus();
    revealWindow(id, { focusInput: kind === 'terminal' });
  }

  async function openFileInWorkspace(filePath) {
    const clean = filePath.startsWith('/mnt/') ? filePath.slice(4) : filePath;
    const id = 'local-markdown';
    if (localWindows.has(id) && mounted.get(id)?.controller?.openPath) {
      localFocusedId = id;
      syncWindows();
      await mounted.get(id).controller.openPath(clean);
      return;
    }
    openLocalWorkspaceApp(id, `Preview · ${clean.split('/').pop()}`, 'markdown-studio', { path: clean });
  }

  // The host injects the page ID in the HTML, before the configuration or owner is needed.
  const pageId = globalThis.__TENDRIL__?.id || configurationReady.then(value => value.pageId || value.applicationId);
  const localApps = connectLocalApps({progress,
    shared:()=>canWrite() && $('app-scope').value==='shared' ? gui : null,
    page: pageId,
    open(...args) {
      forceTour = false;
      if (args[3].branch?.recovery) localLayout = 'focus';
      else if (args[3].source) localLayout = 'grid';
      openLocalWorkspaceApp(...args);
    },
    windows: allWindows, focus: focusAnyWindow,
  });
  const demoKind = new URLSearchParams(location.search).get('demo');
  if (demoKind === 'history') void localApps.demo();
  if (demoKind === 'replay') void localApps.watch();
  desktop.addEventListener('pointerdown', () => closeDesktopDock());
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
    for (const entry of mounted.values()) void entry.controller?.flush?.().catch(() => {});
  };
  window.addEventListener('pagehide', flushAllProvisional);
  document.addEventListener('visibilitychange', () => {
    scheduleProcesses();
    if (document.visibilityState === 'hidden') flushAllProvisional();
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

  const dock = mountDesktopDock({ getOs: () => os, canWrite, launchProcApp, launchDemoWorkspace,
    wmCommand, openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, syncWindows, reportError,
    openConnectAgent,
    getTour: () => forceTour, setTour: value => { forceTour = value; }, setFocused: id => { localFocusedId = id; },
    getWindows: allWindows, getSnapshot: () => snapshot,
    onFullscreenToggle: fitVisibleWindows,
    toggleLayout: () => { localLayout = localLayout === 'focus' ? 'grid' : 'focus'; syncWindows(); fitVisibleWindows(); },
    toggleFollow: () => { followPeers = !followPeers; syncWindows(); },
  });

  for (const id of queuedControls) {
    const button = $(id);
    if (button && !button.hidden) button.disabled = false;
  }
  for (const launch of document.querySelectorAll('[data-quick-exp="pi"]')) launch.disabled = false;
  syncWindows();
  performance.mark('desktop.interactive');
  void warmLocalApp('fifteen');

  try {
    const [openedConfiguration, runtime] = await Promise.all([configurationReady, import('./desktop-session.mjs')]);
    await untilLocalOpen();
    configuration = openedConfiguration;
    const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
    signInUrl = configuration.serviceOrigin && configuration.pageId
      ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;
    const profileId = browserProfileId(configuration.applicationId);
    const {
      openBrowserOwner, createOsBridge, createLiveView, desktopProcessViews,
      packageShelf, enablePackage, sharedGui, roomAgents, mountRoomChat, reviewedRoomFile,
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
    session = attachment.session;
    ({roomProcessPermissions, submitProcessWindow, shellObservation, shellQuote, createTerminalWidget, createChronologView} = runtime);
    processStorage = openPageStorage({profileId});
    const rebasing = rebasePreference($('rebase-mode'), $('rebase-help'), processStorage.storage,
      configuration.applicationId, configuration.params?.demoMode === true);
    member = Boolean(session.status?.canAuthor);
    os = createOsBridge(session, {
      topic: OS_TOPIC, procTopic: PROCS_TOPIC, vfsTopic: 'vfs',
      writeTopics: ['mail', 'sudo'], domain: 'os', actorId: tabId, actorLabel: shortWho(),
    });
    ({mountTuiBody, mountCanvasBody, mountViewBody} = desktopProcessViews({
      trials, allowOrdered: rebasing.enabled,
      session, pageId: configuration.pageId, tabId, shortWho, canWrite, isFocused: id => localFocusedId === id,
      procOf, jobFor, refreshFor, scrubberFor, previewProvisional, resolveConflict, simulateSubmission, processStorage,
    }));
    gui = sharedGui({os,session,tabId,processStorage,trials,allowOrdered:rebasing.enabled,canWrite,admin:()=>administrator,command:wmCommand,setSeat:args=>wmCommand('setSeat',args),refresh:()=>live.refresh(),onPoint:machine.schedule,
      page:configuration.pageId || configuration.applicationId,
      resumeRecovery: record => localApps.resume(record),
      focus:win=>{if (localFocusedId!==win.id) focusAnyWindow(win);},
      open:async args=>{
        forceTour=false;
        localFocusedId=args.id;
        if (args.source) localLayout='grid';
        closeDesktopDock();
        $('computer-section').scrollIntoView({block:'start'});
        await wmCommand('openWindow',args);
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
      shared:()=>canWrite() && $('app-scope').value==='shared',packages:()=>snapshot.wm?.packages??{}});
    $('package-install').onclick=()=>$('package-file').click();
    roomAgent = roomAgents({ configuration, onChange(group) {
      window.tendril?.chat?.setGroup?.(group);

    } });
    let cloudChecked = false;
    const roomChat = mountRoomChat({
      chat: window.tendril?.chat ?? null,
      session,
      submit: submitShared,
      osTopic: OS_TOPIC,
      mailTopic: 'mail',
      roomTo: 'room',
      title: 'Room Chat',
      agents: roomAgent,
      onConnectAgent() { window.tendril?.chat?.close();openConnectAgent(); },
      createFile: reviewedRoomFile({session, submit: submitShared, canWrite}),
      isSignedIn: () => workspaceReady && signedIn(),
      signInUrl,
      getMessages: () => snapshot.chat,
      getPeerCount: () => remotePeerCount,
      getPreferredHandle: () => names?.name || names?.account || 'member',
      tabId,
    });
    syncRoomChat = () => { if (workspaceReady) roomChat.sync(); };
    const roomPageTitle = document.title;
    const showRoomPings = ({ pingIds, group }) => {
      const count = pingIds?.length ?? 0;
      const label = count === 1 ? '1 ping' : count + ' pings';
      const title = count ? '(' + label + ') ' + roomPageTitle : roomPageTitle;
      if (document.title !== title) document.title = title;
      $('room-chat-tag').textContent = count ? String(count) : '';
    };
    if (window.tendril?.chat) {
      showRoomPings(window.tendril.chat.snapshot());
      window.tendril.chat.onChange(showRoomPings);
    }
    $('open-room-chat').onclick = () => { closeDesktopDock(); window.tendril?.chat?.open(); };


    let sandboxWarmed = false;
    live = createLiveView({
      onChange: listener => session.onChange(listener),
      onStatus: listener => session.onStatus(listener),
      readView: options => session.readView(workspaceReady ? options : { ...options, provisional: false }),
    }, derive, {
      onError(err) {
        if (!workspaceReady) showOpening('workspace sync interrupted');
        else status.textContent = `Sync error: ${err?.message ?? err}`;
      },
    });
    live.subscribe(snap => {
      if (snap?.value) {
        observeWriters(snapshot.wm,snap.value.wm);
        snapshot = snap.value;
        revision = snap.revision;
        index.record(snapshot.wm?.list);
        if (!workspaceReady) {
          workspaceReady = true;
          if (!localWindows.size && restoreFocus && snapshot.wm?.list?.some(w=>w.id===restoreFocus))
            localFocusedId = restoreFocus;
          localApps.setMergeRecovery(record => gui.reconcileRecovery(record));
          $('open-room-chat').disabled = !window.tendril?.chat?.hasProvider;
          performance.mark('desktop.session-ready');
          presenceChannel = typeof BroadcastChannel === 'function'
            ? new BroadcastChannel(`chronolog-os-presence:${configuration.pageId || configuration.applicationId || 'desktop'}`)
            : null;
          startPresence();
          dock.updateConfiguration(configuration);
          document.removeEventListener('click', queueLaunch, true);
          // Keep launches requested in the private shell private across handoff.
          if (startup.size) {
            scopeChosen = true;
            autoDemoStarted = true;
          }
          const launches = [...startup.values()];
          startup.clear();
          queueMicrotask(() => {
            for (const button of launches) {
              if (button.disabled) reportError(Error('A queued app is unavailable on the current machine.'));
              else button.click();
            }
          });
        }
        if (!sandboxWarmed && Object.keys(snapshot.wm?.apps ?? {}).length > 0) {
          sandboxWarmed = true;
          const casRefs = ['canvas-paint', 'life-sim']
            .map(name => snapshot.wm?.apps?.[name]?.descriptorRef)
            .filter(Boolean);
          void session.extensions.call('sandbox.warm', [{ domain: 'os', casRefs }]).catch(() => {});
        }
        if (resolveInitialSnapshot && Object.keys(snapshot.wm?.apps ?? {}).length > 0) {
          resolveInitialSnapshot();
          resolveInitialSnapshot = null;
        }
        syncWindows();
        renderInbox();
        syncRoomChat();
        renderStatus();
        const wantAutoDemo = !['history','replay'].includes(demoKind) && (Boolean(configuration.params?.demoMode) || demoKind === '1');
        if (wantAutoDemo && !autoDemoStarted && Object.keys(snapshot.wm?.apps ?? {}).length > 0 && (snapshot.wm?.list?.length ?? 0) === 0 && localWindows.size === 0) {
          autoDemoStarted = true;
          void launchDemoWorkspace();
        }
      }
    });

    session.onStatus?.(st => {
      member = Boolean(st?.canAuthor);
      void refreshAccess();
    });

    let announcedLabel;
    async function refreshAccess() {
      const [pageName, admission] = await Promise.all(['name.state', 'admission.state'].map(method => session.extensions.call(method, []).catch(() => null)));
      names = pageName;
      administrator = Boolean(admission?.administrator);
      rebasing.update(admission);
      publicWorkspace = Boolean(admission?.canOpenAccess);
      if (publicWorkspace && signedIn() && !cloudChecked) {
        cloudChecked = true;
        void roomAgent.checkCloud();
      }
      anonymousWrite = admission?.access === 'write-anonymous' || admission?.guests?.who === 'anyone';
      syncWindows();
      renderInbox();
      syncRoomChat();
      renderStatus();
      if (announcedLabel !== shortWho()) {
        announcedLabel = shortWho();
        announceSelf('online', { summary: 'in workspace' });
      }
    }
    window.addEventListener('online', () => { if (publicWorkspace && signedIn()) void roomAgent.checkCloud(); });
    window.addEventListener('pagehide', () => { if (roomAgent.isPaired()) roomAgent.onDisconnect(); });
    void refreshAccess();
    syncWindows();
    renderInbox();
    renderStatus();
    await live.refresh();
    if (resolveInitialSnapshot) { resolveInitialSnapshot(); resolveInitialSnapshot = null; }
  } catch (error) {
    if (workspaceReady) { reportError(error); return; }
    failed = true;
    const discarded = startup.size;
    startup.clear();
    showOpening(discarded ? 'workspace unavailable · queued launches cancelled' : 'workspace unavailable');
    status.title = error?.message ?? String(error);
  }
};

void boot().catch(err => {
  const el = $('status');
  if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
});
