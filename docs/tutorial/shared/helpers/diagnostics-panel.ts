import { persistentStorageState } from '@chronolog/peer-session/browser';
import { localDataClosed } from './page-storage.ts';
import { useStyle } from '../ui/foundation.ts';
// DevTools-free in-page diagnostics surface (W4).
// Publishes a machine-readable JSON snapshot in <script type="application/json" id="tendriller-diagnostics">
// and a lightweight toggleable panel so browser agents without JS injection or DevTools can inspect health.

const STYLE = `
.dg{display:grid;gap:1rem;min-width:0;font-size:.92rem}
.dg h3{margin:0;font-size:.95rem;font-weight:650;letter-spacing:-.01em;color:var(--ds-ink)}
.dg .dg-head{display:flex;gap:.75rem;align-items:center;padding:.9rem 1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.dg .dg-head .dot{width:.8rem;height:.8rem;border-radius:50%;background:var(--ds-ok);flex:none;box-shadow:0 0 0 4px color-mix(in srgb,var(--ds-ok) 18%,transparent)}
.dg .dg-head[data-tone=warn] .dot{background:var(--ds-warn);box-shadow:0 0 0 4px color-mix(in srgb,var(--ds-warn) 18%,transparent)}
.dg .dg-head[data-tone=bad] .dot{background:var(--ds-danger);box-shadow:0 0 0 4px color-mix(in srgb,var(--ds-danger) 18%,transparent)}
.dg .dg-head b{display:block}.dg .dg-head span{color:var(--ds-muted);font-size:.86rem}
.dg section{display:grid;gap:.45rem}
.dg ul{list-style:none;margin:0;padding:0;display:grid;gap:.3rem}
.dg li{display:grid;grid-template-columns:1.4rem minmax(0,1fr) auto;gap:.6rem;align-items:center;padding:.45rem .7rem;border-radius:10px;background:var(--ds-surface-2)}
.dg li .mark{font-weight:800;text-align:center}.dg li[data-ok=true] .mark{color:var(--ds-ok)}.dg li[data-ok=false] .mark{color:var(--ds-danger)}.dg li[data-ok=unknown] .mark{color:var(--ds-muted)}.dg li[data-ok=warn] .mark{color:var(--ds-warn)}
.dg li small{color:var(--ds-muted)}
.dg .dg-row{display:flex;gap:.4rem;flex-wrap:wrap;align-items:center}
.dg .dg-btn{font:inherit;font-size:.85rem;font-weight:600;padding:.4rem .8rem;border-radius:10px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:inherit;cursor:pointer}
.dg details summary{cursor:pointer;color:var(--ds-muted);font-weight:600;font-size:.86rem}
.dg pre{margin:.5rem 0 0;overflow:auto;max-height:260px;font-size:.74rem;padding:.7rem;border-radius:10px;background:var(--ds-surface-2)}
`;
const CHECKS = [
  ['indexedDb', 'Keeps your work on this device', 'Saving offline'],
  ['storagePersisted', 'Protected when space runs low', 'The browser may clear it when space runs low. Installing the app or using it offline asks to keep it.'],
  ['webWorkers', 'Does heavy work in the background', 'Background work'],
  ['webCrypto', 'Encrypts and signs on this device', 'Encryption'],
  ['webAssembly', 'Runs the page’s own rules locally', 'Fast local code'],
  ['webLocks', 'Coordinates tabs, so only one writes at a time', 'Tab coordination'],
] as const;
const PHASES: Record<string, string> = { ready: 'Ready', opening: 'Opening', unknown: 'Starting', closed: 'Closed' };

/** What the panel shows and publishes. */
export interface DiagnosticsState {
  schemaVersion: number;
  updatedAt: string;
  capabilities: {
    webWorkers: boolean;
    sharedWorker: boolean;
    webAssembly: boolean;
    webLocks: boolean;
    webCrypto: boolean;
    opfs: boolean;
    indexedDb: boolean;
    storageBackend: string;
    storagePersisted: boolean | 'unknown';
    storagePersistence?: string;
  };
  localOwnerStatus: string;
  transportReachability: { https: string; relayWebSocket: string; directWebRtc: string };
  sessionStatus: { phase: string; canAuthor: boolean; connectedPeers: number };
  lastStoredOperationId: string | null;
  availabilityNotice: string;
}

export interface DiagnosticsPatch {
  localOwnerStatus?: string;
  storageBackend?: string;
  lastStoredOperationId?: string | null;
  sessionStatus?: Partial<DiagnosticsState['sessionStatus']>;
  transportReachability?: Partial<DiagnosticsState['transportReachability']>;
}

/**
 * Mount the diagnostics panel (or publish only the JSON when `container` is null/undefined).
 */
export function mountDiagnosticsPanel(
  container: Element | null | undefined,
  { appName = 'Tendriller app' }: { appName?: string } = {},
): Readonly<{ update: (patch?: DiagnosticsPatch) => void; snapshot: () => DiagnosticsState; close: () => void }> {
  let script = document.getElementById('tendriller-diagnostics') as HTMLScriptElement | null;
  if (!script) {
    script = document.createElement('script');
    script.id = 'tendriller-diagnostics';
    script.type = 'application/json';
    document.head.appendChild(script);
  }
  useStyle('dg-style', STYLE);
  const h = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    { dataset, ariaLabel, ...props }: { dataset?: Record<string, string>; ariaLabel?: string; [key: string]: unknown } = {},
    ...children: (Node | string | null | undefined)[]
  ): HTMLElementTagNameMap[K] => {
    const n = Object.assign(document.createElement(tag), props);
    Object.assign(n.dataset, dataset ?? {});
    if (ariaLabel) n.setAttribute('aria-label', ariaLabel);
    n.append(...children.filter((c): c is Node | string => c != null));
    return n;
  };

  // A plain-language health check first; the exact JSON (also in #tendriller-diagnostics) one click away.
  const headTitle = h('b'), headText = h('span');
  const head = h('div', { className: 'dg-head' }, h('span', { className: 'dot' }), h('div', {}, headTitle, headText));
  const deviceList = h('ul', { ariaLabel: 'This device' }), connectionList = h('ul', { ariaLabel: 'Connection' });
  const copied = h('span', { role: 'status', className: 'dg-note' });
  const copy = h('button', { type: 'button', className: 'dg-btn ds-btn secondary sm', textContent: 'Copy report for support' });
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(state, null, 2)); copied.textContent = 'Copied. Paste it into your message.'; }
    catch { copied.textContent = 'Couldn’t copy; open “Technical details” and select the text.'; }
  });
  const pre = h('pre', { id: 'tendriller-diagnostics-view' });
  const panel = h('div', { id: 'tendriller-diagnostics-panel', className: 'dg' }, head,
    h('section', {}, h('h3', { textContent: 'This device' }), deviceList),
    h('section', {}, h('h3', { textContent: 'Connection' }), connectionList),
    h('div', { className: 'dg-row' }, copy, copied),
    h('details', {}, h('summary', { textContent: `Technical details (${appName})` }), pre));
  if (container) container.appendChild(panel);

  const state: DiagnosticsState = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    capabilities: {
      webWorkers: typeof Worker === 'function',
      sharedWorker: typeof SharedWorker === 'function',
      webAssembly: typeof WebAssembly === 'object' && typeof WebAssembly.compile === 'function',
      webLocks: typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function',
      webCrypto: typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function',
      opfs: typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function',
      indexedDb: typeof indexedDB !== 'undefined',
      storageBackend: 'unknown',
      storagePersisted: 'unknown',
    },
    localOwnerStatus: 'unknown',
    transportReachability: { https: 'unknown', relayWebSocket: 'unknown', directWebRtc: 'unknown' },
    sessionStatus: { phase: 'unknown', canAuthor: false, connectedPeers: 0 },
    lastStoredOperationId: null,
    availabilityNotice: 'A closed or suspended browser tab cannot accept remote commands until reopened or handed off.',
  };

  const row = (ok: boolean | 'warn' | 'unknown', title: string, detail: string | null = null) =>
    h('li', { dataset: { ok: String(ok) } },
      h('span', { className: 'mark', textContent: ok === true ? '✓' : ok === false ? '✕' : ok === 'warn' ? '!' : '…' }),
      h('span', {}, title, detail ? h('small', { textContent: ` · ${detail}` }) : null));
  function render(): void {
    state.updatedAt = new Date().toISOString();
    const serialized = JSON.stringify(state, null, 2);
    (script as HTMLScriptElement).textContent = serialized;
    pre.textContent = serialized;
    const caps = state.capabilities, s = state.sessionStatus;
    deviceList.replaceChildren(...CHECKS.map(([key, title, hint]) => {
      const value = caps[key];
      return row(value === 'unknown' ? 'unknown' : value ? true : key === 'storagePersisted' ? 'warn' : false, title, value === false && key === 'storagePersisted' ? hint : null);
    }));
    const missing = CHECKS.filter(([key]) => key !== 'storagePersisted' && caps[key] === false);
    connectionList.replaceChildren(
      row(s.phase === 'ready' ? true : s.phase === 'unknown' ? 'unknown' : false, `Local copy: ${PHASES[s.phase] ?? s.phase}`, state.localOwnerStatus !== 'unknown' ? `owner ${state.localOwnerStatus}` : null),
      row(Boolean(s.canAuthor), s.canAuthor ? 'This device can make changes' : 'This device can’t make changes yet'),
      row(s.connectedPeers > 0 ? true : 'unknown', s.connectedPeers > 0 ? `Connected to ${s.connectedPeers} other ${s.connectedPeers === 1 ? 'device' : 'devices'}` : 'No other device linked directly right now', s.connectedPeers > 0 ? null : 'changes still sync through the host'),
      ...(state.lastStoredOperationId ? [row(true, 'Last saved change', String(state.lastStoredOperationId).slice(0, 8) + '…')] : []));
    const tone = missing.length ? 'bad' : !s.canAuthor || caps.storagePersisted === false ? 'warn' : 'ok';
    head.dataset.tone = tone;
    headTitle.textContent = tone === 'bad' ? 'This browser is missing something the page needs' : tone === 'warn' ? 'Working, with one thing to know' : 'Everything looks healthy';
    headText.textContent = tone === 'bad' ? `Missing: ${missing.map(([, , hint]) => hint.toLowerCase()).join(', ')}. Try an up-to-date browser.`
      : !s.canAuthor ? 'This device is waiting to be let in, or can only read.'
        : caps.storagePersisted === false ? 'Your work is saved here, but the browser may clear it when space runs low.' : 'Saving, encryption and sync all work on this device.';
  }

  async function probePersistence(): Promise<void> {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage) {
        // Diagnostics only read the grant. The runtime requests persistence when the app is
        // installed or this device first holds writes it could not deliver (docs/LOCAL_FIRST.md).
        const persistence = await persistentStorageState();
        state.capabilities.storagePersisted = persistence === 'persisted';
        state.capabilities.storagePersistence = persistence;
        state.capabilities.storageBackend = state.capabilities.opfs ? 'opfs-or-indexeddb' : state.capabilities.indexedDb ? 'indexeddb' : 'unavailable';
      }
    } catch {
      state.capabilities.storagePersisted = false;
    }
    render();
  }

  void probePersistence();
  render();

  return Object.freeze({
    update(patch: DiagnosticsPatch = {}): void {
      if (patch.localOwnerStatus !== undefined) state.localOwnerStatus = patch.localOwnerStatus;
      if (patch.storageBackend !== undefined) state.capabilities.storageBackend = patch.storageBackend;
      if (patch.lastStoredOperationId !== undefined) state.lastStoredOperationId = patch.lastStoredOperationId;
      if (patch.sessionStatus) Object.assign(state.sessionStatus, patch.sessionStatus);
      if (patch.transportReachability) Object.assign(state.transportReachability, patch.transportReachability);
      render();
    },
    snapshot: () => structuredClone(state),
    close(): void { panel.remove(); },
  });
}

/**
 * Best-effort lifecycle notification only. Callers must supply a real flush; a no-op
 * does not flush storage or create a checkpoint. Browsers need not await promises
 * during eviction. Durable intent must already be saved before sending commands.
 * Once this page's local data is removed (`tendril.local.closed`), it never flushes again.
 * Returns a function that stops listening.
 */
export function registerLifecycleFlush(
  onFlush: () => unknown,
  { onError = () => {}, runtime = (globalThis as unknown as { tendril?: Window['tendril'] }).tendril }: { onError?: (error: unknown) => unknown; runtime?: Window['tendril'] | null } = {},
): () => void {
  if (typeof onFlush !== 'function') throw TypeError('Provide a lifecycle flush callback.');
  // Observe asynchronous failures too, including a rejecting error reporter.
  const failed = (error: unknown) => { try { Promise.resolve(onError(error)).catch(() => {}); } catch {} };
  const flush = () => { if (localDataClosed(runtime)) return; try { Promise.resolve(onFlush()).catch(failed); } catch (error) { failed(error); } };
  const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', flush);
  document.addEventListener('freeze', flush);
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', flush);
    document.removeEventListener('freeze', flush);
  };
}
