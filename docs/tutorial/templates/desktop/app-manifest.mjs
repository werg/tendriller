// Unified declarative Desktop App Manifest.
//
// Replaces scattered per-app capability checks (`isNanoEditor`, `appName === 'pi'`,
// `appName === 'life'`, `appName === 'notebook'`, ad-hoc `bundleCost` lookups) with ONE
// canonical manifest covering simulations, document apps, puzzles, interactive WASI
// processes/REPLs, and workspace panes.
import { catalog as guiCatalog } from './gui-catalog.mjs';
import { isNanoEditor } from './interaction-policy.mjs';

const PROCESS_MANIFESTS = Object.freeze({
  pi: Object.freeze({
    id: 'pi',
    title: 'Pi Agent',
    category: 'process',
    runtime: 'process',
    inputModel: 'raw-tui',
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: null,
    virtualHttp: true,
    stagedEditor: false,
    rebaseLineMode: false,
    holdForBarrier: true,
    frameLayout: 'transcript',
    predictMinCol: 4,
    openGate: false,
  }),
  nano: Object.freeze({
    id: 'nano',
    title: 'Nano',
    category: 'process',
    runtime: 'process',
    inputModel: 'raw-tui',
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: null,
    virtualHttp: false,
    stagedEditor: true,
    rebaseLineMode: false,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
    openGate: false,
  }),
  python: Object.freeze({
    id: 'python',
    title: 'Python REPL',
    category: 'process',
    runtime: 'process',
    inputModel: 'line-repl',
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: 'python3',
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
    openGate: false,
  }),
  python3: Object.freeze({
    id: 'python3',
    title: 'Python REPL',
    category: 'process',
    runtime: 'process',
    inputModel: 'line-repl',
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: 'python3',
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
    openGate: false,
  }),
  sqlite3: Object.freeze({
    id: 'sqlite3',
    title: 'SQLite',
    category: 'process',
    runtime: 'process',
    inputModel: 'line-repl',
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: 'sqlite3',
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
    openGate: false,
  }),
  bc: Object.freeze({
    id: 'bc',
    title: 'Calculator (bc)',
    category: 'process',
    runtime: 'process',
    inputModel: 'line-repl',
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: null,
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
    openGate: false,
  }),
});

function normalizeGuiEntry(entry) {
  const isSim = entry.runtime === 'fixed';
  const isPuzzle = entry.runtime === 'puzzle';
  const isNotebook = Boolean(entry.kernel) || entry.id === 'notebook';
  const bundleCost = entry.bundleCost ?? 'heavy-external';
  const inputModel = entry.inputModel
    ?? (isNotebook ? 'notebook' : entry.seats ? 'turns' : 'open');
  return Object.freeze({
    id: entry.id,
    title: entry.title ?? entry.id,
    category: isSim ? 'simulation' : isPuzzle ? 'puzzle' : 'document',
    runtime: isSim ? 'fixed' : isPuzzle ? 'puzzle' : 'document',
    inputModel,
    syncPolicy: isSim ? 'rollback' : 'attested',
    bundleCost,
    warmTemplate: isNotebook ? 'python-kernel' : null,
    warmTemplateTopicPrefix: isNotebook ? 'proc-tree/tpl-python-kernel-' : null,
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: false,
    holdForBarrier: false,
    frameLayout: null,
    predictMinCol: 0,
    openGate: bundleCost === 'heavy-external',
  });
}

const MANIFEST_MAP = new Map();
for (const entry of guiCatalog) {
  MANIFEST_MAP.set(entry.id, normalizeGuiEntry(entry));
}
for (const [id, spec] of Object.entries(PROCESS_MANIFESTS)) {
  MANIFEST_MAP.set(id, spec);
}

/** Full unified manifest list across simulations, document/puzzle apps, and interactive processes. */
export const APP_MANIFEST = Object.freeze([...MANIFEST_MAP.values()]);

/** Set of app IDs whose assets are inline/lightweight and open immediately without an Open gate. */
export const INLINE_APP_IDS = new Set(
  APP_MANIFEST.filter(app => app.bundleCost === 'inline').map(app => app.id),
);

/** Look up the declarative manifest for any Desktop app or interactive process name. */
export function appManifestOf(appName) {
  if (typeof appName !== 'string' || !appName) return null;
  const direct = MANIFEST_MAP.get(appName);
  if (direct) return direct;
  const base = appName.split('/').pop();
  if (isNanoEditor(appName)) return PROCESS_MANIFESTS.nano;
  return base ? (MANIFEST_MAP.get(base) ?? null) : null;
}

/** Resolve the interactive TUI/REPL capability profile for a terminal or process window. */
export function processManifestOf(appName, { isJob = false } = {}) {
  const known = appManifestOf(appName);
  if (known && known.runtime === 'process') {
    const isNano = Boolean(isJob && known.stagedEditor);
    return {
      ...known,
      isRawTui: Boolean(known.virtualHttp || isJob),
      isNano,
      rebaseLineMode: Boolean(isJob && !isNano && known.rebaseLineMode),
      frameLayout: known.virtualHttp ? 'transcript' : (isJob ? 'stream' : 'grid'),
    };
  }
  const isNano = Boolean(isJob && isNanoEditor(appName));
  return {
    id: appName ?? 'process',
    title: appName ?? 'Process',
    category: 'process',
    runtime: 'process',
    inputModel: isNano ? 'raw-tui' : (isJob ? 'line-repl' : 'raw-tui'),
    syncPolicy: 'provisional',
    bundleCost: 'inline',
    warmTemplate: null,
    virtualHttp: false,
    stagedEditor: isNano,
    rebaseLineMode: Boolean(isJob && !isNano),
    holdForBarrier: false,
    frameLayout: isJob ? 'stream' : 'grid',
    predictMinCol: 0,
    openGate: false,
    isRawTui: Boolean(isJob),
    isNano,
  };
}
