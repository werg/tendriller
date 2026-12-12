import { connectLocalApps, mountLocalApp } from './local-apps.mjs';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createOsBridge } from '@tendriller/core/os-bridge';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { createCodeEditor } from '@tendriller/kit/helpers/code-editor';
import { installNpmPackage, installPypiPackage } from '@tendriller/kit/helpers/pkg-registry';
import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { closeDesktopDock, mountDesktopDock } from './dock.mjs';
import { desktopProcessViews } from './process-views.mjs';
import { mountProcessScrubber } from './scrubber.mjs';
import { renderDesktopInbox } from './inbox.mjs';
import { createAgentStudio } from './agent-studio.mjs';
import { createFileExplorer, createGitViewer, createMarkdownStudio, createPackageManager, createSqliteStudio } from './workspace-apps.mjs';

const $ = id => document.getElementById(id);
const OS_TOPIC = 'os/desktop';
const PROCS_TOPIC = 'procs';
const bytesToBase64 = bytes => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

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
  let administrator = false;
  let publicWorkspace = false;
  let anonymousWrite = false;
  let member = Boolean(session.status?.canAuthor);
  let snapshot = {
    wm: { appRevision: 1, windows: {}, list: [], apps: {}, proposals: {}, proposalList: [] },
    os: null,
    procs: {},
    mail: [],
    sudo: [],
  };
  const signedIn = () => member || Boolean(names?.signedIn);
  const canWrite = () => signedIn() ? (member || names?.mode === 'guest' || anonymousWrite) : anonymousWrite;
  const shortWho = () => (names?.name || names?.account || (anonymousWrite ? `guest-${tabId.slice(0, 4)}` : tabId)).slice(0, 14);

  // Unified bidirectional Tendriller <-> chronolog-os bridge
  const os = createOsBridge(session, {
    topic: OS_TOPIC,
    procTopic: PROCS_TOPIC,
    vfsTopic: 'vfs',
    writeTopics: ['mail', 'sudo'],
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

  async function submitLocalProcBatch(updates, pid = null, allowStep = true) {
    const branch = await ensureLocalSandboxBranch();
    const runBatch = async batch => {
      const res = await branch.submit({ updates: batch });
      if (!res.accepted) {
        const reason = res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? 'local_proc_refused';
        throw new Error(reason);
      }
      const nextProcs = res.states?.[PROCS_TOPIC]?.procs
        ?? (await branch.query(PROCS_TOPIC, { query: 'list', arguments: {} }).catch(() => null))?.procs;
      if (nextProcs) localProcs = nextProcs;
      return res;
    };
    const res = await runBatch(updates);
    if (pid && allowStep) {
      for (let i = 0; i < 8 && localProcs[pid]?.status === 'yielded'; i++) {
        await runBatch([{ topic: PROCS_TOPIC, command: 'step', input: { command: 'step', arguments: { pid } } }]);
      }
    }
    syncWindows();
    renderStatus();
    return res;
  }

  async function submitLocalProc(command, args) {
    return submitLocalProcBatch(
      [{ topic: PROCS_TOPIC, command, input: { command, arguments: args } }],
      args?.pid ?? null,
      command !== 'fork',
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
    ], null, false).catch(() => {}),
    deliverBatch: (pid, items) => submitLocalProcBatch(
      items.map(({ kind = 'message', data, step = true }) => ({
        topic: PROCS_TOPIC,
        command: 'deliver',
        input: { command: 'deliver', arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step } },
      })),
      pid,
      true,
    ),
    signal: (pid, signal = 'SIGINT', { step = true } = {}) => submitLocalProc('signal', { pid, signal, step }),
    resize: (pid, cols, rows, { step = true } = {}) => submitLocalProc('resize', { pid, cols, rows, step }),
    kill: pid => submitLocalProc('signal', { pid, signal: 'SIGKILL', step: true }),
  };

  const procOf = win => (win?.isLocal ? localProcs[win.pid] : snapshot.procs?.[win?.pid]);
  const jobFor = win => (win?.isLocal ? localJob : os.job);
  async function refreshProc(win) {
    if (!win || win.isLocal) return;
    const readOne = async () => {
      const view = await session.readView();
      try {
        return await view.query(PROCS_TOPIC, { query: 'get', pid: win.pid }).catch(() => null);
      } finally {
        view.release?.();
      }
    };
    let proc = await readOne();
    for (let i = 0; i < 4 && proc?.status === 'yielded' && canWrite(); i++) {
      await os.job.step(win.pid).catch(() => {});
      proc = await readOne();
    }
    if (proc && typeof proc === 'object') {
      snapshot.procs = { ...snapshot.procs, [win.pid]: proc };
      mounted.get(win.id)?.controller?.update?.();
      return;
    }
    await live.refresh();
  }
  const refreshFor = win => (win?.isLocal ? Promise.resolve() : refreshProc(win));

  const desktop = $('desktop');
  const winListEl = $('win-list');
  const winCountEl = $('win-count');
  const presenceEl = $('presence-list');
  const inboxEl = $('inbox-list');
  const inboxCountEl = $('inbox-count');

  async function derive(view) {
    const [wmRaw, osState, procState, mail, sudo, db] = await Promise.all([
      view.query('wm', { query: 'wm', arguments: {} }).catch(() => null),
      view.query(OS_TOPIC, { query: 'environment' }).catch(() => null),
      view.query(PROCS_TOPIC, { query: 'list', arguments: {} }).catch(() => null),
      view.query('mail', null).catch(() => null),
      view.query('sudo', null).catch(() => null),
      view.query('db', null).catch(() => null),
    ]);
    const wm = wmRaw ?? { appRevision: 1, windows: {}, list: [], apps: {}, proposals: {}, proposalList: [] };
    return { wm, os: osState, procs: procState?.procs ?? {}, mail: mail?.messages?.slice(-16).reverse() ?? [],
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
    if ((snapshot.mail.length > 0 || snapshot.sudo.length > 0) && $('room-drawer')) {
      $('room-drawer').open = true;
    }
  };

  const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } });
  async function submitShared(updates) {
    const op = await session.submit({ domain: 'os', attest: true, updates });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'Shared update refused.');
    await live.refresh();
  }

  async function submitProcAndWindow(procCmd, windowArgs) {
    try {
      await submitShared([procCmd, command('wm', 'openWindow', windowArgs)]);
    } catch (err) {
      if (!String(err?.message ?? err).includes('CROSS_DOMAIN_WRITE')) throw err;
      await submitShared([procCmd]);
      await wmCommand('openWindow', windowArgs);
    }
  }

  async function wmCommand(name, args) {
    const op = await session.command(name, args, { operationId: `wm.${name}.${crypto.randomUUID()}` });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'wm_refused');
    await live.refresh();
  }

  async function forkProcWindow(win, step = null) {
    if (!win.pid || (!win.isLocal && !canWrite())) return;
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
    const pid = `${win.pid.slice(0, 40)}-s${crypto.randomUUID().slice(0, 5)}`;
    localFocusedId = `win-${pid}`;
    await session.extensions.call('sandbox.shareDesktopProcess', [{ sourcePid: win.pid, window: {
      pid, appName: win.appName, kind: win.kind, title: `${win.appName || win.kind} · shared copy`,
    } }]);
    await live.refresh();
  }

  const scrubberFor = (win, body, render) => mountProcessScrubber(body, {
    render, forkAt: entry => forkProcWindow(win, entry), canFork: () => win.isLocal || canWrite(), onError: reportError,
  });

  const { mountTuiBody, mountCanvasBody, mountViewBody } = desktopProcessViews({
    session, pageId: configuration.pageId, tabId, shortWho, canWrite, isFocused: id => localFocusedId === id, procOf, jobFor, refreshFor, scrubberFor,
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

  // Live human & agent presence via os.presence (session.signals — 0 log facts!)
  os.presence.subscribe(peers => {
    const visible = peers.filter(p => p.from !== tabId || p.kind === 'agent');
    remotePeerCount = visible.length;
    updateRoomPills();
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

  function revealWindow(id, { focusInput = false } = {}) {
    const entry = mounted.get(id);
    if (!entry?.el) return;
    entry.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (focusInput) entry.controller?.focus?.();
  }

  function focusAnyWindow(win) {
    localFocusedId = win.id;
    os.presence.announce('focused', { label: shortWho(), path: win.id, summary: win.title });
    syncWindows();
    revealWindow(win.id, { focusInput: win.kind === 'terminal' });
  }

  function mountShellBody(win, body) {
    let cwd = '/mnt/shared';
    const branch = win.isLocal ? ensureLocalSandboxBranch() : null;
    const quickBar = document.createElement('div');
    quickBar.className = 'shell-quickbar';
    const quickLabel = document.createElement('span');
    quickLabel.textContent = 'Try:';
    quickBar.append(quickLabel);
    const termHost = document.createElement('div');
    termHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    body.replaceChildren(quickBar, termHost);
    const term = createTerminalWidget(termHost, {
      mode: 'shell',
      historyKey: `desktop-shell:${configuration.pageId}:${win.isLocal ? 'local' : 'shared'}`,
      placeholder: win.isLocal ? 'Private Sandbox shell…' : 'Shared Workspace shell…',
      prompt: () => `${win.isLocal ? 'local' : 'shared'}:${cwd}$`,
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
      onSubmit: async raw => {
        const cmd = raw.trim();
        const beforePrompt = `${win.isLocal ? 'local' : 'shared'}:${cwd}$`;
        if (cmd === 'cd' || cmd.startsWith('cd ')) {
          const target = cmd.slice(2).trim() || '/mnt/shared';
          cwd = normalizeMountPath(cwd, target);
          term.appendBlock({ command: cmd, text: cwd, meta: 'cwd', promptLabel: beforePrompt });
          return;
        }
        // Native browser-bridge `npm install <pkg...>` & `pip install <pkg...>` straight into CAS VFS!
        const npmMatch = /^npm\s+(?:i|install|add)\s+(.+)$/u.exec(cmd);
        if (npmMatch) {
          const specs = npmMatch[1].split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
          if (specs.length === 0) {
            term.appendBlock({ command: cmd, text: 'Usage: npm install <package> [package2 ...]', error: true, meta: 'npm', promptLabel: beforePrompt });
            return;
          }
          const lines = [];
          let failed = false;
          for (const spec of specs) {
            try {
              const info = await installNpmPackage(os, spec);
              lines.push(`\x1b[32m+ ${info.name}@${info.version}\x1b[0m (${info.fileCount} files, ${(info.totalBytes / 1024).toFixed(1)} KiB -> /mnt/shared/node_modules/${info.name})`);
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
        const pipMatch = /^pip3?\s+install\s+(.+)$/u.exec(cmd);
        if (pipMatch) {
          const specs = pipMatch[1].split(/\s+/u).filter(tok => tok && !tok.startsWith('-'));
          if (specs.length === 0) {
            term.appendBlock({ command: cmd, text: 'Usage: pip install <package> [package2 ...]', error: true, meta: 'pip', promptLabel: beforePrompt });
            return;
          }
          const lines = [];
          let failed = false;
          for (const spec of specs) {
            try {
              const info = await installPypiPackage(os, spec);
              const mod = info.name.toLowerCase().replace(/-/gu, '_');
              lines.push(`\x1b[32m+ ${info.name}==${info.version}\x1b[0m (${info.fileCount} files, ${(info.totalBytes / 1024).toFixed(1)} KiB -> ${info.sitePackages})`);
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
        // Ergonomic aliases (`node` -> `/pkg/js`, `python`/`python3` -> `/pkg/py`) + auto module env!
        let execCmd = cmd;
        if (/^node(?:\s|$)/u.test(execCmd)) execCmd = `js${execCmd.slice(4)}`;
        else if (/^python3?(?:\s|$)/u.test(execCmd)) execCmd = `py${execCmd.replace(/^python3?/u, '')}`;
        const extraEnv = {};
        if (/\b(?:js|node)\b/u.test(cmd)) {
          const mapText = await os.file('/shared/.chronolog/js-modules.json').readText().catch(() => null);
          if (mapText && mapText.trim().startsWith('{')) extraEnv.CHRONOLOG_JS_MODULES = mapText.trim();
        }
        if (/\b(?:py|python|python3)\b/u.test(cmd)) {
          extraEnv.PYTHONPATH = '/mnt/shared/.venv/site-packages';
        }
        const envOpt = Object.keys(extraEnv).length ? extraEnv : null;

        if (win.isLocal) {
          const res = await os.run(execCmd, { cwd, env: envOpt, mode: 'ephemeral', branch });
          if (res.cwd) cwd = res.cwd;
          term.appendBlock({
            command: cmd,
            text: res.accepted ? (`${res.stdout}${res.stderr}` || '(ok)') : (res.reason ?? 'refused'),
            error: !res.ok,
            meta: 'Private Sandbox',
            promptLabel: beforePrompt,
          });
          return;
        }
        const res = await os.run(execCmd, { cwd, env: envOpt, mode: 'auto' });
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
    const starterCmds = win.title.includes('QuickJS')
      ? ['js -e "console.log(6 * 7)"', 'npm install marked', 'node -e "import { marked } from \'marked\'; console.log(marked(\'# Hi\'))"']
      : win.title.includes('Python')
        ? ['py -c "print([x*x for x in range(6)])"', 'pip install asciichartpy', 'py -c "import asciichartpy as a; print(a.plot([1,4,2,7,5,9], {\'height\':4}))"']
        : ['npm install marked', 'pip install asciichartpy', 'rg Wasm /mnt/shared', 'sqlite3 --version', 'ls /mnt/shared'];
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
          : '\x1b[33mShared Workspace · file edits & npm/pip installs sync live to everyone here.\x1b[0m',
    });
    return {
      focus: () => term.focus(),
      runCommand: cmd => void term.runCommand(cmd),
      update() {},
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
      'document.body.innerHTML = `<h2 style="font-family:sans-serif;color:#0f172a">${label} (liveView=${typeof createLiveView})</h2>`;',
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
    preview.style.cssText = 'width:100%;height:84px;border:1px solid var(--deck-line);border-radius:8px;background:#fff';

    const saveCurrent = async () => {
      const p = pathIn.value.trim();
      await os.file(p).writeText(codeEditor.getValue(), { mediaType: 'text/plain' });
      status.textContent = `Saved ${p}`;
    };
    const codeEditor = createCodeEditor(editorHost, {
      value: initialCode,
      language: pathIn.value,
      onSave: () => void saveCurrent().catch(reportError),
    });

    loadBtn.onclick = async () => {
      const p = pathIn.value.trim();
      const text = await os.file(p).readText();
      codeEditor.setLanguage(p);
      codeEditor.setValue(text ?? '');
      status.textContent = `Loaded ${p}`;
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
          { path: p, text: codeEditor.getValue(), mediaType: 'text/plain' },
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
        if (typeof os.writeFiles === 'function') {
          await os.writeFiles(filesToWrite);
        } else {
          for (const f of filesToWrite) await os.file(f.path).writeText(f.text, { mediaType: f.mediaType });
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
    return { focus: () => codeEditor.focus(), update() {}, destroy() { codeEditor.destroy(); } };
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
    $('layout-toggle').textContent = layout === 'focus' ? 'Layout: Focus' : 'Layout: Split';
    if ($('follow-toggle')) $('follow-toggle').textContent = followPeers ? 'Follow: On' : 'Follow: Off';
    $('empty-hint').hidden = all.length > 0 && !forceTour;
    if ($('close-tour')) $('close-tour').hidden = true;
    winCountEl.textContent = String(all.length);
    if ($('workspace-inspector').open) renderInspector(all.find(w => w.id === focused));

    const navSig = `${focused ?? ''}|${stageOrder.join(',')}|${all.map(w => `${w.id}:${w.isLocal ? 'L' : 'S'}:${w.title}`).join('\n')}`;
    if (navSig !== lastNavSig) {
      lastNavSig = navSig;
      const tabBar = $('window-tabs');
      if (tabBar) {
        if (!all.length) {
          const empty = document.createElement('span');
          empty.className = 'wtab-empty';
          empty.textContent = 'No windows open yet — pick an app or click Enter Live Computer';
          tabBar.replaceChildren(empty);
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
            const dot = document.createElement('span');
            dot.className = `wtab-dot ${win.isLocal ? 'local' : 'shared'}`;
            const label = document.createElement('span');
            label.textContent = win.title;
            tab.append(dot, label);
            tab.onclick = () => focusAnyWindow(win);
            return tab;
          }));
        }
      }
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
    }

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
        titlebar.draggable = true;
        titlebar.title = 'Drag onto another pane to swap · double-click to maximize';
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
        titleSpan.textContent = win.title;
        const badge = document.createElement('span');
        badge.className = `wm-badge ${win.isLocal ? 'local' : 'shared'}`;
        badge.textContent = win.isLocal && win.kind === 'local-app' ? 'Local app' : win.isLocal && !['sqlite-studio', 'agent-studio', 'markdown-studio', 'git-viewer', 'file-explorer', 'packages', 'forks-gallery', 'procs'].includes(win.kind) ? 'Private Sandbox' : 'Shared Workspace';

        let shareBtn = null;
        let forkBtn = null;
        if (win.pid) {
          forkBtn = document.createElement('button');
          forkBtn.type = 'button';
          forkBtn.textContent = 'Split App';
          forkBtn.dataset.action = 'fork';
          forkBtn.title = 'Open a separate copy of this running app';
          forkBtn.onclick = () => void forkProcWindow(win).catch(reportError);
          if (win.isLocal) {
            shareBtn = document.createElement('button');
            shareBtn.type = 'button';
            shareBtn.className = 'primary';
            shareBtn.textContent = 'Share App';
            shareBtn.title = 'Copy this running app into the Shared Workspace';
            shareBtn.dataset.action = 'share';
            shareBtn.onclick = async () => {
              shareBtn.disabled = true;
              try { await shareProcWindow(win); }
              catch (error) { reportError(error); }
              finally { shareBtn.disabled = false; }
            };
          }
        }
        const wideBtn = document.createElement('button');
        wideBtn.type = 'button';
        wideBtn.textContent = '↔';
        wideBtn.dataset.action = 'wide';
        wideBtn.title = 'Expand window across full width (or restore)';
        wideBtn.onclick = () => {
          localFocusedId = win.id;
          if (localLayout === 'focus') {
            localLayout = 'grid';
            el.classList.add('wide');
          } else {
            el.classList.toggle('wide');
          }
          syncWindows();
          requestAnimationFrame(() => mounted.get(win.id)?.controller?.fit?.());
        };
        const maxBtn = document.createElement('button');
        maxBtn.type = 'button';
        maxBtn.textContent = '⤢';
        maxBtn.dataset.action = 'maximize';
        maxBtn.title = 'Maximize window to fill the computer deck (or restore split view)';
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
        closeBtn.onclick = () => {
          if (win.isLocal) {
            localWindows.delete(win.id);
            if (localFocusedId === win.id) localFocusedId = null;
            syncWindows();
            renderStatus();
          } else {
            void wmCommand('closeWindow', { id: win.id }).catch(reportError);
          }
        };

        titlebar.append(titleSpan, badge, ...(shareBtn ? [shareBtn] : []), ...(forkBtn ? [forkBtn] : []), wideBtn, maxBtn, closeBtn);
        const body = document.createElement('div');
        body.className = 'wm-body';
        el.append(titlebar, body);
        desktop.append(el);

        let controller;
        if (win.isLocal && win.kind === 'local-app') {
          el.dataset.localApp = win.app.id;
          controller = mountLocalApp(body, win, () => {
            if (localFocusedId !== win.id) focusAnyWindow(win);
          });
        }
        else if (win.kind === 'terminal') controller = mountShellBody(win, body);
        else if (win.kind === 'tui') controller = mountTuiBody(win, body);
        else if (win.kind === 'canvas') controller = mountCanvasBody(win, body);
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
        else if (win.kind === 'sqlite-studio') {
          const studio = createSqliteStudio(body, { session, canWrite });
          controller = { ...studio, update: () => studio.update(snapshot.dbRoot) };
        }
        else if (win.kind === 'git-viewer') controller = createGitViewer(body, { os });
        else if (win.kind === 'packages') controller = createPackageManager(body, {
          os,
          getSnapshot: () => snapshot,
          canWrite,
          onRunCommand: cmd => {
            const id = `local-sh-${crypto.randomUUID().slice(0, 6)}`;
            openLocalWorkspaceApp(id, 'Private Shell', 'terminal');
            setTimeout(() => mounted.get(id)?.controller?.runCommand?.(cmd), 120);
          },
          onLaunchApp: (name, kind) => void launchProcApp(name, {
            kind,
            ...(kind === 'tui' ? { tty: { cols: 72, rows: 16, raw: true } } : {}),
            ...(name === 'pi' ? { args: ['pi', '/mnt/shared'] } : {}),
            ...(name === 'kilo' ? { args: ['kilo', '/mnt/shared/notes.txt'] } : {}),
          }),
        });
        else if (win.kind === 'file-explorer') controller = createFileExplorer(body, {
          os,
          canWrite,
          onOpenMarkdown: path => void openFileInWorkspace(path),
          onOpenInKilo: snapshot.wm?.apps?.kilo
            ? async filePath => {
              const clean = filePath.startsWith('/mnt/') ? filePath : `/mnt${filePath.startsWith('/') ? '' : '/'}${filePath}`;
              await launchProcApp('kilo', { kind: 'tui', tty: { cols: 72, rows: 15, raw: true }, args: ['kilo', clean] });
            }
            : null,
        });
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

        entry = { el, titleSpan, controller, shareBtn, forkBtn, wideBtn, maxBtn };
        mounted.set(win.id, entry);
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
      if (entry.maxBtn) {
        entry.maxBtn.textContent = layout === 'focus' ? '⤡' : '⤢';
        entry.maxBtn.title = layout === 'focus' ? 'Restore split layout' : 'Maximize window to fill the computer deck';
      }
      if (entry.wideBtn) entry.wideBtn.hidden = layout === 'focus' || narrowViewport;
      entry.titleSpan.textContent = win.title;
      const proc = procOf(win);
      if (entry.shareBtn) entry.shareBtn.hidden = !publicWorkspace || !canWrite() || !proc?.checkpointRoot || Boolean(proc.httpRequest);
      if (entry.forkBtn) entry.forkBtn.disabled = (!win.isLocal && !canWrite()) || !proc?.checkpointRoot;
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
  let scopeChosen = false;
  const syncScopeButtons = () => {
    const scope = $('app-scope');
    const isShared = scope.value === 'shared';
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

  let remotePeerCount = 0;
  function updateRoomPills() {
    const sharedCount = snapshot.wm?.list?.length ?? 0;
    const heroBadge = $('hero-room-badge');
    if (heroBadge) {
      const online = remotePeerCount + 1;
      heroBadge.textContent = sharedCount > 0
        ? `${sharedCount} SHARED LIVE · ${online} ONLINE`
        : `${online} ONLINE · READY`;
    }
    const roomPill = $('room-pill');
    if (roomPill) {
      if (canWrite()) {
        roomPill.className = '';
        roomPill.textContent = anonymousWrite && !signedIn()
          ? `● Open Shared Room · ${remotePeerCount + 1} online`
          : `● Shared Room · ${remotePeerCount + 1} online`;
      } else if (signInUrl) {
        roomPill.className = 'local';
        const a = document.createElement('a');
        a.href = signInUrl; a.textContent = 'Sign in';
        roomPill.replaceChildren('● Private Sandbox · ', a, ' to share');
      } else {
        roomPill.className = 'local';
        roomPill.textContent = '● Private Sandbox';
      }
    }
  }

  function renderStatus() {
    const statusEl = $('status');
    const signed = signedIn();
    const sandboxPill = $('sandbox-pill');
    if (sandboxPill) sandboxPill.hidden = canWrite();
    if (!canWrite() && !signed && signInUrl) {
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren(a, ' to join the Shared Workspace');
    } else if (!signed && anonymousWrite && signInUrl) {
      const procCount = Object.keys(snapshot.procs ?? {}).length + Object.keys(localProcs).length;
      const winCount = (snapshot.wm?.list?.length ?? 0) + localWindows.size;
      const a = document.createElement('a');
      a.href = signInUrl; a.textContent = 'Sign in'; a.style.color = 'var(--accent)';
      statusEl.replaceChildren(`Open Guest · ${winCount} win · ${procCount} proc${procCount === 1 ? '' : 's'} · `, a);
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
    bindAppBtn('open-pi', 'pi');

    $('open-studio').disabled = false;
    $('open-shared-shell').disabled = !canWrite();
    const scope = $('app-scope');
    scope.querySelector('[value=shared]').disabled = !canWrite();
    if (!scopeChosen || !canWrite()) scope.value = canWrite() ? 'shared' : 'private';
    syncScopeButtons();
    updateRoomPills();
    $('open-editor').disabled = !canWrite();
    $('layout-toggle').disabled = false;

    const lockBtn = $('demo-lock-toggle');
    const resetBtn = $('demo-reset');
    if (lockBtn && resetBtn) {
      lockBtn.hidden = !administrator;
      resetBtn.hidden = !administrator;
      lockBtn.textContent = snapshot.wm?.demoLock ? '🔒 Demo Locked' : '🔓 Demo Unlocked';
      lockBtn.classList.toggle('on', Boolean(snapshot.wm?.demoLock));
    }
  }

  async function launchProcApp(appName, { kind, tty = null, args = [], forceLocal = false }) {
    const appSpec = snapshot.wm?.apps?.[appName];
    if (!appSpec) return null;
    forceTour = false;
    closeDesktopDock();
    const prefix = appName.split('-')[0];
    const pid = `${prefix}-${crypto.randomUUID().slice(0, 5)}`;
    const isLocal = forceLocal || !canWrite() || $('app-scope').value === 'private';
    if (isLocal) {
      const id = `local-${pid}`;
      try {
        await localJob.spawn({ pid, descriptorRef: appSpec.descriptorRef, tty, args });
        openLocalWorkspaceApp(id, appName, kind, { appName, pid });
        return { pid, isLocal: true };
      } catch (err) {
        console.error('[sandbox launch failed]', appName, err);
        $('status').textContent = `Sandbox error: ${err?.message ?? err}`;
        return null;
      }
    }
    const id = `win-${pid}`;
    localFocusedId = id;
    try {
      await submitProcAndWindow(
        command(PROCS_TOPIC, 'spawn', {
          pid,
          descriptorRef: appSpec.descriptorRef,
          lifecycle: 'resident',
          ...(tty ? { tty } : {}),
          ...(args.length ? { args } : {}),
          halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 12_000_000, quantumFuel: 6_000_000 },
          permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
          entry: '_start',
          wasi: true,
        }),
        { id, title: appName, kind, appName, pid },
      );
      return { pid, isLocal: false };
    } catch (err) {
      console.error('[shared launch failed]', appName, err);
      reportError(err);
      return null;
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

  const localApps = connectLocalApps({
    page: configuration.pageId || configuration.applicationId,
    open(...args) {
      forceTour = false;
      if (args[3].source) localLayout = 'grid';
      openLocalWorkspaceApp(...args);
    },
    windows: allWindows, focus: focusAnyWindow,
  });
  if (new URLSearchParams(location.search).get('demo') === 'history') void localApps.demo();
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
  mountDesktopDock({ configuration, os, canWrite, launchProcApp, launchDemoWorkspace,
    wmCommand, openLocalWorkspaceApp, openFileInWorkspace, focusAnyWindow, syncWindows, reportError,
    getTour: () => forceTour, setTour: value => { forceTour = value; }, setFocused: id => { localFocusedId = id; },
    getWindows: allWindows, getSnapshot: () => snapshot,
    onFullscreenToggle: fitVisibleWindows,
    toggleLayout: () => { localLayout = localLayout === 'focus' ? 'grid' : 'focus'; syncWindows(); fitVisibleWindows(); },
    toggleFollow: () => { followPeers = !followPeers; syncWindows(); },
  });

  let sandboxWarmed = false;
  const live = createLiveView(session, derive, {
    onError(err) { $('status').textContent = `Sync error: ${err?.message ?? err}`; },
  });
  live.subscribe(snap => {
    if (snap?.value) {
      snapshot = snap.value;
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
    void refreshAccess();
  });

  async function refreshAccess() {
    const [pageName, admission] = await Promise.all(['name.state', 'admission.state'].map(method => session.extensions.call(method, []).catch(() => null)));
    names = pageName;
    administrator = Boolean(admission?.administrator);
    publicWorkspace = Boolean(admission?.canOpenAccess);
    anonymousWrite = admission?.access === 'write-anonymous' || admission?.guests?.who === 'anyone';
    syncWindows();
    renderInbox();
    renderStatus();
  }
  void refreshAccess();
  syncWindows();
  renderInbox();
  renderStatus();
  await live.refresh();
  if (resolveInitialSnapshot) { resolveInitialSnapshot(); resolveInitialSnapshot = null; }
};

void boot().catch(err => {
  const el = $('status');
  if (el) el.textContent = `Boot failed: ${err?.message ?? err}`;
});
