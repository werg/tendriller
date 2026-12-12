// The kit vendor step resolves the same implementation for offline page builds.
import { replayableProcess, joinTrials, interactionLearner, interaction, observe, reconcileInteractions, reconcileHistory, joinEvidence, evidenceProbes } from '@chronolog/wasm-os/interaction';
export { observePaths, observeRows, observeText, diffSurface, reconcileSurface, restoreSurface, planSurfaceChange } from '@chronolog/wasm-os/persistent-surface';

export { replayableProcess, joinTrials, interactionLearner, interaction, observe, reconcileInteractions, reconcileHistory, joinEvidence, evidenceProbes };

// Canonical, content-addressed interchange. The hash identifies the payload.
// Import always validates the receiving application's own execution scope.
export async function packEvidence(scope, ...books) {
  const book = joinEvidence(scope,...books);
  const bytes = new TextEncoder().encode(JSON.stringify(book));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const digest = Array.from(hash,n=>n.toString(16).padStart(2,'0')).join('');
  return { digest, book };
}

export async function unpackEvidence(scope, text) {
  if (typeof text !== 'string' || text.length > 32768) throw Error('Invalid evidence size.');
  const { digest, book } = JSON.parse(text);
  const checked = await packEvidence(scope,book);
  if (checked.digest !== digest) throw Error('Evidence checksum mismatch.');
  return checked.book;
}

// storage must already be scoped to a page and browser profile. A second
// tab may update the same book while this one is running an experiment.
export function deviceEvidence({ storage, principal, locks = globalThis.navigator?.locks }) {
  const memory = new Map();
  const keyFor = s => JSON.stringify(['evidence',principal,s.build,s.descriptor,s.controls]);
  function read(scope) {
    const key = keyFor(scope), cached = memory.get(key) ?? joinEvidence(scope);
    try {
      const raw = storage?.getItem(key);
      if (raw) return joinEvidence(scope,cached,JSON.parse(raw));
    } catch { /* Corrupt or blocked storage cannot veto a replay. */ }
    return cached;
  }
  async function remember(book) {
    const key = keyFor(book);
    const save = () => {
      const merged = joinEvidence(book,read(book),book);
      memory.set(key,merged);
      try { storage?.setItem(key,JSON.stringify(merged)); } catch { /* memory only */ }
    };
    if (locks) {
      try { await locks.request(key,save); return; } catch { /* Storage isolation can block Web Locks. */ }
    }
    save();
  }
  return { read, remember };
}
