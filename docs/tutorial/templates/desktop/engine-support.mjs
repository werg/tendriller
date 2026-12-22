// Before the Desktop boots: does this browser have what the OS needs? Each Wasm feature the OS's
// programs are built with is checked by validating a tiny module that uses it, and each platform
// call the page makes without a fallback is looked up. If one is missing, a full-page card says
// which browsers work and what this one lacks, instead of a crash when the first program compiles.
//
// The Wasm features are the build's, not a guess (chronolog-os):
// - exnref exception handling (try_table, throw_ref): the `wasm-eh-v1` profile the Desktop's
//   image uses (setup.mjs `exceptions`); C++ exceptions and setjmp/longjmp in CPython, less, lua,
//   diff (`-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false`).
// - bulk memory, sign extension, non-trapping float-to-int, mutable globals: wasm-opt's
//   `--enable-*` flags in nix-autoport and mkWasiChronologPkg, and the RISC-V core's target features.
// - multi-value and reference types: on by default in the LLVM and Rust toolchains that build them;
//   reference types also come with exceptions (`--enable-reference-types`).
//
//   engineSupport              { ok, missing } for this page, checked when the module loads
//   missingFeatures(options)   the features a browser lacks (validate and globals can be stubbed)

export const NEWER_BROWSERS = 'Safari 18.4 or later, Firefox 131 or later, or Chrome 137 or later';

// A module: the header, then sections given as [id, bytes].
const leb = (/** @type {number} */ n) => { /** @type {number[]} */ const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const vec = (/** @type {(number | number[])[]} */ items) => [...leb(items.length), ...items.flat()];
const section = (/** @type {number} */ id, /** @type {number[]} */ bytes) => [id, ...leb(bytes.length), ...bytes];
// Each of `sections` is `[id, bytes]`.
const module = (/** @type {(number | number[])[][]} */ ...sections) => new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flatMap(([id, bytes]) => section(/** @type {number} */ (id), /** @type {number[]} */ (bytes)))]);
const body = (/** @type {number[]} */ ...code) => { const bytes = [0x00, ...code, 0x0b]; return [...leb(bytes.length), ...bytes]; }; // no locals
const FUNC = 0x60, I32 = 0x7f, F32 = 0x7d, EXTERNREF = 0x6f, EXNREF = 0x69;
// One function of type `results` (no parameters) with `code`, plus any extra sections.
const oneFunction = (/** @type {number[]} */ params, /** @type {number[]} */ results, /** @type {number[]} */ code, { memory = false, tag = false } = {}) => module(
  [1, vec([[FUNC, ...vec(params), ...vec(results)], ...(tag ? [[FUNC, 0x00, 0x00]] : [])])],
  [3, vec([[0x00]])],
  ...(memory ? [[5, vec([[0x00, 0x01]])]] : []),
  ...(tag ? [[13, vec([[0x00, 0x01]])]] : []),
  [10, vec([body(...code)])],
);

/** @typedef {{ id: string, name: string, why: string }} MissingFeature */
/** @typedef {typeof globalThis} EngineGlobals the page's globals, or a test's stand-in */

/** The features, each with the tiny module that needs it (or a check of the page's globals). */
/** @type {readonly (MissingFeature & { wasm?: Uint8Array<ArrayBuffer>, has?: (globals: EngineGlobals) => boolean })[]} */
export const ENGINE_FEATURES = Object.freeze([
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
    has: (/** @type {EngineGlobals} */ g) => typeof g.AbortSignal?.any === 'function' },
  { id: 'promise-with-resolvers', name: 'Promise.withResolvers', why: 'the page uses it',
    has: (/** @type {EngineGlobals} */ g) => typeof g.Promise?.withResolvers === 'function' },
]);

/**
 * The features this browser lacks, as `{ id, name, why }`. `validate` defaults to
 * WebAssembly.validate; `globals` to globalThis. No WebAssembly at all (as in Lockdown Mode on an
 * iPhone or Mac) is one entry, `webassembly`.
 * @param {{ globals?: EngineGlobals, validate?: (bytes: Uint8Array<ArrayBuffer>) => unknown }} [options]
 * @returns {MissingFeature[]}
 */
export function missingFeatures({ globals = globalThis, validate = globals.WebAssembly?.validate?.bind(globals.WebAssembly) } = {}) {
  /** @type {MissingFeature[]} */
  const missing = [];
  if (typeof validate !== 'function') missing.push({ id: 'webassembly', name: 'WebAssembly', why: 'every program here is WebAssembly' });
  for (const feature of ENGINE_FEATURES) {
    let ok;
    if (feature.has) ok = feature.has(globals);
    else if (typeof validate !== 'function') continue;
    else { try { ok = validate(/** @type {Uint8Array<ArrayBuffer>} a feature without `has` has one */ (feature.wasm)) === true; } catch { ok = false; } }
    if (!ok) missing.push({ id: feature.id, name: feature.name, why: feature.why });
  }
  if (!globals.crypto?.subtle) missing.push({ id: 'secure-context', name: 'Web Crypto (an HTTPS page)', why: 'every change is signed on this device' });
  return missing;
}

/** The card's words for what is missing. */
export function unsupportedText(/** @type {readonly Pick<MissingFeature, 'id'>[]} */ missing) {
  const ids = new Set(missing.map(m => m.id));
  if (ids.has('webassembly')) {
    return { title: 'This browser has WebAssembly turned off', lead: 'The Desktop runs its programs as WebAssembly. On an iPhone, iPad or Mac, Lockdown Mode turns it off: allow this site in Lockdown Mode, or open the page in another browser.' };
  }
  if (ids.size === 1 && ids.has('secure-context')) {
    return { title: 'Open this page over HTTPS', lead: 'The Desktop signs every change on this device, which browsers allow only on a secure (https://) page.' };
  }
  return { title: 'This demo needs a newer browser', lead: `Open it in ${NEWER_BROWSERS}.` };
}

/** Replace the page with a card that says what is needed and, under Details, what is missing. */
export function showUnsupported(/** @type {readonly MissingFeature[]} */ missing, doc = globalThis.document) {
  const text = unsupportedText(missing);
  const card = doc.createElement('main');
  card.id = 'engine-unsupported';
  card.setAttribute('role', 'alert');
  card.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:Canvas;color:CanvasText;font:16px/1.5 system-ui,sans-serif';
  const box = doc.createElement('div');
  box.style.cssText = 'max-width:34rem';
  const h1 = doc.createElement('h1');
  h1.style.cssText = 'font-size:1.4rem;margin:0 0 .5rem';
  h1.textContent = text.title;
  const lead = doc.createElement('p');
  lead.textContent = text.lead;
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
  box.append(h1, lead, details);
  card.append(box);
  doc.body.append(card);
  return card;
}

/** Check this browser; show the card when something is missing. */
export function checkEngine({ doc = globalThis.document, ...options } = {}) {
  const missing = missingFeatures(options);
  if (missing.length && doc?.body) showUnsupported(missing, doc);
  return { ok: missing.length === 0, missing };
}

// Checked once, when the page loads, before the Desktop boots (page.mjs imports this first).
export const engineSupport = typeof document === 'undefined' ? { ok: true, missing: [] } : checkEngine();
