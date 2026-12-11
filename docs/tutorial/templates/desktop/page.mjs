import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createOsBridge } from '@tendriller/core/os-bridge';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { createCanvasAppView } from '@tendriller/kit/helpers/canvas-view';
import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { createAgentStudio } from './agent-studio.mjs';
import { createGitViewer, createMarkdownStudio, createSqliteStudio } from './workspace-apps.mjs';

const $ = id => document.getElementById(id);
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'procs';

const boot = async () => {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  await untilLocalOpen();
  const key = /\/s\/([a-z0-9]+)\//.exec(location.pathname)?.[1] ?? null;
  const signInUrl = configuration.serviceOrigin && configuration.pageId
    ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}${key ? `&key=${key}&host=${encodeURIComponent(location.hostname)}` : '&bare=1'}`, configuration.serviceOrigin).href : null;

  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url),
    profileId: browserProfileId(configuration.applicationId),
    applicationId: configuration.applicationId,
    configuration,
    timeoutMs: 30_000,
    onRetry: ({ delayMs }) => { $('status').textContent = `Reconnecting in ${Math.ceil(delayMs / 1000)}s…`; },
  });
  const session = attachment.session;
  const tabId = crypto.randomUUID().slice(0, 8);
  let names = null;
  let member = Boolean(session.status?.canAuthor);
  let snapshot = {
    wm: { appRevision: 1, windows: {}, list: [], apps: {}, proposals: {}, proposalList: [] },
    os: null,
    procs: {},
    mail: [],
    sudo: [],
  };
  const signedIn = () => member || Boolean(names?.signedIn);
  const canWrite = () => signedIn() && (member || Boolean(names?.guestWrites));
  const shortWho = () => (names?.displayName || names?.account || tabId).slice(0, 14);

  // Unified bidirectional Tendriller <-> chronolog-os bridge
  const os = createOsBridge(session, {
    topic: OS_TOPIC,
    procTopic: PROCS_TOPIC,
    vfsTopic: 'vfs',
    domain: 'os',
    actorId: tabId,
    actorLabel: shortWho(),
  });

  // Per-client ephemeral windows & zero-sign-in local sandbox procs (0 log writes!)
  const localWindows = new Map();
  let localSandboxBranch = null;
  let localProcs = {};
  let localFocusedId = null;
  let forceTour = false;
  let autoDemoStarted = false;
  const mounted = new Map();

  function openWorkerSandboxBranch(domain = 'os') {
    const pending = [];
    return {
      domain,
      shared: false,
      isWorkerSandbox: true,
      get pending() { return pending; },
      submit: async submission => {
        const res = await session.extensions.call('sandbox.submit', [{ domain, ...submission }]);
        if (res?.accepted) pending.push({ factId: res.factId, submission, outcomes: res.outcomes });
        return res;
      },
      query: (topic, input) => session.extensions.call('sandbox.query', [{ domain, topic, input }]),
      topicState: topic => session.extensions.call('sandbox.state', [{ domain, topic }]),
      publish: async () => { throw new Error('Sign in to publish changes to the shared log'); },
      close: async () => {},
    };
  }

  async function ensureLocalSandboxBranch() {
    if (!localSandboxBranch) localSandboxBranch = openWorkerSandboxBranch('os');
    return localSandboxBranch;
  }

  async function submitLocalProc(command, args) {
    const branch = await ensureLocalSandboxBranch();
    const runOne = async (cmd, cmdArgs) => {
      const res = await branch.submit({
        updates: [{ topic: PROCS_TOPIC, command: cmd, input: { command: cmd, arguments: cmdArgs } }],
      });
      if (!res.accepted) {
        const reason = res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? 'local_proc_refused';
        throw new Error(reason);
      }
      const listed = await branch.query(PROCS_TOPIC, { query: 'list', arguments: {} }).catch(() => null);
      localProcs = listed?.procs ?? res.states?.[PROCS_TOPIC]?.procs ?? localProcs;
      return res;
    };
    const res = await runOne(command, args);
    const pid = args?.pid;
    if (pid && command !== 'fork') {
      for (let i = 0; i < 8 && localProcs[pid]?.status === 'yielded'; i++) {
        await runOne('step', { pid });
      }
    }
    syncWindows();
    renderStatus();
    return res;
  }

  const localJob = {
    spawn: ({ pid, descriptorRef, tty = null, maxFuel = 4_000_000, quantumFuel = 2_000_000, args = [], env = {} }) => submitLocalProc('spawn', {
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
    signal: (pid, signal = 'SIGINT', { step = true } = {}) => submitLocalProc('signal', { pid, signal, step }),
    resize: (pid, cols, rows, { step = true } = {}) => submitLocalProc('resize', { pid, cols, rows, step }),
    fork: (pid, childPid) => submitLocalProc('fork', { pid, childPid }),
    kill: pid => submitLocalProc('signal', { pid, signal: 'SIGKILL', step: true }),
  };

  const procOf = win => (win?.isLocal ? localProcs[win.pid] : snapshot.procs?.[win?.pid]);
  const jobFor = win => (win?.isLocal ? localJob : os.job);
  const refreshFor = win => (win?.isLocal ? Promise.resolve() : live.refresh());

  const desktop = $('desktop');
  const winListEl = $('win-list');
  const winCountEl = $('win-count');
  const presenceEl = $('presence-list');
  const inboxEl = $('inbox-list');
  const inboxCountEl = $('inbox-count');

  async function derive(view) {
    const wm = (await view.query('wm', { query: 'wm', arguments: {} }).catch(() => null))
      ?? { appRevision: 1, windows: {}, list: [], apps: {}, proposals: {}, proposalList: [] };
    const osState = await view.query(OS_TOPIC, null).catch(() => null);
    const procState = await view.query(PROCS_TOPIC, { query: 'list', arguments: {} }).catch(() => null);
    const mailEntries = await view.query('vfs', { query: 'readdir', arguments: { path: '/var/mail' } }).catch(() => null);
    const mail = (Array.isArray(mailEntries) ? mailEntries : [])
      .filter(e => e?.kind === 'file' && typeof e.path === 'string' && e.path.endsWith('.mbox'))
      .map(e => ({ path: e.path, name: e.path.slice(e.path.lastIndexOf('/') + 1), size: e.size ?? 0 }));
    const sudoEntries = await view.query('vfs', { query: 'readdir', arguments: { path: '/var/spool/sudo' } }).catch(() => null);
    const sudo = [];
    for (const e of (Array.isArray(sudoEntries) ? sudoEntries : []).slice(0, 16)) {
      if (e?.kind !== 'file' || typeof e.path !== 'string' || !e.path.endsWith('.json')) continue;
      const raw = await view.query('vfs', { query: 'readRange', arguments: { path: e.path, offset: 0, length: 4096, encoding: 'utf8' } }).catch(() => null);
      if (!raw?.text) continue;
      try {
        const req = JSON.parse(raw.text);
        if (req?.format === 'chronolog-sudo/v1' && req.status === 'pending') {
          sudo.push({ ...req, path: e.path });
        }
      } catch {}
    }
    return { wm, os: osState, procs: procState?.procs ?? {}, mail, sudo };
  }

  function renderInbox() {
    if (!inboxEl || !inboxCountEl) return;
    const mail = snapshot.mail ?? [];
    const sudo = snapshot.sudo ?? [];
    const total = mail.length + sudo.length;
    inboxCountEl.textContent = String(total);
    if (total === 0) {
      inboxEl.textContent = 'No mail or sudo requests';
      return;
    }
    const items = [];
    for (const req of sudo) {
      const card = document.createElement('div');
      card.className = 'inbox-card sudo';
      const title = document.createElement('div');
      title.textContent = `🔐 sudo (${req.user || 'user'}): ${req.cmd || ''}`;
      const actions = document.createElement('div');
      actions.className = 'inbox-actions';
      const approve = document.createElement('button');
      approve.type = 'button'; approve.className = 'primary'; approve.textContent = 'Approve & Run';
      approve.disabled = !canWrite();
      approve.onclick = async () => {
        approve.disabled = true;
        try {
          const res = await os.run(String(req.cmd || ''), { cwd: '/mnt/shared', mode: 'shared' });
          await os.file(req.path).writeText(JSON.stringify({
            ...req, status: 'approved', approvedBy: shortWho(), exitCode: res.exitCode ?? 0,
          }, null, 2), { mediaType: 'application/json' });
          await live.refresh();
        } catch {} finally { approve.disabled = false; }
      };
      const dismiss = document.createElement('button');
      dismiss.type = 'button'; dismiss.textContent = 'Dismiss';
      dismiss.disabled = !canWrite();
      dismiss.onclick = async () => {
        await os.file(req.path).writeText(JSON.stringify({
          ...req, status: 'dismissed', dismissedBy: shortWho(),
        }, null, 2), { mediaType: 'application/json' });
        await live.refresh();
      };
      actions.append(approve, dismiss);
      card.append(title, actions);
      items.push(card);
    }
    for (const m of mail) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'win-nav-item';
      btn.textContent = `📬 ${m.name} (${m.size} B)`;
      btn.onclick = () => void openFileInWorkspace(m.path);
      items.push(btn);
    }
    inboxEl.replaceChildren(...items);
  }

  function createHistoryScrubber(parent, onSelect, { onForkAt = null } = {}) {
    const bar = document.createElement('div');
    bar.className = 'scrubber-bar';
    bar.hidden = true;
    const label = document.createElement('span');
    const range = document.createElement('input');
    range.type = 'range'; range.min = '0'; range.max = '0'; range.value = '0';
    const forkHereBtn = document.createElement('button');
    forkHereBtn.type = 'button'; forkHereBtn.textContent = 'Fork Here';
    forkHereBtn.dataset.action = 'fork-here';
    forkHereBtn.hidden = true;
    const liveBtn = document.createElement('button');
    liveBtn.type = 'button'; liveBtn.textContent = 'Live';
    bar.append(label, range, ...(onForkAt ? [forkHereBtn] : []), liveBtn);
    parent.append(bar);

    const history = [];
    let pinnedIdx = null;
    const renderBar = () => {
      bar.hidden = history.length < 2;
      if (history.length < 2) return;
      range.max = String(history.length - 1);
      const idx = pinnedIdx === null ? history.length - 1 : Math.min(pinnedIdx, history.length - 1);
      range.value = String(idx);
      const entry = history[idx];
      const ram = typeof entry.ramRoot === 'string' ? entry.ramRoot.slice(11, 19) : '—';
      const isHist = pinnedIdx !== null && idx < history.length - 1;
      bar.classList.toggle('historical', isHist);
      label.textContent = `${isHist ? '⏪ ' : ''}step ${entry.step} (${idx + 1}/${history.length}) · ${ram}`;
      liveBtn.hidden = !isHist;
      forkHereBtn.hidden = !isHist || !onForkAt;
    };
    range.oninput = () => {
      const idx = Number(range.value);
      pinnedIdx = idx >= history.length - 1 ? null : idx;
      renderBar();
      const entry = history[idx];
      if (entry) onSelect(entry.frame, entry.proc);
    };
    forkHereBtn.onclick = async () => {
      if (pinnedIdx === null || !onForkAt) return;
      const entry = history[pinnedIdx];
      if (!entry) return;
      forkHereBtn.disabled = true;
      try { await onForkAt(entry, pinnedIdx); }
      finally { forkHereBtn.disabled = false; }
    };
    liveBtn.onclick = () => {
      pinnedIdx = null;
      renderBar();
      const latest = history[history.length - 1];
      if (latest) onSelect(latest.frame, latest.proc);
    };
    return {
      record(frame, proc, meta = null) {
        const step = Number(proc?.step ?? frame?.step ?? history.length);
        const ramRoot = proc?.ramRoot ?? '';
        const prev = history[history.length - 1];
        if (!prev || prev.step !== step || prev.ramRoot !== ramRoot) {
          history.push({ step, ramRoot, frame, proc, meta });
          if (history.length > 60) {
            history.shift();
            if (pinnedIdx !== null) pinnedIdx = Math.max(0, pinnedIdx - 1);
          }
        }
        renderBar();
        return pinnedIdx === null;
      },
    };
  }

  async function wmCommand(name, args) {
    const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'wm_refused');
    await live.refresh();
  }

  async function forkProcWindow(win) {
    if (!win.pid) return;
    const childPid = `${win.pid.split('-f')[0]}-f${crypto.randomUUID().slice(0, 4)}`;
    const childWinId = win.isLocal ? `local-${childPid}` : `win-${childPid}`;
    await jobFor(win).fork(win.pid, childPid);
    if (win.isLocal) {
      openLocalWorkspaceApp(childWinId, `${win.appName || win.kind}:${childPid} (sandbox fork)`, win.kind, {
        appName: win.appName,
        pid: childPid,
      });
      return;
    }
    await live.refresh();
    await wmCommand('openWindow', {
      id: childWinId,
      title: `${win.appName || win.kind}:${childPid} (fork of ${win.pid})`,
      kind: win.kind,
      appName: win.appName,
      pid: childPid,
    });
  }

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

  // Live human & agent presence via os.presence (session.signals — 0 log facts!)
  os.presence.subscribe(peers => {
    const visible = peers.filter(p => p.from !== tabId || p.kind === 'agent');
    if (followPeers) {
      const latestFocus = [...visible]
        .filter(p => p.phase === 'focused' && p.path)
        .sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0))[0];
      if (latestFocus?.path && localFocusedId !== latestFocus.path) {
        localFocusedId = latestFocus.path;
        syncWindows();
      }
    }
    if (!visible.length) {
      presenceEl.textContent = 'No remote activity yet';
      return;
    }
    presenceEl.replaceChildren(...visible.map(p => {
      const div = document.createElement('div');
      div.className = `presence-pill${p.kind === 'agent' ? ' agent' : ''}`;
      div.textContent = `${p.kind === 'agent' ? '🤖' : '👤'} ${p.label}: ${p.phase}${p.summary ? ` · ${p.summary}` : ''}`;
      return div;
    }));
  });

  function activeWindowId(all) {
    if (localFocusedId && all.some(w => w.id === localFocusedId)) return localFocusedId;
    return all.length ? all[all.length - 1].id : null;
  }

  function focusAnyWindow(win) {
    localFocusedId = win.id;
    os.presence.announce('focused', { label: shortWho(), path: win.id, summary: win.title });
    syncWindows();
  }

  function mountShellBody(win, body, publishBtn) {
    let cwd = '/mnt/shared';
    let branch = null;
    const ensureBranch = async () => {
      if (!branch) branch = canWrite() ? await session.branch({ domain: 'os' }) : openWorkerSandboxBranch('os');
      return branch;
    };
    const updatePublishBadge = () => {
      if (!publishBtn) return;
      const n = branch?.pending?.length ?? 0;
      publishBtn.hidden = !win.isLocal || !canWrite() || n === 0;
      publishBtn.textContent = `Publish (${n})`;
    };
    if (publishBtn) {
      publishBtn.onclick = async () => {
        if (!branch || branch.pending.length === 0) return;
        publishBtn.disabled = true;
        try {
          const ops = await branch.publish({ attest: true });
          for (const op of ops) await op.materialized();
          term.appendBlock({ text: '\x1b[32m✓ Published local branch writes to shared log.\x1b[0m' });
          await live.refresh();
        } catch (err) {
          term.appendBlock({ text: `Publish failed: ${err?.message ?? err}`, error: true });
        } finally {
          publishBtn.disabled = false;
          updatePublishBadge();
        }
      };
    }
    const term = createTerminalWidget(body, {
      mode: 'shell',
      historyKey: `desktop-shell:${configuration.pageId}:${win.isLocal ? 'local' : 'shared'}`,
      placeholder: win.isLocal ? 'Local branch shell (0 shared facts)…' : 'Shared os/desktop shell (auto-ephemeral reads)…',
      prompt: () => `${win.isLocal ? 'local' : 'shared'}:${cwd}$`,
      onOpenPath: path => void openFileInWorkspace(path),
      onDropFiles: async files => {
        for (const f of files) {
          const safe = f.name.replace(/[^A-Za-z0-9._-]/gu, '_');
          const dest = `/shared/assets/${safe}`;
          await os.importFile(f, dest);
          term.appendBlock({ text: `\x1b[32m✓ Uploaded ${f.name} -> /mnt${dest} (${f.size} B)\x1b[0m` });
        }
        await live.refresh();
      },
      onComplete: async prefix => {
        const lastSpace = prefix.lastIndexOf(' ');
        const token = prefix.slice(lastSpace + 1);
        const candidates = new Set(['ls', 'cat', 'echo', 'mkdir', 'pwd', 'cd', 'git', 'chronolog', 'jq', 'sqlite3', 'rg', 'fd', 'clear', 'help']);
        for (const name of Object.keys(snapshot.os?.packages ?? {})) candidates.add(name);
        try {
          const vfsPath = cwd.startsWith('/mnt') ? (cwd.slice(4) || '/') : '/';
          for (const entry of await os.tree(vfsPath).list()) candidates.add(entry.name);
        } catch {}
        return [...candidates].filter(c => c.startsWith(token)).sort().slice(0, 12);
      },
      onSubmit: async raw => {
        const cmd = raw.trim();
        const beforePrompt = `${win.isLocal ? 'local' : 'shared'}:${cwd}$`;
        if (cmd === 'cd' || cmd.startsWith('cd ')) {
          const target = cmd.slice(2).trim() || '/mnt/shared';
          cwd = normalizeMountPath(cwd, target);
          term.appendBlock({ command: cmd, text: cwd, meta: 'cwd', promptLabel: beforePrompt });
          return;
        }
        if (win.isLocal) {
          const b = await ensureBranch();
          const res = await os.run(cmd, { cwd, mode: 'ephemeral', branch: b });
          if (res.cwd) cwd = res.cwd;
          term.appendBlock({
            command: cmd,
            text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
            error: !res.ok,
            meta: `local branch · pending ${b.pending.length}`,
            promptLabel: beforePrompt,
          });
          updatePublishBadge();
          return;
        }
        const res = await os.run(cmd, { cwd, mode: 'auto' });
        if (res.cwd) cwd = res.cwd;
        if (!res.ephemeral) await live.refresh();
        term.appendBlock({
          command: cmd,
          text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
          error: !res.ok,
          meta: res.ephemeral ? 'ephemeral · 0 facts' : 'shared fact',
          promptLabel: beforePrompt,
        });
      },
    });
    term.appendBlock({
      text: win.banner
        ? win.banner
        : win.isLocal
          ? '\x1b[36mxterm.js local-branch shell (0 shared log facts until Publish). Try: ls /mnt/shared, rg Edge /mnt/shared\x1b[0m'
          : '\x1b[33mxterm.js shared Wasm OS shell (read-only commands run ephemerally; writes commit atomically).\x1b[0m',
    });
    return {
      update() {},
      destroy() {
        term.destroy();
        if (branch) void branch.close().catch(() => {});
      },
    };
  }

  function mountTuiBody(win, body) {
    let keyBuf = '';
    let keyTimer = null;
    const flushRawKeys = async () => {
      if (!keyBuf) return;
      const chunk = keyBuf;
      keyBuf = '';
      clearTimeout(keyTimer);
      keyTimer = null;
      await jobFor(win).deliver(win.pid, { kind: 'stdin', data: chunk, step: true }).catch(() => {});
      await refreshFor(win);
    };
    const term = createTerminalWidget(body, {
      mode: 'tui',
      rawKeys: true,
      historyKey: `desktop-tui:${configuration.pageId}:${win.pid}`,
      placeholder: win.appName === 'tui-edit' || win.appName === 'kilo'
        ? 'Type directly in terminal (arrows, Ctrl+S save) or command (a <line>, open /mnt/shared/notes.txt, w)…'
        : 'Type directly in terminal or command (help, set k v, calc 6 * 7, count, theme cyan)…',
      prompt: () => `${win.pid}>`,
      onRawData: data => {
        if (!win.isLocal && !canWrite()) return;
        keyBuf += data;
        if (data.includes('\r') || data.includes('\n') || data.startsWith('\x1b') || data === '\x13' || data === '\x11') {
          void flushRawKeys();
        } else {
          clearTimeout(keyTimer);
          keyTimer = setTimeout(() => void flushRawKeys(), 120);
        }
      },
      onInterrupt: async () => {
        await jobFor(win).signal(win.pid, 'SIGINT', { step: true }).catch(() => {});
        await refreshFor(win);
      },
      onResize: ({ cols, rows }) => {
        if ((!win.isLocal && !canWrite()) || localFocusedId !== win.id) return;
        const cur = procOf(win)?.tty;
        if (cur && cur.cols === cols && cur.rows === rows) return;
        void jobFor(win).resize(win.pid, cols, rows, { step: true }).then(() => refreshFor(win)).catch(() => {});
      },
      onSubmit: async line => {
        await jobFor(win).deliver(win.pid, { kind: 'stdin', data: `${line}\n`, step: true });
        await refreshFor(win);
      },
    });
    let lastLen = -1;
    return {
      update() {
        const proc = procOf(win);
        if (!proc) return;
        const text = proc.stdout ?? '';
        if (text.length !== lastLen) {
          lastLen = text.length;
          term.setAnsiText(text);
        }
      },
      destroy() {
        clearTimeout(keyTimer);
        term.destroy();
      },
    };
  }

  function mountCanvasBody(win, body, shareBtn = null) {
    const cursorTopic = `os-canvas-cursor:${win.pid}`;
    let lastCursorSent = 0;
    let playTimer = null;
    let lastPlayKey = '';
    const actionLog = Array.isArray(win.initialActions) ? [...win.initialActions] : [];
    const cursorAc = new AbortController();
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    body.replaceChildren(host);
    const replayInto = async (targetLocal, actionsToReplay, labelSuffix) => {
      const appName = win.appName || 'canvas-paint';
      const launched = await launchProcApp(appName, { kind: 'canvas', forceLocal: targetLocal, initialActions: actionsToReplay });
      if (!launched?.pid) return;
      const targetJob = launched.isLocal ? localJob : os.job;
      for (const act of actionsToReplay) {
        await targetJob.deliver(launched.pid, { kind: 'message', data: act, step: true });
      }
      if (!launched.isLocal) await live.refresh();
      if (labelSuffix) {
        const winId = launched.isLocal ? `local-${launched.pid}` : `win-${launched.pid}`;
        const localWin = localWindows.get(winId);
        if (localWin) { localWin.title = `${appName}:${launched.pid} (${labelSuffix})`; syncWindows(); }
      }
    };
    if (shareBtn) {
      shareBtn.onclick = async () => {
        if (!canWrite()) return;
        shareBtn.disabled = true;
        try {
          await replayInto(false, [...actionLog], null);
        } catch (err) {
          console.error('[share local canvas failed]', err);
        } finally {
          shareBtn.disabled = false;
        }
      };
    }
    const view = createCanvasAppView(host, {
      appName: win.appName || 'canvas-paint',
      authorLabel: shortWho(),
      onCursor: cursor => {
        if (win.isLocal || !session.signals?.available) return;
        const now = Date.now();
        if (cursor && now - lastCursorSent < 45) return;
        lastCursorSent = now;
        void session.signals.send(cursorTopic, { from: tabId, label: shortWho(), cursor }).catch(() => {});
      },
      onAction: async action => {
        try {
          actionLog.push(action);
          await jobFor(win).deliver(win.pid, { kind: 'message', data: action, step: true });
          await refreshFor(win);
        } catch (err) {
          console.error('[canvas action failed]', win.pid, action?.type, err);
        }
      },
    });
    const scrubber = createHistoryScrubber(body, (frame, proc) => view.update(frame, proc), {
      onForkAt: async entry => {
        const replayActions = Array.isArray(entry.meta?.actions) ? entry.meta.actions : null;
        if (replayActions) {
          await replayInto(win.isLocal, replayActions, `forked @ step ${entry.step}`);
        } else {
          await forkProcWindow(win);
        }
      },
    });
    if (!win.isLocal && session.signals?.available) {
      void (async () => {
        try {
          for await (const sig of session.signals.subscribe({ topics: [cursorTopic], signal: cursorAc.signal })) {
            const p = sig?.payload;
            if (!p || p.from === tabId) continue;
            view.setRemoteCursor?.(p.from, p.label, p.cursor);
          }
        } catch {}
      })();
    }
    return {
      update() {
        const proc = procOf(win);
        if (shareBtn) shareBtn.hidden = !win.isLocal || !canWrite();
        if (proc?.frame && scrubber.record(proc.frame, proc, { actions: actionLog.slice() })) {
          view.update(proc.frame, proc);
        }
        // Fallback browser timer for autonomous life-sim Play mode (local sandbox or browser-only without agent).
        if (win.appName === 'life-sim' && proc?.status === 'waiting' && Number(proc.nextDeadlineMs) > 0 && (win.isLocal || canWrite())) {
          const playKey = `${proc.step}:${proc.nextDeadlineMs}`;
          if (playKey !== lastPlayKey) {
            lastPlayKey = playKey;
            clearTimeout(playTimer);
            const expectedStep = proc.step;
            const delay = win.isLocal ? 750 : Math.max(950, Number(proc.nextDeadlineMs) - Date.now() + 450);
            playTimer = setTimeout(async () => {
              const cur = procOf(win);
              if (document.visibilityState !== 'visible' || !cur || cur.step !== expectedStep || cur.status !== 'waiting' || !cur.nextDeadlineMs) return;
              await jobFor(win).deliver(win.pid, { kind: 'message', data: { action: 'tick' }, step: true }).catch(() => {});
              await refreshFor(win);
            }, delay);
          }
        } else if (playTimer) {
          clearTimeout(playTimer);
          playTimer = null;
          lastPlayKey = '';
        }
      },
      destroy() {
        clearTimeout(playTimer);
        cursorAc.abort();
        view.destroy?.();
      },
    };
  }

  function mountViewBody(win, body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    pad.style.flex = '1';
    const meta = document.createElement('div');
    meta.className = 'cterm-meta view-meta';
    const host = document.createElement('div');
    pad.append(meta, host);
    body.replaceChildren(pad);

    const renderer = createChronologView(host, {
      onAction: async ({ action, payload }) => {
        await jobFor(win).deliver(win.pid, { kind: 'message', data: { action, ...payload }, step: true });
        await refreshFor(win);
      },
    });
    const showFrame = (frame, proc) => {
      const ram = typeof proc?.ramRoot === 'string' ? proc.ramRoot.slice(11, 19) : '—';
      meta.textContent = `${frame.count ?? 0} rows · step ${frame.step ?? 0} · ram:${ram}`;
      renderer.update(frame);
    };
    const scrubber = createHistoryScrubber(body, showFrame);
    let lastSig = '';
    return {
      update() {
        const proc = procOf(win);
        if (!proc?.frame) return;
        const sig = `${proc.step ?? 0}:${proc.ramRoot ?? ''}:${proc.frame.count ?? 0}`;
        if (sig === lastSig) return;
        lastSig = sig;
        if (scrubber.record(proc.frame, proc)) showFrame(proc.frame, proc);
      },
      destroy() { renderer.destroy(); },
    };
  }

  function mountEditorBody(win, body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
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

    const area = document.createElement('textarea');
    area.className = 'code-area';
    area.value = [
      ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
      'const label: string = "Hello from Desktop Oxc Wasm!";',
      'document.body.innerHTML = `<h2 style="font-family:sans-serif;color:#0f172a">${label} (liveView=${typeof createLiveView})</h2>`;',
    ].join('\n');

    const status = document.createElement('div');
    status.className = 'cterm-meta';
    status.textContent = 'Direct VFS editor + in-browser /pkg/tendril-build (Oxc Wasm).';

    const preview = document.createElement('iframe');
    preview.hidden = true;
    preview.sandbox = 'allow-scripts allow-forms';
    preview.style.cssText = 'width:100%;height:78px;border:1px solid var(--line);border-radius:8px;background:#fff';

    loadBtn.onclick = async () => {
      const text = await os.file(pathIn.value.trim()).readText();
      area.value = text ?? '';
      status.textContent = `Loaded ${pathIn.value.trim()}`;
    };
    const saveCurrent = async () => {
      const p = pathIn.value.trim();
      await os.file(p).writeText(area.value, { mediaType: 'text/plain' });
      status.textContent = `Saved ${p}`;
    };
    saveBtn.onclick = () => void saveCurrent();
    buildBtn.onclick = async () => {
      buildBtn.disabled = true;
      status.textContent = 'Compiling with /pkg/tendril-build (Oxc Wasm)…';
      try {
        await saveCurrent();
        const p = pathIn.value.trim();
        const dir = p.slice(0, p.lastIndexOf('/')) || '/shared/app';
        const entry = p.slice(p.lastIndexOf('/') + 1) || 'page.tsx';
        await os.file(`${dir}/index.html`).writeText(
          '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>',
          { mediaType: 'text/html' },
        );
        await os.file(`${dir}/tendril.json`).writeText(
          JSON.stringify({ entry, html: 'index.html' }, null, 2),
          { mediaType: 'application/json' },
        );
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

    pad.append(row, area, status, preview);
    body.replaceChildren(pad);
    return { update() {}, destroy() {} };
  }

  function mountProcsBody(body) {
    const pad = document.createElement('div');
    pad.className = 'pane-pad';
    const table = document.createElement('table');
    table.className = 'proc-table';
    table.innerHTML = '<thead><tr><th>PID</th><th>Status</th><th>Step</th><th>Wait</th><th>Actions</th></tr></thead><tbody></tbody>';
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
          for (const val of [String(p.pid ?? '') + (p.isLocal ? ' (local)' : ''), String(p.status ?? ''), String(p.step ?? 0), String(p.waitReason ?? '—')]) {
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

  function syncWindows() {
    const all = [
      ...(snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false })),
      ...[...localWindows.values()].map(w => ({ ...w, isLocal: true })),
    ];
    const layout = localLayout;
    const focused = activeWindowId(all);
    desktop.classList.toggle('layout-focus', layout === 'focus');
    $('layout-toggle').textContent = layout === 'focus' ? 'Layout: Focus' : 'Layout: Split';
    if ($('follow-toggle')) $('follow-toggle').textContent = followPeers ? 'Follow: On' : 'Follow: Off';
    $('empty-hint').hidden = all.length > 0 && !forceTour;
    if ($('close-tour')) $('close-tour').hidden = all.length === 0;
    winCountEl.textContent = String(all.length);

    winListEl.replaceChildren(...all.map(win => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `win-nav-item ${win.isLocal ? 'local' : 'shared'}${win.id === focused ? ' active' : ''}`;
      btn.dataset.navWinId = win.id;
      const dot = document.createElement('span');
      dot.className = `win-nav-dot ${win.isLocal ? 'local' : 'shared'}`;
      const label = document.createElement('span');
      label.className = 'win-nav-label';
      label.textContent = win.title;
      btn.append(dot, label);
      btn.onclick = () => focusAnyWindow(win);
      return btn;
    }));

    const activeIds = new Set(all.map(w => w.id));
    for (const [id, entry] of mounted.entries()) {
      if (!activeIds.has(id)) {
        entry.controller.destroy?.();
        entry.el.remove();
        mounted.delete(id);
      }
    }

    for (const win of all) {
      let entry = mounted.get(win.id);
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
        const titleSpan = document.createElement('span');
        titleSpan.className = 'wm-title';
        titleSpan.textContent = win.title;
        const badge = document.createElement('span');
        badge.className = `wm-badge ${win.isLocal ? 'local' : 'shared'}`;
        badge.textContent = win.isLocal ? 'local' : 'shared';

        let publishBtn = null;
        if (win.isLocal && win.kind === 'terminal') {
          publishBtn = document.createElement('button');
          publishBtn.type = 'button';
          publishBtn.className = 'primary';
          publishBtn.hidden = true;
          publishBtn.dataset.action = 'publish';
        }
        let shareBtn = null;
        if (win.isLocal && win.kind === 'canvas') {
          shareBtn = document.createElement('button');
          shareBtn.type = 'button';
          shareBtn.className = 'primary';
          shareBtn.textContent = 'Share';
          shareBtn.title = 'Promote this local sandbox app into a shared multiplayer window';
          shareBtn.hidden = !canWrite();
          shareBtn.dataset.action = 'share';
        }
        let forkBtn = null;
        if ((win.kind === 'tui' || win.kind === 'canvas' || win.kind === 'view') && win.pid) {
          forkBtn = document.createElement('button');
          forkBtn.type = 'button';
          forkBtn.textContent = 'Fork';
          forkBtn.dataset.action = 'fork';
          forkBtn.title = 'O(1) CoW fork this live Wasm process into a new window';
          forkBtn.onclick = () => void forkProcWindow(win);
        }
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '×';
        closeBtn.dataset.action = 'close';
        closeBtn.onclick = () => {
          if (win.isLocal) {
            localWindows.delete(win.id);
            if (localFocusedId === win.id) localFocusedId = null;
            syncWindows();
            renderStatus();
          } else {
            void wmCommand('closeWindow', { id: win.id }).catch(() => {});
          }
        };

        titlebar.append(titleSpan, badge, ...(publishBtn ? [publishBtn] : []), ...(shareBtn ? [shareBtn] : []), ...(forkBtn ? [forkBtn] : []), closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller;
        if (win.kind === 'terminal') controller = mountShellBody(win, body, publishBtn);
        else if (win.kind === 'tui') controller = mountTuiBody(win, body);
        else if (win.kind === 'canvas') controller = mountCanvasBody(win, body, shareBtn);
        else if (win.kind === 'view') controller = mountViewBody(win, body);
        else if (win.kind === 'forks-gallery') {
          const pad = document.createElement('div');
          pad.className = 'pane-pad';
          body.replaceChildren(pad);
          const panel = mountPageForks({ root: pad, session, configuration });
          controller = { update() {}, destroy() { panel.close(); } };
        }
        else if (win.kind === 'agent-studio') controller = createAgentStudio(body, {
          os,
          wmCommand,
          getSnapshot: () => snapshot,
          shortWho,
          onRefresh: () => live.refresh(),
          onOpenFile: path => void openFileInWorkspace(path),
        });
        else if (win.kind === 'sqlite-studio') controller = createSqliteStudio(body, { os });
        else if (win.kind === 'git-viewer') controller = createGitViewer(body, { os });
        else if (win.kind === 'markdown-studio') controller = createMarkdownStudio(body, {
          os,
          initialPath: win.path || '/shared/notes.txt',
          onOpenInTuiEdit: snapshot.wm?.apps?.['tui-edit']
            ? async filePath => {
              const launched = await launchProcApp('tui-edit', { kind: 'tui', tty: { cols: 80, rows: 24, raw: true } });
              if (launched?.pid) await (launched.isLocal ? localJob : os.job).deliver(launched.pid, { kind: 'stdin', data: `open /mnt${filePath}\n`, step: true }).catch(() => {});
            }
            : null,
        });
        else if (win.kind === 'editor') controller = mountEditorBody(win, body);
        else controller = mountProcsBody(body);

        entry = { el, titleSpan, controller };
        mounted.set(win.id, entry);
      }

      entry.el.classList.toggle('focused', win.id === focused);
      entry.el.hidden = layout === 'focus' && win.id !== focused;
      entry.titleSpan.textContent = win.title;
      entry.controller.update?.(win);
    }
  }

  function renderStatus() {
    const statusEl = $('status');
    const signed = signedIn();
    const sandboxPill = $('sandbox-pill');
    if (sandboxPill) sandboxPill.hidden = canWrite();
    if (!signed && signInUrl) {
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren(a, ' · sandbox mode');
    } else {
      const procCount = Object.keys(snapshot.procs ?? {}).length + Object.keys(localProcs).length;
      const winCount = (snapshot.wm?.list?.length ?? 0) + localWindows.size;
      statusEl.textContent = `${shortWho()} · ${winCount} win · ${procCount} proc${procCount === 1 ? '' : 's'}`;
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

    $('open-studio').disabled = false;
    $('open-shared-shell').disabled = !canWrite();
    $('open-editor').disabled = !canWrite();
    $('layout-toggle').disabled = false;

    const lockBtn = $('demo-lock-toggle');
    const resetBtn = $('demo-reset');
    if (lockBtn && resetBtn) {
      lockBtn.hidden = !member;
      resetBtn.hidden = !member;
      lockBtn.textContent = snapshot.wm?.demoLock ? '🔒 Demo Locked' : '🔓 Demo Unlocked';
      lockBtn.classList.toggle('on', Boolean(snapshot.wm?.demoLock));
    }
  }

  async function launchProcApp(appName, { kind, tty = null, forceLocal = false, initialActions = null }) {
    const appSpec = snapshot.wm?.apps?.[appName];
    if (!appSpec) return null;
    forceTour = false;
    $('sidebar')?.classList.remove('dock-open');
    const prefix = appName.split('-')[0];
    const pid = `${prefix}-${crypto.randomUUID().slice(0, 5)}`;
    const isLocal = forceLocal || !canWrite();
    if (isLocal) {
      const id = `local-${pid}`;
      try {
        await localJob.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty });
        openLocalWorkspaceApp(id, `${appName}:${pid} (sandbox)`, kind, { appName, pid, ...(initialActions ? { initialActions } : {}) });
        return { pid, isLocal: true };
      } catch (err) {
        console.error('[sandbox launch failed]', appName, err);
        $('status').textContent = `Sandbox error: ${err?.message ?? err}`;
        return null;
      }
    }
    const id = `win-${pid}`;
    localFocusedId = id;
    await os.job.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty });
    await live.refresh();
    await wmCommand('openWindow', { id, title: `${appName}:${pid}`, kind, appName, pid });
    return { pid, isLocal: false };
  }

  async function launchDemoWorkspace() {
    forceTour = false;
    const apps = snapshot.wm?.apps ?? {};
    if (apps['canvas-paint']) {
      const launched = await launchProcApp('canvas-paint', { kind: 'canvas' });
      if (launched?.pid) {
        const job = launched.isLocal ? localJob : os.job;
        await job.deliver(launched.pid, { kind: 'message', data: { type: 'circle', x: 180, y: 150, r: 46, color: '#f59e0b', label: 'Chronolog' }, step: true }).catch(() => {});
        await job.deliver(launched.pid, { kind: 'message', data: { type: 'line', x1: 230, y1: 150, x2: 430, y2: 150, color: '#22d3ee', width: 3 }, step: true }).catch(() => {});
        if (!launched.isLocal) await live.refresh();
      }
    }
    if (apps['life-sim']) {
      const launched = await launchProcApp('life-sim', { kind: 'canvas' });
      if (launched?.pid) {
        const job = launched.isLocal ? localJob : os.job;
        await job.deliver(launched.pid, { kind: 'message', data: { type: 'pulsar' }, step: true }).catch(() => {});
        if (!launched.isLocal) await live.refresh();
      }
    }
    openLocalWorkspaceApp(`local-sh-${crypto.randomUUID().slice(0, 6)}`, 'shell (ephemeral local branch)', 'terminal');
  }

  function openLocalWorkspaceApp(id, title, kind, extra = {}) {
    localWindows.set(id, { id, title, kind, ...extra });
    localFocusedId = id;
    syncWindows();
    renderStatus();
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

  $('open-studio').onclick = () => {
    forceTour = false;
    if (!canWrite()) {
      openLocalWorkspaceApp('local-agent-studio', 'Agent Studio (Local Preview)', 'agent-studio');
      return;
    }
    const id = 'win-agent-studio';
    localFocusedId = id;
    void wmCommand('openWindow', { id, title: 'Agent Studio (Live Edits & Preview)', kind: 'agent-studio' });
  };
  $('open-data').onclick = () => void launchProcApp('data-explorer', { kind: 'view' });
  $('open-local-shell').onclick = () => {
    forceTour = false;
    const id = `local-sh-${crypto.randomUUID().slice(0, 6)}`;
    localWindows.set(id, { id, title: 'shell (ephemeral local branch)', kind: 'terminal' });
    localFocusedId = id;
    syncWindows();
    renderStatus();
  };
  $('open-shared-shell').onclick = () => {
    forceTour = false;
    const id = `sh-${crypto.randomUUID().slice(0, 6)}`;
    localFocusedId = id;
    void wmCommand('openWindow', { id, title: 'shell (os/desktop)', kind: 'terminal' });
  };
  $('open-tui').onclick = () => void launchProcApp('tui-repl', { kind: 'tui', tty: { cols: 80, rows: 24, raw: true } });
  $('open-tui-edit').onclick = () => void launchProcApp('tui-edit', { kind: 'tui', tty: { cols: 80, rows: 24, raw: true } });
  if ($('open-kilo')) $('open-kilo').onclick = () => void launchProcApp('kilo', { kind: 'tui', tty: { cols: 80, rows: 24, raw: true } });
  $('open-canvas').onclick = () => void launchProcApp('canvas-paint', { kind: 'canvas' });
  $('open-life').onclick = () => void launchProcApp('life-sim', { kind: 'canvas' });
  if ($('open-chip8')) $('open-chip8').onclick = () => void launchProcApp('chip8', { kind: 'canvas' });
  if ($('open-calc')) $('open-calc').onclick = () => void launchProcApp('calc-grid', { kind: 'canvas' });
  if ($('open-diagram')) $('open-diagram').onclick = () => void launchProcApp('canvas-diagram', { kind: 'canvas' });
  $('open-sqlite').onclick = () => { forceTour = false; openLocalWorkspaceApp('local-sqlite', 'SQLite Studio (/pkg/sqlite3)', 'sqlite-studio'); };
  $('open-git').onclick = () => { forceTour = false; openLocalWorkspaceApp('local-git', 'CAS Git Viewer (/shared/app)', 'git-viewer'); };
  $('open-markdown').onclick = () => { forceTour = false; void openFileInWorkspace('/shared/notes.txt'); };
  $('open-editor').onclick = () => {
    forceTour = false;
    const id = `ed-${crypto.randomUUID().slice(0, 6)}`;
    localFocusedId = id;
    void wmCommand('openWindow', { id, title: 'Code & Build (Oxc Wasm)', kind: 'editor', path: '/shared/app/page.tsx' });
  };
  const openForksGallery = () => {
    forceTour = false;
    $('sidebar')?.classList.remove('dock-open');
    openLocalWorkspaceApp('local-forks-gallery', 'Forks & Community Gallery', 'forks-gallery');
  };
  if ($('open-forks')) $('open-forks').onclick = openForksGallery;
  if ($('open-forks-dock')) $('open-forks-dock').onclick = openForksGallery;
  if ($('dock-toggle')) $('dock-toggle').onclick = () => $('sidebar')?.classList.toggle('dock-open');
  if ($('open-js-repl')) $('open-js-repl').onclick = () => {
    forceTour = false;
    $('sidebar')?.classList.remove('dock-open');
    openLocalWorkspaceApp(`local-js-${crypto.randomUUID().slice(0, 5)}`, 'QuickJS Shell (/pkg/js)', 'terminal', {
      banner: '\x1b[33mQuickJS-NG Wasm (/pkg/js). Try: js -e "console.log(6 * 7)"  or  echo "1+2" | js -i\x1b[0m',
    });
  };
  if ($('open-py-repl')) $('open-py-repl').onclick = () => {
    forceTour = false;
    $('sidebar')?.classList.remove('dock-open');
    openLocalWorkspaceApp(`local-py-${crypto.randomUUID().slice(0, 5)}`, 'Python Wasm Shell (/pkg/py)', 'terminal', {
      banner: '\x1b[32mPython Wasm (/pkg/py). Try: py -c "print([x*x for x in range(6)])"  or  echo "2+2" | py -i\x1b[0m',
    });
  };
  // Show live count of announced community forks on the topbar button.
  if (configuration?.page_url && $('open-forks')) {
    fetch(new URL('_tendril/forks', configuration.page_url), { credentials: 'same-origin', cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        const n = Array.isArray(data?.forks) ? data.forks.length : 0;
        if (n > 0 && $('open-forks')) $('open-forks').textContent = `🌿 Forks (${n})`;
      })
      .catch(() => {});
  }
  $('open-procs').onclick = () => {
    forceTour = false;
    openLocalWorkspaceApp('local-procs', 'Process Manager (procs)', 'procs');
  };
  $('layout-toggle').onclick = () => {
    localLayout = localLayout === 'focus' ? 'grid' : 'focus';
    syncWindows();
  };
  if ($('follow-toggle')) {
    $('follow-toggle').onclick = () => {
      followPeers = !followPeers;
      syncWindows();
    };
  }
  if ($('open-tour')) {
    $('open-tour').onclick = () => {
      forceTour = !forceTour;
      syncWindows();
    };
  }
  if ($('close-tour')) {
    $('close-tour').onclick = () => {
      forceTour = false;
      syncWindows();
    };
  }
  if ($('launch-demo')) $('launch-demo').onclick = () => void launchDemoWorkspace();
  if ($('tour-palette')) $('tour-palette').onclick = () => void openPalette();
  for (const card of document.querySelectorAll('[data-tour-launch]')) {
    card.addEventListener('click', () => {
      const target = card.getAttribute('data-tour-launch');
      if (target) $(`open-${target}`)?.click();
    });
  }
  if ($('demo-lock-toggle')) {
    $('demo-lock-toggle').onclick = () => void wmCommand('setDemoLock', { lockLiveApp: !snapshot.wm?.demoLock }).catch(() => {});
  }
  if ($('demo-reset')) {
    $('demo-reset').onclick = () => void wmCommand('resetDemo', {}).catch(() => {});
  }

  // --- Quick Command Palette (Ctrl+K / Cmd+K) & Ctrl/Cmd+1..9 window switcher ---
  const paletteEl = $('cmd-palette');
  const paletteInput = $('palette-input');
  const paletteList = $('palette-list');
  let paletteItems = [];
  let paletteIdx = 0;

  async function buildPaletteItems() {
    const items = [
      { cat: 'App', label: 'Agent Studio (Live Edits & Preview)', hint: 'shared', run: () => $('open-studio').click(), disabled: $('open-studio').disabled },
      { cat: 'App', label: 'SQLite Studio (/pkg/sqlite3)', hint: 'local', run: () => $('open-sqlite').click() },
      { cat: 'App', label: 'CAS Git History & Diff Viewer', hint: 'local', run: () => $('open-git').click() },
      { cat: 'App', label: 'Markdown & Code Split Preview', hint: 'local', run: () => $('open-markdown').click() },
      { cat: 'App', label: 'Data Explorer (chronolog-view/v1)', hint: 'wasm', run: () => $('open-data').click(), disabled: $('open-data').disabled },
      { cat: 'App', label: 'Local Branch Shell (xterm.js)', hint: '0 facts', run: () => $('open-local-shell').click() },
      { cat: 'App', label: 'Shared Shell (os/desktop)', hint: 'auto', run: () => $('open-shared-shell').click(), disabled: $('open-shared-shell').disabled },
      { cat: 'App', label: 'TUI REPL (Asyncify WASI)', hint: 'wasm', run: () => $('open-tui').click(), disabled: $('open-tui').disabled },
      { cat: 'App', label: 'TUI Edit (VT100 Editor)', hint: 'wasm', run: () => $('open-tui-edit').click(), disabled: $('open-tui-edit').disabled },
      { cat: 'App', label: 'Canvas Paint (O(1) CoW Fork)', hint: 'wasm', run: () => $('open-canvas').click(), disabled: $('open-canvas').disabled },
      { cat: 'App', label: 'Game of Life (Deterministic Canvas)', hint: 'wasm', run: () => $('open-life').click(), disabled: $('open-life').disabled },
      { cat: 'App', label: 'CHIP-8 Emulator (RLE1 Bitmap + Fork)', hint: 'wasm', run: () => $('open-chip8')?.click(), disabled: !$('open-chip8') || $('open-chip8').hidden || $('open-chip8').disabled },
      { cat: 'App', label: 'Calc Grid (Spreadsheet + Formulas)', hint: 'wasm', run: () => $('open-calc')?.click(), disabled: !$('open-calc') || $('open-calc').hidden || $('open-calc').disabled },
      { cat: 'App', label: 'Canvas Diagram (Nodes & Arrows)', hint: 'wasm', run: () => $('open-diagram')?.click(), disabled: !$('open-diagram') || $('open-diagram').hidden || $('open-diagram').disabled },
      { cat: 'App', label: 'Kilo Terminal Code Editor', hint: 'wasm', run: () => $('open-kilo')?.click(), disabled: !$('open-kilo') || $('open-kilo').hidden || $('open-kilo').disabled },
      { cat: 'App', label: 'Forks & Community Gallery (Name, Description & Public Link)', hint: 'forks', run: () => openForksGallery() },
      { cat: 'App', label: 'QuickJS Shell (/pkg/js)', hint: 'wasm', run: () => $('open-js-repl')?.click() },
      { cat: 'App', label: 'Python Wasm Shell (/pkg/py)', hint: 'wasm', run: () => $('open-py-repl')?.click() },
      { cat: 'App', label: 'Process Manager (procs)', hint: 'local', run: () => $('open-procs').click() },
      { cat: 'Demo', label: 'Launch Live Demo Workspace (Canvas + Life + Shell)', hint: '1-click', run: () => void launchDemoWorkspace() },
      { cat: 'Layout', label: `Switch Layout -> ${localLayout === 'focus' ? 'Split Grid' : 'Single Focus'}`, hint: 'local', run: () => $('layout-toggle').click() },
      { cat: 'Layout', label: `Toggle Peer Follow (${followPeers ? 'On' : 'Off'})`, hint: 'signals', run: () => $('follow-toggle')?.click() },
    ].filter(i => !i.disabled);

    const allWins = [
      ...(snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false })),
      ...[...localWindows.values()].map(w => ({ ...w, isLocal: true })),
    ];
    allWins.forEach((w, idx) => {
      items.push({ cat: 'Window', label: w.title, hint: idx < 9 ? `Alt+${idx + 1}` : w.kind, run: () => focusAnyWindow(w) });
    });

    try {
      const files = await os.tree('/shared').walk(3);
      for (const f of files) {
        if (f.kind === 'file') {
          items.push({ cat: 'File', label: f.path, hint: `${f.size} B`, run: () => void openFileInWorkspace(f.path) });
        }
      }
    } catch {}
    return items;
  }

  function renderPalette() {
    const q = paletteInput.value.trim().toLowerCase();
    const filtered = q
      ? paletteItems.filter(i => `${i.cat} ${i.label} ${i.hint}`.toLowerCase().includes(q))
      : paletteItems;
    paletteIdx = Math.max(0, Math.min(paletteIdx, filtered.length - 1));
    paletteList.replaceChildren(...filtered.slice(0, 24).map((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `palette-item${idx === paletteIdx ? ' selected' : ''}`;
      const cat = document.createElement('span');
      cat.className = 'palette-cat';
      cat.textContent = item.cat;
      const lbl = document.createElement('span');
      lbl.textContent = item.label;
      const hint = document.createElement('span');
      hint.className = 'palette-hint';
      hint.textContent = item.hint;
      btn.append(cat, lbl, hint);
      btn.onclick = () => { closePalette(); item.run(); };
      return btn;
    }));
  }

  async function openPalette() {
    paletteEl.hidden = false;
    paletteInput.value = '';
    paletteIdx = 0;
    paletteItems = await buildPaletteItems();
    renderPalette();
    paletteInput.focus();
  }

  function closePalette() {
    paletteEl.hidden = true;
  }

  $('open-palette').onclick = () => void openPalette();
  paletteEl.addEventListener('click', ev => { if (ev.target === paletteEl) closePalette(); });
  paletteInput.addEventListener('input', () => { paletteIdx = 0; renderPalette(); });
  paletteInput.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') { ev.preventDefault(); closePalette(); return; }
    const buttons = paletteList.querySelectorAll('.palette-item');
    if (ev.key === 'ArrowDown') { ev.preventDefault(); paletteIdx = Math.min(buttons.length - 1, paletteIdx + 1); renderPalette(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); paletteIdx = Math.max(0, paletteIdx - 1); renderPalette(); }
    else if (ev.key === 'Enter' && buttons[paletteIdx]) { ev.preventDefault(); buttons[paletteIdx].click(); }
  });

  window.addEventListener('keydown', ev => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      if (paletteEl.hidden) void openPalette();
      else closePalette();
      return;
    }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && /^[1-9]$/u.test(ev.key)) {
      const idx = Number(ev.key) - 1;
      const allWins = [
        ...(snapshot.wm?.list ?? []).map(w => ({ ...w, isLocal: false })),
        ...[...localWindows.values()].map(w => ({ ...w, isLocal: true })),
      ];
      if (allWins[idx]) {
        ev.preventDefault();
        focusAnyWindow(allWins[idx]);
      }
    }
  });

  const live = createLiveView(session, derive, {
    onError(err) { $('status').textContent = `Sync error: ${err?.message ?? err}`; },
  });
  live.subscribe(snap => {
    if (snap?.value) {
      snapshot = snap.value;
      syncWindows();
      renderInbox();
      renderStatus();
      const wantAutoDemo = Boolean(configuration.params?.demoMode) || new URLSearchParams(location.search).get('demo') === '1';
      if (wantAutoDemo && !autoDemoStarted && Object.keys(snapshot.wm?.apps ?? {}).length > 0 && (snapshot.wm?.list?.length ?? 0) === 0 && localWindows.size === 0) {
        autoDemoStarted = true;
        void launchDemoWorkspace();
      }
    }
  });

  session.onStatus?.(st => {
    member = Boolean(st?.canAuthor);
    renderStatus();
  });

  if (session.extensions?.call) {
    session.extensions.call('name.state', []).then(state => {
      names = state;
      renderStatus();
    }).catch(() => {});
  }
  syncWindows();
  renderInbox();
  renderStatus();
  await live.refresh();
};

void boot().catch(err => {
  const el = $('status');
  if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
});
