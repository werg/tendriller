// SPDX-License-Identifier: MIT
/**
 * One-Click "Fork & Compare" Speculative Multi-Branch Modal for Desktop.
 *
 * Wraps `@tendriller/core/machine-fork-compare` (`runSpeculativeMachineForks`) so a human can
 * spawn 2+ O(1) CoW machine forks side-by-side (different commands, edits, or test suites),
 * inspect pass/fail badges & stdout side-by-side, and apply the winning candidate with one click.
 */

import { runSpeculativeMachineForks } from '@tendriller/core/machine-fork-compare';

export function mountForkComparePanel(container, {
  session,
  os = null,
  domain = null,
  topic = 'os/dev',
  onApplied = () => {},
} = {}) {
  const el = document.createElement('section');
  el.className = 'fork-compare-panel';
  el.innerHTML = `
    <header class="fc-head">
      <strong>Fork &amp; Compare Machine Branches</strong>
      <span class="fc-sub">Runs O(1) CoW Chronolog branches in parallel with zero log churn.</span>
    </header>
    <div class="fc-grid">
      <label class="fc-card">
        <span>Branch A label</span>
        <input type="text" class="fc-label-a" value="branch-a" />
        <span>Command or test to run</span>
        <input type="text" class="fc-cmd-a" placeholder="e.g. js /mnt/shared/app.mjs" />
      </label>
      <label class="fc-card">
        <span>Branch B label</span>
        <input type="text" class="fc-label-b" value="branch-b" />
        <span>Command or test to run</span>
        <input type="text" class="fc-cmd-b" placeholder="e.g. python3 /mnt/shared/test.py" />
      </label>
    </div>
    <div class="fc-actions">
      <button type="button" class="fc-run">Run Parallel Forks</button>
      <span class="fc-status"></span>
    </div>
    <div class="fc-results" hidden></div>
  `;

  const labelA = el.querySelector('.fc-label-a');
  const cmdA = el.querySelector('.fc-cmd-a');
  const labelB = el.querySelector('.fc-label-b');
  const cmdB = el.querySelector('.fc-cmd-b');
  const runBtn = el.querySelector('.fc-run');
  const statusEl = el.querySelector('.fc-status');
  const resultsEl = el.querySelector('.fc-results');

  async function runCompare(customCandidates = null) {
    const candidates = customCandidates ?? [
      { label: labelA.value.trim() || 'branch-a', cmd: cmdA.value.trim() },
      { label: labelB.value.trim() || 'branch-b', cmd: cmdB.value.trim() },
    ].filter(c => c.cmd || (Array.isArray(c.edits) && c.edits.length > 0));

    if (candidates.length === 0) {
      statusEl.textContent = 'Enter at least one command or edit to compare.';
      return null;
    }
    runBtn.disabled = true;
    statusEl.textContent = `Forking ${candidates.length} isolated branches…`;
    resultsEl.hidden = false;
    resultsEl.textContent = '';

    try {
      const report = await runSpeculativeMachineForks(session, { domain, topic, candidates });
      statusEl.textContent = report.winner
        ? `Winner: ${report.winner} (${report.elapsedMs}ms)`
        : `Completed in ${report.elapsedMs}ms (no passing branch)`;

      for (const c of report.candidates) {
        const card = document.createElement('div');
        card.className = `fc-result-card ${c.ok ? 'is-pass' : 'is-fail'}${report.winner === c.label ? ' is-winner' : ''}`;
        const badge = c.ok ? 'PASS' : 'FAIL';
        const out = c.cmd?.stdout || c.cmd?.stderr || (c.tests ? `${c.tests.passed}/${c.tests.total} tests passed` : '');
        card.innerHTML = `
          <div class="fc-result-head">
            <strong>${c.label.replace(/</gu, '&lt;')}</strong>
            <span>${badge} · ${c.elapsedMs}ms</span>
          </div>
          <pre class="fc-result-out"></pre>
        `;
        card.querySelector('.fc-result-out').textContent = String(out || '(no output)');
        if (c.ok && os?.writeFiles && Array.isArray(candidates.find(x => x.label === c.label)?.edits)) {
          const orig = candidates.find(x => x.label === c.label);
          if (orig.edits?.length) {
            const applyBtn = document.createElement('button');
            applyBtn.type = 'button';
            applyBtn.textContent = `Apply ${c.label} edits to workspace`;
            applyBtn.addEventListener('click', async () => {
              applyBtn.disabled = true;
              await os.writeFiles(orig.edits);
              applyBtn.textContent = 'Applied ✓';
              onApplied({ winner: c.label, edits: orig.edits });
            });
            card.appendChild(applyBtn);
          }
        }
        resultsEl.appendChild(card);
      }
      return report;
    } catch (err) {
      statusEl.textContent = `Fork compare error: ${err?.message ?? err}`;
      return null;
    } finally {
      runBtn.disabled = false;
    }
  }

  runBtn.addEventListener('click', () => { void runCompare(); });
  if (container) container.appendChild(el);
  return { element: el, runCompare, destroy() { el.remove(); } };
}
