// Before the Desktop boots: does this browser have what the OS needs? Each Wasm feature the OS's
// programs are built with is checked by validating a tiny module that uses it, and each platform
// call the page makes without a fallback is looked up. If one is missing, a full-page card says
// which browsers work and what this one lacks, instead of a crash when the first program compiles.
// When only `exnref` is missing (such as Electron 33 / Chromium 130), the card also gives the V8
// flag and lets the user continue in compatibility mode without Python, Lua, less and diff.
//
// The Wasm features are the build's, not a guess (chronolog-os):
// - exnref exception handling (try_table, throw_ref): the `wasm-eh-v1` profile the Desktop's
//   image uses (setup.ts `exceptions`); C++ exceptions and setjmp/longjmp in CPython, less, lua,
//   diff (`-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false`).
// - bulk memory, sign extension, non-trapping float-to-int, mutable globals: wasm-opt's
//   `--enable-*` flags in nix-autoport and mkWasiChronologPkg, and the RISC-V core's target features.
// - multi-value and reference types: on by default in the LLVM and Rust toolchains that build them;
//   reference types also come with exceptions (`--enable-reference-types`).
//
//   engineSupport              { ok, degraded, hasExnref, canContinueWithoutExnref, missing, continueWithoutExnref }
//   whenEngineReady(start)     runs `start` immediately when ready/compat, or when user continues without exnref
//   missingFeatures(options)   the features a browser lacks (validate and globals can be stubbed)

export const NEWER_BROWSERS = 'Safari 18.4 or later, Firefox 131 or later, or Chrome 137 or later (or Electron 37+)';
export const ELECTRON_EXNREF_FLAG = "app.commandLine.appendSwitch('js-flags', '--experimental-wasm-exnref')";
export const EXNREF_COMPAT_STORAGE_KEY = 'chronolog.compat.no-exnref';

type Section = [id: number, bytes: number[]];

// A module: the header, then sections given as [id, bytes].
const leb = (n: number): number[] => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const vec = (items: (number | number[])[]): number[] => [...leb(items.length), ...items.flat()];
const section = (id: number, bytes: number[]): number[] => [id, ...leb(bytes.length), ...bytes];
// Each of `sections` is `[id, bytes]`.
const module = (...sections: Section[]): Uint8Array<ArrayBuffer> => new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flatMap(([id, bytes]) => section(id, bytes))]);
const body = (...code: number[]): number[] => { const bytes = [0x00, ...code, 0x0b]; return [...leb(bytes.length), ...bytes]; }; // no locals
const FUNC = 0x60, I32 = 0x7f, F32 = 0x7d, EXTERNREF = 0x6f, EXNREF = 0x69;
// One function of type `results` (no parameters) with `code`, plus any extra sections.
const oneFunction = (params: number[], results: number[], code: number[], { memory = false, tag = false } = {}): Uint8Array<ArrayBuffer> => module(
  [1, vec([[FUNC, ...vec(params), ...vec(results)], ...(tag ? [[FUNC, 0x00, 0x00]] : [])])],
  [3, vec([[0x00]])],
  ...(memory ? [[5, vec([[0x00, 0x01]])] as Section] : []),
  ...(tag ? [[13, vec([[0x00, 0x01]])] as Section] : []),
  [10, vec([body(...code)])],
);

export interface MissingFeature {
  id: string;
  name: string;
  why: string;
}

/** The page's globals, or a test's stand-in. */
export type EngineGlobals = typeof globalThis;

export type EngineFeature = MissingFeature & {
  wasm?: Uint8Array<ArrayBuffer>;
  has?: (globals: EngineGlobals) => boolean;
};

/** The features, each with the tiny module that needs it (or a check of the page's globals). */
export const ENGINE_FEATURES: readonly EngineFeature[] = Object.freeze([
  { id: 'exnref', name: 'WebAssembly exception handling (exnref)', why: 'Python, Lua, less and other programs use it',
    // (block (result exnref) (try_table (catch_all_ref 0) (throw $t)) unreachable) throw_ref
    wasm: oneFunction([], [], [0x02, EXNREF, 0x1f, 0x40, 0x01, 0x03, 0x00, 0x08, 0x00, 0x0b, 0x00, 0x0b, 0x0a], { tag: true }) },
  { id: 'multi-value', name: 'WebAssembly multi-value', why: 'programs are built with it',
    wasm: oneFunction([], [I32, I32], [0x41, 0x00, 0x41, 0x00]) },
  { id: 'reference-types', name: 'WebAssembly reference types', why: 'programs are built with it',
    wasm: oneFunction([], [EXTERNREF], [0xd0, EXTERNREF]) },
  { id: 'bulk-memory', name: 'WebAssembly bulk memory', why: 'programs are built with it',
    wasm: oneFunction([], [], [0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc, 0x0b, 0x00], { memory: true }) },
  { id: 'sign-ext', name: 'WebAssembly sign extension', why: 'programs are built with it',
    wasm: oneFunction([I32], [I32], [0x20, 0x00, 0xc0]) },
  { id: 'nontrapping-fptoint', name: 'WebAssembly saturating float-to-int', why: 'programs are built with it',
    wasm: oneFunction([F32], [I32], [0x20, 0x00, 0xfc, 0x00]) },
  { id: 'mutable-globals', name: 'WebAssembly mutable global exports', why: 'programs are built with it',
    wasm: module([6, vec([[I32, 0x01, 0x41, 0x00, 0x0b]])], [7, vec([[...vec([0x67]), 0x03, 0x00]])]) },
  { id: 'abort-signal-any', name: 'AbortSignal.any', why: 'the page uses it to stop work',
    has: (g: EngineGlobals) => typeof g.AbortSignal?.any === 'function' },
  { id: 'promise-with-resolvers', name: 'Promise.withResolvers', why: 'the page uses it',
    has: (g: EngineGlobals) => typeof g.Promise?.withResolvers === 'function' },
]);

export interface MissingFeaturesOptions {
  globals?: EngineGlobals;
  validate?: (bytes: Uint8Array<ArrayBuffer>) => unknown;
}

export interface EngineSupportState {
  ok: boolean;
  degraded: boolean;
  hasExnref: boolean;
  canContinueWithoutExnref: boolean;
  missing: MissingFeature[];
  continueWithoutExnref: () => boolean;
}

/** Whether `exnref` is the ONLY missing feature (all baseline Wasm, Web Crypto and JS APIs exist). */
export function isExnrefOnlyMissing(missing: readonly Pick<MissingFeature, 'id'>[]): boolean {
  return missing.length === 1 && missing[0]?.id === 'exnref';
}

/** Whether the user already opted into no-exnref compatibility mode via `?compat=no-exnref` or sessionStorage. */
export function compatModeRequested(globals: EngineGlobals = globalThis): boolean {
  try {
    const search = globals.location?.search;
    if (typeof search === 'string' && new URLSearchParams(search).get('compat') === 'no-exnref') return true;
  } catch { /* ignore invalid location */ }
  try {
    if (globals.sessionStorage?.getItem(EXNREF_COMPAT_STORAGE_KEY) === '1') return true;
  } catch { /* storage may be unavailable in restricted contexts */ }
  return false;
}

/**
 * The features this browser lacks, as `{ id, name, why }`. `validate` defaults to
 * WebAssembly.validate; `globals` to globalThis. No WebAssembly at all (as in Lockdown Mode on an
 * iPhone or Mac) is one entry, `webassembly`.
 */
export function missingFeatures({ globals = globalThis, validate = globals.WebAssembly?.validate?.bind(globals.WebAssembly) }: MissingFeaturesOptions = {}): MissingFeature[] {
  const missing: MissingFeature[] = [];
  if (typeof validate !== 'function') missing.push({ id: 'webassembly', name: 'WebAssembly', why: 'every program here is WebAssembly' });
  for (const feature of ENGINE_FEATURES) {
    let ok: boolean;
    if (feature.has) ok = feature.has(globals);
    else if (typeof validate !== 'function') continue;
    // A feature without `has` has a `wasm` module
    else { try { ok = validate(feature.wasm as Uint8Array<ArrayBuffer>) === true; } catch { ok = false; } }
    if (!ok) missing.push({ id: feature.id, name: feature.name, why: feature.why });
  }
  if (!globals.crypto?.subtle) missing.push({ id: 'secure-context', name: 'Web Crypto (an HTTPS page)', why: 'every change is signed on this device' });
  return missing;
}

/** The card's words for what is missing. */
export function unsupportedText(missing: readonly Pick<MissingFeature, 'id'>[]): { title: string; lead: string; electronHint?: string } {
  const ids = new Set(missing.map(m => m.id));
  if (ids.has('webassembly')) {
    return { title: 'This browser has WebAssembly turned off', lead: 'The Desktop runs its programs as WebAssembly. On an iPhone, iPad or Mac, Lockdown Mode turns it off: allow this site in Lockdown Mode, or open the page in another browser.' };
  }
  if (ids.size === 1 && ids.has('secure-context')) {
    return { title: 'Open this page over HTTPS', lead: 'The Desktop signs every change on this device, which browsers allow only on a secure (https://) page.' };
  }
  if (ids.has('exnref')) {
    return {
      title: 'This demo needs a newer browser',
      lead: `Open it in ${NEWER_BROWSERS}.`,
      electronHint: `Using Electron or an embedded Chromium browser (such as Electron 33 / Chromium 130)? Upgrade to Electron 37+ (Chrome 137+), or start Electron with the V8 flag: ${ELECTRON_EXNREF_FLAG}`,
    };
  }
  return { title: 'This demo needs a newer browser', lead: `Open it in ${NEWER_BROWSERS}.` };
}

function setEngineGate(doc: Document | undefined, gate: 'pending' | 'ready' | 'compat' | 'blocked'): void {
  const root = doc?.documentElement as ({ dataset?: Record<string, string>; setAttribute?: (k: string, v: string) => void } | null | undefined);
  if (!root) return;
  if (root.dataset) root.dataset.engineGate = gate;
  else root.setAttribute?.('data-engine-gate', gate);
}

/** Mount a non-intrusive dismissible top notice when running in no-exnref compatibility mode. */
export function showCompatBanner(doc: Document = globalThis.document): HTMLElement | null {
  if (!doc?.body) return null;
  const existing = typeof doc.getElementById === 'function' ? doc.getElementById('engine-compat-banner') : null;
  if (existing) return existing;
  const banner = doc.createElement('div');
  banner.id = 'engine-compat-banner';
  banner.setAttribute('role', 'status');
  banner.style.cssText = 'position:fixed;top:calc(var(--sb-h, 36px) + 6px);left:50%;transform:translateX(-50%);z-index:95;display:flex;align-items:center;gap:10px;flex-wrap:wrap;max-width:min(58rem,calc(100vw - 24px));padding:8px 12px;border-radius:10px;border:1px solid color-mix(in srgb,CanvasText 22%,transparent);background:var(--ds-surface,Canvas);color:var(--ds-ink,CanvasText);box-shadow:0 8px 24px rgba(0,0,0,.18);font:12.5px/1.4 system-ui,sans-serif';
  const copy = doc.createElement('span');
  copy.style.cssText = 'flex:1 1 20rem';
  copy.textContent = `Compatibility mode (no exnref): shell, files and editor work; Python, Lua, less and diff need Chrome 137+, Electron 37+, or Electron flag ${ELECTRON_EXNREF_FLAG}`;
  const dismiss = doc.createElement('button');
  dismiss.type = 'button';
  dismiss.setAttribute('data-dismiss-compat', '1');
  dismiss.textContent = 'Dismiss';
  dismiss.style.cssText = 'padding:4px 10px;border-radius:7px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:transparent;color:inherit;cursor:pointer;font:600 12px/1.2 system-ui,sans-serif';
  dismiss.addEventListener?.('click', () => { banner.remove?.(); });
  banner.append(copy, dismiss);
  doc.body.append(banner);
  return banner;
}

/** Replace the page with a card that says what is needed and, under Details, what is missing. */
export function showUnsupported(
  missing: readonly MissingFeature[],
  doc: Document = globalThis.document,
  { onContinue }: { onContinue?: () => void } = {},
): HTMLElement {
  const text = unsupportedText(missing);
  const canContinue = isExnrefOnlyMissing(missing);
  const card = doc.createElement('main');
  card.id = 'engine-unsupported';
  card.setAttribute('role', 'alert');
  card.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif;overflow:auto';
  const box = doc.createElement('div');
  box.style.cssText = 'max-width:38rem;display:grid;gap:12px';
  const h1 = doc.createElement('h1');
  h1.style.cssText = 'font-size:1.4rem;margin:0';
  h1.textContent = text.title;
  const lead = doc.createElement('p');
  lead.style.cssText = 'margin:0';
  lead.textContent = text.lead;
  box.append(h1, lead);

  if (text.electronHint) {
    const tip = doc.createElement('div');
    tip.setAttribute('data-electron-hint', '1');
    tip.style.cssText = 'padding:12px 14px;border-radius:10px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent);background:color-mix(in srgb,CanvasText 5%,Canvas);display:grid;gap:6px;font-size:0.92rem';
    const tipText = doc.createElement('p');
    tipText.style.cssText = 'margin:0';
    tipText.textContent = 'Using Electron or an embedded Chromium browser (such as Electron 33 / Chromium 130)? Upgrade to Electron 37+ (Chrome 137+), or start Electron with this V8 flag:';
    const pre = doc.createElement('pre');
    pre.style.cssText = 'margin:0;padding:8px 10px;border-radius:6px;overflow:auto;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:color-mix(in srgb,CanvasText 8%,Canvas)';
    const code = doc.createElement('code');
    code.textContent = ELECTRON_EXNREF_FLAG;
    pre.append(code);
    tip.append(tipText, pre);
    box.append(tip);
  }

  if (canContinue) {
    const actions = doc.createElement('div');
    actions.style.cssText = 'display:grid;gap:6px';
    const btn = doc.createElement('button');
    btn.id = 'engine-continue-compat';
    btn.type = 'button';
    btn.textContent = 'Continue anyway (without Python, Lua & less)';
    btn.style.cssText = 'justify-self:start;padding:10px 16px;border-radius:10px;border:1px solid color-mix(in srgb,CanvasText 30%,transparent);background:CanvasText;color:Canvas;font:600 0.95rem/1.2 system-ui,sans-serif;cursor:pointer';
    btn.addEventListener?.('click', () => { onContinue?.(); });
    const note = doc.createElement('p');
    note.style.cssText = 'margin:0;font-size:0.88rem;opacity:0.8';
    note.textContent = 'The Desktop shell, files, editor and standard Wasm tools still work. Programs built with exnref (Python, Lua, less, diff) will report a compatibility notice if run.';
    actions.append(btn, note);
    box.append(actions);
  }

  const details = doc.createElement('details');
  const summary = doc.createElement('summary');
  summary.textContent = 'What this browser is missing';
  const list = doc.createElement('ul');
  for (const m of missing) {
    const li = doc.createElement('li');
    li.textContent = `${m.name}: ${m.why}`;
    list.append(li);
  }
  details.append(summary, list);
  box.append(details);
  card.append(box);
  doc.body.append(card);
  return card;
}

/** Check this browser; reveal the desktop when ready, or show the card before chrome renders. */
export function checkEngine({
  doc = globalThis.document,
  globals = globalThis,
  validate,
  onContinue,
}: MissingFeaturesOptions & { doc?: Document; onContinue?: () => void } = {}): EngineSupportState {
  const missing = missingFeatures({ globals, validate });
  const hasExnref = !missing.some(m => m.id === 'exnref');
  const canContinue = isExnrefOnlyMissing(missing);
  const listeners = new Set<() => void>();
  if (onContinue) listeners.add(onContinue);

  if (missing.length === 0) {
    setEngineGate(doc, 'ready');
    return { ok: true, degraded: false, hasExnref: true, canContinueWithoutExnref: false, missing, continueWithoutExnref: () => true };
  }

  if (canContinue && compatModeRequested(globals)) {
    setEngineGate(doc, 'compat');
    if (doc?.body) showCompatBanner(doc);
    return { ok: false, degraded: true, hasExnref: false, canContinueWithoutExnref: true, missing, continueWithoutExnref: () => true };
  }

  setEngineGate(doc, 'blocked');
  let card: HTMLElement | null = null;
  const state: EngineSupportState = {
    ok: false,
    degraded: false,
    hasExnref,
    canContinueWithoutExnref: canContinue,
    missing,
    continueWithoutExnref() {
      if (!canContinue) return false;
      if (state.degraded) return true;
      state.degraded = true;
      try { globals.sessionStorage?.setItem(EXNREF_COMPAT_STORAGE_KEY, '1'); } catch { /* ignore */ }
      card?.remove?.();
      card = null;
      setEngineGate(doc, 'compat');
      if (doc?.body) showCompatBanner(doc);
      for (const fn of [...listeners]) {
        listeners.delete(fn);
        fn();
      }
      return true;
    },
  };
  if (doc?.body) {
    card = showUnsupported(missing, doc, {
      ...(canContinue ? { onContinue: () => { state.continueWithoutExnref(); } } : {}),
    });
  }
  return state;
}

const readyListeners: (() => void)[] = [];
let readyRan = false;

function runReadyListeners(): void {
  if (readyRan) return;
  readyRan = true;
  while (readyListeners.length) readyListeners.shift()?.();
}

// Checked once, when the page loads, before the Desktop chrome mounts or boots (page.ts imports this first).
export const engineSupport: EngineSupportState = typeof document === 'undefined'
  ? { ok: true, degraded: false, hasExnref: true, canContinueWithoutExnref: false, missing: [], continueWithoutExnref: () => true }
  : checkEngine({ onContinue: runReadyListeners });

/** Run `start` once the browser passes the engine check (or the user opts into no-exnref compatibility mode). */
export function whenEngineReady(start: () => void): void {
  if (engineSupport.ok || engineSupport.degraded) {
    start();
    return;
  }
  if (!engineSupport.canContinueWithoutExnref) return;
  readyListeners.push(start);
}
