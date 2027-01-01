// A page's source over other pages' source ("upstream layers").
//
// A page's `tendril.json` may list other public pages it builds on (`"upstream": [ … ]`). The page's
// own Git tree then holds only its own files; a build sees the composition this module makes:
//
//   - an entry without `as` is a base layer: its files lie under the page's own. The list runs from
//     the bottom up (a later entry covers an earlier one) and the page's own files cover them all;
//   - an entry with `as` is a library, mounted at `upstreams/<as>/` and imported by that name.
//
// An upstream is untrusted input. What it may decide is listed here and nowhere else: its files
// (less the names in `withheldUpstreamPath`), and the build fields of its manifest
// (`BUILD_FIELDS`). Fields that carry authority (`INHERITABLE_FIELDS`) count only when the page names
// them in the entry's `inherit`; every other field (the page's name, title, icon, publication, its
// host configuration) is never taken from an upstream.
//
// Everything here is pure: bytes in, bytes out. contract/source-upstreams.ts fetches, keeps and
// updates the pinned copies.
import { BRANCH_NAME } from './publication.ts';
import { PAGE_MANIFEST_FILE, isIgnoredSourcePath, normalizeSourcePath, redactGitRemoteUrl } from './source.ts';
import type {
  Composed,
  ComposedLayer,
  LoadLayer,
  MergeConflict,
  SourceFiles,
  TemplateUpstream,
  UpstreamEntry,
  UpstreamManifest,
} from './source-upstreams-types.d.mts';

export type {
  Composed,
  ComposedLayer,
  LoadLayer,
  MergeConflict,
  SourceFile,
  SourceFiles,
  TemplateUpstream,
  UpstreamEntry,
  UpstreamManifest,
} from './source-upstreams-types.d.mts';

/** A library's folder to its name and the folder of the layer that named it. */
type Mounts = Map<string, { name: string; scope: string }>;
/** A changed line range: `[aStart, aEnd, bStart, bEnd]`. */
type Hunk = [number, number, number, number];

/** The folder a library upstream is mounted in. A page overrides a library's file at the same path there. */
export const UPSTREAM_DIR = 'upstreams';
export const UPSTREAM_LIMITS = Object.freeze({
  /** Entries in one `upstream` list, upstreams in all (theirs included), and how deep they nest. */
  entries: 16,
  total: 32,
  depth: 4,
  /** Files and bytes of one upstream commit, the CAS nodes it takes, and its raw Git commit object. */
  files: 8_192,
  bytes: 64 * 1024 * 1024,
  nodes: 32_768,
  commitBytes: 128 * 1024,
  omit: 256,
});
/** Manifest fields that carry authority: taken from a base layer only when its entry's `inherit` names them. */
export const INHERITABLE_FIELDS: readonly string[] = Object.freeze(['reducers', 'groups', 'worker', 'sandbox', 'configuration']);
/** Manifest fields that only say how the files build: a base layer's count unless the page sets its own. */
const BUILD_FIELDS: readonly string[] = Object.freeze(['entry', 'html', 'worker', 'modules', 'copy', 'sharedRuntime', 'compactPage', 'kit']);
/** Configuration the host or the page's own publication decides, whatever an upstream says. */
const HOST_CONFIGURATION = new Set([
  'applicationId',
  'page_url',
  'pageId',
  'authority',
  'blueprint',
  'forkHandoff',
  'expiresAt',
  'privateLog',
  'privateApp',
  'serviceOrigin',
  'params',
  'upstreamUrl',
  'starter',
  'worker',
  'upstreamStart',
]);
/** Root files that run on, or steer, the machine that builds the page: a build script, a template's inputs. */
const WITHHELD_FILES = new Set(['tendril.json', ...['build', 'publish', 'setup', 'agent'].flatMap(name => [`${name}.ts`, `${name}.mjs`]), 'instance.json', 'template.json', 'origin.json', 'package-lock.json']);

const HEX40 = /^[0-9a-f]{40}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const TREE_REF = /^cas:sha256-[0-9a-f]{64}$/u;
const LAYER_NAME = /^[a-z][a-z0-9-]{0,47}$/u;
const RESERVED_NAMES = new Set(['tendriller', 'chronolog', 'constructor', 'prototype', 'base', 'node']);
const ENTRY_KEYS = new Set(['from', 'log', 'pin', 'tree', 'as', 'branch', 'update', 'inherit', 'omit']);
const SCRIPT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/u;

const encoder = new TextEncoder();
const failure = (code: string, message = code, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { code, ...extra });
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const byPath = (files: SourceFiles): SourceFiles =>
  new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export const sameBytes = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** The text of `bytes`, or null when they are not UTF-8 text. */
function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}

// ---- the manifest ------------------------------------------------------------------------------

/** Parse a manifest's JSON, refusing keys that reach an object's prototype. */
export function parseManifest(bytes: Uint8Array, what: string = PAGE_MANIFEST_FILE): UpstreamManifest {
  const text = textOf(bytes);
  let value: unknown;
  try {
    value = JSON.parse(text ?? '', (key, item: unknown) => {
      if (key === '__proto__') throw new Error('it has a "__proto__" key');
      return item;
    });
  } catch (error) {
    throw failure('upstream_manifest_invalid', `${what} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isObject(value)) throw failure('upstream_manifest_invalid', `${what} must be a JSON object.`);
  return value;
}

/** An upstream page's address as the list keeps it: https (http on this machine), no credentials, query or fragment. */
export function normalizeUpstreamAddress(raw: unknown): string {
  let url: URL;
  try { url = new URL(String(raw ?? '').trim()); }
  catch { throw failure('upstream_address_invalid', 'An upstream needs the address of a page (https://…).'); }
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw failure('upstream_address_invalid', 'An upstream address must use https.');
  }
  if (url.username || url.password) {
    throw failure('upstream_address_invalid', 'An upstream address must not hold credentials.');
  }
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

function validateEntry(value: unknown, at: number): UpstreamEntry {
  const bad = (message: string) => failure('upstream_entry_invalid', `tendril.json "upstream"[${at}] ${message}`);
  if (!isObject(value)) throw bad('must be an object.');
  const unknown = Object.keys(value).find(key => !ENTRY_KEYS.has(key));
  if (unknown) throw bad(`has an unknown field ${JSON.stringify(unknown)}.`);
  if (typeof value.log !== 'string' || !HEX64.test(value.log)) throw bad('needs "log": the upstream page\'s 64-hex log id.');
  if (typeof value.pin !== 'string' || !HEX40.test(value.pin)) throw bad('needs "pin": a full Git commit SHA.');
  if (typeof value.tree !== 'string' || !TREE_REF.test(value.tree)) throw bad('needs "tree": cas:sha256-<64 hex>.');
  if (value.as !== undefined && (typeof value.as !== 'string' || !LAYER_NAME.test(value.as) || RESERVED_NAMES.has(value.as))) {
    throw bad('"as" must be a free name of lowercase letters, digits and dashes.');
  }
  if (value.branch !== undefined && (typeof value.branch !== 'string' || !BRANCH_NAME.test(value.branch))) throw bad('"branch" must be the name of a branch.');
  if (value.update !== undefined && value.update !== 'auto' && value.update !== 'ask') throw bad('"update" must be "auto" or "ask".');
  if (value.inherit !== undefined) {
    if (value.as !== undefined) throw bad('"inherit" is for a base layer; a library gives files only.');
    if (!Array.isArray(value.inherit) || value.inherit.some((field: unknown) => typeof field !== 'string' || !INHERITABLE_FIELDS.includes(field))) {
      throw bad(`"inherit" may list: ${INHERITABLE_FIELDS.join(', ')}.`);
    }
  }
  if (value.omit !== undefined && (!Array.isArray(value.omit) || value.omit.length > UPSTREAM_LIMITS.omit || value.omit.some((path: unknown) => typeof path !== 'string'))) {
    throw bad(`"omit" must list at most ${UPSTREAM_LIMITS.omit} paths.`);
  }
  const inherit = (value.inherit ?? []) as readonly string[];
  const omit = (value.omit ?? []) as readonly string[];
  const as = value.as as string | undefined;
  return Object.freeze({
    from: normalizeUpstreamAddress(value.from),
    log: value.log,
    pin: value.pin,
    tree: value.tree,
    ...(as !== undefined ? { as } : {}),
    ...(value.branch !== undefined ? { branch: value.branch as string } : {}),
    update: value.update === 'auto' ? 'auto' : 'ask',
    inherit: Object.freeze([...new Set(inherit)]),
    omit: Object.freeze(omit.map(path => normalizeSourcePath(path.replace(/\/+$/u, '')))),
  });
}

/**
 * The upstream layers a manifest lists, validated: `[]` when it has none, also where `upstream` is the
 * older object (`templateUpstream`), which an update turns into a list.
 */
export function upstreamLayers(manifest: { readonly upstream?: unknown } | null | undefined): readonly UpstreamEntry[] {
  const list = manifest?.upstream;
  if (!Array.isArray(list)) return Object.freeze([]);
  if (list.length > UPSTREAM_LIMITS.entries) throw failure('upstream_limit', `tendril.json lists more than ${UPSTREAM_LIMITS.entries} upstreams.`);
  const entries = list.map(validateEntry);
  const names = new Set<string>();
  for (const entry of entries) {
    const key = entry.as ?? `log:${entry.log}`;
    if (names.has(key)) throw failure('upstream_entry_invalid', entry.as ? `Two upstreams are named "${entry.as}".` : 'The same page is listed twice as a base layer.');
    names.add(key);
  }
  return Object.freeze(entries);
}

/**
 * The template an older manifest names: `"upstream": { "url": … }`, or `"upstreamUrl"` alone. Null where it
 * has a list. Nothing writes this form any more: an update puts the template in the list
 * (`updateUpstreams`), and until then the page compares releases with it (session/upstream.ts).
 */
export function templateUpstream(manifest: UpstreamManifest | null | undefined): TemplateUpstream | null {
  if (!manifest || Array.isArray(manifest.upstream)) return null;
  const raw = isObject(manifest.upstream) ? manifest.upstream : {};
  const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
  const url = text(raw.url) ?? text(manifest.upstreamUrl);
  if (!url) return null;
  return {
    name: text(raw.name) ?? 'upstream',
    url: redactGitRemoteUrl(url),
    ...(typeof raw.logId === 'string' && HEX64.test(raw.logId) ? { logId: raw.logId } : {}),
    ...(raw.kind === 'home-bundle' ? { kind: 'home-bundle' as const } : {}),
    ...(typeof raw.releaseKey === 'string' ? { releaseKey: raw.releaseKey } : {}),
    ...(isObject(raw.releaseChannel) ? { releaseChannel: raw.releaseChannel } : {}),
    ...(typeof raw.manifestHash === 'string' && HEX64.test(raw.manifestHash) ? { manifestHash: raw.manifestHash } : {}),
    branch: text(raw.branch) ?? 'main',
    baseCommitSha: typeof raw.baseCommitSha === 'string' && HEX40.test(raw.baseCommitSha) ? raw.baseCommitSha : null,
    baseReleaseRev: typeof raw.baseReleaseRev === 'number' && Number.isInteger(raw.baseReleaseRev) ? raw.baseReleaseRev : null,
    baseTreeRoot: typeof raw.baseTreeRoot === 'string' ? raw.baseTreeRoot : null,
    policy: raw.policy === 'auto' || raw.policy === 'auto-ff' || raw.policy === 'manual' ? raw.policy : 'prompt',
    ...(Array.isArray(raw.trustedSigners) ? { trustedSigners: raw.trustedSigners.filter((s): s is string => typeof s === 'string') } : {}),
  };
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => (
  isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item
));

/**
 * The fields of `own` that say what `theirs`, the manifest it was copied from, says: `{ same, inherit }`, where
 * `inherit` are those of `same` that carry authority. Left out of `own`, and named in the entry's `inherit`, they
 * follow the upstream. `configuration` stays the page's: part of it is never taken from an upstream.
 */
export function copiedFields(own: UpstreamManifest, theirs: UpstreamManifest): { same: string[]; inherit: string[] } {
  const same = [...new Set([...BUILD_FIELDS, ...INHERITABLE_FIELDS])].filter(field =>
    field !== 'configuration' && own[field] !== undefined && own[field] !== null && canonical(own[field]) === canonical(theirs[field]));
  return { same, inherit: same.filter(field => isAuthority(field, own[field])) };
}

// ---- composition -------------------------------------------------------------------------------

/** Whether a path of an upstream's tree stays out of every composition (docs/SELF_HOSTED_SOURCE.md). */
export function withheldUpstreamPath(path: string): boolean {
  return WITHHELD_FILES.has(path.toLowerCase()) || // `Build.mjs` is `build.mjs` on a disk that ignores case
    path.split('/').some(segment => segment.startsWith('.')) || isIgnoredSourcePath(path) || /^(?:_tendril|_publications)(?:\/|$)|^~/u.test(path);
}

const ancestors = (path: string): string[] => {
  const out: string[] = [];
  for (let at = path.indexOf('/'); at >= 0; at = path.indexOf('/', at + 1)) out.push(path.slice(0, at));
  return out;
};

/** `upper` over `lower`: at a shared path, and where one has a file and the other a folder, `upper` wins. */
function overlay(lower: SourceFiles, upper: SourceFiles): SourceFiles {
  const folders = new Set([...upper.keys()].flatMap(ancestors));
  const out: SourceFiles = new Map([...lower].filter(([path]) => !upper.has(path) && !folders.has(path) && !ancestors(path).some(dir => upper.has(dir))));
  for (const [path, file] of upper) out.set(path, file);
  return out;
}

const mergeObjects = (lower: object, upper: object): Record<string, unknown> =>
  Object.fromEntries(new Map([...Object.entries(lower), ...Object.entries(upper)]));

/** One layer's manifest fields over those beneath: lists join, objects join by key, the rest replace. */
function mergeFields(lower: UpstreamManifest, upper: UpstreamManifest): UpstreamManifest {
  const out: UpstreamManifest = { ...lower };
  for (const [field, value] of Object.entries(upper)) {
    const under = out[field];
    if ((field === 'modules' || field === 'copy') && Array.isArray(value) && Array.isArray(under)) {
      out[field] = [...new Set([...(under as unknown[]), ...(value as unknown[])])];
    } else if (INHERITABLE_FIELDS.includes(field) && isObject(value) && isObject(under)) {
      out[field] = mergeObjects(under, value);
    } else {
      out[field] = value;
    }
  }
  return out;
}

const isAuthority = (field: string, value: unknown): boolean =>
  INHERITABLE_FIELDS.includes(field) && !(field === 'worker' && typeof value === 'string');

/** The authority fields a base layer's manifest offers. */
const offeredFields = (manifest: UpstreamManifest): string[] =>
  INHERITABLE_FIELDS.filter(field => manifest[field] !== undefined && manifest[field] !== null && isAuthority(field, manifest[field]));

/** A build field as a base layer may set it: its paths stay inside the page's folder. */
function buildField(field: string, value: unknown): unknown {
  if (field === 'sharedRuntime' || field === 'compactPage') return value === true;
  if (field === 'kit') return String(value);
  if (field !== 'modules' && field !== 'copy') return value ? inside(value) : value;
  if (!Array.isArray(value)) throw failure('upstream_manifest_invalid', `The upstream's "${field}" is not a list.`);
  return value.map(inside);
}

const inside = (path: unknown): string => {
  try { return normalizeSourcePath(String(path).replace(/^\.\//u, '')); }
  catch { throw failure('upstream_path_invalid', `The upstream's tendril.json names an unsafe path: ${JSON.stringify(String(path).slice(0, 200))}`); }
};

/** What a page takes of a base layer's manifest: build fields, and the authority it named. */
function inheritedFields(manifest: UpstreamManifest, inherit: readonly string[]): UpstreamManifest {
  const out: UpstreamManifest = {};
  for (const field of BUILD_FIELDS) {
    if (manifest[field] !== undefined && !isAuthority(field, manifest[field])) out[field] = buildField(field, manifest[field]);
  }
  for (const field of offeredFields(manifest)) {
    if (!inherit.includes(field)) continue;
    out[field] = field === 'configuration'
      ? Object.fromEntries(Object.entries(manifest.configuration as object).filter(([key]) => !HOST_CONFIGURATION.has(key)))
      : manifest[field];
  }
  return out;
}

/**
 * What lies under a page's own files: `{ files, fields, mounts, layers }`. `load(entry)` resolves an
 * entry's pinned files (`Map<path, { mode, bytes }>`, already checked against the pin). `mounts` maps
 * a library's folder to its `{ name, scope }`: `scope` is the folder of the layer that named it.
 */
async function underLayers(
  entries: readonly UpstreamEntry[],
  load: LoadLayer,
  budget: { count: number },
  depth: number,
): Promise<{ files: SourceFiles; fields: UpstreamManifest; mounts: Mounts; layers: ComposedLayer[] }> {
  let files: SourceFiles = new Map();
  let fields: UpstreamManifest = {};
  const mounts: Mounts = new Map();
  const layers: ComposedLayer[] = [];
  if (entries.length && depth > UPSTREAM_LIMITS.depth) {
    throw failure('upstream_limit', `Upstreams nest more than ${UPSTREAM_LIMITS.depth} deep.`);
  }
  // A library replaces, whole, one of the same name that came with a layer beneath
  const unmount = (at: string) => {
    files = new Map([...files].filter(([path]) => !path.startsWith(at)));
    for (const prefix of [...mounts.keys()]) if (prefix.startsWith(at)) mounts.delete(prefix);
  };
  // Base layers first, from the bottom up, then the libraries
  for (const entry of [...entries.filter(e => !e.as), ...entries.filter(e => e.as)]) {
    if (++budget.count > UPSTREAM_LIMITS.total) {
      throw failure('upstream_limit', `A page builds on at most ${UPSTREAM_LIMITS.total} upstreams, theirs included.`);
    }
    const tree = await load(entry);
    const child = await expandUpstream(tree, load, budget, depth);
    const omitted = (path: string) => entry.omit.some(skip => path === skip || path.startsWith(`${skip}/`));
    child.files = new Map([...child.files].filter(([path]) => !omitted(path)));
    if (entry.as) {
      const at = `${UPSTREAM_DIR}/${entry.as}/`;
      unmount(at);
      files = overlay(files, new Map([...child.files].map(([path, file]) => [at + path, file] as const)));
      mounts.set(at, { name: entry.as, scope: '' });
      for (const [prefix, library] of child.mounts) mounts.set(at + prefix, { name: library.name, scope: at + library.scope });
    } else {
      for (const [prefix, library] of child.mounts) if (library.scope === '') unmount(prefix);
      files = overlay(files, child.files);
      for (const [prefix, library] of child.mounts) mounts.set(prefix, library);
      fields = mergeFields(fields, inheritedFields(child.manifest, entry.inherit));
    }
    layers.push({
      ...entry,
      files: child.files.size,
      withheld: child.withheld,
      offers: entry.as ? [] : offeredFields(child.manifest).filter(field => !entry.inherit.includes(field)),
    });
  }
  return { files, fields, mounts, layers };
}

/** An upstream's own composition: its files (less the withheld ones) over what it builds on itself. */
async function expandUpstream(
  tree: SourceFiles,
  load: LoadLayer,
  budget: { count: number },
  depth: number,
): Promise<{ files: SourceFiles; mounts: Mounts; manifest: UpstreamManifest; withheld: string[] }> {
  const raw = tree.get(PAGE_MANIFEST_FILE);
  const manifest = raw ? parseManifest(raw.bytes, "The upstream's tendril.json") : {};
  const under = await underLayers(upstreamLayers(manifest), load, budget, depth + 1);
  const own: SourceFiles = new Map([...tree].filter(([path]) => !withheldUpstreamPath(path)));
  const { upstream: _upstream, ...fields } = manifest;
  return {
    files: overlay(under.files, own),
    mounts: under.mounts,
    manifest: mergeFields(under.fields, fields),
    withheld: [...tree.keys()].filter(path => path !== PAGE_MANIFEST_FILE && withheldUpstreamPath(path)),
  };
}

/** What a page's own files lie on, before they cover it (`planLayerUpdate` compares two of these). */
export async function layersUnder(manifest: { readonly upstream?: unknown } | null | undefined, load: LoadLayer) {
  return underLayers(upstreamLayers(manifest), load, { count: 0 }, 1);
}

/**
 * The files a build of a page reads: `{ files, manifest, layers }`. A page without upstream layers
 * comes back as it is (`layers: []`). The composed `tendril.json` is the effective manifest without
 * the `upstream` list, so every builder reads it as an ordinary page's. A file left with an upstream
 * update's conflict markers is refused (`allowConflicts` compares such a tree without building it).
 */
export async function composeLayers(
  own: SourceFiles,
  load: LoadLayer,
  { allowConflicts = false }: { readonly allowConflicts?: boolean } = {},
): Promise<Composed> {
  const raw = own.get(PAGE_MANIFEST_FILE);
  const manifest = raw && raw.bytes.byteLength ? safeManifest(raw.bytes) : null;
  if (!manifest || !Array.isArray(manifest.upstream)) return { files: own, manifest, layers: [] };
  if (!allowConflicts) {
    for (const [path, file] of own) {
      if (hasConflictMarkers(file.bytes)) {
        throw failure('source_conflict_unresolved', `${path} still has conflict markers from an upstream update. Resolve them and commit before building.`, { path });
      }
    }
  }
  const under = await layersUnder(manifest, load);
  const { upstream: _upstream, ...fields } = manifest;
  const effective = mergeFields(under.fields, fields);
  const files = overlay(under.files, own);
  files.set(PAGE_MANIFEST_FILE, { mode: raw!.mode, bytes: encoder.encode(`${JSON.stringify(effective, null, 2)}\n`) });
  return { files: byPath(resolveLibraryImports(files, under.mounts)), manifest: effective, layers: under.layers };
}

/** An ordinary page's unreadable manifest is its builder's to report. */
function safeManifest(bytes: Uint8Array): UpstreamManifest | null {
  try { return parseManifest(bytes); }
  catch (error) {
    if ((textOf(bytes) ?? '').includes('"upstream"')) throw error;
    return null;
  }
}

// ---- importing a library by its name -----------------------------------------------------------

/** Choose a target of a package.json `exports` value for a browser module build. */
function exportTarget(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!isObject(value)) return null;
  for (const condition of ['browser', 'import', 'module', 'default']) {
    if (Object.hasOwn(value, condition)) {
      const found = exportTarget(value[condition]);
      if (found) return found;
    }
  }
  return null;
}

/**
 * The file a library import names. Entry points are declared as in any npm package, in the library's
 * `package.json`: `exports` (then only what it lists), else `module` or `main`; without them the name
 * is `index.mjs`, `index.js`, `index.ts` or `index.tsx`, and a subpath is the file at that path.
 */
export function resolveLibraryExport(files: SourceFiles, mount: string, name: string, subpath: string): string {
  const raw = files.get(`${mount}package.json`);
  const pkg = raw ? parseManifest(raw.bytes, `${mount}package.json`) : {};
  const missing = () => failure('upstream_export_missing', `The upstream "${name}" does not export ${JSON.stringify(subpath ? `./${subpath}` : '.')}.`, { name, subpath });
  const file = (target: unknown): string => {
    let path: string;
    try { path = mount + normalizeSourcePath(String(target).replace(/^\.\//u, '')); } catch { throw missing(); }
    if (!files.has(path)) throw missing();
    return path;
  };
  if (pkg.exports !== undefined && pkg.exports !== null) {
    const table = isObject(pkg.exports) && Object.keys(pkg.exports).some(key => key.startsWith('.')) ? pkg.exports : { '.': pkg.exports };
    const key = subpath ? `./${subpath}` : '.';
    const direct = Object.hasOwn(table, key) ? exportTarget(table[key]) : null;
    if (direct) return file(direct);
    for (const [pattern, value] of Object.entries(table).sort(([a], [b]) => b.length - a.length)) {
      const star = pattern.indexOf('*');
      if (star < 0 || !key.startsWith(pattern.slice(0, star)) || !key.endsWith(pattern.slice(star + 1)) || key.length < pattern.length) continue;
      const target = exportTarget(value);
      if (target) return file(target.replaceAll('*', key.slice(star, key.length - (pattern.length - star - 1))));
    }
    throw missing();
  }
  if (subpath) return file(subpath);
  const entry = typeof pkg.module === 'string'
    ? pkg.module
    : typeof pkg.main === 'string'
      ? pkg.main
      : ['index.mjs', 'index.js', 'index.ts', 'index.tsx'].find(path => files.has(mount + path));
  if (!entry) throw missing();
  return file(entry);
}

function relativeImport(from: string, to: string): string {
  const a = from.split('/').slice(0, -1);
  const b = to.split('/');
  let shared = 0;
  while (shared < a.length && shared < b.length - 1 && a[shared] === b[shared]) shared++;
  const up = '../'.repeat(a.length - shared);
  return `${up || './'}${b.slice(shared).join('/')}`;
}

/**
 * Point imports of a library's name (`from 'kit'`, `import('kit/button.mjs')`) at its mounted files.
 * The builders (esbuild, the in-log compiler, a tab) resolve relative paths alike and bare names each
 * in their own way, so the composition resolves them, not the builder. A library's own libraries are
 * its own: the page that imports it does not see them. A base layer's come with it.
 */
function resolveLibraryImports(files: SourceFiles, mounts: Mounts): SourceFiles {
  if (!mounts.size) return files;
  const scopes = new Map<string, Map<string, string>>();
  for (const [at, { name, scope }] of mounts) scopes.set(scope, (scopes.get(scope) ?? new Map<string, string>()).set(name, at));
  const prefixes = [...mounts.keys(), ''].sort((a, b) => b.length - a.length);
  const out: SourceFiles = new Map(files);
  for (const [path, file] of files) {
    const names = scopes.get(prefixes.find(prefix => path.startsWith(prefix)) ?? '');
    if (!names || !SCRIPT_RE.test(path)) continue;
    const text = textOf(file.bytes);
    if (text === null) continue;
    const importRe = new RegExp(`(\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s*)(["'])(${[...names.keys()].join('|')})(?:/([^"'\\n]*))?\\2`, 'gu');
    const next = text.replace(importRe, (_match: string, lead: string, quote: string, name: string, subpath: string | undefined) =>
      `${lead}${quote}${relativeImport(path, resolveLibraryExport(files, names.get(name)!, name, subpath ?? ''))}${quote}`);
    if (next !== text) out.set(path, { ...file, bytes: encoder.encode(next) });
  }
  return out;
}

// ---- three-way merge ---------------------------------------------------------------------------

const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
/** Past this many differing lines a region counts as rewritten whole, which bounds the diff's memory. */
const MAX_EDITS = 2_000;

/** The changes from `a` to `b` as `[aStart, aEnd, bStart, bEnd]` line ranges (Myers' O(ND) diff). */
function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  let head = 0;
  let tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n === 0 && m === 0) return [];
  const whole: Hunk[] = [[head, head + n, head, head + m]];
  if (n === 0 || m === 0) return whole;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let edits = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const leftV = v[offset + k - 1] ?? 0;
      const rightV = v[offset + k + 1] ?? 0;
      let x = k === -d || (k !== d && leftV < rightV) ? rightV : leftV + 1;
      let y = x - k;
      while (x < n && y < m && a[head + x] === b[head + y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { edits = d; break outer; }
    }
  }
  if (edits < 0) return whole;
  const steps: Hunk[] = [];
  for (let d = edits, x = n, y = m; d > 0; d--) {
    const row = trace[d]!;
    const at = (k: number) => row[k + d + 1] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    steps.push(down ? [prevX, prevX, prevY, prevY + 1] : [prevX, prevX + 1, prevY, prevY]);
    x = prevX;
    y = prevY;
  }
  const hunks: Hunk[] = [];
  for (const [aStart, aEnd, bStart, bEnd] of steps.reverse()) {
    const last = hunks.at(-1);
    if (last && last[1] === aStart + head && last[3] === bStart + head) { last[1] = aEnd + head; last[3] = bEnd + head; }
    else hunks.push([aStart + head, aEnd + head, bStart + head, bEnd + head]);
  }
  return hunks;
}

/**
 * Merge two texts changed from one base, line by line: `{ text, conflicts }`. Changes that touch or
 * overlap and differ are left between Git's conflict markers (diff3 style, with the base).
 */
export function mergeText(
  base: string,
  ours: string,
  theirs: string,
  { oursLabel = 'yours', baseLabel = 'base', theirsLabel = 'upstream' }: {
    readonly oursLabel?: string;
    readonly baseLabel?: string;
    readonly theirsLabel?: string;
  } = {},
): { text: string; conflicts: number } {
  const o = splitLines(base);
  const a = splitLines(ours);
  const b = splitLines(theirs);
  const left = diffLines(o, a);
  const right = diffLines(o, b);
  const out: string[] = [];
  let at = 0;
  let i = 0;
  let j = 0;
  let conflicts = 0;
  const side = (hunks: Hunk[], lines: string[], lo: number, hi: number): string[] => {
    const first = hunks[0];
    const last = hunks.at(-1);
    return first && last ? lines.slice(first[2] - (first[0] - lo), last[3] + (hi - last[1])) : o.slice(lo, hi);
  };
  const closed = (lines: string[]): string[] => {
    const last = lines.at(-1);
    return last !== undefined && !last.endsWith('\n') ? [...lines.slice(0, -1), `${last}\n`] : lines;
  };
  while (i < left.length || j < right.length) {
    const lo = Math.min(left[i]?.[0] ?? Infinity, right[j]?.[0] ?? Infinity);
    let hi = lo;
    const l: Hunk[] = [];
    const r: Hunk[] = [];
    for (let grew = true; grew;) {
      grew = false;
      const li = left[i];
      if (li !== undefined && li[0] <= hi) { hi = Math.max(hi, li[1]); l.push(li); i++; grew = true; }
      const rj = right[j];
      if (rj !== undefined && rj[0] <= hi) { hi = Math.max(hi, rj[1]); r.push(rj); j++; grew = true; }
    }
    out.push(...o.slice(at, lo));
    const mine = side(l, a, lo, hi);
    const other = side(r, b, lo, hi);
    if (r.length === 0 || mine.join('') === other.join('')) out.push(...mine);
    else if (l.length === 0) out.push(...other);
    else {
      conflicts++;
      out.push(`<<<<<<< ${oursLabel}\n`, ...closed(mine), `||||||| ${baseLabel}\n`, ...closed(o.slice(lo, hi)), '=======\n', ...closed(other), `>>>>>>> ${theirsLabel}\n`);
    }
    at = hi;
  }
  out.push(...o.slice(at));
  return { text: out.join(''), conflicts };
}

/** Whether a text file still holds Git conflict markers. */
export function hasConflictMarkers(bytes: Uint8Array): boolean {
  const text = textOf(bytes);
  if (!text?.includes('<<<<<<< ')) return false;
  let stage = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('<<<<<<< ')) stage = 1;
    else if (stage === 1 && /^=======\r?$/u.test(line)) stage = 2;
    else if (stage === 2 && line.startsWith('>>>>>>> ')) return true;
  }
  return false;
}

/**
 * What an upstream's new version does to the page's own files: `{ patch, merged, dropped, shadowed,
 * conflicts }`. `before` and `after` are the files beneath the page's own (`layersUnder().files`).
 * A path the page does not hold needs nothing: the new copy shows through. An own file that comes out
 * equal to the upstream's is dropped from the page, so it follows the upstream again.
 */
export function planLayerUpdate({
  own,
  before,
  after,
  labels = {},
}: {
  readonly own: SourceFiles;
  readonly before: SourceFiles;
  readonly after: SourceFiles;
  readonly labels?: { readonly oursLabel?: string; readonly baseLabel?: string; readonly theirsLabel?: string };
}) {
  const patch: Record<string, Uint8Array | null> = {};
  const merged: string[] = [];
  const dropped: string[] = [];
  const shadowed: string[] = [];
  const conflicts: MergeConflict[] = [];
  for (const [path, { bytes: mine }] of own) {
    if (path === PAGE_MANIFEST_FILE) continue;
    const old = before.get(path)?.bytes;
    const next = after.get(path)?.bytes;
    if ((!old && !next) || (old && next && sameBytes(old, next))) continue;
    if (next && sameBytes(mine, next)) { patch[path] = null; dropped.push(path); continue; }
    if (!old) { shadowed.push(path); continue; }
    if (sameBytes(mine, old)) { patch[path] = null; dropped.push(path); continue; }
    if (!next) { conflicts.push({ path, kind: 'deleted-upstream' }); continue; }
    const [base, ours, theirs] = [textOf(old), textOf(mine), textOf(next)];
    if (base === null || ours === null || theirs === null) {
      conflicts.push({ path, kind: 'binary' });
      continue;
    }
    const result = mergeText(base, ours, theirs, labels);
    const bytes = encoder.encode(result.text);
    if (result.conflicts) conflicts.push({ path, kind: 'content', hunks: result.conflicts });
    else if (sameBytes(bytes, next)) { patch[path] = null; dropped.push(path); continue; }
    else merged.push(path);
    if (!sameBytes(bytes, mine)) patch[path] = bytes;
  }
  return { patch, merged, dropped, shadowed, conflicts };
}

// ---- what an update may not change silently ----------------------------------------------------

/** The program files of a composition: its reducers and Worker entry points with every file they import. */
function programFiles({ files, manifest }: Pick<Composed, 'files' | 'manifest'>): Set<string> {
  const roots = ['domain', 'worker', 'worker-extensions'].flatMap(name => [`${name}.mjs`, `${name}.ts`]);
  // A builder takes `x.mjs` or `x.js` for the source `x.ts` it is compiled from
  const held = (path: string): string | null => {
    const source = path.replace(/\.m?js$/u, '.ts');
    return files.has(path) ? path : files.has(source) ? source : null;
  };
  const note = (value: unknown) => { if (typeof value === 'string') roots.push(value.replace(/^\.\//u, '')); };
  for (const spec of Object.values(isObject(manifest?.reducers) ? manifest.reducers : {})) {
    if (isObject(spec)) Object.values(spec).forEach(note);
    else note(spec);
  }
  if (isObject(manifest?.worker)) note(manifest.worker.extensions);
  else note(manifest?.worker);
  const seen = new Set<string>();
  const queue = roots.flatMap(path => held(path) ?? []);
  while (queue.length) {
    const path = queue.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = SCRIPT_RE.test(path) ? textOf(files.get(path)!.bytes) : null;
    for (const match of text?.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\bnew\s+URL\s*\(\s*)["'](\.{1,2}\/[^"'\n]+)["']/gu) ?? []) {
      const spec = match[1];
      if (spec === undefined) continue;
      const parts = path.split('/').slice(0, -1);
      for (const part of (spec.split(/[?#]/u)[0] ?? '').split('/')) {
        if (part === '..') parts.pop();
        else if (part !== '.') parts.push(part);
      }
      const target = held(parts.join('/'));
      if (target) queue.push(target);
    }
  }
  return seen;
}

/**
 * The rules that differ between two compositions of a page: authority fields of the manifest, and
 * program files (reducers, Worker). An update that changes any of them waits for an explicit yes.
 */
export function changedRules(before: Pick<Composed, 'files' | 'manifest'>, after: Pick<Composed, 'files' | 'manifest'>) {
  const fields = INHERITABLE_FIELDS.filter(field => canonical(before.manifest?.[field] ?? null) !== canonical(after.manifest?.[field] ?? null));
  const files = [...new Set([...programFiles(before), ...programFiles(after)])]
    .filter(path => !sameBytes(before.files.get(path)?.bytes, after.files.get(path)?.bytes))
    .sort();
  return { fields, files, changed: fields.length > 0 || files.length > 0 };
}
