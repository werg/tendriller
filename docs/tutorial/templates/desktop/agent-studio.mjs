// SPDX-License-Identifier: MIT
/**
 * Live Agentic Editing Studio + Direct VFS Explorer + CAS Asset Dropzone + Live App Preview.
 *
 * Built on `@tendriller/core/os-bridge`, `@tendriller/core/view-protocol`, and
 * `@tendriller/kit/helpers/view-renderer` (`chronolog-view/v1`).
 */

import { computeUnifiedDiff } from '@tendriller/core/view-protocol';
import { createChronologView } from '@tendriller/kit/helpers/view-renderer';
import { createAgentConnectGuide } from '@tendriller/kit/helpers/agent-connect';

const UPGRADED_APP_SOURCE = [
  ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
  'const title: string = "Chronolog Live Self-Hosted Widget v2";',
  'const features: string[] = ["Oxc Wasm Compile", "Branch Previewed", "Hot-Published Multiplayer"];',
  'const el = document.getElementById("app") ?? document.body;',
  'el.innerHTML = `<div style="font-family:system-ui,sans-serif;padding:10px;border-radius:10px;color-scheme:light dark;background:light-dark(#e9eee7,#17251f);color:CanvasText">',
  '  <h2 id="upgraded-title" style="margin:0 0 6px;color:light-dark(#03649a,#38bdf8)">${title} (liveView=${typeof createLiveView})</h2>',
  '  <div style="display:flex;gap:6px;flex-wrap:wrap">${features.map(f => `<span style="padding:2px 8px;border-radius:999px;background:#0ea5e933;border:1px solid #38bdf8;font-size:12px">${f}</span>`).join("")}</div>',
  '</div>`;',
].join('\n');

const SAMPLE_SVG_BADGE = `<svg xmlns="http://www.w3.org/2000/svg" width="260" height="52" viewBox="0 0 260 52">
  <rect width="260" height="52" rx="10" style="color-scheme:light dark" fill="light-dark(#e9eee7,#17251f)" stroke="light-dark(#03649a,#22d3ee)" stroke-width="2"/>
  <circle cx="26" cy="26" r="10" fill="#34d399"/>
  <text x="48" y="31" style="color-scheme:light dark" fill="CanvasText" font-family="monospace" font-size="14" font-weight="bold">CAS Asset · Zero Server</text>
</svg>`;

export function createAgentStudio(container, {
  os,
  wmCommand,
  getSnapshot,
  shortWho,
  onRefresh,
  onOpenFile = null,
  roomAgent = null,
  onLaunchPi = null,
  onOpenForks = null,
  onOpenChat = null,
  initialTab = 'agent',
} = {}) {
  let activeTab = ['agent', 'preview', 'files', 'connect'].includes(initialTab) ? initialTab : 'agent';
  let lastBuiltRev = -1;
  let lastPropSignature = '';
  let busy = false;

  const root = document.createElement('div');
  root.className = 'studio-wrap';

  const tabBar = document.createElement('div');
  tabBar.className = 'studio-tabs';
  const makeTabBtn = (id, label) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.studioTab = id;
    btn.textContent = label;
    btn.onclick = () => selectTab(id);
    return btn;
  };
  const btnAgent = makeTabBtn('agent', 'Live Agent Edits');
  const btnConnect = makeTabBtn('connect', 'Connect Agent');
  const btnPreview = makeTabBtn('preview', 'Live App Preview');
  const btnFiles = makeTabBtn('files', 'VFS & CAS Assets');
  tabBar.append(btnAgent, btnConnect, btnPreview, btnFiles);

  // --- Tab 1: Live Agentic Editing & Proposals ---
  const agentPane = document.createElement('div');
  agentPane.className = 'studio-pane';
  const agentBar = document.createElement('div');
  agentBar.className = 'pane-row';
  const promptInput = document.createElement('input');
  promptInput.type = 'text';
  promptInput.placeholder = 'Ask agent to edit /shared/app/page.tsx (or click a guided scenario)…';
  promptInput.style.flex = '1';
  const runUpgradeBtn = document.createElement('button');
  runUpgradeBtn.type = 'button';
  runUpgradeBtn.className = 'primary';
  runUpgradeBtn.dataset.agentAction = 'upgrade-widget';
  runUpgradeBtn.textContent = 'Agent: Upgrade App Widget';
  const runFixBtn = document.createElement('button');
  runFixBtn.type = 'button';
  runFixBtn.dataset.agentAction = 'fix-determinism';
  runFixBtn.textContent = 'Agent: Determinism Audit';
  agentBar.append(promptInput, runUpgradeBtn, runFixBtn);

  const agentStatus = document.createElement('div');
  agentStatus.className = 'cterm-meta studio-status';
  agentStatus.textContent = 'Branch-first agentic editing: edits stage on a proposal branch, compile via /pkg/tendril-build, and preview live before Accept.';

  const proposalsHost = document.createElement('div');
  proposalsHost.className = 'studio-proposals';

  agentPane.append(agentBar, agentStatus, proposalsHost);

  // --- Tab 2: Live Self-Hosting App Preview (auto-rebuilds on appRevision!) ---
  const previewPane = document.createElement('div');
  previewPane.className = 'studio-pane';
  const previewMeta = document.createElement('div');
  previewMeta.className = 'pane-row';
  const revBadge = document.createElement('span');
  revBadge.className = 'wm-badge shared';
  revBadge.dataset.liveRev = '1';
  revBadge.textContent = 'app rev 1';
  const rebuildBtn = document.createElement('button');
  rebuildBtn.type = 'button';
  rebuildBtn.textContent = 'Rebuild Now';
  rebuildBtn.onclick = () => void rebuildLiveApp(true);
  const previewNote = document.createElement('span');
  previewNote.className = 'cterm-meta';
  previewMeta.append(revBadge, rebuildBtn, previewNote);

  const liveAppFrame = document.createElement('iframe');
  liveAppFrame.className = 'studio-live-frame';
  liveAppFrame.sandbox = 'allow-scripts allow-forms';
  liveAppFrame.style.cssText = 'width:100%;height:140px;border:1px solid var(--line);border-radius:8px;background:var(--deck-surface)';
  previewPane.append(previewMeta, liveAppFrame);

  // --- Tab 3: Direct VFS Explorer & CAS Assets ---
  const filesPane = document.createElement('div');
  filesPane.className = 'studio-pane';
  const filesBar = document.createElement('div');
  filesBar.className = 'pane-row';
  const refreshFilesBtn = document.createElement('button');
  refreshFilesBtn.type = 'button';
  refreshFilesBtn.textContent = 'Refresh /shared';
  refreshFilesBtn.onclick = () => void refreshFiles();
  const importBadgeBtn = document.createElement('button');
  importBadgeBtn.type = 'button';
  importBadgeBtn.className = 'primary';
  importBadgeBtn.dataset.assetAction = 'import-svg';
  importBadgeBtn.textContent = 'Import Sample SVG -> CAS';
  const filePicker = document.createElement('input');
  filePicker.type = 'file';
  filePicker.style.maxWidth = '200px';
  filesBar.append(refreshFilesBtn, importBadgeBtn, filePicker);

  const fileListEl = document.createElement('div');
  fileListEl.className = 'studio-file-list';
  const assetPreviewEl = document.createElement('div');
  assetPreviewEl.className = 'studio-asset-preview';
  filesPane.append(filesBar, fileListEl, assetPreviewEl);

  const connectPane = document.createElement('div');
  connectPane.className = 'studio-pane connect-pane';
  const connectGuide = createAgentConnectGuide({ document, roomAgent, onLaunchPi, onOpenForks, onOpenChat });
  connectPane.append(connectGuide.element);

  root.append(tabBar, agentPane, connectPane, previewPane, filesPane);
  container.replaceChildren(root);

  function selectTab(id) {
    if (!['agent', 'preview', 'files', 'connect'].includes(id)) return;
    activeTab = id;
    renderTabs();
    if (id === 'files') void refreshFiles();
    if (id === 'preview') void rebuildLiveApp(true);
    if (id === 'connect') connectGuide.update();
  }

  function renderTabs() {
    btnAgent.classList.toggle('on', activeTab === 'agent');
    btnConnect.classList.toggle('on', activeTab === 'connect');
    btnPreview.classList.toggle('on', activeTab === 'preview');
    btnFiles.classList.toggle('on', activeTab === 'files');
    agentPane.hidden = activeTab !== 'agent';
    connectPane.hidden = activeTab !== 'connect';
    previewPane.hidden = activeTab !== 'preview';
    filesPane.hidden = activeTab !== 'files';
  }

  async function rebuildLiveApp(force = false) {
    const rev = getSnapshot()?.wm?.appRevision ?? 1;
    revBadge.dataset.liveRev = String(rev);
    revBadge.textContent = `app rev ${rev}`;
    if (!force && rev === lastBuiltRev) return;
    lastBuiltRev = rev;
    previewNote.textContent = 'Compiling /mnt/shared/app with /pkg/tendril-build (Oxc Wasm)…';
    try {
      const built = await os.buildPreview({ pageDir: '/mnt/shared/app', minify: true });
      if (built.ok) {
        os.mountPreviewIframe(liveAppFrame, built);
        previewNote.textContent = `Live rev ${rev} · ${built.totalBytes} B · ${built.treeRoot.slice(0, 20)}…`;
      } else {
        previewNote.textContent = `Build failed: ${built.stderr || built.stdout}`;
      }
    } catch (err) {
      previewNote.textContent = `Build error: ${err?.message ?? err}`;
    }
  }

  async function refreshFiles() {
    try {
      const entries = await os.tree('/shared').walk(3);
      const nodes = entries.map(e => {
        const row = document.createElement('div');
        row.className = 'pane-row';
        const name = document.createElement('code');
        name.textContent = `${e.kind === 'dir' ? '📁' : '📄'} ${e.path}`;
        const sz = document.createElement('span');
        sz.className = 'cterm-meta';
        sz.textContent = e.kind === 'file' ? `${e.size} B` : '';
        row.append(name, sz);
        if (e.kind === 'file' && /\.(svg|png|jpg|jpeg|webp|html?)$/iu.test(e.path)) {
          const viewBtn = document.createElement('button');
          viewBtn.type = 'button';
          viewBtn.textContent = /\.html?$/iu.test(e.path) ? 'Preview' : 'Preview (blobUrl)';
          viewBtn.onclick = () => void previewAsset(e.path);
          row.appendChild(viewBtn);
        } else if (e.kind === 'file' && onOpenFile) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.textContent = 'Open';
          openBtn.onclick = () => void onOpenFile(e.path);
          row.appendChild(openBtn);
        }
        return row;
      });
      fileListEl.replaceChildren(...nodes);
    } catch (err) {
      fileListEl.textContent = `VFS read error: ${err?.message ?? err}`;
    }
  }

  async function previewAsset(vfsPath) {
    if (/\.html?$/iu.test(vfsPath)) {
      const srcdoc = await os.file(vfsPath).readText();
      if (srcdoc == null) return;
      const fr = document.createElement('iframe');
      fr.style.cssText = 'width:100%;height:120px;border:1px solid var(--line);border-radius:8px;background:var(--deck-surface)';
      os.mountPreviewIframe(fr, { srcdoc });
      assetPreviewEl.replaceChildren(fr);
      return;
    }
    const url = await os.blobUrl(vfsPath);
    if (!url) return;
    const img = document.createElement('img');
    img.src = url;
    img.alt = vfsPath;
    img.dataset.assetPath = vfsPath;
    img.style.cssText = 'max-width:100%;border-radius:8px;border:1px solid var(--line)';
    const cap = document.createElement('div');
    cap.className = 'cterm-meta';
    cap.textContent = `Served directly from CAS via blobUrl: ${vfsPath}`;
    assetPreviewEl.replaceChildren(img, cap);
  }

  importBadgeBtn.onclick = async () => {
    const bytes = new TextEncoder().encode(SAMPLE_SVG_BADGE);
    await os.importFile(bytes, '/shared/assets/cas-badge.svg', { mediaType: 'image/svg+xml' });
    await refreshFiles();
    await previewAsset('/shared/assets/cas-badge.svg');
  };

  filePicker.onchange = async () => {
    const picked = filePicker.files?.[0];
    if (!picked) return;
    const safeName = picked.name.replace(/[^A-Za-z0-9._-]/gu, '_');
    const dest = `/shared/assets/${safeName}`;
    await os.importFile(picked, dest);
    await refreshFiles();
    if (/\.(svg|png|jpg|jpeg|webp|html)$/iu.test(dest)) await previewAsset(dest);
  };

  /** Execute the real branch-first live agent editing pipeline! */
  async function runGuidedAgent({ scenario }) {
    if (busy) return;
    busy = true;
    runUpgradeBtn.disabled = true;
    runFixBtn.disabled = true;
    const propId = `prop-${crypto.randomUUID().slice(0, 6)}`;
    const targetPath = '/shared/app/page.tsx';
    const stagingDir = `/shared/proposals/${propId}`;
    try {
      os.presence.announce('reading', {
        kind: 'agent',
        label: 'Chronolog Agent',
        path: targetPath,
        summary: 'Reading /shared/app/page.tsx directly from VFS',
        branchId: propId,
      });
      agentStatus.textContent = `Agent [${propId}]: reading ${targetPath}…`;

      const [baseTextRaw, baseIndexRaw] = await Promise.all([
        os.file(targetPath).readText(),
        os.file('/shared/app/index.html').readText(),
      ]);
      const baseText = baseTextRaw ?? '';
      const customNote = promptInput.value.trim();
      let lintReport = '0 violations';
      if (scenario === 'fix-determinism') {
        const lintRes = await os.execBin('/pkg/tendril-build', ['lint', `/mnt${targetPath}`], { mode: 'ephemeral' }).catch(() => null);
        lintReport = lintRes?.ok ? '0 Oxc determinism violations' : (lintRes?.stdout || lintRes?.stderr || 'lint warnings').trim().slice(0, 96);
      }
      const proposedText = scenario === 'fix-determinism'
        ? baseText.replace('Version 1', `Version 1 (${lintReport})`)
        : (customNote
          ? UPGRADED_APP_SOURCE.replace('Chronolog Live Self-Hosted Widget v2', customNote.slice(0, 64))
          : UPGRADED_APP_SOURCE);

      const diff = computeUnifiedDiff(baseText, proposedText, { path: targetPath.slice(1) });
      const title = scenario === 'fix-determinism'
        ? 'Determinism audit & verified patch'
        : (customNote ? `Upgrade widget: ${customNote.slice(0, 48)}` : 'Upgrade App Widget to v2');

      os.presence.announce('editing', {
        kind: 'agent',
        label: 'Chronolog Agent',
        path: targetPath,
        summary: `Staging proposal ${propId} on isolated branch dir`,
        branchId: propId,
      });
      agentStatus.textContent = `Agent [${propId}]: staging on ${stagingDir} and compiling via /pkg/tendril-build…`;

      // Stage isolated proposal build (never touches /shared/app until Accept!)
      const baseIndex = baseIndexRaw
        ?? '<!doctype html><html><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>';
      const stageEntries = [
        { path: `${stagingDir}/index.html`, text: baseIndex, mediaType: 'text/html' },
        { path: `${stagingDir}/page.tsx`, text: proposedText, mediaType: 'text/plain' },
        { path: `${stagingDir}/tendril.json`, text: JSON.stringify({ entry: 'page.tsx', html: 'index.html' }, null, 2), mediaType: 'application/json' },
      ];
      if (typeof os.writeFiles === 'function') {
        await os.writeFiles(stageEntries);
      } else {
        for (const f of stageEntries) await os.file(f.path).writeText(f.text, { mediaType: f.mediaType });
      }

      os.presence.announce('building', {
        kind: 'agent',
        label: 'Chronolog Agent',
        path: stagingDir,
        summary: 'Running /pkg/tendril-build (Oxc Wasm compile + determinism lint)',
        branchId: propId,
      });
      const built = await os.buildPreview({ pageDir: `/mnt${stagingDir}`, minify: true, lint: true });
      const artifactEntries = [
        { path: `${stagingDir}/diff.patch`, text: diff || '(no textual diff)', mediaType: 'text/plain' },
        ...(built.srcdoc ? [{ path: `${stagingDir}/preview.html`, text: built.srcdoc, mediaType: 'text/html' }] : []),
      ];
      if (typeof os.writeFiles === 'function') {
        await os.writeFiles(artifactEntries);
      } else {
        for (const f of artifactEntries) await os.file(f.path).writeText(f.text, { mediaType: f.mediaType });
      }

      await wmCommand('openProposal', {
        id: propId,
        title,
        author: `Agent (via ${shortWho()})`,
        summary: `Staged in ${stagingDir} and compiled with /pkg/tendril-build (Oxc Wasm).`,
        targetPath,
        stagingDir,
        build: {
          ok: Boolean(built.ok),
          totalBytes: built.totalBytes ?? 0,
          treeRoot: String(built.treeRoot ?? '').replace(/^cas:/u, ''),
          diagnostics: built.ok ? 'Oxc Wasm compile + lint clean' : (built.stderr || built.stdout || 'build failed'),
        },
      });

      os.presence.announce('previewing', {
        kind: 'agent',
        label: 'Chronolog Agent',
        path: targetPath,
        summary: `Proposal ${propId} ready for live review`,
        branchId: propId,
      });
      agentStatus.textContent = `Proposal ${propId} ready! Review the live preview & diff below, then click Accept & Hot-Publish.`;
      await onRefresh?.();
    } catch (err) {
      console.error('[agent-studio] runGuidedAgent failed:', err?.code, err?.message ?? err);
      agentStatus.textContent = `Agent error: ${err?.message ?? err}`;
    } finally {
      busy = false;
      runUpgradeBtn.disabled = false;
      runFixBtn.disabled = false;
    }
  }

  runUpgradeBtn.onclick = () => void runGuidedAgent({ scenario: 'upgrade-widget' });
  runFixBtn.onclick = () => void runGuidedAgent({ scenario: 'fix-determinism' });
  promptInput.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      void runGuidedAgent({ scenario: 'upgrade-widget' });
    }
  });

  async function acceptProposal(prop) {
    agentStatus.textContent = `Applying ${prop.id} -> ${prop.targetPath} and hot-publishing…`;
    const fileName = prop.targetPath?.split('/').pop() || 'page.tsx';
    const stagedCode = prop.stagingDir ? await os.file(`${prop.stagingDir}/${fileName}`).readText() : null;
    if (stagedCode !== null) {
      await os.file(prop.targetPath).writeText(stagedCode, { mediaType: 'text/plain' });
    }
    await wmCommand('acceptProposal', { id: prop.id });
    agentStatus.textContent = `✓ Accepted ${prop.id}! All connected tabs are hot-updating their Live App Preview.`;
    await onRefresh?.();
    await rebuildLiveApp(true);
  }

  const pendingHydration = new Map(); // propId -> () => Promise<boolean>

  function hydratePending() {
    for (const [id, fn] of pendingHydration.entries()) {
      void fn().then(done => { if (done) pendingHydration.delete(id); }).catch(() => {});
    }
  }

  function renderProposals() {
    const proposals = getSnapshot()?.wm?.proposalList ?? [];
    const sig = proposals.map(p => `${p.id}:${p.status}:${Boolean(p.build?.ok)}:${p.updatedAtMs}`).join('|');
    if (sig === lastPropSignature) {
      hydratePending();
      return;
    }
    lastPropSignature = sig;
    pendingHydration.clear();

    if (!proposals.length) {
      const empty = document.createElement('div');
      empty.className = 'cterm-meta';
      empty.textContent = 'No proposals yet. Click "Agent: Upgrade App Widget" to watch a branch-first edit, Oxc Wasm compile, diff, and live preview.';
      proposalsHost.replaceChildren(empty);
      return;
    }

    const cards = proposals.map(prop => {
      const card = document.createElement('section');
      card.className = 'cview-card proposal-card';
      card.dataset.proposalId = prop.id;
      card.dataset.proposalStatus = prop.status;

      const head = document.createElement('div');
      head.className = 'pane-row';
      const title = document.createElement('strong');
      title.textContent = prop.title;
      const badge = document.createElement('span');
      badge.className = `wm-badge ${prop.status === 'accepted' ? 'local' : 'shared'}`;
      badge.textContent = prop.status;
      head.append(title, badge);

      const meta = document.createElement('div');
      meta.className = 'cterm-meta';
      meta.textContent = `${prop.author} · ${prop.targetPath}`;

      const viewHost = document.createElement('div');
      const v = createChronologView(viewHost);

      const previewLbl = document.createElement('div');
      previewLbl.className = 'cterm-meta';
      previewLbl.textContent = 'Isolated Proposal Branch Preview (live before merge):';
      const frame = document.createElement('iframe');
      frame.className = 'proposal-preview-frame';
      frame.sandbox = 'allow-scripts allow-forms';
      frame.hidden = true;
      frame.style.cssText = 'width:100%;height:96px;border:1px solid var(--cyan);border-radius:8px;background:var(--deck-surface)';

      card.append(head, meta, viewHost, previewLbl, frame);

      // Hydrate diff + live preview directly from CAS-backed VFS (retries across domain syncs!)
      let diffLoaded = false;
      let previewLoaded = false;
      const hydrate = async () => {
        const [diffText, srcdoc] = await Promise.all([
          !diffLoaded && prop.stagingDir ? os.file(`${prop.stagingDir}/diff.patch`).readText() : null,
          !previewLoaded && prop.stagingDir ? os.file(`${prop.stagingDir}/preview.html`).readText() : null,
        ]);
        if (!diffLoaded && diffText !== null) {
          diffLoaded = true;
          const addedLines = diffText.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).length;
          const removedLines = diffText.split('\n').filter(l => l.startsWith('-') && !l.startsWith('---')).length;
          v.update({
            format: 'chronolog-view/v1',
            root: {
              type: 'stack',
              children: [
                {
                  type: 'row',
                  children: [
                    { type: 'badge', tone: prop.build?.ok ? 'ok' : 'warn', text: prop.build?.ok ? 'Oxc Build: PASS' : 'Oxc Build: Pending' },
                    { type: 'badge', tone: 'info', text: `proposal ${prop.id}` },
                    { type: 'badge', tone: 'ok', text: `+${addedLines} / -${removedLines} lines` },
                  ],
                },
                {
                  type: 'metrics',
                  items: [
                    { label: 'Bundle', value: `${prop.build?.totalBytes ?? 0} B` },
                    { label: 'Target', value: prop.targetPath },
                    { label: 'Determinism', value: prop.build?.ok ? 'Clean' : 'Check' },
                  ],
                },
                { type: 'diff', diff: diffText },
              ],
            },
          });
        }
        if (!previewLoaded && srcdoc) {
          previewLoaded = os.mountPreviewIframe(frame, { srcdoc });
        }
        return diffLoaded && previewLoaded;
      };
      pendingHydration.set(prop.id, hydrate);
      void hydrate().then(done => { if (done) pendingHydration.delete(prop.id); }).catch(() => {});

      if (prop.status === 'open') {
        const actions = document.createElement('div');
        actions.className = 'pane-row';
        const acceptBtn = document.createElement('button');
        acceptBtn.type = 'button';
        acceptBtn.className = 'primary';
        acceptBtn.dataset.proposalAction = 'accept';
        acceptBtn.textContent = 'Accept & Hot-Publish';
        acceptBtn.onclick = () => void acceptProposal(prop);
        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.dataset.proposalAction = 'reject';
        rejectBtn.textContent = 'Reject';
        rejectBtn.onclick = () => void wmCommand('rejectProposal', { id: prop.id });
        actions.append(acceptBtn, rejectBtn);
        card.appendChild(actions);
      }
      return card;
    });
    proposalsHost.replaceChildren(...cards);
  }

  renderTabs();

  return {
    selectTab,
    update() {
      renderProposals();
      connectGuide.update();
      const rev = getSnapshot()?.wm?.appRevision ?? 1;
      revBadge.dataset.liveRev = String(rev);
      revBadge.textContent = `app rev ${rev}`;
      if (activeTab === 'preview' && rev !== lastBuiltRev) void rebuildLiveApp(false);
    },
    destroy() {
      connectGuide.destroy();
      os.revokeBlobUrls();
    },
  };
}
