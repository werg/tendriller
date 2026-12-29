// The heavy builtins a page's programs use, as the host announces them before the page's Worker
// asks: Chronolog loads `chronolog:sqlite` (SQLite-CAS, ~1.3 MB of WASM) lazily, the first time a
// program needs it. For a page whose own programs use SQL or run processes, the host names it in the log's boot answer
// (`LogService({ prefetch })` -> `BootResponse.prefetch`), so the Worker can start loading
// it beside the boot.
// Any other page never downloads it at boot; the device still loads it the moment a binding needs it.
//
// The host reads what it can see: the log's bindings (authority registers, public on every page) and
// the public module sources they import (page reducers are public content, also on private pages).
// The `source` topic (`chronolog/source`) does not count: it folds only when a push arrives, and the
// device's own declared-bindings hint prefetches it at low priority then.
import type { Tendril } from './tendril';
import { boundImageRoots, notePageImages, releasePageSharedRoots } from './shared-content';
import type { AuthorityRegisters } from './log-authority';
import { logServiceHost, pageLogId } from './log-service';

export type ProvidedBuiltin = 'chronolog:sqlite';

/** Specifiers whose import means a program uses SQLite-CAS (the standard modules built on it included). */
const SQL_SPECIFIERS: ReadonlySet<string> = new Set(['chronolog:sqlite', 'chronolog/sql', 'chronolog/sqlite-helpers', 'chronolog/registry']);
/** Topics whose program the host never counts (see above). */
const SKIPPED_TOPICS: ReadonlySet<string> = new Set(['source']);
/** Static (`from '…'`, bare `import '…'`) and dynamic (`import('…')`) specifiers. */
const IMPORT_SPEC_RE = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*['"]([^'"]+)['"]/gu;
const CAS_REF_RE = /^cas:sha256-([0-9a-f]{64})$/u;
/** Module nodes read per scan, at most: a page's reducer graph is a handful of modules. */
const MAX_SCANNED_MODULES = 64;
const MAX_MODULE_BYTES = 1024 * 1024;

const KEY = 'log_builtins';

export interface BindingLike {
  readonly topic: string;
  readonly module: string;
  readonly imports: Readonly<Record<string, string>>;
  readonly config?: unknown;
  readonly programHash: string;
}

/** A binding that may run processes: its config declares derivations (`config.derive.descriptors`). */
function derives(binding: BindingLike): boolean {
  const derive = (binding.config as { derive?: { descriptors?: unknown } } | null | undefined)?.derive;
  return derive !== null && typeof derive === 'object' && derive.descriptors !== undefined && derive.descriptors !== null;
}

/**
 * Which builtins the page's programs use: SQLite when a counted binding's module closure imports
 * SQL or when it declares derivations (whose records are SQLite's).
 * `read(hash)` returns a module's public bytes, or null when the host does not hold them.
 */
export async function bindingsBuiltins(bindings: Iterable<BindingLike>, read: (hash: string) => Promise<Uint8Array | null>): Promise<ProvidedBuiltin[]> {
  const found = new Set<ProvidedBuiltin>();
  const decoder = new TextDecoder();
  let scanned = 0;
  for (const binding of bindings) {
    if (binding.topic.startsWith('$') || SKIPPED_TOPICS.has(binding.topic)) continue;
    if (derives(binding)) found.add('chronolog:sqlite');
    if (found.has('chronolog:sqlite')) continue;
    const resolve = (spec: string) => CAS_REF_RE.test(spec) ? spec : Object.hasOwn(binding.imports, spec) ? binding.imports[spec]! : undefined;
    const queue = [binding.module], seen = new Set<string>();
    while (queue.length && !found.has('chronolog:sqlite') && scanned < MAX_SCANNED_MODULES) {
      const spec = queue.shift()!;
      if (seen.has(spec)) continue;
      seen.add(spec);
      if (SQL_SPECIFIERS.has(spec)) { found.add('chronolog:sqlite'); break; }
      const hash = CAS_REF_RE.exec(resolve(spec) ?? '')?.[1];
      if (!hash) continue;
      scanned += 1;
      const bytes = await read(hash);
      if (!bytes || bytes.byteLength > MAX_MODULE_BYTES) continue;
      const text = decoder.decode(bytes);
      IMPORT_SPEC_RE.lastIndex = 0;
      for (let match; (match = IMPORT_SPEC_RE.exec(text)) !== null;) {
        const dep = match[1] ?? match[2] ?? match[3];
        if (dep === undefined) continue;
        if (SQL_SPECIFIERS.has(dep)) { found.add('chronolog:sqlite'); break; }
        if (!seen.has(dep) && resolve(dep) !== undefined) queue.push(dep);
      }
    }
  }
  return [...found].sort();
}

/** The builtins named last (the boot answer reads this synchronously); empty before the first scan. */
export function knownPageBuiltins(t: Tendril): readonly ProvidedBuiltin[] {
  return t.db.get<{ key: string; builtins: ProvidedBuiltin[] } | null>(KEY, null)?.builtins ?? [];
}

/**
 * The builtins the page's programs use now. Scanned again only when the log's bindings changed
 * (their program hashes are the key), so a log boot pays one register read. `known`: the log's
 * registers, for a caller that has just read them.
 */
export async function pageBuiltins(t: Tendril, known?: AuthorityRegisters): Promise<readonly ProvidedBuiltin[]> {
  const logId = pageLogId(t);
  if (logId === null) return [];
  const service = logServiceHost(t).service;
  const registers = known ?? await service.authorityRegisters(logId);
  const bindings = [...registers.bindings.entries()].map(([topic, b]) => ({ ...b, topic } as BindingLike)).sort((a, b) => a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0);
  const key = bindings.map(b => `${b.topic}=${b.programHash}`).join(',');
  const kept = t.db.get<{ key: string; builtins: ProvidedBuiltin[] } | null>(KEY, null);
  if (kept?.key === key) return kept.builtins;
  const builtins = await bindingsBuiltins(bindings, async hash => {
    try { return (await service.cas.get(hash, 'public'))?.bytes ?? null; } catch { return null; }
  });
  t.db.set(KEY, { key, builtins });
  // The host's shared OS images this page names stay hot while it does (shared-content.ts)
  const images = boundImageRoots(bindings);
  await notePageImages(t.env, t.tid, t.db.get<string[]>(IMAGES_KEY, []), images).then(() => t.db.set(IMAGES_KEY, images),
    error => console.error('Recording the page\'s shared images failed; the next change of its bindings records them', error));
  return builtins;
}

const IMAGES_KEY = 'shared_image_roots';

/** A deleted page names no shared image, and refers to no kit content, any more. */
export async function releasePageImages(t: Tendril, id: string): Promise<void> {
  await notePageImages(t.env, id, t.db.get<string[]>(IMAGES_KEY, []), []);
  t.db.set(IMAGES_KEY, []);
  await releasePageSharedRoots(t.env, id);
}
