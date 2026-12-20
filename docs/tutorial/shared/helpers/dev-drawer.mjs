// SPDX-License-Identifier: MIT
/**
 * Drop-in zero-cold-cost Dev Box Drawer (`@tendriller/kit/helpers/dev-drawer`) for ANY Tendril.
 *
 * Mounts a compact floating button (`0 bytes` of Wasm downloaded until clicked) that opens a
 * slide-over Dev Box panel over the page's unified `os/dev`, `vfs`, `/src`, and `/db`:
 * - Terminal tab (`os.run`, `npm install` via shared CAS store, `serve --port`, `burst <cmd>`)
 * - Source & Test tab (read/edit `/src`, run `page_test` / Oxc `--lint`, build & HMR preview)
 * - Snapshot & Fork tab (`captureDevBoxSnapshot`, O(1) `forkDevBoxBranch`)
 */

const STYLE_ID = 'tendril-dev-drawer-css';
const DRAWER_CSS = `
.tdd-trigger{position:fixed;right:16px;bottom:16px;z-index:9990;padding:8px 13px;border-radius:999px;border:1px solid rgba(148,163,184,.35);background:#0f172a;color:#e2e8f0;font:600 12px/1.2 system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.28)}
.tdd-panel{position:fixed;top:0;right:0;bottom:0;width:min(460px,95vw);z-index:9995;background:#0b1220;color:#e2e8f0;border-left:1px solid rgba(148,163,184,.25);display:flex;flex-direction:column;font:13px/1.45 system-ui,sans-serif;box-shadow:-12px 0 36px rgba(0,0,0,.4)}
.tdd-panel[hidden]{display:none}
.tdd-head{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid rgba(148,163,184,.2)}
.tdd-tabs{display:flex;gap:6px;padding:8px 12px;border-bottom:1px solid rgba(148,163,184,.16)}
.tdd-tabs button{padding:5px 10px;border-radius:6px;border:1px solid transparent;background:transparent;color:#94a3b8;cursor:pointer;font:600 12px/1 system-ui,sans-serif}
.tdd-tabs button[aria-selected="true"]{background:#1e293b;color:#f8fafc;border-color:rgba(148,163,184,.3)}
.tdd-body{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.tdd-out{flex:1;min-height:180px;margin:0;padding:10px;border-radius:8px;background:#020617;color:#cbd5e1;font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;overflow:auto}
.tdd-row{display:flex;gap:6px}
.tdd-in{flex:1;padding:7px 10px;border-radius:6px;border:1px solid rgba(148,163,184,.3);background:#0f172a;color:#f8fafc;font:12px/1.3 ui-monospace,monospace}
.tdd-btn{padding:7px 11px;border-radius:6px;border:1px solid rgba(148,163,184,.3);background:#1e293b;color:#f8fafc;cursor:pointer;font:600 12px/1 system-ui,sans-serif}
`;

export function mountDevDrawer(session, {
  os = null,
  domain = null,
  osTopic = 'os/dev',
  triggerLabel = 'Dev Box',
  container = typeof document !== 'undefined' ? document.body : null,
} = {}) {
  if (!container || typeof document === 'undefined') {
    return { open() {}, close() {}, destroy() {} };
  }
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = DRAWER_CSS;
    document.head?.appendChild(st);
  }

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'tdd-trigger';
  trigger.textContent = triggerLabel;

  const panel = document.createElement('aside');
  panel.className = 'tdd-panel';
  panel.hidden = true;
  panel.innerHTML = `
    <div class="tdd-head">
      <strong>Chronolog Dev Box</strong>
      <button type="button" class="tdd-btn tdd-close" aria-label="Close Dev Box">Close</button>
    </div>
    <div class="tdd-tabs" role="tablist">
      <button type="button" role="tab" data-tab="term" aria-selected="true">Terminal</button>
      <button type="button" role="tab" data-tab="test" aria-selected="false">Test &amp; Check</button>
      <button type="button" role="tab" data-tab="snap" aria-selected="false">Snapshot &amp; Fork</button>
    </div>
    <div class="tdd-body">
      <pre class="tdd-out">Lazy Dev Box ready — 0 Wasm bytes loaded until your first command.</pre>
      <div class="tdd-row tdd-term-row">
        <input type="text" class="tdd-in tdd-cmd" placeholder="ls /src, npm install marked, serve --port 3000, burst cargo test…" />
        <button type="button" class="tdd-btn tdd-run">Run</button>
      </div>
      <div class="tdd-row tdd-action-row" hidden>
        <button type="button" class="tdd-btn tdd-run-check">Run Oxc Lint &amp; Tests</button>
        <button type="button" class="tdd-btn tdd-snap-btn">Capture Snapshot</button>
        <button type="button" class="tdd-btn tdd-fork-btn">O(1) Fork Branch</button>
      </div>
    </div>
  `;

  const outEl = panel.querySelector('.tdd-out');
  const cmdIn = panel.querySelector('.tdd-cmd');
  const runBtn = panel.querySelector('.tdd-run');
  const termRow = panel.querySelector('.tdd-term-row');
  const actionRow = panel.querySelector('.tdd-action-row');
  const checkBtn = panel.querySelector('.tdd-run-check');
  const snapBtn = panel.querySelector('.tdd-snap-btn');
  const forkBtn = panel.querySelector('.tdd-fork-btn');
  const closeBtn = panel.querySelector('.tdd-close');
  const tabs = [...panel.querySelectorAll('[role="tab"]')];

  let resolvedOs = os;
  const ensureOs = async () => {
    if (resolvedOs) return resolvedOs;
    const { createOsBridge } = await import('@tendriller/core/os-bridge');
    resolvedOs = createOsBridge(session, { domain, osTopic });
    return resolvedOs;
  };

  const appendOut = text => {
    outEl.textContent = `${outEl.textContent}\n${text}`.slice(-24_000);
    outEl.scrollTop = outEl.scrollHeight;
  };

  const setTab = name => {
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.tab === name));
    termRow.hidden = name !== 'term';
    actionRow.hidden = name === 'term';
  };
  for (const t of tabs) t.addEventListener('click', () => setTab(t.dataset.tab));

  const runCmd = async () => {
    const cmd = cmdIn.value.trim();
    if (!cmd) return;
    cmdIn.value = '';
    appendOut(`$ ${cmd}`);
    try {
      const bridge = await ensureOs();
      if (/^(?:burst|@burst|offload)\s+/u.test(cmd)) {
        const { classifyComputeTarget, createSignalBurstClient, dispatchBurstCommand } = await import('@tendriller/core/burst-compute');
        const cls = classifyComputeTarget(cmd);
        const res = await dispatchBurstCommand({
          session,
          os: bridge,
          domain,
          cmd: cls.cleanCmd,
          runner: createSignalBurstClient(session),
          onProgress: msg => appendOut(`[burst] ${msg}`),
        });
        appendOut(res.ok ? (res.stdout || '(ok)') : (res.stderr || 'Burst failed'));
        return;
      }
      const res = await bridge.run(cmd, { mode: 'auto' });
      appendOut(String(res?.stdout || res?.stderr || (res?.ok ? '(ok)' : res?.reason || 'failed')).trim());
    } catch (err) {
      appendOut(`error: ${err?.message ?? err}`);
    }
  };

  runBtn.addEventListener('click', () => { void runCmd(); });
  cmdIn.addEventListener('keydown', ev => { if (ev.key === 'Enter') void runCmd(); });

  checkBtn.addEventListener('click', async () => {
    appendOut('Running in-log Oxc lint & test suite…');
    try {
      const { runSandboxTestSuite } = await import('@tendriller/core/sandbox-test-runner');
      const r = await runSandboxTestSuite(session, { topic: osTopic, domain, pageDir: '/src', kind: 'auto' });
      appendOut(JSON.stringify({ ok: r.ok, passed: r.passed, failed: r.failed, elapsedMs: r.elapsedMs }, null, 2));
    } catch (err) {
      appendOut(`check error: ${err?.message ?? err}`);
    }
  });

  snapBtn.addEventListener('click', async () => {
    appendOut('Capturing O(1) Dev Box snapshot…');
    try {
      const { captureDevBoxSnapshot } = await import('@tendriller/core/devbox-snapshot');
      const snap = await captureDevBoxSnapshot(session, { domain, osTopic });
      appendOut(JSON.stringify({ format: snap.format, packages: Object.keys(snap.osPackages).length, warmProcs: snap.warmProcs.length, sourceHead: snap.sourceHead }, null, 2));
    } catch (err) {
      appendOut(`snapshot error: ${err?.message ?? err}`);
    }
  });

  forkBtn.addEventListener('click', async () => {
    appendOut('Opening O(1) CoW Dev Box branch fork…');
    try {
      const { forkDevBoxBranch } = await import('@tendriller/core/devbox-snapshot');
      const f = await forkDevBoxBranch(session, { domain, label: 'drawer-fork' });
      appendOut(`Forked isolated branch in ${f.forkMs}ms (${Object.keys(f.snapshot.osPackages).length} /pkg tools shared CoW).`);
      await f.branch.close?.();
    } catch (err) {
      appendOut(`fork error: ${err?.message ?? err}`);
    }
  });

  const open = () => { panel.hidden = false; cmdIn.focus(); };
  const close = () => { panel.hidden = true; };
  trigger.addEventListener('click', () => (panel.hidden ? open() : close()));
  closeBtn.addEventListener('click', close);

  container.appendChild(trigger);
  container.appendChild(panel);

  return {
    trigger,
    panel,
    open,
    close,
    destroy() {
      trigger.remove();
      panel.remove();
    },
  };
}
