// The pages a page's source builds on: fetching, keeping, updating (docs/SELF_HOSTED_SOURCE.md
// "Building on other pages"). What a layer may contribute is contract/source-layers.ts.
//
// - A pin is one Git commit of a public page. It is fetched by hash alone: the raw commit object
//   (`GET _tendril/log/source-commit`, checked against the pin's SHA-1), then the trees and files it
//   names from the page's public content (checked against the pin's SHA-256 tree hash, then object by
//   object against Git's SHA-1s). No log is opened for it.
// - The page keeps its own copy of every pin, in its own repository under `refs/notes/upstreams/<pin>`:
//   on a private page encrypted like all its content. Builds read only these copies.
// - Moving a pin asks the upstream's log itself, opened from its newest checkpoint and verified against
//   the log id the entry names (`openUpstream`). The address is a hint; the log id is the identity.
// - An older manifest names one template as an object, with a copy of all its files in the page. The first
//   change to the page's upstreams puts it in the list (`adoptTemplate`).
import type { Caught } from './index-types.d.mts';
import { publicNames } from '@chronolog/peer-session';
import {
  composeLayers,
  copiedFields,
  changedRules,
  normalizeUpstreamAddress,
  parseManifest,
  planLayerUpdate,
  layersUnder,
  sameBytes,
  templateUpstream,
  upstreamLayers,
  withheldUpstreamPath,
  INHERITABLE_FIELDS,
  UPSTREAM_LIMITS,
} from './source-layers.ts';
import { base64ToBytes, bytesToBase64 } from './codec.ts';
import {
  readDirectoryText,
  PAGE_MANIFEST_FILE,
  PAGE_MANIFEST_FORMAT,
  SOURCE_BINDING,
  SOURCE_TOPIC,
  createSourceRepo,
  encodeGitTree,
  gitObjectSha,
  parseGitCommit,
  sourcePathPolicy,
  readSourceTreeText,
} from './source.ts';
import type { SourceRepo, SourceSession, SourceCommit } from './source-types.d.mts';
import type {
  SourceFiles,
  TemplateUpstream,
  UpstreamEntry,
  UpstreamManifest,
  ComposedLayer,
  Composed,
  LoadLayer,
  UpstreamContext,
  FetchedPin,
  PinnedEntry,
  UpstreamView,
  UpstreamListed,
  UpstreamListing,
  UpstreamUpdate,
  UpstreamUpdates,
  AddUpstreamOptions,
  AddedUpstream,
  RemoveUpstreamOptions,
  RemovedUpstream,
  UpdateUpstreamsOptions,
  StartOnUpstreamOptions,
} from './source-upstreams-types.d.mts';

export { composeLayers, hasConflictMarkers, mergeText, templateUpstream, upstreamLayers, UPSTREAM_DIR, UPSTREAM_LIMITS } from './source-layers.ts';
export type { UpstreamContext, SourceFile, UpstreamEntry, ComposedLayer, TemplateUpstream } from './source-upstreams-types.d.mts';

type MutableUpdate = { -readonly [K in keyof UpstreamUpdate]: UpstreamUpdate[K] };
type MergePlanFn = (files: SourceFiles, value: UpstreamManifest) => Promise<ReturnType<typeof planLayerUpdate>>;

/** Where a page keeps its copies: `refs/notes/` is outside the refs a Git clone fetches. */
export const UPSTREAM_COPY_REFS = 'refs/notes/upstreams/';
/** The longest `config` value a "use this app" link passes into the new page. */
export const MAX_APP_CONFIG = 2048;

const HEX64 = /^[0-9a-f]{64}$/u;
const HEX40 = /^[0-9a-f]{40}$/u;
const TREE_MODE = '40000';
const GITLINK_MODE = '160000';
const LINK_MODE = '120000';
const FILE_MODES = new Set(['100644', '100755', '100664', LINK_MODE]);
const COPY_AUTHOR = Object.freeze({ name: 'Tendriller', email: 'upstream@tendriller.local', timestampSec: 0, tzOffset: '+0000' });
const COPY_FIELD = /^upstream-(commit|tree|raw) (\S+)$/gmu;
/** Commits walked to tell a newer version from an older or an unrelated one. */
const MAX_HISTORY = 20_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const failure = (code: string, message = code, extra: Record<string, unknown> = {}): Error & { code: string } =>
  Object.assign(new Error(message), { code, ...extra });
const short = (sha: string): string => sha.slice(0, 12);

// ---- copies kept by the page -------------------------------------------------------------------

/** The upstream commit a stored copy carries: `{ pin, tree, raw }`, or null when `raw` is no such copy. */
export function upstreamCopyOf(copyRaw: Uint8Array): { pin: string; tree: string; raw: Uint8Array } | null {
  const fields = Object.fromEntries([...parseGitCommit(copyRaw).message.matchAll(COPY_FIELD)].map(([, key, value]) => [key, value]));
  if (!HEX40.test(fields.commit ?? '') || !fields.tree || !fields.raw) return null;
  const raw = base64ToBytes(fields.raw);
  return gitObjectSha('commit', raw) === fields.commit ? { pin: fields.commit, tree: fields.tree, raw } : null;
}

/**
 * The commit a page's copy is stored as: no parents, the upstream's exact Git tree, its commit object in the message.
 */
function copyCommit({ pin, tree, raw, treeSha }: Pick<FetchedPin, 'pin' | 'tree' | 'raw' | 'treeSha'>): Uint8Array {
  const who = `${COPY_AUTHOR.name} <${COPY_AUTHOR.email}> ${COPY_AUTHOR.timestampSec} ${COPY_AUTHOR.tzOffset}`;
  return encoder.encode(`tree ${treeSha}\nauthor ${who}\ncommitter ${who}\n\nCopy of an upstream page's source\n\nupstream-commit ${pin}\nupstream-tree ${tree}\nupstream-raw ${bytesToBase64(raw)}\n`);
}

const copyRef = (pin: string): string => UPSTREAM_COPY_REFS + pin;

/** The files of a pin from the page's own copy (`Map<path, { mode, bytes }>`), checked down to the pin. */
export async function readUpstreamCopy(repo: SourceRepo, entry: UpstreamEntry): Promise<SourceFiles> {
  const sha = await repo.resolve(copyRef(entry.pin), { peel: true });
  if (!sha) {
    throw failure('upstream_copy_missing', `This page has no copy of ${entry.from} at ${short(entry.pin)}. Run \`tendril source update\` (source_upstream_update) to fetch the pinned version.`, { pin: entry.pin, from: entry.from });
  }
  const { commit, files } = await repo.readAllFiles(sha);
  const copy = upstreamCopyOf(commit.raw);
  if (copy?.pin !== entry.pin || copy.tree !== entry.tree || parseGitCommit(copy.raw).treeSha !== commit.treeSha) {
    throw failure('upstream_copy_invalid', `This page's copy of ${entry.from} is not the version its tendril.json pins (${short(entry.pin)}).`, { pin: entry.pin, from: entry.from });
  }
  return files;
}

/**
 * Copies read once per operation; `extra` holds pins fetched but not stored yet.
 */
function copyLoader(repo: SourceRepo, extra: ReadonlyMap<string, FetchedPin> = new Map()): LoadLayer {
  const read = new Map<string, Promise<SourceFiles>>();
  return entry => {
    const fetched = extra.get(entry.pin);
    if (fetched) {
      if (fetched.tree !== entry.tree) throw failure('upstream_tree_mismatch', `Two upstreams pin ${short(entry.pin)} with different trees.`);
      return fetched.files;
    }
    const key = `${entry.pin}/${entry.tree}`;
    if (!read.has(key)) read.set(key, readUpstreamCopy(repo, entry));
    return read.get(key) as Promise<SourceFiles>;
  };
}

/**
 * What a build of `ref` reads: `{ commit, files, manifest, layers }`. Like `repo.readAllFiles(ref)`
 * for a page that builds on nothing; otherwise its files over its copies of the pinned upstreams.
 */
export async function readBuildFiles(repo: SourceRepo, ref?: string): Promise<Composed & { commit: SourceCommit }> {
  const { commit, files } = await repo.readAllFiles(ref);
  return { commit, ...await composeLayers(files, copyLoader(repo)) };
}

/** As `readBuildFiles`, for files that are not committed (a working folder): `files` over `repo`'s copies. */
export const composeBuildFiles = (repo: SourceRepo, files: SourceFiles): Promise<Composed> =>
  composeLayers(files, copyLoader(repo));

/**
 * `sourceFiles` (`{ path: bytes | text }`) as a build reads them: over the session's copies when their
 * tendril.json lists upstreams, else as they are. Null for null, unless `head`: then the committed
 * files of a page that builds on others.
 */
export async function composeSessionFiles<Files extends Readonly<Record<string, Uint8Array | string>> | null | undefined>(
  session: object | null | undefined,
  sourceFiles: Files,
  { head = false }: { readonly head?: boolean } = {},
): Promise<Files | Record<string, Uint8Array>> {
  const log = session as Partial<SourceSession> | null | undefined;
  const asBytes = (value: string | Uint8Array): Uint8Array => (typeof value === 'string' ? encoder.encode(value) : value);
  let own: Readonly<Record<string, Uint8Array | string>> | null = sourceFiles && Object.keys(sourceFiles).length ? sourceFiles : null;
  if (!own && !head) return sourceFiles;
  const manifestRaw = own ? own[PAGE_MANIFEST_FILE] : undefined;
  if (own ? manifestRaw === undefined || !listsUpstreams(asBytes(manifestRaw)) : typeof log?.extensions?.call !== 'function' || typeof log.content?.get !== 'function') return sourceFiles;
  // Checked above when the files come from the session; with files of the caller's own, the session is its page's
  const repo = createSourceRepo(log as SourceSession);
  if (!own) {
    const manifest = await repo.read(null, PAGE_MANIFEST_FILE).catch(() => null);
    if (!manifest || !listsUpstreams(manifest.bytes)) return sourceFiles;
    own = Object.fromEntries([...(await repo.readAllFiles()).files].map(([path, file]) => [path, file.bytes]));
  }
  const { files } = await composeBuildFiles(repo, new Map(Object.entries(own).map(([path, value]) => [path, { mode: '100644', bytes: asBytes(value) }])));
  return Object.fromEntries([...files].map(([path, file]) => [path, file.bytes]));
}

function listsUpstreams(bytes: Uint8Array | undefined): boolean {
  try { return Array.isArray(JSON.parse(decoder.decode(bytes)).upstream); } catch { return false; }
}

/**
 * The upstreams' files as they lie beneath the page's own, which is what a page copies to change one:
 * `{ commitSha, files: [{ path, size, overridden? }] }`, or with `path` that file's
 * `{ commitSha, path, bytes, overridden }`.
 */
export function readUpstreamFiles(
  repo: SourceRepo,
  options?: { readonly ref?: string; readonly path?: undefined },
): Promise<{ readonly commitSha: string | null; readonly files: readonly { readonly path: string; readonly size: number; readonly overridden?: true }[] }>;
export function readUpstreamFiles(
  repo: SourceRepo,
  options: { readonly ref?: string; readonly path: string },
): Promise<{ readonly commitSha: string | null; readonly path: string; readonly bytes: Uint8Array; readonly overridden: boolean }>;
export async function readUpstreamFiles(
  repo: SourceRepo,
  { ref, path }: { readonly ref?: string; readonly path?: string } = {},
): Promise<{
  readonly commitSha: string | null;
  readonly files?: readonly { readonly path: string; readonly size: number; readonly overridden?: true }[];
  readonly path?: string;
  readonly bytes?: Uint8Array;
  readonly overridden?: boolean;
}> {
  const { head, own, manifest } = await pageState(repo, ref);
  const { files } = await layersUnder(manifest, copyLoader(repo));
  if (path === undefined) {
    return {
      commitSha: head,
      files: [...files]
        .map(([name, file]) => ({ path: name, size: file.bytes.byteLength, ...(own.has(name) ? { overridden: true as const } : {}) }))
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
    };
  }
  const file = files.get(path);
  if (!file) throw failure('source_path_not_found', `No upstream has ${path}.`);
  return { commitSha: head, path, bytes: file.bytes, overridden: own.has(path) };
}

// ---- fetching a pin ----------------------------------------------------------------------------

const readBounded = async (response: Response, limit: number): Promise<string> => {
  const text = await response.text();
  if (text.length > limit) throw failure('upstream_limit', 'The upstream answered with more than a Git commit takes.');
  return text;
};

/** The log a page address serves (`null`: none), as the page says. */
async function servedLog(from: string, { fetch: doFetch = globalThis.fetch, signal }: UpstreamContext = {}): Promise<string | null> {
  let response: Response;
  try { response = await doFetch(new URL('_tendril/log/page', from).href, { headers: { accept: 'application/json' }, credentials: 'omit', cache: 'no-store', signal }); }
  catch (error) { throw failure('upstream_unreachable', `${from} did not answer: ${(error as Caught)?.message ?? error}`, { cause: error }); }
  if (response.status === 401 || response.status === 403) throw failure('upstream_private', `${from} is not a public page.`);
  if (!response.ok) throw failure('upstream_unreachable', `${from} did not answer for its page log (${response.status}).`);
  let body: { logId?: string };
  try { body = JSON.parse(await response.text()) as { logId?: string }; } catch { throw failure('upstream_unreachable', `${from} is not a Tendriller page.`); }
  return HEX64.test(body?.logId ?? '') ? (body.logId as string) : null;
}

function checkIdentity(from: string, log: string, served: string | null): void {
  if (served === log) return;
  throw failure('upstream_log_changed', served
    ? `${from} now serves another page (log ${short(served)}, not ${short(log)}). If the page moved, give its new address; to build on this one instead, remove the upstream and add it.`
    : `${from} has no page log.`, { from, log, served });
}

/** The raw Git commit `pin`, asked of the page that has it by its SHA, without its log; null when the host cannot say. */
async function fetchRawCommit({ from, log }: Pick<UpstreamEntry, 'from' | 'log'>, pin: string, { fetch: doFetch = globalThis.fetch, signal }: UpstreamContext = {}): Promise<Uint8Array | null> {
  const url = new URL('_tendril/log/source-commit', from);
  url.searchParams.set('sha', pin);
  for (let attempt = 0; attempt < 32; attempt++) {
    let response: Response;
    try { response = await doFetch(url.href, { headers: { accept: 'application/json' }, credentials: 'omit', signal }); }
    catch (error) { throw failure('upstream_unreachable', `${from} did not answer: ${(error as Caught)?.message ?? error}`, { cause: error }); }
    // 202: the host is still reading its log for commits, and goes on with each request
    if (response.status === 202) { await response.body?.cancel(); continue; }
    if (!response.ok) { await response.body?.cancel(); return null; }
    let body: { logId?: string | null; raw?: unknown };
    try { body = JSON.parse(await readBounded(response, UPSTREAM_LIMITS.commitBytes * 2)) as { logId?: string | null; raw?: unknown }; }
    catch (error) { if ((error as Caught)?.code) throw error; return null; }
    checkIdentity(from, log, body?.logId ?? null);
    return typeof body.raw === 'string' ? base64ToBytes(body.raw) : null;
  }
  return null;
}

function checkCommit(raw: Uint8Array, pin: string) {
  if (raw.byteLength > UPSTREAM_LIMITS.commitBytes) throw failure('upstream_limit', 'The upstream\'s commit object is too large.');
  if (gitObjectSha('commit', raw) !== pin) throw failure('upstream_commit_mismatch', `The upstream sent a commit that is not ${short(pin)}.`, { pin });
  return parseGitCommit(raw);
}

/**
 * Fetch one pinned commit of a public page: `{ pin, tree, raw, treeSha, trees, blobs, files }`. Each
 * content node is checked by its SHA-256, each Git object by its SHA-1, and the root by both.
 * `raw` spares the commit request; `provider` is a page that keeps a copy of the pin (an upstream's
 * own upstream), asked when its own page is gone.
 */
export async function fetchPinnedSource(
  { from, log, pin, tree }: PinnedEntry,
  { raw: givenRaw = null, budget = { nodes: 0, bytes: 0 }, ...options }: UpstreamContext & { readonly raw?: Uint8Array | null; readonly budget?: { nodes: number; bytes: number } } = {},
): Promise<FetchedPin> {
  const [{ connectLogService }, { ContentAddressedStore, MemoryBytesStore, readBlobDag }] = await Promise.all([loadLogService(), import('@chronolog/peer-session/kernel')]);
  const doFetch = options.fetch ?? globalThis.fetch;
  let raw = givenRaw ?? await fetchRawCommit({ from, log }, pin, options);
  if (!raw) {
    // The host pruned the commit behind a checkpoint, or is older: its log has it
    checkIdentity(from, log, await servedLog(from, options));
    const opened = await openUpstream({ from, log }, options);
    try { raw = (await opened.repo.getCommit(pin))?.raw ?? null; } finally { await opened.close(); }
  }
  if (!raw) throw failure('upstream_commit_missing', `${from} has no commit ${short(pin)}.`, { pin });
  const commit = checkCommit(raw, pin);

  const host = connectLogService(new URL('_tendril/log', from).href, { fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit' }), signals: false });
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const seen = new Set<string>();
  /** Fetch the public nodes of `roots` and all they link to. */
  const pull = async (roots: string[]): Promise<void> => {
    const queue = new Set(roots.filter(hash => !seen.has(hash)));
    while (queue.size) {
      options.signal?.throwIfAborted();
      if (budget.nodes + queue.size > UPSTREAM_LIMITS.nodes) throw failure('upstream_limit', 'The upstream\'s source has too many content nodes.');
      const hashes = [...queue].slice(0, 64);
      const wanted = new Set(hashes);
      let nodes;
      try { ({ nodes } = await host.getContent(log, publicNames(hashes))); }
      catch (thrown) {
        const error = thrown as Caught;
        throw failure(/UNAUTHORIZED|FORBIDDEN|PRIVATE/iu.test(String(error?.message)) ? 'upstream_private' : 'upstream_unreachable', `${from} did not serve its source: ${error?.message ?? thrown}`, { cause: thrown });
      }
      const accepted = nodes.filter(node => node.partition === 'public' && wanted.delete(node.hash)).map(node => ({ hash: node.hash, bytes: node.encoded, partition: 'public' as const }));
      if (!accepted.length) throw failure('upstream_content_missing', `${from} does not serve the public files of ${short(pin)}.`, { pin });
      budget.nodes += accepted.length;
      budget.bytes += accepted.reduce((n, node) => n + node.bytes.byteLength, 0);
      if (budget.nodes > UPSTREAM_LIMITS.nodes || budget.bytes > UPSTREAM_LIMITS.bytes) throw failure('upstream_limit', 'The upstream\'s source is too large.');
      try { await cas.putManyVerified(accepted); }
      catch (error) { throw failure('upstream_content_mismatch', `${from} sent content that does not match its hash.`, { cause: error }); }
      for (const { hash } of accepted) {
        queue.delete(hash); seen.add(hash);
        // Stored just above
        for (const link of (await cas.get(hash, 'public'))!.links) if (!seen.has(link)) queue.add(link);
      }
    }
  };
  // Only for nodes `pull` has stored
  const read = async (hash: string): Promise<Uint8Array> =>
    (await readBlobDag(cas, hash, 'public', { maxBytes: UPSTREAM_LIMITS.bytes })) as Uint8Array;

  const trees: FetchedPin['trees'] = new Map();
  const blobs: FetchedPin['blobs'] = new Map();
  const files: SourceFiles = new Map();
  let level = [{ prefix: '', sha: commit.treeSha, hash: tree.replace(/^cas:sha256-/u, ''), depth: 0 }];
  while (level.length) {
    await pull(level.map(node => node.hash));
    const next: typeof level = [];
    const leaves: { name: string; mode: string; sha: string; hash: string; path: string }[] = [];
    for (const { prefix, sha, hash, depth } of level) {
      if (depth > sourcePathPolicy.maxDepth) throw failure('upstream_limit', 'The upstream\'s folders nest too deep.');
      let parsed;
      try {
        ({ parsed } = await readDirectoryText(`cas:sha256-${hash}`, {
          // `pull` stored the directory's content list with everything it links
          nodes: hashes => Promise.all(hashes.map(async node => (await cas.get(node, 'public'))!)),
          text: async ref => read((ref as { hash: string }).hash),
        }));
      } catch (cause) { throw failure('upstream_tree_invalid', `${prefix || 'The root'} is not a source tree.`, { cause }); }
      const entries = (parsed.entries as unknown[]).map(item => {
        // As the upstream wrote them: each is checked below (`validSegment` refuses a name that is no string)
        const [name, mode, entrySha, ref] = (Array.isArray(item) ? item : []) as [string, string, string, unknown];
        if (!sourcePathPolicy.validSegment(name)) throw failure('upstream_path_invalid', `The upstream has an unsafe path: ${JSON.stringify(`${prefix}${name}`).slice(0, 200)}`);
        if (!HEX40.test(entrySha ?? '') || (mode !== TREE_MODE && mode !== GITLINK_MODE && !FILE_MODES.has(mode))) throw failure('upstream_tree_invalid', `${prefix}${name} is not a valid tree entry.`);
        // A folder is its content list; a file's content is public here or the upstream is not
        const refObj = ref && typeof ref === 'object' ? (ref as { visibility?: unknown; hash?: unknown }) : null;
        const entryHash = mode === TREE_MODE
          ? (typeof ref === 'string' ? ref.replace(/^cas:sha256-/u, '') : '')
          : refObj?.visibility === 'public' && typeof refObj.hash === 'string' ? refObj.hash : '';
        if (mode !== GITLINK_MODE && !HEX64.test(entryHash)) throw failure('upstream_private', `${prefix}${name} is not public content.`);
        // A submodule has no content; every other entry's hash was checked above
        return { name, mode, sha: entrySha, hash: entryHash };
      });
      if (new Set(entries.map(e => e.name)).size !== entries.length) throw failure('upstream_tree_invalid', `${prefix || 'The root'} names a file twice.`);
      if (gitObjectSha('tree', encodeGitTree(entries)) !== sha) throw failure('upstream_tree_mismatch', `${prefix || 'The source tree'} does not match the pinned commit.`, { pin });
      trees.set(sha, entries.map(({ name, mode, sha: entrySha }) => ({ name, mode, sha: entrySha })));
      for (const entry of entries) {
        const path = prefix + entry.name;
        if (entry.mode === TREE_MODE) next.push({ prefix: `${path}/`, sha: entry.sha, hash: entry.hash, depth: depth + 1 });
        else if (entry.mode !== GITLINK_MODE) leaves.push({ ...entry, path });
      }
    }
    if (files.size + leaves.length > UPSTREAM_LIMITS.files || trees.size + next.length > UPSTREAM_LIMITS.files) throw failure('upstream_limit', `The upstream has more than ${UPSTREAM_LIMITS.files} files.`);
    await pull(leaves.map(leaf => leaf.hash));
    for (const { path, mode, sha, hash } of leaves) {
      const bytes = blobs.get(sha) ?? await read(hash);
      if (!blobs.has(sha) && gitObjectSha('blob', bytes) !== sha) throw failure('upstream_blob_mismatch', `${path} does not match the pinned commit.`, { pin });
      blobs.set(sha, bytes);
      if (mode !== LINK_MODE) files.set(path, { mode, bytes });
    }
    level = next;
  }
  return { pin, tree, raw, treeSha: commit.treeSha, trees, blobs, files };
}

/** Keep a fetched pin in the page's repository, in place of anything else under its ref. */
async function storeCopy(repo: SourceRepo, fetched: FetchedPin): Promise<void> {
  const ref = copyRef(fetched.pin);
  const held = await repo.resolve(ref, { peel: true });
  const raw = copyCommit(fetched);
  const sha = gitObjectSha('commit', raw);
  if (held === sha) return;
  await repo.importGit({
    ref, newSha: sha, commits: [{ sha, raw }],
    // What a wrong copy gives way to is not the first time: its own operation, or the page would answer with that one
    ...(held ? { expectedOldSha: held, force: true, operationId: `source-upstream-${crypto.randomUUID()}` } : { operationId: `source-upstream-${sha}` }),
    // Public at its own page already; what a build takes of it is contract/source-layers.ts's to say
    allowUnignored: true,
    // A fetched pin holds every tree and file its commit names
    loadTree: async treeSha => fetched.trees.get(treeSha)!,
    loadBlob: async blobSha => fetched.blobs.get(blobSha)!,
  });
}

/**
 * Fetch what `entries` need and the page has no copy of, the upstreams of upstreams included. Each
 * is asked of its own page, then of the page that builds on it, which keeps a copy.
 */
async function collectCopies(
  repo: SourceRepo,
  entries: readonly UpstreamEntry[],
  context: UpstreamContext,
  out: Map<string, FetchedPin>,
  {
    raws = new Map(),
    provider = null,
    depth = 1,
    budget = { nodes: 0, bytes: 0 },
    count = { n: 0 },
  }: {
    raws?: ReadonlyMap<string, Uint8Array>;
    provider?: UpstreamEntry | null;
    depth?: number;
    budget?: { nodes: number; bytes: number };
    count?: { n: number };
  } = {},
): Promise<void> {
  if (entries.length && depth > UPSTREAM_LIMITS.depth) throw failure('upstream_limit', `Upstreams nest more than ${UPSTREAM_LIMITS.depth} deep.`);
  for (const entry of entries) {
    if (++count.n > UPSTREAM_LIMITS.total) throw failure('upstream_limit', `A page builds on at most ${UPSTREAM_LIMITS.total} upstreams, theirs included.`);
    let files = out.get(entry.pin)?.files ?? null;
    if (!files && await repo.isInitialized() && await repo.resolve(copyRef(entry.pin), { peel: true })) {
      files = await readUpstreamCopy(repo, entry).catch((error: unknown) => {
        // A wrong copy is fetched again, as one that is missing
        if ((error as Caught)?.code === 'upstream_copy_invalid') return null;
        throw error;
      });
    }
    if (!files) {
      const options = { ...context, budget, raw: raws.get(entry.pin) ?? null };
      let fetched: FetchedPin;
      try { fetched = await fetchPinnedSource(entry, options); }
      catch (error) {
        if (!provider) throw error;
        try { fetched = await fetchPinnedSource({ ...entry, from: provider.from, log: provider.log }, options); } catch { throw error; }
      }
      out.set(entry.pin, fetched);
      files = fetched.files;
    }
    const manifest = files.get(PAGE_MANIFEST_FILE);
    if (manifest) await collectCopies(repo, upstreamLayers(parseManifest(manifest.bytes, `${entry.from}tendril.json`)), context, out, { raws, provider: entry, depth: depth + 1, budget, count });
  }
}

// ---- asking an upstream's log ------------------------------------------------------------------

let logService: ReturnType<typeof importLogService> | null = null;
const importLogService = () => import('@chronolog/peer-session/log-service');
const loadLogService = () => (logService ??= importLogService());

/**
 * The source repository of a public page, read from its own log: `{ logId, repo, close() }`. The
 * session starts from the page's newest checkpoint and checks every fact against the genesis `log`
 * names, so the page a pin came from answers for itself, whoever serves it.
 */
export async function openUpstream(
  { from, log }: { readonly from: string; readonly log: string },
  { fetch: doFetch = globalThis.fetch, builtins }: UpstreamContext = {},
): Promise<{ readonly logId: string; readonly repo: SourceRepo; close(): Promise<void> }> {
  const { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity } = await loadLogService();
  const host = connectLogService(new URL('_tendril/log', from).href, { fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }), signals: false });
  let app: Awaited<ReturnType<typeof LogApplicationSession.open>> | undefined;
  try {
    const genesis = await host.genesisOf(log);
    if (genesis?.logId !== log) throw failure('upstream_log_changed', `${from} served another log than the one asked for.`);
    if (genesis.settings['/']?.readers !== 'public') throw failure('upstream_private', `${from} is a private page.`);
    app = await LogApplicationSession.open({ genesis, host, store: new MemoryBytesStore(), identity: createLogIdentity({}), syncIntervalMs: 0,
      ...(builtins ? { builtins } : {}) });
    await app.caughtUp();
  } catch (thrown) {
    const error = thrown as Caught;
    await app?.close().catch(() => {});
    if (error?.code?.startsWith?.('upstream_')) throw thrown;
    throw failure(/UNAUTHORIZED|FORBIDDEN/u.test(String(error?.message)) ? 'upstream_private' : 'upstream_unreachable', `The page log of ${from} could not be read: ${error?.message ?? thrown}`, { cause: thrown });
  }
  const bound = app.session.authority?.latest().registers.bindings?.get(SOURCE_TOPIC)?.exportName === SOURCE_BINDING.export;
  const opened = app;
  const session: SourceSession & { content: { put(): Promise<never> } } = {
    identity: { publicKey: opened.publicKeyHex },
    content: { get: ref => opened.content.get(ref), put: async () => { throw failure('upstream_read_only'); } },
    query: (topic, input) => opened.query(topic, input),
    submit: async () => { throw failure('upstream_read_only'); },
    extensions: { call: async (name: string, args: readonly unknown[] = []) => {
      if (name === 'source.tree') return readSourceTreeText(opened, String(args[1]));
      if (name === 'source.meta') return { log: true, logId: log, privateLog: false, bound, available: true, canPush: false };
      throw failure('upstream_read_only');
    } },
  };
  return { logId: log, repo: createSourceRepo(session), close: () => opened.close() };
}

/** How `next` stands to `pin` in the upstream's own history, by commit objects checked against their SHAs. */
async function relation(repo: SourceRepo, pin: string, next: string): Promise<'current' | 'available' | 'older' | 'unrelated'> {
  if (pin === next) return 'current';
  const known = new Map<string, readonly string[]>();
  const note = (commit: SourceCommit): void => {
    if (gitObjectSha('commit', commit.raw) !== commit.sha) throw failure('upstream_commit_mismatch', 'The upstream\'s history holds a commit that does not match its SHA.');
    known.set(commit.sha, parseGitCommit(commit.raw).parents);
  };
  const reaches = async (from: string, target: string): Promise<boolean> => {
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length && seen.size <= MAX_HISTORY) {
      const sha = queue.shift() as string;
      if (!known.has(sha)) {
        const commit = await repo.getCommit(sha);
        if (!commit) continue;
        note(commit);
      }
      // Noted above, under the SHA asked for
      for (const parent of known.get(sha)!) {
        if (parent === target) return true;
        if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
      }
    }
    return false;
  };
  const recent = await repo.log({ limit: 256 });
  recent.commits.forEach(note);
  if (await reaches(next, pin)) return 'available';
  return await repo.getCommit(pin) && await reaches(pin, next) ? 'older' : 'unrelated';
}

/** The version of an upstream to move to: the head of its default branch or of `branch`, or `commit`. */
async function upstreamVersion(repo: SourceRepo, commit?: string, branch?: string): Promise<{ sha: string; tree: string; raw: Uint8Array; message: string; at: number | null }> {
  const found = await repo.getCommit(commit ?? (branch === undefined ? undefined : `refs/heads/${branch}`));
  if (!found && !commit && branch !== undefined) throw failure('upstream_branch_missing', `The upstream has no branch ${branch}.`);
  if (!found) throw commit ? failure('upstream_commit_missing', `The upstream has no commit ${short(commit)}.`) : failure('upstream_empty', 'The upstream page has no source commits.');
  if (await repo.isPrivateLog()) throw failure('upstream_private', 'The upstream\'s source is not public.');
  checkCommit(found.raw, found.sha);
  return { sha: found.sha, tree: found.treeHash, raw: found.raw, message: (found.message.split('\n')[0] ?? '').slice(0, 120), at: found.committer?.timestampSec ?? null };
}

// ---- operations ----------------------------------------------------------------------------------

/** What the page calls an entry: a library by its name, a page's only base layer `base`, another by its log id. */
const labelOf = (entry: UpstreamEntry, entries: readonly UpstreamEntry[]): string =>
  entry.as ?? (entries.filter(e => !e.as).length === 1 ? 'base' : short(entry.log));

/** `base` where `name` is what an older manifest called its template. */
const entryName = (name: string, template: { readonly template: TemplateUpstream } | null): string =>
  template && name === template.template.name ? 'base' : name;

function selectEntry(entries: readonly UpstreamEntry[], name: unknown): UpstreamEntry {
  const wanted = String(name).trim();
  const address = /^https?:/u.test(wanted) ? normalizeUpstreamAddress(wanted) : null;
  const found = entries.filter(entry => labelOf(entry, entries) === wanted || entry.from === address || (wanted.length >= 6 && entry.log.startsWith(wanted)));
  const first = found[0];
  if (found.length !== 1 || !first) throw failure('upstream_not_found', found.length ? `${wanted} names more than one upstream.` : `This page tracks no upstream ${JSON.stringify(wanted)}. It has: ${entries.map(e => labelOf(e, entries)).join(', ') || 'none'}.`);
  return first;
}

const view = (entry: UpstreamEntry, entries: readonly UpstreamEntry[]): UpstreamView => ({
  name: labelOf(entry, entries),
  from: entry.from,
  log: entry.log,
  pin: entry.pin,
  tree: entry.tree,
  ...(entry.as ? { as: entry.as } : {}),
  ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
  update: entry.update,
  ...(entry.inherit.length ? { inherit: entry.inherit } : {}),
  ...(entry.omit.length ? { omit: entry.omit } : {}),
});

interface PageState {
  readonly head: string | null;
  readonly own: SourceFiles;
  readonly manifest: UpstreamManifest | null;
  readonly entries: readonly UpstreamEntry[];
  readonly template: TemplateUpstream | null;
}

/** The page's committed files and manifest at `ref` (default: its default branch); empty on a new page. */
async function pageState(
  repo: SourceRepo,
  ref?: string,
): Promise<PageState> {
  const commit = await repo.isInitialized() ? await repo.getCommit(ref) : null;
  if (!commit) return { head: null, own: new Map(), manifest: null, entries: [], template: null };
  const { files: own } = await repo.readAllFiles(commit.sha);
  const raw = own.get(PAGE_MANIFEST_FILE);
  const manifest = raw ? parseManifest(raw.bytes) : null;
  return { head: commit.sha, own, manifest, entries: upstreamLayers(manifest), template: templateUpstream(manifest) };
}

/** Commits of the page looked through for one its template has too, and how many are asked for at once. */
const MAX_SHARED_HISTORY = 20 * 256;
const SHARED_HISTORY_PAGE = 256;

/** The newest commit of the page's history at `head` that `theirs` has too, or the later one tendril.json records. */
async function templateBase(repo: SourceRepo, theirs: SourceRepo, head: string, recorded: string | null): Promise<string | null> {
  let shared: string | null = null;
  let cursor: string | undefined;
  for (let walked = 0; !shared && walked < MAX_SHARED_HISTORY;) {
    const page = await repo.log({ ref: head, limit: SHARED_HISTORY_PAGE, ...(cursor ? { cursor } : {}) });
    const shas = page.commits.map(commit => commit.sha);
    const held = new Set(shas.length ? await theirs.has(shas) : []);
    shared = shas.find(sha => held.has(sha)) ?? null;
    walked += shas.length;
    if (!page.cursor || !shas.length) break;
    cursor = page.cursor;
  }
  if (!recorded || recorded === shared || !(await theirs.has([recorded])).length) return shared;
  return shared && await relation(theirs, shared, recorded) !== 'available' ? shared : recorded;
}

/** `paths` as an entry's `omit`: whole folders the page holds nothing of, where the files are too many to list. */
function omitted(paths: readonly string[], own: SourceFiles): string[] {
  if (paths.length <= UPSTREAM_LIMITS.omit) return [...paths];
  const folders = new Set([...own.keys()].flatMap(path => path.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  return [...new Set(paths.map(path => {
    const parts = path.split('/');
    const at = parts.findIndex((_, i) => i < parts.length - 1 && !folders.has(parts.slice(0, i + 1).join('/')));
    return at < 0 ? path : parts.slice(0, at + 1).join('/');
  }))];
}

/**
 * A page that holds a copy of a template's files, as one that lists it: the manifest with the template as its
 * base layer at the version the copy was last made from, and the copies that needs. What the page says as the
 * template did follows it; template files the page deleted are its `omit`. Nothing is stored here.
 */
async function adoptTemplate(
  repo: SourceRepo,
  { head, own, manifest, template }: PageState & { readonly head: string; readonly manifest: UpstreamManifest; readonly template: TemplateUpstream },
  context: UpstreamContext,
  address?: string,
): Promise<{ readonly manifest: UpstreamManifest; readonly entries: readonly UpstreamEntry[]; readonly fetched: Map<string, FetchedPin> }> {
  if (template.kind === 'home-bundle') {
    throw failure('upstream_without_source', `This page follows the Home release (${template.url}), which holds built files and no source to merge. Make a copy of the current Home template with \`tendril template new home-next --from home\` and bring its changes into a checkout of this page.`);
  }
  const from = address ?? normalizeUpstreamAddress(template.url);
  const withGit = (thrown: unknown): unknown => (thrown as Caught)?.code === 'upstream_private'
    ? failure('upstream_private', `${from} is a private page, which a list of upstreams cannot hold. Merge it with Git where you have access to it: \`git pull upstream ${template.branch}\` in a checkout of this page (\`tendril source checkout\`).`, { cause: thrown })
    : thrown;
  let log: string | null;
  try { log = await servedLog(from, context); } catch (error) { throw withGit(error); }
  if (template.logId) checkIdentity(from, template.logId, log);
  if (!log) throw failure('upstream_empty', `${from} has no page log yet.`);
  let base: Awaited<ReturnType<typeof upstreamVersion>>;
  let branch: string | undefined;
  try {
    const opened = await (context.openUpstream ?? openUpstream)({ from, log }, context);
    try {
      const sha = await templateBase(repo, opened.repo, head, template.baseCommitSha);
      if (!sha) throw failure('upstream_base_unknown', `This page and ${from} share no commit, so what changed on either side is not known. Record the template's commit this page was made from as "baseCommitSha" in "upstream" of tendril.json, then update again.`, { from });
      base = await upstreamVersion(opened.repo, sha);
      const { defaultBranch } = await opened.repo.refs({ limit: 1 });
      if (template.branch !== defaultBranch && await opened.repo.resolve(`refs/heads/${template.branch}`)) branch = template.branch;
    } finally { await opened.close(); }
  } catch (error) { throw withGit(error); }
  const entry = { from, log, pin: base.sha, tree: base.tree, ...(branch ? { branch } : {}), ...(template.policy === 'auto' || template.policy === 'auto-ff' ? { update: 'auto' } : {}) };
  const fetched = new Map<string, FetchedPin>();
  await collectCopies(repo, upstreamLayers({ upstream: [entry] }), context, fetched, { raws: new Map([[base.sha, base.raw]]) });
  const files = fetched.get(base.sha)?.files ?? await readUpstreamCopy(repo, upstreamLayers({ upstream: [entry] })[0]!);
  const theirs = files.get(PAGE_MANIFEST_FILE);
  const { same, inherit } = copiedFields(manifest, theirs ? parseManifest(theirs.bytes, `${from}tendril.json`) : {});
  const omit = omitted([...files.keys()].filter(path => !own.has(path) && !withheldUpstreamPath(path)), own);
  const next: UpstreamManifest = {
    ...Object.fromEntries(Object.entries(manifest).filter(([field]) => field !== 'upstreamUrl' && !same.includes(field))),
    upstream: [{ ...entry, ...(inherit.length ? { inherit } : {}), ...(omit.length ? { omit } : {}) }],
  };
  return { manifest: next, entries: upstreamLayers(next), fetched };
}

/** The state of a page whose manifest names a template, or null. */
const followsTemplate = (state: PageState) =>
  state.head && state.manifest && state.template ? { ...state, head: state.head, manifest: state.manifest, template: state.template } : null;

const manifestBytes = (manifest: UpstreamManifest): Uint8Array => encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
const patched = (files: SourceFiles, patch: Readonly<Record<string, Uint8Array | null>>): SourceFiles => {
  const out = new Map(files);
  for (const [path, bytes] of Object.entries(patch)) if (bytes === null) out.delete(path); else out.set(path, { mode: files.get(path)?.mode ?? '100644', bytes });
  return out;
};
const branchRef = (ref: string | undefined): { ref?: string } => ref === undefined ? {} : { ref: ref.startsWith('refs/') ? ref : `refs/heads/${ref}` };

/** The page's manifest with one entry of its list replaced (`null` removes it). */
function withEntry(
  manifest: UpstreamManifest,
  entry: UpstreamEntry,
  change: { readonly pin: string; readonly tree: string; readonly from?: string } | null,
): UpstreamManifest {
  // The list `entry` was read from
  const list = (manifest.upstream as Record<string, unknown>[]).flatMap(item =>
    item.log === entry.log && (item.as ?? null) === (entry.as ?? null) ? change ? [{ ...item, ...change }] : [] : [item],
  );
  const { upstream: _upstream, ...rest } = manifest;
  return list.length ? { ...manifest, upstream: list } : rest;
}

/**
 * List the pages this one builds on. With `check`, ask each whether it has a newer version:
 * `status` is `current`, `available`, `older` or `unrelated` (its default branch no longer holds the
 * pinned commit), or `unreachable`; none of these changes anything.
 */
export async function listUpstreams(
  repo: SourceRepo,
  { check = false, name, ref }: { readonly check?: boolean; readonly name?: string; readonly ref?: string } = {},
  context: UpstreamContext = {},
): Promise<UpstreamListing> {
  const state = await pageState(repo, ref), { head, own } = state, template = followsTemplate(state);
  let { entries } = state;
  let composed: Composed | null = null;
  let problem: { code: string; message: string } | null = null;
  if (template && check) try { ({ entries } = await adoptTemplate(repo, template, context)); } catch (error) { problem = failureOf(error); }
  const chosen = name === undefined || problem ? entries : [selectEntry(entries, entryName(name, template))];
  if (state.entries.length) try { composed = await composeLayers(own, copyLoader(repo)); } catch (error) { problem = failureOf(error); }
  const upstreams: UpstreamListed[] = [];
  for (const entry of chosen) {
    const layer = composed?.layers.find(l => l.pin === entry.pin && l.as === entry.as && l.log === entry.log);
    const item: UpstreamListed = {
      ...view(entry, entries),
      kept: Boolean(await repo.resolve(copyRef(entry.pin), { peel: true })),
      ...(layer ? { files: layer.files, ...(layer.offers.length ? { offers: layer.offers } : {}), ...(layer.withheld.length ? { withheld: layer.withheld.slice(0, 64) } : {}) } : {}),
    };
    if (check) {
      Object.assign(
        item,
        await inspect(entry, undefined, context).then(
          ({ status, latest }) => ({ status, latest: { commit: latest.sha, tree: latest.tree, message: latest.message, at: latest.at } }),
          error => ({ status: 'unreachable', error: failureOf(error) }),
        ),
      );
    }
    upstreams.push(item);
  }
  return { commitSha: head, upstreams, ...(problem ? { problem } : {}), ...(template ? { template: `This page holds a copy of ${template.template.url}. \`tendril source upstream update <slug>\` (source_upstream_update) takes its newer version and lists it here.` } : {}) };
}

/** What a result says of a failed step. */
function failureOf(thrown: unknown): { code: string; message: string } {
  const error = thrown as Error & { code?: string };
  return { code: error.code ?? 'upstream_failed', message: error.message };
}

/** Ask an entry's page, held to the entry's log id, for the version to move to and how it relates to the pin. */
async function inspect(
  entry: UpstreamEntry,
  { commit, from = entry.from }: { readonly commit?: string; readonly from?: string } = {},
  context: UpstreamContext,
) {
  checkIdentity(from, entry.log, await servedLog(from, context));
  const opened = await (context.openUpstream ?? openUpstream)({ from, log: entry.log }, context);
  try {
    const latest = await upstreamVersion(opened.repo, commit, entry.branch);
    return { latest, status: await relation(opened.repo, entry.pin, latest.sha) };
  } finally { await opened.close(); }
}

/**
 * Build this page on another public page: `from` its address, `as` a library name (else a base
 * layer), `commit` a version (else its newest). `inherit` names the authority fields to take from
 * its manifest, or is `'all'` for every one it offers. `create` starts the page's source when it has
 * none: `{ name, title, configuration }`.
 */
export async function addUpstream(
  repo: SourceRepo,
  { from: address, log: expectedLog, as, commit, inherit = [], omit, update = 'ask', create, ref, operationId, author }: AddUpstreamOptions = {} as AddUpstreamOptions,
  context: UpstreamContext = {},
): Promise<AddedUpstream> {
  const from = normalizeUpstreamAddress(address);
  const state = await pageState(repo, ref), { head, own } = state, template = followsTemplate(state);
  if (head && !state.manifest) throw failure('upstream_manifest_missing', 'This page\'s source has no tendril.json to list an upstream in.');
  if (!head && !create) throw failure('source_uninitialized', 'This page has no source yet.');
  const adopted = template ? await adoptTemplate(repo, template, context) : null;
  const manifest = adopted?.manifest ?? state.manifest;
  const log = await servedLog(from, context);
  if (!log) throw failure('upstream_empty', `${from} has no page log yet.`);
  if (expectedLog !== undefined) checkIdentity(from, expectedLog, log);
  if (typeof repo.repositoryInfo === 'function' && (await repo.repositoryInfo().catch(() => null))?.logId === log) throw failure('upstream_self', 'A page cannot build on itself.');
  const opened = await (context.openUpstream ?? openUpstream)({ from, log }, context);
  let version: Awaited<ReturnType<typeof upstreamVersion>>;
  try { version = await upstreamVersion(opened.repo, commit); } finally { await opened.close(); }

  const entry = { from, log, pin: version.sha, tree: version.tree, ...(as !== undefined ? { as } : {}), ...(update === 'ask' ? {} : { update }), ...(omit?.length ? { omit } : {}) };
  // A page without a manifest has no source yet, so `create` was required above
  const starting = create!;
  const base: UpstreamManifest = manifest ?? {
    format: PAGE_MANIFEST_FORMAT,
    name: pageSlug(starting.name ?? starting.title),
    ...(starting.title ? { title: String(starting.title).slice(0, 100) } : {}),
    ...(starting.configuration ? { configuration: starting.configuration } : {}),
  };
  const next: UpstreamManifest & { upstream: unknown[] } = { ...base, upstream: [...(Array.isArray(manifest?.upstream) ? manifest.upstream as unknown[] : []), entry] };
  const listed = upstreamLayers(next).at(-1)!;
  const fetched = new Map<string, FetchedPin>(adopted?.fetched);
  await collectCopies(repo, [listed], context, fetched, { raws: new Map([[version.sha, version.raw]]) });
  const load = copyLoader(repo, fetched);
  const build = (value: UpstreamManifest): Promise<Composed> =>
    composeLayers(new Map([...own, [PAGE_MANIFEST_FILE, { mode: '100644', bytes: manifestBytes(value) }]]), load);
  // Each composition of `next` has a layer for the entry just listed
  const added = (composition: Composed): ComposedLayer =>
    composition.layers.find(l => l.log === log && l.as === as)!;
  let layer = added(await build(next));
  const taken = as !== undefined ? [] : inherit === 'all' ? layer.offers : inherit;
  if (taken.length) {
    const unknown = taken.find(field => !INHERITABLE_FIELDS.includes(field));
    if (unknown) throw failure('upstream_entry_invalid', `"inherit" may list: ${INHERITABLE_FIELDS.join(', ')}.`);
    next.upstream = [...next.upstream.slice(0, -1), { ...entry, inherit: [...taken] }];
    layer = added(await build(next));
  }
  for (const copy of fetched.values()) await storeCopy(repo, copy);
  const committed = await repo.commit({ patch: { [PAGE_MANIFEST_FILE]: manifestBytes(next) }, message: `Build on ${from}${as ? ` as ${as}` : ''} at ${short(version.sha)}`, expectedOldSha: head, ...branchRef(ref),
    ...(operationId ? { operationId } : {}), ...(author ? { author } : {}) });
  const all = upstreamLayers(next);
  return { ...outcome(committed), upstream: { ...view(all.at(-1)!, all), files: layer.files, ...(layer.offers.length ? { offers: layer.offers } : {}), ...(layer.withheld.length ? { withheld: layer.withheld.slice(0, 64) } : {}) } };
}

const outcome = (committed: Awaited<ReturnType<SourceRepo['commit']>>) => ({
  commitSha: committed.commitSha ?? committed.sha ?? null,
  outcome: committed.outcome ?? null,
  ...(committed.conflictRef ? { conflictRef: committed.conflictRef } : {}),
});
const pageSlug = (name: string | undefined): string =>
  (String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^[^a-z]+|-+$/gu, '').slice(0, 48).replace(/-+$/u, '')) || 'page';

/** Stop building on an upstream. The page's own files stay, also those that covered one of its files. */
export async function removeUpstream(
  repo: SourceRepo,
  { name, ref, operationId, author }: RemoveUpstreamOptions = {} as RemoveUpstreamOptions,
): Promise<RemovedUpstream> {
  const state = await pageState(repo, ref), { head, own, manifest, entries } = state, template = followsTemplate(state)?.template;
  const commit = (next: UpstreamManifest, message: string) => repo.commit({ patch: { [PAGE_MANIFEST_FILE]: manifestBytes(next) }, message, expectedOldSha: head,
    ...branchRef(ref), ...(operationId ? { operationId } : {}), ...(author ? { author } : {}) });
  if (template) {
    if (![template.name, template.url, 'base'].includes(String(name).trim())) throw failure('upstream_not_found', `This page tracks no upstream ${JSON.stringify(name)}. It has: base (${template.url}).`);
    const { upstream: _upstream, upstreamUrl: _url, ...next } = manifest!;
    return { ...outcome(await commit(next, `Stop following ${template.url}`)), removed: { name: 'base', from: template.url } };
  }
  const entry = selectEntry(entries, name);
  const committed = await commit(withEntry(manifest!, entry, null), `Stop building on ${entry.from}${entry.as ? ` (${entry.as})` : ''}`);
  const mount = entry.as ? `upstreams/${entry.as}/` : null;
  return { ...outcome(committed), removed: view(entry, entries), ...(mount ? { left: [...own.keys()].filter(path => path.startsWith(mount)) } : {}) };
}

/**
 * Move pins to newer versions (every upstream, or `name`). For each upstream, on its own:
 *
 * - `updated`: files the page does not hold follow; files it changed took a clean three-way merge.
 * - `conflict`: a file could not be merged. The merge, with Git's markers, is a commit on `branch`,
 *   a child of the page's head; the page's own branch does not move. Resolve it there and push it on.
 * - `rules`: the update changes reducers, Worker code or inherited authority. `acceptRules` takes it.
 * - `older` / `unrelated`: not a descendant of the pinned commit. `allowRewind` takes it.
 * - `current`, `held` (`auto` only takes entries marked `"update": "auto"`), `refused` (`error`).
 *
 * `commit` picks a version and `from` records a new address of the same log; both need `name`. A pin
 * whose copy the page lacks is fetched again, whatever else happens. `check` changes nothing.
 *
 * A page whose older manifest names a template lists it with the first newer version it takes (`adopted`).
 */
export function updateUpstreams(repo: SourceRepo, options: UpdateUpstreamsOptions & { readonly check: true }, context?: UpstreamContext): Promise<UpstreamListing>;
export function updateUpstreams(repo: SourceRepo, options?: UpdateUpstreamsOptions & { readonly check?: false }, context?: UpstreamContext): Promise<UpstreamUpdates>;
export function updateUpstreams(repo: SourceRepo, options?: UpdateUpstreamsOptions, context?: UpstreamContext): Promise<UpstreamListing | UpstreamUpdates>;
export async function updateUpstreams(
  repo: SourceRepo,
  { name, check = false, auto = false, commit, from, allowRewind = false, acceptRules = false, ref, operationId, author }: UpdateUpstreamsOptions = {},
  context: UpstreamContext = {},
): Promise<UpstreamListing | UpstreamUpdates> {
  if (check) return listUpstreams(repo, { check: true, name, ref }, context);
  if ((commit !== undefined || from !== undefined) && name === undefined) throw failure('upstream_name_required', 'Name the upstream to move.');
  const state = await pageState(repo, ref), template = followsTemplate(state);
  const address = from === undefined ? undefined : normalizeUpstreamAddress(from);
  const adopted = template ? await adoptTemplate(repo, template, context, address) : null;
  const entries = adopted?.entries ?? state.entries;
  let { head, own } = state;
  let manifest = adopted?.manifest ?? state.manifest;
  const chosen = name === undefined ? entries : [selectEntry(entries, entryName(name, template))];
  const single = name !== undefined;
  const labels = new Map(entries.map(entry => [entry, labelOf(entry, entries)]));
  const fetched = new Map<string, FetchedPin>();
  const results: MutableUpdate[] = [];
  const clean: Record<string, Uint8Array | null> = {};
  const notes: string[] = [];
  const merges: { result: MutableUpdate; merge: MergePlanFn }[] = [];

  // Pins the page has no copy of (a hand-edited tendril.json) come first: everything below reads them
  const repaired = new Map<string, FetchedPin>();
  if (!adopted) await collectCopies(repo, entries, context, repaired);
  for (const copy of repaired.values()) await storeCopy(repo, copy);

  for (const entry of chosen) {
    // Every path below sets `status`
    const label = labels.get(entry)!;
    const result = { name: label, from: address ?? entry.from, previous: entry.pin } as MutableUpdate;
    results.push(result);
    if (auto && entry.update !== 'auto') { Object.assign(result, { status: 'held', pin: entry.pin }); continue; }
    try {
      const { latest, status } = await inspect(entry, { commit, from: address }, context);
      Object.assign(result, { pin: latest.sha, tree: latest.tree, message: latest.message });
      const moved = address !== undefined && address !== entry.from;
      if (status === 'current' && !moved) { result.status = 'current'; continue; }
      if ((status === 'older' || status === 'unrelated') && !(allowRewind && !auto)) {
        const message = `${label} would move from ${short(entry.pin)} to ${short(latest.sha)}, which ${status === 'older' ? 'is older' : 'does not descend from it'}. Pass allowRewind (--allow-rewind) if you mean it.`;
        if (single) throw failure('upstream_rewind_refused', message, { status });
        Object.assign(result, { status, error: { code: 'upstream_rewind_refused', message } });
        continue;
      }
      const change = { pin: latest.sha, tree: latest.tree, ...(moved ? { from: address } : {}) };
      // A page with entries has the manifest that lists them
      const listing = manifest!;
      const nextManifest = withEntry(listing, entry, change);
      const pending = new Map([...adopted?.fetched ?? [], ...fetched]);
      await collectCopies(repo, upstreamLayers(nextManifest).filter(e => e.log === entry.log && e.as === entry.as), context, pending, { raws: new Map([[latest.sha, latest.raw]]) });
      const load = copyLoader(repo, pending);
      const merge: MergePlanFn = async (files, value) => {
        const [before, after] = [await layersUnder(value, load), await layersUnder(withEntry(value, entry, change), load)];
        const plan = planLayerUpdate({ own: files, before: before.files, after: after.files, labels: { baseLabel: `${label} ${short(entry.pin)}`, theirsLabel: `${label} ${short(latest.sha)}` } });
        // A template's copy holds every file of it: those the page did not change are the upstream's from here on
        if (adopted) for (const [path, file] of files) {
          const theirs = after.files.get(path);
          if (path === PAGE_MANIFEST_FILE || Object.hasOwn(plan.patch, path) || !theirs || theirs.mode !== file.mode || !sameBytes(theirs.bytes, file.bytes)) continue;
          plan.patch[path] = null;
          plan.dropped.push(path);
        }
        return { ...plan, patch: { ...plan.patch, [PAGE_MANIFEST_FILE]: manifestBytes(withEntry(value, entry, change)) } };
      };
      const plan = await merge(own, listing);
      const nextOwn = patched(own, plan.patch);
      // A page that no longer composes as it is (say a library's export is gone) has every rule to review
      const before = await composeLayers(own, load, { allowConflicts: true }).catch(() => ({ files: new Map(), manifest: null }));
      const rules = changedRules(before, await composeLayers(nextOwn, load, { allowConflicts: true }));
      for (const field of ['merged', 'dropped', 'shadowed', 'conflicts'] as const) if (plan[field].length) Object.assign(result, { [field]: plan[field] });
      if (rules.changed) result.rules = { fields: rules.fields, files: rules.files };
      if (rules.changed && !(acceptRules && !auto)) {
        result.status = 'rules';
        result.next = `Review these changes, then run the update with acceptRules (--accept-rules): the new version changes ${[...rules.fields, ...rules.files].slice(0, 8).join(', ')}.`;
        continue;
      }
      if (plan.conflicts.length && auto) { result.status = 'held'; continue; }
      for (const [pin, copy] of pending) if (!fetched.has(pin)) { await storeCopy(repo, copy); fetched.set(pin, copy); }
      if (plan.conflicts.length) { merges.push({ result, merge }); result.status = 'conflict'; continue; }
      Object.assign(clean, plan.patch);
      ({ own, manifest } = { own: nextOwn, manifest: nextManifest });
      notes.push(`${label} ${short(entry.pin)} -> ${short(latest.sha)}`);
      result.status = 'updated';
    } catch (error) {
      if (single) throw error;
      Object.assign(result, { status: 'refused', error: failureOf(error) });
    }
}

  let committed: Awaited<ReturnType<SourceRepo['commit']>> | null = null;
  if (notes.length) {
    committed = await repo.commit({ patch: clean, message: `Update upstream${notes.length > 1 ? 's' : ''}: ${notes.join(', ')}`, expectedOldSha: head, ...branchRef(ref), ...(operationId ? { operationId } : {}), ...(author ? { author } : {}) });
    // A commit that was made has a SHA
    head = (committed.commitSha ?? committed.sha)!;
  }
  // Each conflicted merge is a branch of its own from the page's head. The branch's name says which
  // versions and which head it merges, so asking again finds it, with whatever was resolved on it since
  for (const { result, merge } of merges) {
    // A conflicted merge is of a version found, onto a page that has a head
    const pin = result.pin!;
    const base = head!;
    const branch = `upstream/${result.name}-${pin.slice(0, 8)}-${base.slice(0, 8)}`;
    if (!await repo.resolve(`refs/heads/${branch}`, { peel: true })) {
      // Merged again: another upstream's clean update may have moved the page's files since
      const { patch, conflicts } = await merge(own, manifest!);
      await repo.commit({ patch, ref: `refs/heads/${branch}`, expectedOldSha: head, ...(author ? { author } : {}), ...(operationId ? { operationId: `${operationId}#${pin.slice(0, 8)}` } : {}),
        message: `Merge ${result.name} ${short(pin)} (with conflicts)\n\nConflicts:\n${conflicts.map(c => `\t${c.path} (${c.kind})`).join('\n')}` });
    }
    result.branch = branch;
    result.next = `Resolve the listed files on branch ${branch} (content conflicts carry Git markers; for a deleted or binary file the page's own stands), commit there, then push that commit to the page's branch. Nothing was published.`;
  }
  return { commitSha: head, ...(committed ? { outcome: committed.outcome ?? null, ...(committed.conflictRef ? { conflictRef: committed.conflictRef } : {}) } : { outcome: 'unchanged' }),
    ...(repaired.size ? { fetched: [...repaired.keys()] } : {}), ...(adopted && notes.length ? { adopted: true as const } : {}), upstreams: results };
}

/**
 * Start a new page's source as nothing but a `tendril.json` over a public page ("Use this app"). The
 * person chose to run that app, so its reducers, groups and Worker options are named in `inherit` at
 * the pinned version. A page that has source is left as it is.
 */
export async function startOnUpstream(
  repo: SourceRepo,
  { from, log, commit, name, title, config, operationId, author }: StartOnUpstreamOptions,
  context: UpstreamContext = {},
): Promise<{ readonly started: false } | ({ readonly started: true } & AddedUpstream)> {
  if (await repo.isInitialized() && await repo.resolve(null, { peel: true })) return { started: false };
  if (config !== undefined && (typeof config !== 'string' || config.length > MAX_APP_CONFIG)) throw failure('app_config_invalid', `The app's config is a string of at most ${MAX_APP_CONFIG} characters.`);
  const added = await addUpstream(repo, { from, log, commit, inherit: 'all', create: { name, title, ...(config !== undefined ? { configuration: { config } } : {}) }, operationId, author }, context);
  return { started: true, ...added };
}
