// The pages a page's source builds on: fetching, keeping, updating (docs/SELF_HOSTED_SOURCE.md
// "Building on other pages"). What a layer may contribute is contract/source-layers.mjs.
//
// - A pin is one Git commit of a public page. It is fetched by hash alone: the raw commit object
//   (`GET _tendril/log/source-commit`, checked against the pin's SHA-1), then the trees and files it
//   names from the page's public content (checked against the pin's SHA-256 tree hash, then object by
//   object against Git's SHA-1s). No log is opened for it.
// - The page keeps its own copy of every pin, in its own repository under `refs/notes/upstreams/<pin>`:
//   on a private page encrypted like all its content. Builds read only these copies.
// - Moving a pin asks the upstream's log itself, opened from its newest checkpoint and verified against
//   the log id the entry names (`openUpstream`). The address is a hint; the log id is the identity.
import { publicNames } from '@chronolog/peer-session';
import { composeLayers, changedRules, normalizeUpstreamAddress, parseManifest, planLayerUpdate, layersUnder, upstreamLayers, INHERITABLE_FIELDS, UPSTREAM_LIMITS } from './source-layers.mjs';
import { readDirectoryText, PAGE_MANIFEST_FILE, PAGE_MANIFEST_FORMAT, SOURCE_BINDING, SOURCE_TOPIC, base64ToBytes, bytesToBase64, createSourceRepo, encodeGitTree, gitObjectSha,
  parseGitCommit, sourcePathPolicy, readSourceTreeText } from './source.mjs';

export { composeLayers, hasConflictMarkers, mergeText, upstreamLayers, UPSTREAM_DIR, UPSTREAM_LIMITS } from './source-layers.mjs';

/** @typedef {import('./source-types.mjs').SourceRepo} SourceRepo */
/** @typedef {import('./source-types.mjs').SourceSession} SourceSession */
/** @typedef {import('./source-types.mjs').SourceCommit} SourceCommit */
/** @typedef {import('./source-upstreams-types.mjs').SourceFile} SourceFile */
/** @typedef {import('./source-upstreams-types.mjs').SourceFiles} SourceFiles */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamEntry} UpstreamEntry */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamManifest} UpstreamManifest */
/** @typedef {import('./source-upstreams-types.mjs').ComposedLayer} ComposedLayer */
/** @typedef {import('./source-upstreams-types.mjs').Composed} Composed */
/** @typedef {import('./source-upstreams-types.mjs').MergeConflict} MergeConflict */
/** @typedef {import('./source-upstreams-types.mjs').LoadLayer} LoadLayer */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamContext} UpstreamContext */
/** @typedef {import('./source-upstreams-types.mjs').FetchedPin} FetchedPin */
/** @typedef {import('./source-upstreams-types.mjs').PinnedEntry} PinnedEntry */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamView} UpstreamView */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamListed} UpstreamListed */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamListing} UpstreamListing */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamUpdate} UpstreamUpdate */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamUpdates} UpstreamUpdates */
/** @typedef {import('./source-upstreams-types.mjs').UpstreamWritten} UpstreamWritten */
/** @typedef {import('./source-upstreams-types.mjs').AddUpstreamOptions} AddUpstreamOptions */
/** @typedef {import('./source-upstreams-types.mjs').AddedUpstream} AddedUpstream */
/** @typedef {import('./source-upstreams-types.mjs').RemoveUpstreamOptions} RemoveUpstreamOptions */
/** @typedef {import('./source-upstreams-types.mjs').UpdateUpstreamsOptions} UpdateUpstreamsOptions */
/** @typedef {import('./source-upstreams-types.mjs').StartOnUpstreamOptions} StartOnUpstreamOptions */
/** What a `catch` may hold, as far as it is read. @typedef {{ readonly code?: string, readonly message?: string } | null | undefined} Caught */

/** Where a page keeps its copies: `refs/notes/` is outside the refs a Git clone fetches. */
export const UPSTREAM_COPY_REFS = 'refs/notes/upstreams/';
/** The longest `config` value a "use this app" link passes into the new page. */
export const MAX_APP_CONFIG = 2048;

const HEX64 = /^[0-9a-f]{64}$/u, HEX40 = /^[0-9a-f]{40}$/u;
const TREE_MODE = '40000', GITLINK_MODE = '160000', LINK_MODE = '120000';
const FILE_MODES = new Set(['100644', '100755', '100664', LINK_MODE]);
const COPY_AUTHOR = Object.freeze({ name: 'Tendriller', email: 'upstream@tendriller.local', timestampSec: 0, tzOffset: '+0000' });
const COPY_FIELD = /^upstream-(commit|tree|raw) (\S+)$/gmu;
/** Commits walked to tell a newer version from an older or an unrelated one. */
const MAX_HISTORY = 20_000;

const encoder = new TextEncoder(), decoder = new TextDecoder();
const failure = (/** @type {string} */ code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const short = (/** @type {string} */ sha) => sha.slice(0, 12);

// ---- copies kept by the page -------------------------------------------------------------------

/** The upstream commit a stored copy carries: `{ pin, tree, raw }`, or null when `raw` is no such copy. @param {Uint8Array} copyRaw */
export function upstreamCopyOf(copyRaw) {
  const fields = Object.fromEntries([...parseGitCommit(copyRaw).message.matchAll(COPY_FIELD)].map(([, key, value]) => [key, value]));
  if (!HEX40.test(fields.commit ?? '') || !fields.tree || !fields.raw) return null;
  const raw = base64ToBytes(fields.raw);
  return gitObjectSha('commit', raw) === fields.commit ? { pin: fields.commit, tree: fields.tree, raw } : null;
}

/**
 * The commit a page's copy is stored as: no parents, the upstream's exact Git tree, its commit object in the message.
 * @param {Pick<FetchedPin, 'pin' | 'tree' | 'raw' | 'treeSha'>} fetched
 */
function copyCommit({ pin, tree, raw, treeSha }) {
  const who = `${COPY_AUTHOR.name} <${COPY_AUTHOR.email}> ${COPY_AUTHOR.timestampSec} ${COPY_AUTHOR.tzOffset}`;
  return encoder.encode(`tree ${treeSha}\nauthor ${who}\ncommitter ${who}\n\nCopy of an upstream page's source\n\nupstream-commit ${pin}\nupstream-tree ${tree}\nupstream-raw ${bytesToBase64(raw)}\n`);
}

const copyRef = (/** @type {string} */ pin) => UPSTREAM_COPY_REFS + pin;

/** The files of a pin from the page's own copy (`Map<path, { mode, bytes }>`), checked down to the pin.
 * @param {SourceRepo} repo @param {UpstreamEntry} entry
 */
export async function readUpstreamCopy(repo, entry) {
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
 * @param {SourceRepo} repo @param {ReadonlyMap<string, FetchedPin>} [extra]
 * @returns {LoadLayer}
 */
function copyLoader(repo, extra = new Map()) {
  /** @type {Map<string, Promise<SourceFiles>>} */
  const read = new Map();
  return entry => {
    const fetched = extra.get(entry.pin);
    if (fetched) {
      if (fetched.tree !== entry.tree) throw failure('upstream_tree_mismatch', `Two upstreams pin ${short(entry.pin)} with different trees.`);
      return fetched.files;
    }
    const key = `${entry.pin}/${entry.tree}`;
    if (!read.has(key)) read.set(key, readUpstreamCopy(repo, entry));
    return /** @type {Promise<SourceFiles>} */ (read.get(key));
  };
}

/**
 * What a build of `ref` reads: `{ commit, files, manifest, layers }`. Like `repo.readAllFiles(ref)`
 * for a page that builds on nothing; otherwise its files over its copies of the pinned upstreams.
 * @param {SourceRepo} repo @param {string} [ref]
 * @returns {Promise<Composed & { commit: SourceCommit }>}
 */
export async function readBuildFiles(repo, ref) {
  const { commit, files } = await repo.readAllFiles(ref);
  return { commit, ...await composeLayers(files, copyLoader(repo)) };
}

/** As `readBuildFiles`, for files that are not committed (a working folder): `files` over `repo`'s copies. */
export const composeBuildFiles = (/** @type {SourceRepo} */ repo, /** @type {SourceFiles} */ files) => composeLayers(files, copyLoader(repo));

/**
 * `sourceFiles` (`{ path: bytes | text }`) as a build reads them: over the session's copies when their
 * tendril.json lists upstreams, else as they are. Null for null, unless `head`: then the committed
 * files of a page that builds on others.
 * @template {Readonly<Record<string, Uint8Array | string>> | null | undefined} Files
 * @param {object | null | undefined} session a page session; read from only with `head` or files that list upstreams
 * @param {Files} sourceFiles @param {{ readonly head?: boolean }} [options]
 * @returns {Promise<Files | Record<string, Uint8Array>>}
 */
export async function composeSessionFiles(session, sourceFiles, { head = false } = {}) {
  const log = /** @type {Partial<SourceSession> | null | undefined} */ (session);
  const asBytes = (/** @type {string | Uint8Array} */ value) => (typeof value === 'string' ? encoder.encode(value) : value);
  /** @type {Readonly<Record<string, Uint8Array | string>> | null} */
  let own = sourceFiles && Object.keys(sourceFiles).length ? sourceFiles : null;
  if (!own && !head) return sourceFiles;
  if (own ? !listsUpstreams(asBytes(own[PAGE_MANIFEST_FILE])) : typeof log?.extensions?.call !== 'function' || typeof log.content?.get !== 'function') return sourceFiles;
  // Checked above when the files come from the session; with files of the caller's own, the session is its page's
  const repo = createSourceRepo(/** @type {SourceSession} */ (log));
  if (!own) {
    const manifest = await repo.read(null, PAGE_MANIFEST_FILE).catch(() => null);
    if (!manifest || !listsUpstreams(manifest.bytes)) return sourceFiles;
    own = Object.fromEntries([...(await repo.readAllFiles()).files].map(([path, file]) => [path, file.bytes]));
  }
  const { files } = await composeBuildFiles(repo, new Map(Object.entries(own).map(([path, value]) => [path, { mode: '100644', bytes: asBytes(value) }])));
  return Object.fromEntries([...files].map(([path, file]) => [path, file.bytes]));
}

/** @param {Uint8Array | undefined} bytes */
function listsUpstreams(bytes) {
  try { return Array.isArray(JSON.parse(decoder.decode(bytes)).upstream); } catch { return false; }
}

/**
 * The upstreams' files as they lie beneath the page's own, which is what a page copies to change one:
 * `{ commitSha, files: [{ path, size, overridden? }] }`, or with `path` that file's
 * `{ commitSha, path, bytes, overridden }`.
 */
/**
 * @overload
 * @param {SourceRepo} repo @param {{ readonly ref?: string, readonly path?: undefined }} [options]
 * @returns {Promise<{ readonly commitSha: string | null, readonly files: readonly { readonly path: string, readonly size: number, readonly overridden?: true }[] }>}
 */
/**
 * @overload
 * @param {SourceRepo} repo @param {{ readonly ref?: string, readonly path: string }} options
 * @returns {Promise<{ readonly commitSha: string | null, readonly path: string, readonly bytes: Uint8Array, readonly overridden: boolean }>}
 */
/**
 * @param {SourceRepo} repo @param {{ readonly ref?: string, readonly path?: string }} [options]
 * @returns {Promise<{ readonly commitSha: string | null, readonly files?: readonly { readonly path: string, readonly size: number, readonly overridden?: true }[],
 *   readonly path?: string, readonly bytes?: Uint8Array, readonly overridden?: boolean }>}
 */
export async function readUpstreamFiles(repo, { ref, path } = {}) {
  const { head, own, manifest } = await pageState(repo, ref);
  const { files } = await layersUnder(manifest, copyLoader(repo));
  if (path === undefined) return { commitSha: head, files: [...files].map(([name, file]) => ({ path: name, size: file.bytes.byteLength, ...(own.has(name) ? { overridden: /** @type {const} */ (true) } : {}) })).sort((a, b) => (a.path < b.path ? -1 : 1)) };
  const file = files.get(path);
  if (!file) throw failure('source_path_not_found', `No upstream has ${path}.`);
  return { commitSha: head, path, bytes: file.bytes, overridden: own.has(path) };
}

// ---- fetching a pin ----------------------------------------------------------------------------

const readBounded = async (/** @type {Response} */ response, /** @type {number} */ limit) => {
  const text = await response.text();
  if (text.length > limit) throw failure('upstream_limit', 'The upstream answered with more than a Git commit takes.');
  return text;
};

/** The log a page address serves (`null`: none), as the page says.
 * @param {string} from @param {UpstreamContext} [context]
 */
async function servedLog(from, { fetch: doFetch = globalThis.fetch, signal } = {}) {
  let response;
  try { response = await doFetch(new URL('_tendril/log/page', from).href, { headers: { accept: 'application/json' }, credentials: 'omit', cache: 'no-store', signal }); }
  catch (error) { throw failure('upstream_unreachable', `${from} did not answer: ${/** @type {Caught} */ (error)?.message ?? error}`, { cause: error }); }
  if (response.status === 401 || response.status === 403) throw failure('upstream_private', `${from} is not a public page.`);
  if (!response.ok) throw failure('upstream_unreachable', `${from} did not answer for its page log (${response.status}).`);
  let body;
  try { body = JSON.parse(await response.text()); } catch { throw failure('upstream_unreachable', `${from} is not a Tendriller page.`); }
  return HEX64.test(body?.logId ?? '') ? body.logId : null;
}

/** @param {string} from @param {string} log @param {string | null} served */
function checkIdentity(from, log, served) {
  if (served === log) return;
  throw failure('upstream_log_changed', served
    ? `${from} now serves another page (log ${short(served)}, not ${short(log)}). If the page moved, give its new address; to build on this one instead, remove the upstream and add it.`
    : `${from} has no page log.`, { from, log, served });
}

/** The raw Git commit `pin`, asked of the page that has it by its SHA, without its log; null when the host cannot say.
 * @param {Pick<UpstreamEntry, 'from' | 'log'>} page @param {string} pin @param {UpstreamContext} [context]
 */
async function fetchRawCommit({ from, log }, pin, { fetch: doFetch = globalThis.fetch, signal } = {}) {
  const url = new URL('_tendril/log/source-commit', from);
  url.searchParams.set('sha', pin);
  for (let attempt = 0; attempt < 32; attempt++) {
    let response;
    try { response = await doFetch(url.href, { headers: { accept: 'application/json' }, credentials: 'omit', signal }); }
    catch (error) { throw failure('upstream_unreachable', `${from} did not answer: ${/** @type {Caught} */ (error)?.message ?? error}`, { cause: error }); }
    // 202: the host is still reading its log for commits, and goes on with each request
    if (response.status === 202) { await response.body?.cancel(); continue; }
    if (!response.ok) { await response.body?.cancel(); return null; }
    let body;
    try { body = JSON.parse(await readBounded(response, UPSTREAM_LIMITS.commitBytes * 2)); }
    catch (error) { if (/** @type {Caught} */ (error)?.code) throw error; return null; }
    checkIdentity(from, log, body?.logId ?? null);
    return typeof body.raw === 'string' ? base64ToBytes(body.raw) : null;
  }
  return null;
}

/** @param {Uint8Array} raw @param {string} pin */
function checkCommit(raw, pin) {
  if (raw.byteLength > UPSTREAM_LIMITS.commitBytes) throw failure('upstream_limit', 'The upstream\'s commit object is too large.');
  if (gitObjectSha('commit', raw) !== pin) throw failure('upstream_commit_mismatch', `The upstream sent a commit that is not ${short(pin)}.`, { pin });
  return parseGitCommit(raw);
}

/**
 * Fetch one pinned commit of a public page: `{ pin, tree, raw, treeSha, trees, blobs, files }`. Each
 * content node is checked by its SHA-256, each Git object by its SHA-1, and the root by both.
 * `raw` spares the commit request; `provider` is a page that keeps a copy of the pin (an upstream's
 * own upstream), asked when its own page is gone.
 * @param {PinnedEntry} page
 * @param {UpstreamContext & { readonly raw?: Uint8Array | null, readonly budget?: { nodes: number, bytes: number } }} [context]
 * @returns {Promise<FetchedPin>}
 */
export async function fetchPinnedSource({ from, log, pin, tree }, { raw: givenRaw = null, budget = { nodes: 0, bytes: 0 }, ...options } = {}) {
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
  const seen = new Set();
  /** Fetch the public nodes of `roots` and all they link to. @param {string[]} roots */
  const pull = async roots => {
    const queue = new Set(roots.filter(hash => !seen.has(hash)));
    while (queue.size) {
      options.signal?.throwIfAborted();
      if (budget.nodes + queue.size > UPSTREAM_LIMITS.nodes) throw failure('upstream_limit', 'The upstream\'s source has too many content nodes.');
      const hashes = [...queue].slice(0, 64), wanted = new Set(hashes);
      let nodes;
      try { ({ nodes } = await host.getContent(log, publicNames(hashes))); }
      catch (thrown) {
        const error = /** @type {Caught} */ (thrown);
        throw failure(/UNAUTHORIZED|FORBIDDEN|PRIVATE/iu.test(String(error?.message)) ? 'upstream_private' : 'upstream_unreachable', `${from} did not serve its source: ${error?.message ?? thrown}`, { cause: thrown });
      }
      const accepted = nodes.filter(node => node.partition === 'public' && wanted.delete(node.hash)).map(node => ({ hash: node.hash, bytes: node.encoded, partition: /** @type {const} */ ('public') }));
      if (!accepted.length) throw failure('upstream_content_missing', `${from} does not serve the public files of ${short(pin)}.`, { pin });
      budget.nodes += accepted.length;
      budget.bytes += accepted.reduce((n, node) => n + node.bytes.byteLength, 0);
      if (budget.nodes > UPSTREAM_LIMITS.nodes || budget.bytes > UPSTREAM_LIMITS.bytes) throw failure('upstream_limit', 'The upstream\'s source is too large.');
      try { await cas.putManyVerified(accepted); }
      catch (error) { throw failure('upstream_content_mismatch', `${from} sent content that does not match its hash.`, { cause: error }); }
      for (const { hash } of accepted) {
        queue.delete(hash); seen.add(hash);
        // Stored just above
        for (const link of /** @type {NonNullable<Awaited<ReturnType<typeof cas.get>>>} */ (await cas.get(hash, 'public')).links) if (!seen.has(link)) queue.add(link);
      }
    }
  };
  // Only for nodes `pull` has stored
  const read = async (/** @type {string} */ hash) => /** @type {Uint8Array} */ (await readBlobDag(cas, hash, 'public', { maxBytes: UPSTREAM_LIMITS.bytes }));

  /** @type {FetchedPin['trees']} */
  const trees = new Map();
  /** @type {FetchedPin['blobs']} */
  const blobs = new Map();
  /** @type {SourceFiles} */
  const files = new Map();
  let level = [{ prefix: '', sha: commit.treeSha, hash: tree.replace(/^cas:sha256-/u, ''), depth: 0 }];
  while (level.length) {
    await pull(level.map(node => node.hash));
    /** @type {typeof level} */
    const next = [];
    /** @type {{ name: string, mode: string, sha: string, hash: string, path: string }[]} */
    const leaves = [];
    for (const { prefix, sha, hash, depth } of level) {
      if (depth > sourcePathPolicy.maxDepth) throw failure('upstream_limit', 'The upstream\'s folders nest too deep.');
      let parsed;
      try {
        ({ parsed } = await readDirectoryText(`cas:sha256-${hash}`, {
          // `pull` stored the directory's content list with everything it links
          nodes: hashes => Promise.all(hashes.map(async node => /** @type {NonNullable<Awaited<ReturnType<typeof cas.get>>>} */ (await cas.get(node, 'public')))),
          text: async ref => read(/** @type {{ hash: string }} */ (ref).hash),
        }));
      } catch (cause) { throw failure('upstream_tree_invalid', `${prefix || 'The root'} is not a source tree.`, { cause }); }
      const entries = /** @type {unknown[]} */ (parsed.entries).map(item => {
        // As the upstream wrote them: each is checked below (`validSegment` refuses a name that is no string)
        const [name, mode, entrySha, ref] = /** @type {[string, string, string, any]} */ (Array.isArray(item) ? item : []);
        if (!sourcePathPolicy.validSegment(name)) throw failure('upstream_path_invalid', `The upstream has an unsafe path: ${JSON.stringify(`${prefix}${name}`).slice(0, 200)}`);
        if (!HEX40.test(entrySha ?? '') || (mode !== TREE_MODE && mode !== GITLINK_MODE && !FILE_MODES.has(mode))) throw failure('upstream_tree_invalid', `${prefix}${name} is not a valid tree entry.`);
        // A folder is its content list; a file's content is public here or the upstream is not
        const hash = mode === TREE_MODE ? (typeof ref === 'string' ? ref.replace(/^cas:sha256-/u, '') : '') : ref?.visibility === 'public' ? ref.hash : '';
        if (mode !== GITLINK_MODE && !HEX64.test(hash ?? '')) throw failure('upstream_private', `${prefix}${name} is not public content.`);
        // A submodule has no content; every other entry's hash was checked above
        return { name, mode, sha: entrySha, hash: /** @type {string} */ (hash) };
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

/** Keep a fetched pin in the page's repository. @param {SourceRepo} repo @param {FetchedPin} fetched */
async function storeCopy(repo, fetched) {
  const ref = copyRef(fetched.pin);
  if (await repo.resolve(ref, { peel: true })) return;
  const raw = copyCommit(fetched), sha = gitObjectSha('commit', raw);
  await repo.importGit({
    ref, newSha: sha, commits: [{ sha, raw }], operationId: `source-upstream-${sha}`,
    // Public at its own page already; what a build takes of it is contract/source-layers.mjs's to say
    allowUnignored: true,
    // A fetched pin holds every tree and file its commit names
    loadTree: async treeSha => /** @type {NonNullable<ReturnType<FetchedPin['trees']['get']>>} */ (fetched.trees.get(treeSha)),
    loadBlob: async blobSha => /** @type {Uint8Array} */ (fetched.blobs.get(blobSha)),
  });
}

/**
 * Fetch what `entries` need and the page has no copy of, the upstreams of upstreams included. Each
 * is asked of its own page, then of the page that builds on it, which keeps a copy.
 * @param {SourceRepo} repo @param {readonly UpstreamEntry[]} entries @param {UpstreamContext} context @param {Map<string, FetchedPin>} out
 * @param {{ raws?: ReadonlyMap<string, Uint8Array>, provider?: UpstreamEntry | null, depth?: number, budget?: { nodes: number, bytes: number }, count?: { n: number } }} [walk]
 */
async function collectCopies(repo, entries, context, out, { raws = new Map(), provider = null, depth = 1, budget = { nodes: 0, bytes: 0 }, count = { n: 0 } } = {}) {
  if (entries.length && depth > UPSTREAM_LIMITS.depth) throw failure('upstream_limit', `Upstreams nest more than ${UPSTREAM_LIMITS.depth} deep.`);
  for (const entry of entries) {
    if (++count.n > UPSTREAM_LIMITS.total) throw failure('upstream_limit', `A page builds on at most ${UPSTREAM_LIMITS.total} upstreams, theirs included.`);
    let files = out.get(entry.pin)?.files ?? null;
    if (!files && await repo.isInitialized() && await repo.resolve(copyRef(entry.pin), { peel: true })) files = await readUpstreamCopy(repo, entry);
    if (!files) {
      const options = { ...context, budget, raw: raws.get(entry.pin) ?? null };
      let fetched;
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

/** @type {ReturnType<typeof importLogService> | null} */
let logService = null;
const importLogService = () => import('@chronolog/peer-session/log-service');
const loadLogService = () => (logService ??= importLogService());

/**
 * The source repository of a public page, read from its own log: `{ logId, repo, close() }`. The
 * session starts from the page's newest checkpoint and checks every fact against the genesis `log`
 * names, so the page a pin came from answers for itself, whoever serves it.
 * @param {{ readonly from: string, readonly log: string }} page @param {UpstreamContext} [context]
 * @returns {Promise<{ readonly logId: string, readonly repo: SourceRepo, close(): Promise<void> }>}
 */
export async function openUpstream({ from, log }, { fetch: doFetch = globalThis.fetch, sandbox: makeSandbox, builtins } = {}) {
  const { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity } = await loadLogService();
  const host = connectLogService(new URL('_tendril/log', from).href, { fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }), signals: false });
  let app;
  try {
    const genesis = await host.genesisOf(log);
    if (genesis?.logId !== log) throw failure('upstream_log_changed', `${from} served another log than the one asked for.`);
    const topicDomain = genesis.domains.find(d => d.topics.includes(SOURCE_TOPIC)) ?? genesis.domains.find(d => d.isDefaultDomain);
    if (topicDomain?.privacy?.content !== 'public') throw failure('upstream_private', `${from} is a private page.`);
    app = await LogApplicationSession.open({ genesis, host, store: new MemoryBytesStore(), identity: createLogIdentity({}), syncIntervalMs: 0,
      // One of its own: a session disposes its sandbox when it closes
      ...(makeSandbox ? { sandbox: makeSandbox() } : {}), ...(builtins ? { builtins } : {}) });
    await app.caughtUp();
  } catch (thrown) {
    const error = /** @type {Caught} */ (thrown);
    await app?.close().catch(() => {});
    if (error?.code?.startsWith?.('upstream_')) throw thrown;
    throw failure(/UNAUTHORIZED|FORBIDDEN/u.test(String(error?.message)) ? 'upstream_private' : 'upstream_unreachable', `The page log of ${from} could not be read: ${error?.message ?? thrown}`, { cause: thrown });
  }
  const bound = app.session.authority?.latest().registers.bindings?.get(SOURCE_TOPIC)?.exportName === SOURCE_BINDING.export;
  /** @type {SourceSession & { content: { put(): Promise<never> } }} */
  const session = {
    identity: { publicKey: app.publicKeyHex },
    content: { get: ref => app.content.get(ref), put: async () => { throw failure('upstream_read_only'); } },
    query: (topic, input) => app.query(topic, input),
    submit: async () => { throw failure('upstream_read_only'); },
    extensions: { call: async (/** @type {string} */ name, /** @type {readonly unknown[]} */ args = []) => {
      if (name === 'source.tree') return readSourceTreeText(app, String(args[1]));
      if (name === 'source.meta') return { log: true, logId: log, privateLog: false, bound, available: true, canPush: false };
      throw failure('upstream_read_only');
    } },
  };
  const opened = app;
  return { logId: log, repo: createSourceRepo(session), close: () => opened.close() };
}

/** How `next` stands to `pin` in the upstream's own history, by commit objects checked against their SHAs.
 * @param {SourceRepo} repo @param {string} pin @param {string} next
 * @returns {Promise<'current' | 'available' | 'older' | 'unrelated'>}
 */
async function relation(repo, pin, next) {
  if (pin === next) return 'current';
  /** @type {Map<string, readonly string[]>} */
  const known = new Map();
  const note = (/** @type {SourceCommit} */ commit) => {
    if (gitObjectSha('commit', commit.raw) !== commit.sha) throw failure('upstream_commit_mismatch', 'The upstream\'s history holds a commit that does not match its SHA.');
    known.set(commit.sha, parseGitCommit(commit.raw).parents);
  };
  const reaches = async (/** @type {string} */ from, /** @type {string} */ target) => {
    const seen = new Set([from]), queue = [from];
    while (queue.length && seen.size <= MAX_HISTORY) {
      const sha = /** @type {string} */ (queue.shift());
      if (!known.has(sha)) {
        const commit = await repo.getCommit(sha);
        if (!commit) continue;
        note(commit);
      }
      // Noted above, under the SHA asked for
      for (const parent of /** @type {readonly string[]} */ (known.get(sha))) {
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

/** The version of an upstream to move to: its default branch's head, or `commit`. @param {SourceRepo} repo @param {string} [commit] */
async function upstreamVersion(repo, commit) {
  const found = await repo.getCommit(commit);
  if (!found) throw commit ? failure('upstream_commit_missing', `The upstream has no commit ${short(commit)}.`) : failure('upstream_empty', 'The upstream page has no source commits.');
  if (await repo.isPrivateLog()) throw failure('upstream_private', 'The upstream\'s source is not public.');
  checkCommit(found.raw, found.sha);
  return { sha: found.sha, tree: found.treeHash, raw: found.raw, message: found.message.split('\n')[0].slice(0, 120), at: found.committer?.timestampSec ?? null };
}

/** A public page's current source, or its `commit`, as a stranger reads it: `{ from, log, commit, tree }`.
 * @param {string} address @param {UpstreamContext & { readonly commit?: string }} [context]
 */
export async function publicSourceVersion(address, { commit, ...context } = {}) {
  const from = normalizeUpstreamAddress(address), log = await servedLog(from, context);
  if (!log) throw failure('upstream_log_changed', `${from} has no page log.`, { from });
  const opened = await openUpstream({ from, log }, context);
  try {
    const version = await upstreamVersion(opened.repo, commit);
    return { from, log, commit: version.sha, tree: version.tree };
  } finally { await opened.close(); }
}

// ---- operations ----------------------------------------------------------------------------------

/** What the page calls an entry: a library by its name, a page's only base layer `base`, another by its log id. */
const labelOf = (/** @type {UpstreamEntry} */ entry, /** @type {readonly UpstreamEntry[]} */ entries) => entry.as ?? (entries.filter(e => !e.as).length === 1 ? 'base' : short(entry.log));

/** @param {readonly UpstreamEntry[]} entries @param {unknown} name */
function selectEntry(entries, name) {
  const wanted = String(name).trim();
  const address = /^https?:/u.test(wanted) ? normalizeUpstreamAddress(wanted) : null;
  const found = entries.filter(entry => labelOf(entry, entries) === wanted || entry.from === address || (wanted.length >= 6 && entry.log.startsWith(wanted)));
  if (found.length !== 1) throw failure('upstream_not_found', found.length ? `${wanted} names more than one upstream.` : `This page tracks no upstream ${JSON.stringify(wanted)}. It has: ${entries.map(e => labelOf(e, entries)).join(', ') || 'none'}.`);
  return found[0];
}

/** @returns {UpstreamView} */
const view = (/** @type {UpstreamEntry} */ entry, /** @type {readonly UpstreamEntry[]} */ entries) => ({ name: labelOf(entry, entries), from: entry.from, log: entry.log, pin: entry.pin, tree: entry.tree, ...(entry.as ? { as: entry.as } : {}),
  update: entry.update, ...(entry.inherit.length ? { inherit: entry.inherit } : {}), ...(entry.omit.length ? { omit: entry.omit } : {}) });

/** The page's committed files and manifest at `ref` (default: its default branch); empty on a new page.
 * @param {SourceRepo} repo @param {string} [ref]
 * @returns {Promise<{ head: string | null, own: SourceFiles, manifest: UpstreamManifest | null, entries: readonly UpstreamEntry[] }>}
 */
async function pageState(repo, ref) {
  const commit = await repo.isInitialized() ? await repo.getCommit(ref) : null;
  if (!commit) return { head: null, own: new Map(), manifest: null, entries: [] };
  const { files: own } = await repo.readAllFiles(commit.sha);
  const raw = own.get(PAGE_MANIFEST_FILE);
  const manifest = raw ? parseManifest(raw.bytes) : null;
  return { head: commit.sha, own, manifest, entries: upstreamLayers(manifest) };
}

const manifestBytes = (/** @type {UpstreamManifest} */ manifest) => encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
const patched = (/** @type {SourceFiles} */ files, /** @type {Readonly<Record<string, Uint8Array | null>>} */ patch) => {
  const out = new Map(files);
  for (const [path, bytes] of Object.entries(patch)) if (bytes === null) out.delete(path); else out.set(path, { mode: files.get(path)?.mode ?? '100644', bytes });
  return out;
};
const branchRef = (/** @type {string | undefined} */ ref) => ref === undefined ? {} : { ref: ref.startsWith('refs/') ? ref : `refs/heads/${ref}` };

/** The page's manifest with one entry of its list replaced (`null` removes it).
 * @param {UpstreamManifest} manifest @param {UpstreamEntry} entry
 * @param {{ readonly pin: string, readonly tree: string, readonly from?: string } | null} change
 * @returns {UpstreamManifest}
 */
function withEntry(manifest, entry, change) {
  // The list `entry` was read from
  const list = /** @type {Record<string, unknown>[]} */ (manifest.upstream).flatMap(item => item.log === entry.log && (item.as ?? null) === (entry.as ?? null) ? change ? [{ ...item, ...change }] : [] : [item]);
  const { upstream: _upstream, ...rest } = manifest;
  return list.length ? { ...manifest, upstream: list } : rest;
}

/**
 * List the pages this one builds on. With `check`, ask each whether it has a newer version:
 * `status` is `current`, `available`, `older` or `unrelated` (its default branch no longer holds the
 * pinned commit), or `unreachable`; none of these changes anything.
 * @param {SourceRepo} repo @param {{ readonly check?: boolean, readonly name?: string, readonly ref?: string }} [options] @param {UpstreamContext} [context]
 * @returns {Promise<UpstreamListing>}
 */
export async function listUpstreams(repo, { check = false, name, ref } = {}, context = {}) {
  const { head, own, manifest, entries } = await pageState(repo, ref);
  const chosen = name === undefined ? entries : [selectEntry(entries, name)];
  /** @type {Composed | null} */
  let composed = null;
  let problem = null;
  if (entries.length) try { composed = await composeLayers(own, copyLoader(repo)); } catch (error) { problem = failureOf(error); }
  /** @type {UpstreamListed[]} */
  const upstreams = [];
  for (const entry of chosen) {
    const layer = composed?.layers.find(l => l.pin === entry.pin && l.as === entry.as && l.log === entry.log);
    const item = { ...view(entry, entries), kept: Boolean(await repo.resolve(copyRef(entry.pin), { peel: true })),
      ...(layer ? { files: layer.files, ...(layer.offers.length ? { offers: layer.offers } : {}), ...(layer.withheld.length ? { withheld: layer.withheld.slice(0, 64) } : {}) } : {}) };
    if (check) Object.assign(item, await inspect(entry, undefined, context).then(({ status, latest }) => ({ status, latest: { commit: latest.sha, tree: latest.tree, message: latest.message, at: latest.at } }),
      error => ({ status: 'unreachable', error: failureOf(error) })));
    upstreams.push(item);
  }
  return { commitSha: head, upstreams, ...(problem ? { problem } : {}), ...(manifest?.upstream && !Array.isArray(manifest.upstream) ? { template: 'This page tracks a template upstream (tendril source upstream).' } : {}) };
}

/** What a result says of a failed step. @param {unknown} thrown */
function failureOf(thrown) {
  const error = /** @type {Error & { code?: string }} */ (thrown);
  return { code: error.code ?? 'upstream_failed', message: error.message };
}

/** Ask an entry's page, held to the entry's log id, for the version to move to and how it relates to the pin.
 * @param {UpstreamEntry} entry @param {{ readonly commit?: string, readonly from?: string } | undefined} options @param {UpstreamContext} context
 */
async function inspect(entry, { commit, from = entry.from } = {}, context) {
  checkIdentity(from, entry.log, await servedLog(from, context));
  const opened = await (context.openUpstream ?? openUpstream)({ from, log: entry.log }, context);
  try {
    const latest = await upstreamVersion(opened.repo, commit);
    return { latest, status: await relation(opened.repo, entry.pin, latest.sha) };
  } finally { await opened.close(); }
}

/**
 * Build this page on another public page: `from` its address, `as` a library name (else a base
 * layer), `commit` a version (else its newest). `inherit` names the authority fields to take from
 * its manifest, or is `'all'` for every one it offers. `create` starts the page's source when it has
 * none: `{ name, title, configuration }`.
 * @param {SourceRepo} repo @param {AddUpstreamOptions} options @param {UpstreamContext} [context]
 * @returns {Promise<AddedUpstream>}
 */
export async function addUpstream(repo, { from: address, log: expectedLog, as, commit, inherit = [], omit, update = 'ask', create, ref, operationId, author } = /** @type {AddUpstreamOptions} */ ({}), context = {}) {
  const from = normalizeUpstreamAddress(address);
  const { head, own, manifest } = await pageState(repo, ref);
  if (head && !manifest) throw failure('upstream_manifest_missing', 'This page\'s source has no tendril.json to list an upstream in.');
  if (!head && !create) throw failure('source_uninitialized', 'This page has no source yet.');
  if (manifest?.upstream && !Array.isArray(manifest.upstream)) throw failure('upstream_template_tracked', 'This page tracks a template upstream ("upstream" is an object in tendril.json). Remove that field first.');
  const log = await servedLog(from, context);
  if (!log) throw failure('upstream_empty', `${from} has no page log yet.`);
  if (expectedLog !== undefined) checkIdentity(from, expectedLog, log);
  if (typeof repo.repositoryInfo === 'function' && (await repo.repositoryInfo().catch(() => null))?.logId === log) throw failure('upstream_self', 'A page cannot build on itself.');
  const opened = await (context.openUpstream ?? openUpstream)({ from, log }, context);
  let version;
  try { version = await upstreamVersion(opened.repo, commit); } finally { await opened.close(); }

  const entry = { from, log, pin: version.sha, tree: version.tree, ...(as !== undefined ? { as } : {}), ...(update === 'ask' ? {} : { update }), ...(omit?.length ? { omit } : {}) };
  // A page without a manifest has no source yet, so `create` was required above
  const starting = /** @type {NonNullable<typeof create>} */ (create);
  const base = manifest ?? { format: PAGE_MANIFEST_FORMAT, name: pageSlug(starting.name ?? starting.title), ...(starting.title ? { title: String(starting.title).slice(0, 100) } : {}),
    ...(starting.configuration ? { configuration: starting.configuration } : {}) };
  const next = { ...base, upstream: [.../** @type {unknown[]} */ (manifest?.upstream ?? []), entry] };
  const listed = /** @type {UpstreamEntry} */ (upstreamLayers(next).at(-1));
  /** @type {Map<string, FetchedPin>} */
  const fetched = new Map();
  await collectCopies(repo, [listed], context, fetched, { raws: new Map([[version.sha, version.raw]]) });
  const load = copyLoader(repo, fetched);
  const build = (/** @type {UpstreamManifest} */ value) => composeLayers(new Map([...own, [PAGE_MANIFEST_FILE, { mode: '100644', bytes: manifestBytes(value) }]]), load);
  // Each composition of `next` has a layer for the entry just listed
  const added = (/** @type {Composed} */ composition) => /** @type {ComposedLayer} */ (composition.layers.find(l => l.log === log && l.as === as));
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
  return { ...outcome(committed), upstream: { ...view(/** @type {UpstreamEntry} */ (all.at(-1)), all), files: layer.files, ...(layer.offers.length ? { offers: layer.offers } : {}), ...(layer.withheld.length ? { withheld: layer.withheld.slice(0, 64) } : {}) } };
}

const outcome = (/** @type {Awaited<ReturnType<SourceRepo['commit']>>} */ committed) => ({ commitSha: committed.commitSha ?? committed.sha ?? null, outcome: committed.outcome ?? null, ...(committed.conflictRef ? { conflictRef: committed.conflictRef } : {}) });
const pageSlug = (/** @type {string | undefined} */ name) => (String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^[^a-z]+|-+$/gu, '').slice(0, 48).replace(/-+$/u, '')) || 'page';

/** Stop building on an upstream. The page's own files stay, also those that covered one of its files.
 * @param {SourceRepo} repo @param {import('./source-upstreams-types.mjs').RemoveUpstreamOptions} options
 */
export async function removeUpstream(repo, { name, ref, operationId, author } = /** @type {RemoveUpstreamOptions} */ ({})) {
  const { head, own, manifest, entries } = await pageState(repo, ref);
  const entry = selectEntry(entries, name);
  const committed = await repo.commit({ patch: { [PAGE_MANIFEST_FILE]: manifestBytes(withEntry(/** @type {UpstreamManifest} the one that lists `entry` */ (manifest), entry, null)) }, message: `Stop building on ${entry.from}${entry.as ? ` (${entry.as})` : ''}`, expectedOldSha: head,
    ...branchRef(ref), ...(operationId ? { operationId } : {}), ...(author ? { author } : {}) });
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
 */
/**
 * @overload
 * @param {SourceRepo} repo @param {UpdateUpstreamsOptions & { readonly check: true }} options @param {UpstreamContext} [context]
 * @returns {Promise<UpstreamListing>}
 */
/**
 * @overload
 * @param {SourceRepo} repo @param {UpdateUpstreamsOptions & { readonly check?: false }} [options] @param {UpstreamContext} [context]
 * @returns {Promise<UpstreamUpdates>}
 */
/**
 * @overload
 * @param {SourceRepo} repo @param {UpdateUpstreamsOptions} [options] @param {UpstreamContext} [context]
 * @returns {Promise<UpstreamListing | UpstreamUpdates>}
 */
/**
 * @param {SourceRepo} repo @param {UpdateUpstreamsOptions} [options] @param {UpstreamContext} [context]
 * @returns {Promise<UpstreamListing | UpstreamUpdates>}
 */
export async function updateUpstreams(repo, { name, check = false, auto = false, commit, from, allowRewind = false, acceptRules = false, ref, operationId, author } = {}, context = {}) {
  if (check) return listUpstreams(repo, { check: true, name, ref }, context);
  if ((commit !== undefined || from !== undefined) && name === undefined) throw failure('upstream_name_required', 'Name the upstream to move.');
  let { head, own, manifest, entries } = await pageState(repo, ref);
  const chosen = name === undefined ? entries : [selectEntry(entries, name)];
  const single = name !== undefined, address = from === undefined ? undefined : normalizeUpstreamAddress(from);
  const labels = new Map(entries.map(entry => [entry, labelOf(entry, entries)]));
  /** @type {Map<string, FetchedPin>} */
  const fetched = new Map();
  /** @typedef {{ -readonly [K in keyof UpstreamUpdate]: UpstreamUpdate[K] }} Result */
  /** @typedef {(files: SourceFiles, value: UpstreamManifest) => Promise<ReturnType<typeof planLayerUpdate>>} Merge */
  /** @type {Result[]} */
  const results = [];
  /** @type {Record<string, Uint8Array | null>} */
  const clean = {};
  /** @type {string[]} */
  const notes = [];
  /** @type {{ result: Result, merge: Merge }[]} */
  const merges = [];

  // Pins the page has no copy of (a hand-edited tendril.json) come first: everything below reads them
  /** @type {Map<string, FetchedPin>} */
  const repaired = new Map();
  await collectCopies(repo, entries, context, repaired);
  for (const copy of repaired.values()) await storeCopy(repo, copy);

  for (const entry of chosen) {
    // Every path below sets `status`
    const label = /** @type {string} */ (labels.get(entry)), result = /** @type {Result} */ ({ name: label, from: address ?? entry.from, previous: entry.pin });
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
      const listing = /** @type {UpstreamManifest} */ (manifest);
      const nextManifest = withEntry(listing, entry, change);
      const pending = new Map(fetched);
      await collectCopies(repo, upstreamLayers(nextManifest).filter(e => e.log === entry.log && e.as === entry.as), context, pending, { raws: new Map([[latest.sha, latest.raw]]) });
      const load = copyLoader(repo, pending);
      /** @type {Merge} */
      const merge = async (files, value) => {
        const [before, after] = [await layersUnder(value, load), await layersUnder(withEntry(value, entry, change), load)];
        const plan = planLayerUpdate({ own: files, before: before.files, after: after.files, labels: { baseLabel: `${label} ${short(entry.pin)}`, theirsLabel: `${label} ${short(latest.sha)}` } });
        return { ...plan, patch: { ...plan.patch, [PAGE_MANIFEST_FILE]: manifestBytes(withEntry(value, entry, change)) } };
      };
      const plan = await merge(own, listing), nextOwn = patched(own, plan.patch);
      // A page that no longer composes as it is (say a library's export is gone) has every rule to review
      const before = await composeLayers(own, load, { allowConflicts: true }).catch(() => ({ files: new Map(), manifest: null }));
      const rules = changedRules(before, await composeLayers(nextOwn, load, { allowConflicts: true }));
      for (const field of /** @type {const} */ (['merged', 'dropped', 'shadowed', 'conflicts'])) if (plan[field].length) Object.assign(result, { [field]: plan[field] });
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

  let committed = null;
  if (notes.length) {
    committed = await repo.commit({ patch: clean, message: `Update upstream${notes.length > 1 ? 's' : ''}: ${notes.join(', ')}`, expectedOldSha: head, ...branchRef(ref), ...(operationId ? { operationId } : {}), ...(author ? { author } : {}) });
    // A commit that was made has a SHA
    head = /** @type {string} */ (committed.commitSha ?? committed.sha);
  }
  // Each conflicted merge is a branch of its own from the page's head. The branch's name says which
  // versions and which head it merges, so asking again finds it, with whatever was resolved on it since
  for (const { result, merge } of merges) {
    // A conflicted merge is of a version found, onto a page that has a head
    const pin = /** @type {string} */ (result.pin), base = /** @type {string} */ (head);
    const branch = `upstream/${result.name}-${pin.slice(0, 8)}-${base.slice(0, 8)}`;
    if (!await repo.resolve(`refs/heads/${branch}`, { peel: true })) {
      // Merged again: another upstream's clean update may have moved the page's files since
      const { patch, conflicts } = await merge(own, /** @type {UpstreamManifest} */ (manifest));
      await repo.commit({ patch, ref: `refs/heads/${branch}`, expectedOldSha: head, ...(author ? { author } : {}), ...(operationId ? { operationId: `${operationId}#${pin.slice(0, 8)}` } : {}),
        message: `Merge ${result.name} ${short(pin)} (with conflicts)\n\nConflicts:\n${conflicts.map(c => `\t${c.path} (${c.kind})`).join('\n')}` });
    }
    result.branch = branch;
    result.next = `Resolve the listed files on branch ${branch} (content conflicts carry Git markers; for a deleted or binary file the page's own stands), commit there, then push that commit to the page's branch. Nothing was published.`;
  }
  return { commitSha: head, ...(committed ? { outcome: committed.outcome ?? null, ...(committed.conflictRef ? { conflictRef: committed.conflictRef } : {}) } : { outcome: 'unchanged' }),
    ...(repaired.size ? { fetched: [...repaired.keys()] } : {}), upstreams: results };
}

/**
 * Start a new page's source as nothing but a `tendril.json` over a public page ("Use this app"). The
 * person chose to run that app, so its reducers, groups and Worker options are named in `inherit` at
 * the pinned version. A page that has source is left as it is.
 * @param {SourceRepo} repo @param {StartOnUpstreamOptions} options @param {UpstreamContext} [context]
 * @returns {Promise<{ readonly started: false } | ({ readonly started: true } & AddedUpstream)>}
 */
export async function startOnUpstream(repo, { from, log, commit, name, title, config, operationId, author }, context = {}) {
  if (await repo.isInitialized() && await repo.resolve(null, { peel: true })) return { started: false };
  if (config !== undefined && (typeof config !== 'string' || config.length > MAX_APP_CONFIG)) throw failure('app_config_invalid', `The app's config is a string of at most ${MAX_APP_CONFIG} characters.`);
  const added = await addUpstream(repo, { from, log, commit, inherit: 'all', create: { name, title, ...(config !== undefined ? { configuration: { config } } : {}) }, operationId, author }, context);
  return { started: true, ...added };
}
