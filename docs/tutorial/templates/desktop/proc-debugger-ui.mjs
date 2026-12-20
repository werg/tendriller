// SPDX-License-Identifier: MIT
/**
 * Visual Time-Travel Process Debugger Drawer ("rr for Wasm") for Desktop terminal/process windows.
 *
 * Wraps `@tendriller/core/proc-debugger` (`createProcDebugger` + `replayProcFromFrame`) in a
 * lightweight, accessible collapsible drawer:
 * - Range scrubber across deterministic process quanta (`Step 0 -> Step N`)
 * - `Back`, `Forward`, and `First failure` jump controls
 * - Per-step `stdoutDelta`, `stderrDelta`, VFS `writtenPaths`, and `checkpointRoot` inspector
 * - `Patch & Replay Fork`: O(1) CoW-forks the process at the selected step, applies an optional
 *   file/stdin override, and replays forward on an isolated branch without mutating the main log.
 */

import { createProcDebugger, replayProcFromFrame } from '@tendriller/core/proc-debugger';

export function mountProcDebuggerDrawer(container, {
  pid,
  session = null,
  domain = null,
  procsTopic = 'procs',
  vfsTopic = 'vfs',
  snapshots = [],
  onApplyPatch = null,
} = {}) {
  const root = document.createElement('details');
  root.className = 'proc-dbg-drawer';
  root.innerHTML = `
    <summary class="proc-dbg-summary">Time-Travel Debugger (<span class="proc-dbg-count">0</span> steps)</summary>
    <div class="proc-dbg-body">
      <div class="proc-dbg-controls">
        <button type="button" class="proc-dbg-back">◀ Back</button>
        <input type="range" class="proc-dbg-slider" min="0" max="0" value="0" aria-label="Execution step" />
        <button type="button" class="proc-dbg-fwd">Forward ▶</button>
        <button type="button" class="proc-dbg-fail">⚠ First failure</button>
      </div>
      <div class="proc-dbg-meta"></div>
      <pre class="proc-dbg-delta"></pre>
      <div class="proc-dbg-replay-row">
        <input type="text" class="proc-dbg-patch-path" placeholder="/shared/file.py (optional patch path)" />
        <input type="text" class="proc-dbg-stdin" placeholder="stdin override (optional)" />
        <button type="button" class="proc-dbg-replay">Patch &amp; Replay Fork</button>
      </div>
      <textarea class="proc-dbg-patch-text" rows="2" placeholder="Optional replacement file contents for branch replay…"></textarea>
      <pre class="proc-dbg-replay-out" hidden></pre>
    </div>
  `;

  const countEl = root.querySelector('.proc-dbg-count');
  const backBtn = root.querySelector('.proc-dbg-back');
  const fwdBtn = root.querySelector('.proc-dbg-fwd');
  const failBtn = root.querySelector('.proc-dbg-fail');
  const slider = root.querySelector('.proc-dbg-slider');
  const metaEl = root.querySelector('.proc-dbg-meta');
  const deltaEl = root.querySelector('.proc-dbg-delta');
  const pathIn = root.querySelector('.proc-dbg-patch-path');
  const stdinIn = root.querySelector('.proc-dbg-stdin');
  const patchText = root.querySelector('.proc-dbg-patch-text');
  const replayBtn = root.querySelector('.proc-dbg-replay');
  const replayOut = root.querySelector('.proc-dbg-replay-out');

  const render = st => {
    countEl.textContent = String(st.totalSteps);
    slider.max = String(Math.max(0, st.totalSteps - 1));
    slider.value = String(st.cursor);
    backBtn.disabled = !st.canStepBack;
    fwdBtn.disabled = !st.canStepForward;
    const f = st.frame;
    if (!f) {
      metaEl.textContent = 'No process quanta recorded yet.';
      deltaEl.textContent = '';
      return;
    }
    const ckpt = f.checkpointRoot ? f.checkpointRoot.slice(0, 22) + '…' : 'none';
    const writes = f.writtenPaths.length ? ` · wrote ${f.writtenPaths.join(', ')}` : '';
    metaEl.textContent = `Step ${f.step} (${st.cursor + 1}/${st.totalSteps}) · ${f.status}${f.exitCode !== null ? ` (exit ${f.exitCode})` : ''} · fuel ${f.fuelUsed} · ckpt ${ckpt}${writes}`;
    const chunks = [];
    if (f.stdoutDelta) chunks.push(`+stdout:\n${f.stdoutDelta}`);
    if (f.stderrDelta) chunks.push(`+stderr:\n${f.stderrDelta}`);
    if (f.httpRequest) chunks.push(`http: ${f.httpRequest.method || 'GET'} ${f.httpRequest.url}`);
    deltaEl.textContent = chunks.length ? chunks.join('\n') : '(no new stdout/stderr on this quantum)';
  };

  const dbg = createProcDebugger({
    pid,
    snapshots,
    onChange: render,
    forkAndReplay: session
      ? (args => replayProcFromFrame(session, { domain, procsTopic, vfsTopic, ...args }))
      : null,
  });

  backBtn.addEventListener('click', () => dbg.stepBack());
  fwdBtn.addEventListener('click', () => dbg.stepForward());
  failBtn.addEventListener('click', () => {
    const found = dbg.findFirstFailure();
    if (!found) metaEl.textContent = 'No failing step found in recorded timeline.';
  });
  slider.addEventListener('input', () => dbg.seek(Number(slider.value)));

  replayBtn.addEventListener('click', async () => {
    replayBtn.disabled = true;
    replayOut.hidden = false;
    replayOut.textContent = 'Forking process checkpoint and replaying on isolated branch…';
    try {
      const pPath = pathIn.value.trim();
      const patchFiles = pPath ? [{ path: pPath, text: patchText.value }] : [];
      const stdin = stdinIn.value ? `${stdinIn.value}\n` : null;
      const res = await dbg.patchAndReplay({ patchFiles, stdin });
      replayOut.textContent = res.ok
        ? `Replay ${res.replayPid} (${res.elapsedMs}ms) -> ${res.finalStatus} (exit ${res.exitCode ?? '-'})\n${res.stdout || res.stderr || '(no output)'}`
        : `Replay refused: ${res.reason ?? 'unknown'}`;
      if (res.ok && patchFiles.length > 0 && typeof onApplyPatch === 'function') {
        onApplyPatch({ patchFiles, replay: res });
      }
    } catch (err) {
      replayOut.textContent = `Replay error: ${err?.message ?? err}`;
    } finally {
      replayBtn.disabled = false;
    }
  });

  render(dbg.state());
  if (container) container.appendChild(root);

  return {
    element: root,
    debugger: dbg,
    update(nextSnapshots) { return dbg.update(nextSnapshots); },
    destroy() { root.remove(); },
  };
}
