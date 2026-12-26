// SPDX-License-Identifier: MIT
/**
 * Full-stack Live Preview inside the Chronolog Desktop UI.
 *
 * Serves static HTML/CSS/JS/SVG assets directly from the shared VFS (`/shared/app` by default)
 * inside a sandboxed iframe (`sandbox="allow-scripts"`) and bridges `fetch('/api/...')` and
 * `fetch('http://localhost/...')` calls over `postMessage` into deterministic in-guest WASI
 * handlers (`node` or `python3`), using the same `cl_preview_req` JSON contract as
 * `@chronolog/wasm-os`'s `serveOsPreview()`.
 */

import {
  PREVIEW_BRIDGE_CHANNEL as BRIDGE_CHANNEL,
  buildPreviewDocument,
  buildSelfHostedSource,
  currentSourceHeadSha,
  dispatchPreviewRequest,
  dispatchVirtualPortRequest,
  listVirtualPorts,
  postHmrPatch,
  readBuiltVfsFiles,
  registerVirtualPort,
} from '@tendriller/kit/helpers/source-preview';
import { extractBuildErrorLocation } from './diff-utils.mjs';

const PRIVATE_SRC_DRAFT_PREFIX = '/shared/.src-draft';
const PRIVATE_SRC_WORK_DIR = '/shared/builds/src-work';

export { buildPreviewDocument, dispatchPreviewRequest, dispatchVirtualPortRequest, listVirtualPorts, postHmrPatch, registerVirtualPort };

/**
 * Combined signature of `/src` Git HEAD and current VFS file tree so both Git commits and direct
 * file edits (Files / Nano) trigger automatic rebuilds in Live Preview.
 * @param {import('@tendriller/kit/helpers/source-preview').PreviewOs} os
 * @param {import('./page.mjs').DesktopSession | null} [session]
 * @param {string} [srcDir]
 */
export async function srcTreeSignature(os, session = null, srcDir = '/src') {
  const clean = srcDir.replace(/\/+$/u, '') || '/src';
  const [headSha, entries, draftEntries] = await Promise.all([
    currentSourceHeadSha(os, session, clean).catch(() => ''),
    os.tree(clean).list().catch(() => []),
    os.tree(PRIVATE_SRC_DRAFT_PREFIX).list().catch(() => []),
  ]);
  const list = /** @type {{ path?: string, size?: number, version?: unknown }[]} */ (/** @type {unknown} */ ([
    ...(Array.isArray(entries) ? entries : []),
    ...(Array.isArray(draftEntries) ? draftEntries : []),
  ]));
  const filesDigest = list
    .map(e => `${e.path}:${e.size ?? 0}:${e.version ?? ''}`)
    .sort()
    .join('|');
  return `src:${headSha ?? ''}|${filesDigest}`;
}

/** @typedef {{ level: string, message: string, at: number }} ConsoleError */
/** What the preview reports of itself. @typedef {{ appDir: string, status: string, handlerPath?: string | null, buildError?: string | null, consoleErrors: ConsoleError[], commitSha?: string, buildMs?: number }} Telemetry */
/** @typedef {Awaited<ReturnType<typeof readBuiltVfsFiles>>} BuiltFiles */
/** What staging or publishing answered. @typedef {{ treeRoot?: string, fileCount?: number, previewPath?: string }} Staged */

/**
 * The private drive as a preview uses it. A command there answers its exit code alone, and a
 * preview asks whether it was `ok`.
 * @param {ReturnType<typeof import('@tendriller/kit/helpers/local-sandbox').localVfsAdapter>} drive
 * @returns {import('@tendriller/kit/helpers/source-preview').PreviewOs}
 */
export function privatePreviewOs(drive) {
  const os = {
    file: drive.file,
    tree: drive.tree,
    async run(/** @type {string} */ command, /** @type {Parameters<typeof drive.run>[1]} */ options) {
      const reply = await drive.run(command, options);
      return { ...reply, ok: reply.exitCode === 0 };
    },
    async writeFiles(/** @type {readonly { path: string, text: string, mediaType?: string }[]} */ files) {
      for (const { path, text, mediaType } of files) await drive.file(path).writeText(text, { mediaType });
    },
  };
  return /** @type {import('@tendriller/kit/helpers/source-preview').PreviewOs} the calls a preview makes */ (/** @type {unknown} */ (os));
}

/**
 * Mount the interactive Full-Stack Live Preview Desktop window.
 * @param {HTMLElement} container
 * @param {object} options
 * @param {import('@tendriller/kit/helpers/source-preview').PreviewOs} options.os
 * @param {import('./page.mjs').DesktopSession | null} [options.session]
 * @param {() => boolean} [options.canWrite]
 * @param {() => boolean} [options.canPublish]
 * @param {string} [options.initialDir]
 * @param {boolean} [options.privateSrc]
 * @param {((path: string) => unknown) | null} [options.onOpenFile]
 * @param {((telemetry: Telemetry) => unknown) | null} [options.onTelemetry]
 * @param {((release: { branch: string, files: BuiltFiles, commitSha: string | null }) => Promise<Staged> | Staged) | null} [options.onStagePreview]
 * @param {((release: { branch: string, files: BuiltFiles, expectedTreeRoot?: string, commitSha: string | null }) => Promise<Staged> | Staged) | null} [options.onPublishLive]
 */
export function createLivePreview(container, {
  os,
  session = null,
  canWrite = () => true,
  canPublish = () => false,
  initialDir = '/shared/app',
  privateSrc = false,
  onOpenFile = null,
  onTelemetry = null,
  onStagePreview = null,
  onPublishLive = null,
} = /** @type {{ os: import('@tendriller/kit/helpers/source-preview').PreviewOs }} a caller always gives an OS */ ({})) {
  const bridgeId = `lp-${Math.random().toString(36).slice(2, 10)}`;
  let appDir = initialDir;
  let handlerPath = '';
  let autoReload = true;
  let autoRebuild = true;
  let lastDigest = '';
  /** @type {string | null} */
  let lastHtml = null;
  /** @type {Record<string, string> | null} */
  let lastAssets = null;
  let lastAutoBuildDigest = '';
  let lastWatchedSourceSig = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let hmrTimer = null;
  /** @type {(Staged & { files: BuiltFiles, commitSha: string | null }) | null} */
  let stagedRelease = null;
  let loading = false;
  /** @type {{ method: unknown, url: unknown, status: number, ms: number, mode: unknown, preview: string }[]} */
  const reqLog = [];
  /** @type {ConsoleError[]} */
  let consoleErrors = [];
  /** @type {ReturnType<typeof setTimeout> | null} */
  let telemetryTimer = null;
  let lastTelemetrySig = '';
  const emitTelemetry = (/** @type {Telemetry} */ payload, { immediate = false } = {}) => {
    if (!onTelemetry) return;
    const sig = JSON.stringify([payload.appDir, payload.status, payload.buildError ?? null, payload.consoleErrors]);
    if (sig === lastTelemetrySig) return;
    clearTimeout(/** @type {ReturnType<typeof setTimeout> | undefined} */ (telemetryTimer));
    const send = () => {
      telemetryTimer = null;
      lastTelemetrySig = sig;
      try { void onTelemetry(payload); } catch {}
    };
    if (immediate) send();
    else telemetryTimer = setTimeout(send, 450);
  };

  const root = document.createElement('div');
  root.className = 'lp-wrap';
  root.style.cssText = 'display:flex;flex-direction:column;height:100%;min-height:0;background:var(--deck-surface,#111815);color:var(--deck-text,#e8f0ec);font:13px/1.4 system-ui,sans-serif';

  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--deck-line,#24332b);background:var(--deck-panel,#16211c)';

  const dirIn = document.createElement('input');
  dirIn.type = 'text';
  dirIn.value = appDir;
  dirIn.placeholder = '/shared/app';
  dirIn.title = 'App directory in VFS';
  dirIn.setAttribute('aria-label', 'App directory');
  dirIn.style.cssText = 'width:140px;padding:3px 7px;border:1px solid var(--deck-line,#2a3b33);border-radius:6px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';

  const apiIn = document.createElement('input');
  apiIn.type = 'text';
  apiIn.value = '';
  apiIn.placeholder = 'API handler (auto: api.mjs / api.py)';
  apiIn.title = 'Optional dynamic WASI /api/* handler in VFS';
  apiIn.setAttribute('aria-label', 'API handler path');
  apiIn.style.cssText = 'flex:1 1 180px;min-width:140px;padding:3px 7px;border:1px solid var(--deck-line,#2a3b33);border-radius:6px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';

  const mkBtn = (/** @type {string} */ label, /** @type {string} */ title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'os-btn sm';
    b.textContent = label;
    if (title) b.title = title;
    return b;
  };
  const buildBtn = mkBtn('Build & Reload', 'Compile TypeScript/JSX or self-hosted /src with Oxc Wasm (tendril-build) and reload');
  const reloadBtn = mkBtn('↻ Reload', 'Reload preview from VFS');
  const autoBuildBtn = mkBtn('Auto-rebuild', 'Automatically rebuild and refresh when /src or /shared/app source files change');
  autoBuildBtn.setAttribute('aria-pressed', 'true');
  autoBuildBtn.onclick = () => {
    autoRebuild = !autoRebuild;
    autoBuildBtn.setAttribute('aria-pressed', String(autoRebuild));
    autoBuildBtn.style.opacity = autoRebuild ? '1' : '0.6';
  };
  const srcToggleBtn = mkBtn(initialDir === '/src' ? '/shared/app' : '/src', 'Switch between /shared/app and self-hosted /src page preview');
  srcToggleBtn.setAttribute('aria-pressed', String(initialDir === '/src'));
  srcToggleBtn.onclick = () => {
    const next = dirIn.value.trim() === '/src' ? '/shared/app' : '/src';
    dirIn.value = next;
    srcToggleBtn.textContent = next === '/src' ? '/shared/app' : '/src';
    srcToggleBtn.setAttribute('aria-pressed', String(next === '/src'));
    syncReleaseBar();
    void runBuildAndReload();
  };
  const editBtn = onOpenFile ? mkBtn('Edit code', 'Open this app’s source file in Files') : null;
  const statusEl = document.createElement('span');
  statusEl.setAttribute('role', 'status');
  statusEl.style.cssText = 'font-size:11.5px;color:var(--deck-muted,#9bb2a6);margin-left:auto';

  bar.append(dirIn, srcToggleBtn, apiIn, buildBtn, autoBuildBtn, reloadBtn, ...(editBtn ? [editBtn] : []), statusEl);

  // In-browser self-rebuilding OS release bar (shown in /src mode when publication callbacks are wired).
  const releaseBar = document.createElement('div');
  releaseBar.hidden = true;
  releaseBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:5px 8px;border-bottom:1px solid var(--deck-line,#24332b);background:var(--deck-surface,#0e1512);font-size:12px';
  const stageBtn = mkBtn('Stage Preview Branch', 'Compile /src with Oxc Wasm and stage a live ~preview/ branch release');
  const publishBtn = mkBtn('Publish Live', 'Publish the reviewed staged treeRoot to the live main branch');
  publishBtn.hidden = true;
  const reloadDesktopBtn = mkBtn('Reload into new Desktop ↻', 'Reload this tab into the newly published Desktop (open windows and files stay saved)');
  reloadDesktopBtn.hidden = true;
  reloadDesktopBtn.style.cssText = 'background:var(--os-accent,#146344);color:var(--os-on-accent,#fff);border-color:transparent';
  reloadDesktopBtn.onclick = () => location.reload();
  const releaseInfo = document.createElement('span');
  releaseInfo.style.cssText = 'color:var(--deck-muted,#9bb2a6);font-family:var(--mono,monospace);font-size:11.5px';
  const previewLink = document.createElement('a');
  previewLink.target = '_blank';
  previewLink.rel = 'noopener noreferrer';
  previewLink.hidden = true;
  previewLink.style.cssText = 'color:var(--accent,#6ed39f);font-weight:600;text-decoration:underline';
  releaseBar.append(stageBtn, publishBtn, reloadDesktopBtn, previewLink, releaseInfo);

  function syncReleaseBar() {
    const isSrc = dirIn.value.trim().replace(/\/+$/u, '') === '/src';
    releaseBar.hidden = !(isSrc && (onStagePreview || onPublishLive));
    publishBtn.hidden = !(stagedRelease && onPublishLive && canPublish());
  }
  syncReleaseBar();

  const errorBar = document.createElement('div');
  errorBar.className = 'lp-error-bar';
  errorBar.hidden = true;
  errorBar.setAttribute('role', 'alert');
  errorBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 10px;border-bottom:1px solid #b45309;background:#2b1d0e;color:#fde68a;font:12px/1.35 var(--mono,monospace)';
  const errorText = document.createElement('span');
  errorText.style.cssText = 'flex:1;min-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  const jumpErrorBtn = mkBtn('Jump to error →', 'Open the offending file and line in Files');
  jumpErrorBtn.hidden = true;
  jumpErrorBtn.style.cssText = 'background:#b45309;color:#fff;border-color:transparent';
  errorBar.append(errorText, jumpErrorBtn);

  const showBuildError = (/** @type {string} */ detail, /** @type {string} */ baseDir) => {
    const firstLine = detail.split('\n').find(l => l.trim()) || 'Build failed';
    errorText.textContent = firstLine.slice(0, 140);
    const loc = extractBuildErrorLocation(detail, baseDir);
    if (loc && onOpenFile) {
      jumpErrorBtn.hidden = false;
      jumpErrorBtn.textContent = `Jump to ${loc.path.split('/').pop()}:${loc.line} →`;
      jumpErrorBtn.onclick = () => void onOpenFile(`${loc.path}:${loc.line}:${loc.col}`);
    } else {
      jumpErrorBtn.hidden = true;
    }
    errorBar.hidden = false;
  };
  const clearBuildError = () => { errorBar.hidden = true; jumpErrorBtn.hidden = true; };

  const iframe = document.createElement('iframe');
  iframe.title = 'Live App Preview';
  iframe.sandbox = 'allow-scripts';
  iframe.style.cssText = 'flex:1;min-height:140px;width:100%;border:0;background:var(--deck-surface,#fff)';

  // Collapsible API tester & request log
  const apiDrawer = document.createElement('details');
  apiDrawer.style.cssText = 'border-top:1px solid var(--deck-line,#24332b);background:var(--deck-panel,#16211c);max-height:220px;display:flex;flex-direction:column';
  const apiSummary = document.createElement('summary');
  apiSummary.style.cssText = 'padding:5px 8px;cursor:pointer;font-size:12px;color:var(--deck-muted,#9bb2a6);user-select:none';
  apiSummary.textContent = 'API & Network (0 requests)';

  const apiForm = document.createElement('form');
  apiForm.style.cssText = 'display:flex;gap:5px;padding:4px 8px;align-items:center';
  const methodSel = document.createElement('select');
  methodSel.style.cssText = 'padding:2px 6px;border:1px solid var(--deck-line,#2a3b33);border-radius:5px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    methodSel.append(opt);
  }
  const routeIn = document.createElement('input');
  routeIn.type = 'text';
  routeIn.value = '/api/health';
  routeIn.placeholder = '/api/...';
  routeIn.style.cssText = 'flex:1;padding:3px 7px;border:1px solid var(--deck-line,#2a3b33);border-radius:5px;background:var(--deck-surface,#0e1512);color:inherit;font:12px var(--mono,monospace)';
  const sendBtn = mkBtn('Test route', 'Send a request through the in-guest WASI handler');
  sendBtn.type = 'submit';
  apiForm.append(methodSel, routeIn, sendBtn);

  const logEl = document.createElement('div');
  logEl.style.cssText = 'overflow:auto;padding:0 8px 6px;font:11.5px/1.35 var(--mono,monospace);max-height:130px';
  apiDrawer.append(apiSummary, apiForm, logEl);

  root.append(bar, releaseBar, errorBar, iframe, apiDrawer);
  container.replaceChildren(root);

  function renderLog() {
    apiSummary.textContent = `API & Network (${reqLog.length} ${reqLog.length === 1 ? 'request' : 'requests'})`;
    logEl.replaceChildren(...reqLog.slice(0, 20).map(item => {
      const row = document.createElement('div');
      row.style.cssText = 'padding:2px 0;border-bottom:1px solid #ffffff12;display:flex;gap:8px;align-items:baseline';
      const tone = item.status >= 500 ? '#f28b82' : item.status >= 400 ? '#e3b45a' : '#6ed39f';
      const statusSpan = document.createElement('span');
      statusSpan.style.cssText = `color:${tone};font-weight:600`;
      statusSpan.textContent = String(item.status);
      const reqSpan = document.createElement('span');
      reqSpan.textContent = `${item.method} ${item.url}`;
      const metaSpan = document.createElement('span');
      metaSpan.style.color = '#9bb2a6';
      metaSpan.textContent = `${item.mode} · ${item.ms}ms`;
      const prevSpan = document.createElement('span');
      prevSpan.style.cssText = 'color:#b8cfc4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1';
      prevSpan.textContent = String(item.preview ?? '');
      row.append(statusSpan, reqSpan, metaSpan, prevSpan);
      return row;
    }));
  }

  async function detectHandler(/** @type {string} */ dir, /** @type {{ path: string, kind?: string }[] | null} */ entries = null) {
    if (apiIn.value.trim()) return apiIn.value.trim();
    const candidates = [`${dir}/api.mjs`, `${dir}/api.js`, `${dir}/api.py`];
    if (Array.isArray(entries)) {
      const files = new Set(entries.filter(e => e.kind === 'file').map(e => e.path));
      return candidates.find(c => files.has(c)) ?? '';
    }
    const stats = await Promise.all(candidates.map(c => os.file(c).stat().catch(() => null)));
    const idx = stats.findIndex(Boolean);
    return idx >= 0 ? candidates[idx] : '';
  }

  const SRC_PREVIEW_OUT = '/shared/builds/src-preview';
  const effectiveServeDir = (/** @type {string} */ raw) => (raw === '/src' ? SRC_PREVIEW_OUT : raw);

  async function loadApp({ force = false } = {}) {
    if (loading) return;
    loading = true;
    const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
    appDir = effectiveServeDir(rawDir);
    srcToggleBtn.textContent = rawDir === '/src' ? '/shared/app' : '/src';
    srcToggleBtn.setAttribute('aria-pressed', String(rawDir === '/src'));
    try {
      const entries = /** @type {(import('@chronolog/wasm-os/shapes').VfsEntry & { name?: string })[]} */ (await os.tree(appDir).list().catch(() => []));
      const digest = entries.map(e => `${e.path}:${e.size ?? 0}:${e.version ?? ''}`).sort().join('|');
      handlerPath = await detectHandler(appDir, entries);
      if (!force && digest && digest === lastDigest) { loading = false; return; }
      lastDigest = digest;

      const assetEntries = entries.filter(e => e.kind === 'file' && /\.(css|js|mjs|json|svg)$/iu.test(e.name ?? /** @type {string} */ (e.path.split('/').pop())));
      const [html, ...assetTexts] = await Promise.all([
        os.file(`${appDir}/index.html`).readText().catch(() => null),
        ...assetEntries.map(entry => os.file(entry.path).readText().catch(() => null)),
      ]);
      if (!html) {
        const displayDir = rawDir === '/src' ? '/src' : appDir;
        statusEl.textContent = rawDir === '/src' ? '/src not built yet' : `No index.html in ${appDir}`;
        const hint = rawDir === '/src'
          ? 'Click <strong>Build &amp; Reload</strong> to compile <code>/src</code> with Oxc Wasm (<code>tendril-build</code>).'
          : 'Create one in Files or Terminal, then click Reload.';
        iframe.srcdoc = `<!doctype html><html style="color-scheme:light dark"><body style="margin:0;font-family:system-ui,sans-serif;padding:18px;background:Canvas;color:CanvasText"><p>No built <code>${displayDir.replace(/</gu, '&lt;')}/index.html</code> found yet.</p><p style="opacity:.75">${hint}</p></body></html>`;
        emitTelemetry({ appDir: displayDir, status: 'missing', handlerPath: handlerPath || null, buildError: null, consoleErrors: [] }, { immediate: true });
        return;
      }
      /** @type {Record<string, string>} */
      const assets = {};
      assetEntries.forEach((entry, idx) => {
        const name = entry.name ?? /** @type {string} */ (entry.path.split('/').pop());
        if (typeof assetTexts[idx] === 'string') assets[name] = assetTexts[idx];
      });
      // If index.html loads ./page.mjs and it has not been built yet while page.tsx/page.ts exists, build once automatically.
      const needsPageMjs = /<script\b[^>]*src=["'](?:\.\/)?page\.mjs["']/iu.test(html) && !assets['page.mjs'];
      const hasTsSource = entries.some(e => e.kind === 'file' && /^(?:page\.tsx|page\.ts)$/u.test(e.name ?? /** @type {string} */ (e.path.split('/').pop())));
      if (needsPageMjs && hasTsSource && lastAutoBuildDigest !== digest) {
        lastAutoBuildDigest = digest;
        loading = false;
        await runBuildAndReload();
        return;
      }
      // Zero-reload CSS HMR fast path: if HTML and all non-CSS assets are unchanged and the iframe
      // is already mounted, hot-swap only the changed <style> tags in-place (preserves DOM/scroll state!).
      if (!force && lastHtml === html && lastAssets && iframe.contentWindow) {
        const allKeys = new Set([...Object.keys(lastAssets), ...Object.keys(assets)]);
        /** @type {{ path: string, text: string }[]} */
        const changedCss = [];
        let nonCssChanged = false;
        for (const k of allKeys) {
          if (lastAssets[k] !== assets[k]) {
            if (/\.css$/iu.test(k) && typeof assets[k] === 'string') {
              changedCss.push({ path: k, text: assets[k] });
            } else {
              nonCssChanged = true;
              break;
            }
          }
        }
        if (!nonCssChanged && changedCss.length > 0 && postHmrPatch(iframe.contentWindow, { bridgeId, css: /** @type {never[]} the helper's type is from its empty default */ (changedCss) })) {
          lastAssets = { ...assets };
          statusEl.textContent = handlerPath
            ? `Live · ${appDir} + ${handlerPath.split('/').pop()} (HMR)`
            : `Live · ${appDir} (HMR)`;
          emitTelemetry({ appDir, status: 'ok', handlerPath: handlerPath || null, buildError: null, consoleErrors: [] });
          return;
        }
      }
      consoleErrors = [];
      const sdkOrigin = typeof location !== 'undefined' && /^https?:$/u.test(location.protocol) ? location.origin : '';
      iframe.srcdoc = buildPreviewDocument(html, { assets, apiPrefix: '/api', bridgeId, sdkOrigin });
      lastHtml = html;
      lastAssets = { ...assets };
      statusEl.textContent = handlerPath
        ? `Live · ${appDir} + ${handlerPath.split('/').pop()}`
        : `Live · ${appDir}`;
      emitTelemetry({ appDir, status: 'ok', handlerPath: handlerPath || null, buildError: null, consoleErrors: [] });
    } catch (err) {
      const message = /** @type {Error | undefined} */ (err)?.message ?? err;
      statusEl.textContent = `Preview error: ${message}`;
      emitTelemetry({ appDir, status: 'runtime_error', handlerPath: handlerPath || null, buildError: null, consoleErrors: [{ level: 'error', message: String(message), at: Date.now() }] }, { immediate: true });
    } finally {
      loading = false;
    }
  }

  const readBuiltOutputFiles = (/** @type {string} */ outDir) => readBuiltVfsFiles(os, outDir);

  async function runBuildAndReload({ force = false } = {}) {
    const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
    appDir = effectiveServeDir(rawDir);
    syncReleaseBar();
    statusEl.textContent = rawDir === '/src' ? 'Building /src with Oxc Wasm…' : 'Building with Oxc Wasm…';
    buildBtn.disabled = true;
    const started = performance.now();
    try {
      if (rawDir === '/src') {
        const watchedBefore = await srcTreeSignature(os, session, '/src');
        let effectiveSrcDir = '/src';
        if (privateSrc) {
          const drafts = await os.tree(PRIVATE_SRC_DRAFT_PREFIX).list().catch(() => []);
          const draftFiles = (Array.isArray(drafts) ? drafts : []).filter(e => e.kind === 'file');
          if (draftFiles.length > 0) {
            await os.run(`rm -rf /mnt${PRIVATE_SRC_WORK_DIR} && mkdir -p /mnt${PRIVATE_SRC_WORK_DIR} && cp -r /src/. /mnt${PRIVATE_SRC_WORK_DIR}/ && cp -r /mnt${PRIVATE_SRC_DRAFT_PREFIX}/. /mnt${PRIVATE_SRC_WORK_DIR}/`, { mode: 'commit' });
            effectiveSrcDir = `/mnt${PRIVATE_SRC_WORK_DIR}`;
          }
        }
        const built = await buildSelfHostedSource(os, {
          session,
          srcDir: effectiveSrcDir,
          outDir: SRC_PREVIEW_OUT,
          canWrite: canWrite(),
        });
        const { commitSha, buildMs } = built;
        lastWatchedSourceSig = watchedBefore;
        if (!built.ok) {
          const detail = /** @type {string} a failed build says why */ (built.error);
          statusEl.textContent = `/src build failed (${buildMs}ms): ${detail.slice(0, 64)}`;
          showBuildError(detail, '/src');
          iframe.srcdoc = `<!doctype html><body style="margin:0;padding:16px;background:#1a1512;color:#fde68a;font:13px/1.45 system-ui,sans-serif"><strong>Build failed for /src</strong><pre style="white-space:pre-wrap;margin:8px 0 0;font-family:monospace">${detail.replace(/</gu, '&lt;')}</pre></body>`;
          emitTelemetry({ appDir: '/src', status: 'build_error', commitSha, buildMs, handlerPath: null, buildError: detail.slice(0, 2000), consoleErrors: [] }, { immediate: true });
          return { ok: false, commitSha, buildMs };
        }
        clearBuildError();
        await loadApp({ force });
        const hmrTag = statusEl.textContent?.includes('(HMR)') ? ' (HMR)' : '';
        statusEl.textContent = `Live · /src built in ${buildMs}ms${hmrTag}`;
        emitTelemetry({ appDir: '/src', status: 'ok', commitSha, buildMs, handlerPath: null, buildError: null, consoleErrors: [] });
        return { ok: true, commitSha, buildMs };
      }
      const tsx = await os.file(`${appDir}/page.tsx`).stat().catch(() => null);
      const ts = tsx ? null : await os.file(`${appDir}/page.ts`).stat().catch(() => null);
      const src = tsx ? `${appDir}/page.tsx` : ts ? `${appDir}/page.ts` : null;
      const srcStat = tsx ?? ts;
      if (src) {
        lastWatchedSourceSig = `${appDir}:${src}:${srcStat?.version ?? srcStat?.size ?? ''}`;
        const res = await os.run(`tendril-build /mnt${src} -o /mnt${appDir}/page.mjs`, { mode: canWrite() ? 'commit' : 'ephemeral' });
        const buildMs = Math.round(performance.now() - started);
        if (!res?.ok) {
          const detail = String(res?.stderr || res?.reason || 'Build failed');
          statusEl.textContent = `Build failed (${buildMs}ms): ${detail.slice(0, 72)}`;
          showBuildError(detail, appDir);
          iframe.srcdoc = `<!doctype html><body style="margin:0;padding:16px;background:#1a1512;color:#fde68a;font:13px/1.45 system-ui,sans-serif"><strong>Build failed for ${src}</strong><pre style="white-space:pre-wrap;margin:8px 0 0;font-family:monospace">${detail.replace(/</gu, '&lt;')}</pre></body>`;
          emitTelemetry({ appDir, status: 'build_error', buildMs, handlerPath: handlerPath || null, buildError: detail.slice(0, 2000), consoleErrors: [] }, { immediate: true });
          return { ok: false, buildMs };
        }
        clearBuildError();
      }
      await loadApp({ force });
      return { ok: true, buildMs: Math.round(performance.now() - started) };
    } finally {
      buildBtn.disabled = false;
    }
  }

  stageBtn.onclick = async () => {
    if (!onStagePreview) return;
    stageBtn.disabled = true;
    publishBtn.hidden = true;
    reloadDesktopBtn.hidden = true;
    releaseInfo.textContent = 'Building & staging ~preview/…';
    try {
      const built = await runBuildAndReload({ force: true });
      if (!built?.ok) {
        releaseInfo.textContent = 'Build failed — fix errors above before staging.';
        return;
      }
      const files = await readBuiltOutputFiles(SRC_PREVIEW_OUT);
      if (!files.length) {
        releaseInfo.textContent = 'No built output files found in /shared/builds/src-preview.';
        return;
      }
      const res = await onStagePreview({ branch: 'preview', files, commitSha: built.commitSha ?? null });
      stagedRelease = { ...res, files, commitSha: built.commitSha ?? null };
      const shortRoot = String(res?.treeRoot ?? '').replace(/^cas:sha256-/u, '').slice(0, 12);
      releaseInfo.textContent = `Staged ${res?.fileCount ?? files.length} files · tree ${shortRoot}…`;
      if (res?.previewPath) {
        previewLink.href = res.previewPath;
        previewLink.textContent = 'Open ~preview/ ↗';
        previewLink.hidden = false;
      }
      syncReleaseBar();
    } catch (err) {
      releaseInfo.textContent = `Stage failed: ${/** @type {Error | undefined} */ (err)?.message ?? err}`;
    } finally {
      stageBtn.disabled = false;
    }
  };

  publishBtn.onclick = async () => {
    if (!onPublishLive || !stagedRelease) return;
    publishBtn.disabled = true;
    releaseInfo.textContent = 'Publishing reviewed treeRoot to live main…';
    try {
      const res = await onPublishLive({
        branch: 'main',
        files: stagedRelease.files,
        expectedTreeRoot: stagedRelease.treeRoot,
        commitSha: stagedRelease.commitSha,
      });
      const shortRoot = String(res?.treeRoot ?? stagedRelease.treeRoot ?? '').replace(/^cas:sha256-/u, '').slice(0, 12);
      releaseInfo.textContent = `Published live · tree ${shortRoot}…`;
      reloadDesktopBtn.hidden = false;
    } catch (err) {
      releaseInfo.textContent = `Publish failed: ${/** @type {Error | undefined} */ (err)?.message ?? err}`;
    } finally {
      publishBtn.disabled = false;
    }
  };

  async function checkAutoRebuild() {
    if (!autoRebuild || loading || buildBtn.disabled) return;
    const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
    if (rawDir === '/src') {
      const sig = await srcTreeSignature(os, session, '/src');
      if (lastWatchedSourceSig && sig !== lastWatchedSourceSig) {
        lastWatchedSourceSig = sig;
        void runBuildAndReload({ force: false });
      } else if (!lastWatchedSourceSig) {
        lastWatchedSourceSig = sig;
      }
      return;
    }
    const targetDir = effectiveServeDir(rawDir);
    const tsx = await os.file(`${targetDir}/page.tsx`).stat().catch(() => null);
    const ts = tsx ? null : await os.file(`${targetDir}/page.ts`).stat().catch(() => null);
    const src = tsx ? `${targetDir}/page.tsx` : ts ? `${targetDir}/page.ts` : null;
    const stat = tsx ?? ts;
    if (src && stat) {
      const sig = `${targetDir}:${src}:${stat.version ?? stat.size ?? ''}`;
      if (lastWatchedSourceSig && sig !== lastWatchedSourceSig) {
        lastWatchedSourceSig = sig;
        void runBuildAndReload();
        return;
      }
      if (!lastWatchedSourceSig) lastWatchedSourceSig = sig;
    }
    if (autoReload) void loadApp({ force: false });
  }

  const onMessage = async (/** @type {MessageEvent} */ ev) => {
    const data = ev.data;
    if (!data || data.channel !== BRIDGE_CHANNEL || data.bridgeId !== bridgeId) return;
    if (ev.source !== iframe.contentWindow) return;
    if (data.kind === 'telemetry') {
      const msg = String(data.message || '').trim().slice(0, 500);
      if (msg) {
        consoleErrors = [...consoleErrors.slice(-15), { level: data.level === 'warn' ? 'warn' : 'error', message: msg, at: Number(data.at) || Date.now() }];
        const hasErr = consoleErrors.some(e => e.level === 'error');
        if (hasErr) statusEl.textContent = `Runtime error · ${msg.slice(0, 72)}`;
        emitTelemetry({ appDir, status: hasErr ? 'runtime_error' : 'ok', handlerPath: handlerPath || null, buildError: null, consoleErrors });
      }
      return;
    }
    if (data.kind === 'ws-open') {
      iframe.contentWindow?.postMessage({ channel: BRIDGE_CHANNEL, bridgeId, kind: 'ws-open-ack', id: data.id }, '*');
      return;
    }
    if (data.kind === 'ws-send') {
      const wsReq = {
        port: data.port ?? null,
        method: 'POST',
        url: data.path || '/api/ws',
        headers: { 'x-chronolog-ws': '1', 'content-type': 'text/plain' },
        body: String(data.data ?? ''),
      };
      const out = await dispatchVirtualPortRequest(os, wsReq, { appDir, handlerPath, apiPrefix: '/api', session });
      iframe.contentWindow?.postMessage({
        channel: BRIDGE_CHANNEL,
        bridgeId,
        kind: 'ws-message',
        id: data.id,
        data: out.body ?? '',
      }, '*');
      return;
    }
    if (data.kind === 'ws-close') {
      iframe.contentWindow?.postMessage({ channel: BRIDGE_CHANNEL, bridgeId, kind: 'ws-close', id: data.id, code: data.code || 1000, reason: data.reason || '' }, '*');
      return;
    }
    if (data.kind !== 'request') return;
    handlerPath = await detectHandler(appDir);
    const out = await dispatchVirtualPortRequest(os, data, { appDir, handlerPath, apiPrefix: '/api', session });
    const portTag = data.port ? `localhost:${data.port}` : '';
    reqLog.unshift({ method: data.method, url: portTag ? `${portTag}${data.url}` : data.url, status: out.status, ms: out.ms, mode: out.mode, preview: String(out.body ?? '').slice(0, 140) });
    if (reqLog.length > 50) reqLog.length = 50;
    renderLog();
    iframe.contentWindow?.postMessage({
      channel: BRIDGE_CHANNEL,
      bridgeId,
      kind: 'response',
      id: data.id,
      status: out.status,
      headers: out.headers,
      body: out.body,
    }, '*');
  };
  window.addEventListener('message', onMessage);

  reloadBtn.onclick = () => void loadApp({ force: true });
  buildBtn.onclick = () => void runBuildAndReload({ force: true });
  if (editBtn) {
    editBtn.onclick = async () => {
      const rawDir = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
      if (rawDir === '/src') {
        void /** @type {NonNullable<typeof onOpenFile>} the button exists only with it */ (onOpenFile)('/src/page.mjs');
        return;
      }
      const targetDir = effectiveServeDir(rawDir);
      const candidates = [`${targetDir}/page.tsx`, `${targetDir}/page.ts`, `${targetDir}/page.mjs`, `${targetDir}/index.html`];
      const stats = await Promise.all(candidates.map(p => os.file(p).stat().catch(() => null)));
      const found = candidates[stats.findIndex(Boolean)] ?? `${targetDir}/index.html`;
      void /** @type {NonNullable<typeof onOpenFile>} */ (onOpenFile)(found);
    };
  }
  dirIn.onchange = () => void loadApp({ force: true });
  apiIn.onchange = () => void loadApp({ force: true });
  apiForm.onsubmit = async (/** @type {Event} */ ev) => {
    ev.preventDefault();
    sendBtn.disabled = true;
    try {
      handlerPath = await detectHandler(appDir);
      const method = methodSel.value;
      const url = routeIn.value.trim() || '/api/health';
      const out = await dispatchPreviewRequest(os, { method, url, headers: {}, body: '' }, { appDir, handlerPath, apiPrefix: '/api' });
      reqLog.unshift({ method, url, status: out.status, ms: out.ms, mode: out.mode, preview: String(out.body ?? '').slice(0, 200) });
      apiDrawer.open = true;
      renderLog();
    } finally {
      sendBtn.disabled = false;
    }
  };

  if (initialDir === '/src') {
    void os.file(`${SRC_PREVIEW_OUT}/index.html`).stat().catch(() => null).then(built => {
      if (built) void loadApp({ force: true });
      else void runBuildAndReload({ force: true });
    });
  } else {
    void loadApp({ force: true });
  }

  return {
    update() {
      if (!autoReload && !autoRebuild) return;
      clearTimeout(/** @type {ReturnType<typeof setTimeout> | undefined} */ (hmrTimer));
      hmrTimer = setTimeout(() => { hmrTimer = null; void checkAutoRebuild(); }, 300);
    },
    reload: () => loadApp({ force: true }),
    setDir(/** @type {string} */ nextDir) {
      const clean = String(nextDir || '/shared/app').trim().replace(/\/+$/u, '') || '/shared/app';
      const cur = dirIn.value.trim().replace(/\/+$/u, '') || '/shared/app';
      if (cur === clean && lastDigest) return;
      dirIn.value = clean;
      srcToggleBtn.textContent = clean === '/src' ? '/shared/app' : '/src';
      srcToggleBtn.setAttribute('aria-pressed', String(clean === '/src'));
      lastDigest = '';
      lastWatchedSourceSig = '';
      syncReleaseBar();
      void runBuildAndReload({ force: true });
    },
    openPath(/** @type {string} */ path) {
      if (onOpenFile) void onOpenFile(path);
    },
    destroy() {
      clearTimeout(/** @type {ReturnType<typeof setTimeout> | undefined} */ (telemetryTimer));
      clearTimeout(/** @type {ReturnType<typeof setTimeout> | undefined} */ (hmrTimer));
      window.removeEventListener('message', onMessage);
      iframe.srcdoc = '';
    },
  };
}
