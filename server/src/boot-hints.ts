// A publication's first-visit boot hints: what its entry document certainly fetches first.
//
// Declarative page builds (`tools/cli/lib/page-config.mjs` / `/pkg/tendril-build`) write them to BOOT_HINTS_PATH from the
// module graphs it already computed, so the host never parses modules. The host reads the file
// once when the version is created, keeps only paths of the version's own files with fitting
// types, and then:
// - announces them on the entry document's response as `Link` headers (`rel=preload` /
//   module scripts as `rel=preload; as=script; crossorigin`, the form a module script consumes
//   and Cloudflare forwards as 103 Early Hints; it drops `modulepreload`), and
// - passes `worker` and `wasm` to the page runtime (`__TENDRIL__.boot`), which starts the page
//   Worker as soon as it runs and compiles the WASM from the preloaded responses
//   (runtime/src/prestart.ts).
// Only resources the document itself consumes are preloaded. The Worker graph is not: a document
// preload never satisfies a Worker's own module fetch, so it would be "preloaded but not used".
// The Worker loads heavy builtins such as SQLite-CAS when requested by the log or a program.
// A private page's shell and Worker import the shared SDK, whose files these hints don't name: its
// document asks for all of them at once (inject.ts, `boot.shared` from scripts/lib/page-boot.ts).

/** Published path of the build's boot hints (`tendriller-boot/v1`). */
export const BOOT_HINTS_PATH = "tendriller-boot.json";
export const BOOT_HINTS_FORMAT = "tendriller-boot/v1";
const MAX_BOOT_HINTS_BYTES = 16 * 1024;
const MAX_MODULES = 16;
const MAX_WORKER_MODULES = 48;
const MAX_WASM = 4;

/** Validated boot hints of one version; every path names a file of that version. */
export interface BootHints {
  /** The entry document the hints are for. */
  document: string;
  /** Public configuration the document fetches (`as=fetch`). */
  configuration?: string;
  /** The document's entry module and its first-level static imports. */
  modules: string[];
  /** The page Worker's module script. */
  worker?: string;
  /** WASM the Worker compiles at start; the runtime compiles these from the document. */
  wasm: string[];
  /**
   * WASM of heavy builtins the Worker loads when a program first needs one, by builtin
   * (`chronolog:sqlite`). Kept separate from document startup WASM.
   */
  builtins: Partial<Record<LazyBuiltin, string>>;
  /**
   * The Worker's first module wave. Retained in hints metadata for diagnostics; when `worker` is
   * prestarted by `prestart.ts`, `bootLinks()` does NOT emit `rel=prefetch` for these chunks
   * because Chromium's `no-cors` prefetch cache is not shared with CORS Worker module fetches
   * (emitting `rel=prefetch` double-downloads the entire multi-megabyte Worker bundle on boot).
   */
  workerModules: string[];
}

type FileInfo = { path: string; type: string; size: number };

/** Builtins whose WASM a page's Worker loads on demand. */
export type LazyBuiltin = "chronolog:sqlite";
const LAZY_BUILTINS: readonly LazyBuiltin[] = ["chronolog:sqlite"];

const javascript = (type: string) => /^(?:text|application)\/javascript\b/i.test(type);
const isJson = (type: string) => /^application\/(?:[\w.+-]+\+)?json\b/i.test(type);

/** Parse and validate the build's boot hints against the version's files; anything unusable is dropped. */
export function parseBootHints(text: string, files: ReadonlyMap<string, FileInfo>, entry: string): BootHints | null {
  if (text.length > MAX_BOOT_HINTS_BYTES) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.format !== BOOT_HINTS_FORMAT) return null;
  const document = typeof value.document === "string" ? value.document : entry;
  if (document !== entry || !files.has(document)) return null;
  const file = (path: unknown, accept: (info: FileInfo) => boolean) =>
    typeof path === "string" && files.has(path) && accept(files.get(path)!) ? path : undefined;
  const list = (paths: unknown, accept: (info: FileInfo) => boolean, max: number) =>
    Array.isArray(paths) ? [...new Set(paths.map(path => file(path, accept)).filter((path): path is string => !!path))].slice(0, max) : [];
  // The portable compiler identifies the document module as entry. Its files
  // inventory includes lazy code and is deliberately never a preload list.
  const portable = value.protocol === 'tendriller-page-build/v3-wasm';
  const configuration = file(value.configuration ?? (portable ? 'configuration.json' : undefined), info => isJson(info.type));
  const worker = file(value.worker, info => javascript(info.type));
  const hints: BootHints = {
    document,
    ...(configuration ? { configuration } : {}),
    modules: list(value.modules ?? (portable ? [value.entry] : []), info => javascript(info.type), MAX_MODULES),
    ...(worker ? { worker } : {}),
    // WASM is compiled from the document only for a page that has a Worker to hand it to.
    wasm: worker ? list(value.wasm, info => /\.wasm$/i.test(info.path), MAX_WASM) : [],
    builtins: worker ? lazyBuiltins(value.builtins, path => file(path, info => /\.wasm$/i.test(info.path))) : {},
    workerModules: worker ? list(value.workerModules, info => javascript(info.type), MAX_WORKER_MODULES) : [],
  };
  return hints.configuration || hints.modules.length || hints.worker ? hints : null;
}

function lazyBuiltins(raw: unknown, wasmFile: (path: unknown) => string | undefined): Partial<Record<LazyBuiltin, string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Partial<Record<LazyBuiltin, string>> = {};
  for (const name of LAZY_BUILTINS) {
    const path = Object.hasOwn(raw, name) ? wasmFile((raw as Record<string, unknown>)[name]) : undefined;
    if (path) out[name] = path;
  }
  return out;
}

/** Ignore lazy builtin paths also listed in the startup WASM of a stored publication. */
function startupWasm(hints: BootHints): string[] {
  const builtins = Object.values(hints.builtins ?? {});
  return hints.wasm.filter(path => !builtins.includes(path));
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * `Link` header values announcing what the hinted document fetches first, as absolute paths under
 * the pinned publication base. Request modes match the document's own fetches, so each preload is
 * consumed: `as=fetch` without `crossorigin` for configuration and WASM, which the document fetches
 * with `mode: 'no-cors', credentials: 'include'` (the only pair that Chromium, Firefox and WebKit all
 * load once); `as=script; crossorigin` (CORS, same-origin credentials) for module scripts, which a
 * `<script type=module>` consumes and which Cloudflare's 103 Early Hints carry.
 * Never `modulepreload`: in a header it starts a module before the document's import map is read,
 * and Firefox then refuses the map, so that no bare specifier on the page resolves.
 */
export function bootLinks(
  hints: BootHints,
  publicationBase: string,
): string[] {
  const url = (path: string) => `<${publicationBase}${encodePath(path)}>`;
  return [
    ...(hints.configuration ? [`${url(hints.configuration)}; rel=preload; as=fetch`] : []),
    ...hints.modules.map(path => `${url(path)}; rel=preload; as=script; crossorigin`),
    ...startupWasm(hints).map(path => `${url(path)}; rel=preload; as=fetch`),
  ];
}

/**
 * What the page runtime needs to start the Worker early (`__TENDRIL__.boot`): the Worker and the
 * startup WASM it compiles from the document.
 */
export function runtimeBoot(hints: BootHints): { worker: string; wasm: string[] } | undefined {
  return hints.worker ? { worker: hints.worker, wasm: startupWasm(hints) } : undefined;
}
