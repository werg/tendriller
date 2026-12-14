// Lazy by default: running someone else's step again is a visitor's choice, never the price of
// seeing it. A shared app window that receives a point another person saved shows that point's
// checkpoint and who signed it. It replays the step on this device only when the visitor presses
// Verify, the page asks for every step (`data-verify="always"` on the document, from the page's
// `verify` parameter), or the point falls in a sampled audit share (`sampled`, 1 in 20).
const KEY = 'desktop.verify.v1';
export const VERIFY_MODES = Object.freeze(['attested', 'sampled', 'always']);
const SAMPLE_PER_MILLE = 50;

/** This device's choice, else the page's, else `attested`. */
export function verifyMode({ storage = globalThis.localStorage, root = globalThis.document?.documentElement } = {}) {
  let mine = null;
  try { mine = storage?.getItem(KEY) ?? null; } catch { /* No storage: the page's choice stands. */ }
  for (const mode of [mine, root?.dataset?.verify]) if (VERIFY_MODES.includes(mode)) return mode;
  return 'attested';
}

export function setVerifyMode(mode, { storage = globalThis.localStorage } = {}) {
  if (!VERIFY_MODES.includes(mode)) throw new TypeError('Unknown verification mode');
  try { storage?.setItem(KEY, mode); } catch { /* The choice lasts for this page only. */ }
}

/** Whether this device replays `point` itself. A sampled choice is stable per point: reloads and retries agree. */
export function replaysPoint(point, mode = verifyMode()) {
  if (mode === 'always') return true;
  if (mode !== 'sampled') return false;
  let hash = 0x811c9dc5;
  for (const ch of String(point?.id ?? '')) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash % 1000 < SAMPLE_PER_MILLE;
}
