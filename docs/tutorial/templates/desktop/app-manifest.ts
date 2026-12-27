// Unified declarative Desktop App Manifest.
//
// Replaces scattered per-app capability checks (`isNanoEditor`, `appName === 'pi'`,
// `appName === 'life'`, `appName === 'notebook'`, ad-hoc `bundleCost` lookups) with ONE
// canonical manifest covering live games, document apps, puzzles, interactive WASI
// processes/REPLs, and workspace panes.
import { PROGRAM_INTERACTION_PROFILES } from '@chronolog/wasm-os/jobs';
import type { ProgramInteractionProfile } from '@chronolog/wasm-os/jobs';
import { catalog as guiCatalog } from './gui-catalog.ts';
import type { CatalogApp } from './gui-catalog.ts';
import { isNanoEditor } from './interaction-policy.ts';

export type DesktopAppManifest = Readonly<
  Omit<ProgramInteractionProfile, 'inputModel' | 'frameLayout'> & {
    inputModel: string;
    frameLayout: string | null;
    category: 'process' | 'game' | 'puzzle' | 'document';
    runtime: 'process' | 'live' | 'puzzle' | 'document';
    syncPolicy: 'provisional' | 'rollback' | 'attested';
    bundleCost: string;
    assetBytes?: number | null;
    /** The registered program that runs its cells, started ahead for it. */
    kernel: string | null;
    openGate: boolean;
  }
>;

const PROCESS_MANIFESTS: Readonly<Record<string, DesktopAppManifest>> = Object.freeze(
  Object.fromEntries(
    Object.entries(PROGRAM_INTERACTION_PROFILES).map(([id, profile]) => [
      id,
      Object.freeze({
        ...profile,
        category: 'process' as const,
        runtime: 'process' as const,
        syncPolicy: 'provisional' as const,
        bundleCost: 'inline',
        kernel: null,
        openGate: false,
      }),
    ]),
  ),
);

function normalizeGuiEntry(entry: CatalogApp): DesktopAppManifest {
  const isLive = entry.runtime === 'live';
  const isPuzzle = entry.runtime === 'puzzle';
  const isNotebook = Boolean(entry.kernel) || entry.id === 'notebook';
  const bundleCost = entry.bundleCost ?? 'heavy-external';
  const inputModel = entry.inputModel
    ?? (isNotebook ? 'notebook' : entry.seats ? 'turns' : 'open');
  return Object.freeze({
    id: entry.id,
    title: entry.title ?? entry.id,
    category: isLive ? 'game' : isPuzzle ? 'puzzle' : 'document',
    runtime: isLive ? 'live' : isPuzzle ? 'puzzle' : 'document',
    inputModel,
    syncPolicy: isLive ? 'rollback' : 'attested',
    bundleCost,
    assetBytes: Number.isFinite(entry.assetBytes) ? entry.assetBytes : null,
    kernel: isNotebook ? 'python-kernel' : null,
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: false,
    frameLayout: null,
    predictMinCol: 0,
    openGate: bundleCost === 'heavy-external',
  });
}

const MANIFEST_MAP = new Map<string, DesktopAppManifest>();
for (const entry of guiCatalog) {
  MANIFEST_MAP.set(entry.id, normalizeGuiEntry(entry));
}
for (const [id, spec] of Object.entries(PROCESS_MANIFESTS)) {
  MANIFEST_MAP.set(id, spec);
}

/** Full unified manifest list across live games, document/puzzle apps, and interactive processes. */
export const APP_MANIFEST: readonly DesktopAppManifest[] = Object.freeze([...MANIFEST_MAP.values()]);

/** Set of app IDs whose assets are inline or lightweight (<= 512 KiB) and open immediately without an Open gate. */
export const INLINE_APP_IDS = new Set<string>(
  APP_MANIFEST.filter(app => !app.openGate).map(app => app.id),
);

/** Look up the declarative manifest for any Desktop app or interactive process name. */
export function appManifestOf(appName: unknown): DesktopAppManifest | null {
  if (typeof appName !== 'string' || !appName) return null;
  const direct = MANIFEST_MAP.get(appName);
  if (direct) return direct;
  const base = appName.split('/').pop();
  if (isNanoEditor(appName)) return PROCESS_MANIFESTS.nano ?? null;
  return base ? (MANIFEST_MAP.get(base) ?? null) : null;
}

/** Resolve the interactive TUI/REPL capability profile for a terminal or process window. */
export function processManifestOf(
  appName: string | null | undefined,
  { isJob = false }: { isJob?: boolean } = {},
): DesktopAppManifest & { isRawTui: boolean; isNano: boolean } {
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
    kernel: null,
    virtualHttp: false,
    stagedEditor: isNano,
    rebaseLineMode: Boolean(isJob && !isNano),
    frameLayout: isJob ? 'stream' : 'grid',
    predictMinCol: 0,
    openGate: false,
    isRawTui: Boolean(isJob),
    isNano,
  };
}
