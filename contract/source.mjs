// Self-hosted Git source repository of a Tendriller page (`chronolog/source`).
//
// One storage layer: the reducer keeps commits (exact Git objects whose SHA-1 it verifies),
// parents, refs and request records in SQL; every tree and file lives in `session.content`
// (public blobs on public pages, convergent-encrypted content on private ones). Trees are Git's
// own Merkle structure, one content blob per directory, so readers verify each directory and file
// against the Git SHAs the commit names and unchanged subtrees are never stored twice.
//
// `createSourceRepo(session)` is the single interface for the CLI, `git-remote-tendril`, hosted and
// stdio MCP and the browser kit. It works in Node, browsers, Workers and hosted MCP (zero `node:*`).
import { computeBlobDagHash, decodeDerivationNode, encodeGitCommitPayload, openSaltedDerivationInput, parseCasRef, putPublicationDerivation, readBlobDag, sha1Bytes } from '@chronolog/peer-session/kernel';

export const SOURCE_TOPIC = 'source';
export const SOURCE_FORMAT = 'chronolog-source/v2';
export const SOURCE_TREE_FORMAT = 'chronolog-source-tree/v1';
export const SOURCE_TREE_MEDIA_TYPE = 'application/vnd.chronolog.source-tree+json';
export const PAGE_MANIFEST_FILE = 'tendril.json';
export const PAGE_MANIFEST_FORMAT = 'tendriller-page/v1';
/** The reducer's per-operation commit bound; longer pushes are split into storing chunks. */
export const MAX_COMMITS_PER_PUSH = 256;
export const MAX_SOURCE_PAGE = 256;
/** The build a release made from a page's source names (external, trust-only): its `fn` is this id's public CAS node. */
export const SOURCE_BUILD_FN = 'tendriller/page-build@1';
/** The `$reducers` binding of a page's source repository. */
export const SOURCE_BINDING = Object.freeze({ module: 'chronolog/source', export: 'sourceRepo' });
/** `session.content` public blob chunk size. */
const CONTENT_CHUNK_BYTES = 65_536;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });
const NAME_RE = /^[a-z][a-z0-9-]{0,47}$/u;
const SHA1_RE = /^[0-9a-f]{40}$/u;
const MODE_RE = /^(?:100644|100755|100664|120000|40000|160000)$/u;
const TREE_MODE = '40000';
const GITLINK_MODE = '160000';
const HEX = '0123456789abcdef';

const failure = (code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const toHex = bytes => { let out = ''; for (const b of bytes) out += HEX[b >>> 4] + HEX[b & 15]; return out; };
const hexToBytes = hex => { const out = new Uint8Array(hex.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16); return out; };
const concat = parts => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
};
const asBytes = value => typeof value === 'string' ? encoder.encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);

export function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function base64ToBytes(text) {
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(text, 'base64'));
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- path policy: one rule set for every client ------------------------------------------------

/** Paths excluded by default from self-hosted Tendril source trees. */
export const DEFAULT_SOURCE_IGNORE = Object.freeze(['.git', '.tendriller', 'node_modules', 'dist', '.DS_Store', 'configuration.json', 'wrap-key.json', '.env']);
const SECRET_FILE_PATTERNS = Object.freeze([
  /(?:^|\/)\.env(?:\.(?!example$|sample$|template$).+)?$/iu,
  /(?:^|\/)\.tendriller(?:\/|$)/u,
  /(?:^|\/)wrap-key\.json$/iu,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/iu,
  /\.(?:pem|key|p12|pfx|keystore)$/iu,
  /(?:^|\/)node_modules(?:\/|$)/u,
]);

/**
 * The source path policy shared by every writer and reader: relative POSIX paths of at most 4096
 * bytes and 64 segments; no empty, `.`, `..`, `.git` (any case, or with trailing dots/spaces),
 * `__proto__`, backslash, NUL or control characters.
 */
export const sourcePathPolicy = Object.freeze({
  maxPathBytes: 4096,
  maxSegmentBytes: 255,
  maxDepth: 64,
  /** Whether one tree-entry name is allowed. */
  validSegment(name) {
    if (typeof name !== 'string' || name.length === 0 || encoder.encode(name).byteLength > 255) return false;
    if (name === '.' || name === '..' || name === '__proto__' || /^\.git[. ]*$/iu.test(name) || /^git~\d+$/iu.test(name)) return false;
    return !/[\u0000-\u001f\u007f/\\]/u.test(name);
  },
  isSecret(path) { return SECRET_FILE_PATTERNS.some(re => re.test(path)); },
  isIgnored(path) {
    const segments = path.split('/');
    return segments.some(seg => DEFAULT_SOURCE_IGNORE.includes(seg) || seg.startsWith('.env')) || this.isSecret(path);
  },
});

/** Canonical relative path (leading slashes dropped) or a `source_path_invalid` error. */
export function normalizeSourcePath(raw) {
  const path = String(raw ?? '').replace(/^\/+/u, '');
  const segments = path.split('/');
  if (!path || encoder.encode(path).byteLength > sourcePathPolicy.maxPathBytes || segments.length > sourcePathPolicy.maxDepth ||
      !segments.every(seg => sourcePathPolicy.validSegment(seg))) {
    throw failure('source_path_invalid', `Invalid source path: ${JSON.stringify(String(raw ?? '').slice(0, 200))}`);
  }
  return path;
}

export function isIgnoredSourcePath(rawPath) {
  return sourcePathPolicy.isIgnored(String(rawPath ?? '').replace(/^\/+/u, ''));
}

/** Fail closed if secret-like paths appear in a public source tree unless explicitly bypassed. */
export function assertPublicSourceSafe(paths, { allowUnignored = false } = {}) {
  if (allowUnignored) return;
  const blocked = [...paths].filter(path => sourcePathPolicy.isSecret(path));
  if (blocked.length) {
    throw failure('source_secret_blocked', `Refusing to publish sensitive or ignored paths to public source: ${blocked.join(', ')}`, { paths: blocked });
  }
}

/** Validate declarative `tendril.json` (`format: "tendriller-page/v1"`). */
export function validatePageManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('tendril.json must be a JSON object.');
  if (value.format !== PAGE_MANIFEST_FORMAT) throw new Error(`tendril.json requires "format": "${PAGE_MANIFEST_FORMAT}".`);
  if (typeof value.name !== 'string' || !NAME_RE.test(value.name)) throw new Error('tendril.json "name" must be lowercase letters, digits and dashes (1-48 chars).');
  const entry = value.entry ?? 'page.mjs';
  const html = value.html ?? 'index.html';
  const worker = value.worker ?? null;
  if (typeof entry !== 'string' || !entry.length) throw new Error('tendril.json "entry" must be a relative file path.');
  if (typeof html !== 'string' || !html.length) throw new Error('tendril.json "html" must be a relative file path.');
  if (worker !== null && (typeof worker !== 'string' || !worker.length)) throw new Error('tendril.json "worker" must be a relative file path or null.');
  const reducers = value.reducers ?? {};
  if (typeof reducers !== 'object' || Array.isArray(reducers)) throw new Error('tendril.json "reducers" must be an object mapping topic -> module path or spec.');
  return Object.freeze({
    format: PAGE_MANIFEST_FORMAT,
    name: value.name,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : value.name,
    description: typeof value.description === 'string' ? value.description.trim() : '',
    entry: normalizeSourcePath(entry),
    html: normalizeSourcePath(html),
    worker: worker ? normalizeSourcePath(worker) : null,
    reducers: Object.freeze({ ...reducers }),
    ...(value.icon ? { icon: String(value.icon) } : {}),
    ...(value.themeColor ? { themeColor: String(value.themeColor) } : {}),
    ...(value.kit ? { kit: String(value.kit) } : {}),
    ...(value.starter && typeof value.starter === 'object' ? { starter: value.starter } : {}),
    ...(value.upstreamUrl ? { upstreamUrl: String(value.upstreamUrl) } : {}),
    ...(value.upstream && typeof value.upstream === 'object' && !Array.isArray(value.upstream) ? { upstream: Object.freeze({ ...value.upstream }) } : {}),
  });
}

/** A Git remote URL without credentials, query or fragment (safe to keep on the log or print). */
export function redactGitRemoteUrl(raw) {
  const text = String(raw ?? '').trim();
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)/iu.exec(text);
  if (!match) return text.replace(/[?#].*$/su, '');
  return match[1] + match[2].replace(/^.*@/su, '') + match[3];
}

// ---- Git objects -------------------------------------------------------------------------------

export function defaultGitIdentity({ name = 'Tendriller Agent', email = 'agent@tendriller.local', timestampSec = Math.floor(Date.now() / 1000), tzOffset = '+0000' } = {}) {
  return { name, email, timestampSec, tzOffset };
}

/** Git object id (SHA-1 hex) of a raw object body. */
export function gitObjectSha(type, body) {
  return toHex(sha1Bytes(concat([encoder.encode(`${type} ${body.byteLength}\0`), body])));
}

const treeSortKey = entry => entry.mode === TREE_MODE ? `${entry.name}/` : entry.name;
const compareBytes = (a, b) => {
  const x = encoder.encode(a), y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
};

/** Raw Git tree object body for `[{ name, mode, sha }]` in Git's canonical entry order. */
export function encodeGitTree(entries) {
  const sorted = [...entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)));
  return concat(sorted.flatMap(e => [encoder.encode(`${e.mode} ${e.name}\0`), hexToBytes(e.sha)]));
}

/** Entries of a raw Git tree object body. Names must be UTF-8 and satisfy the path policy. */
export function decodeGitTree(body) {
  const entries = [];
  for (let i = 0; i < body.length;) {
    const space = body.indexOf(0x20, i), nul = body.indexOf(0, space);
    if (space < 0 || nul < 0 || nul + 21 > body.length) throw failure('source_tree_invalid', 'Malformed Git tree object');
    const mode = decoder.decode(body.subarray(i, space));
    let name;
    try { name = strictDecoder.decode(body.subarray(space + 1, nul)); } catch { throw failure('source_path_invalid', 'Git tree entry name is not UTF-8'); }
    if (!MODE_RE.test(mode) || !sourcePathPolicy.validSegment(name)) throw failure('source_path_invalid', `Unsupported tree entry ${JSON.stringify(name)} (${mode})`);
    entries.push({ name, mode, sha: toHex(body.subarray(nul + 1, nul + 21)) });
    i = nul + 21;
  }
  return entries;
}

function parseIdentity(text) {
  const m = /^(.*) <([^<>]*)> (\d+) ([+-]\d{4})$/u.exec(text);
  return m ? { name: m[1], email: m[2], timestampSec: Number(m[3]), tzOffset: m[4] } : null;
}

/** Decode a raw Git commit body into its fields; `headers` keeps every header line verbatim. */
export function parseGitCommit(raw) {
  const split = raw.findIndex((b, i) => b === 10 && raw[i + 1] === 10);
  if (split < 0) throw failure('source_commit_invalid', 'Malformed Git commit object');
  const headerText = decoder.decode(raw.subarray(0, split));
  const headers = [];
  for (const line of headerText.split('\n')) {
    if (line.startsWith(' ') && headers.length) headers[headers.length - 1][1] += `\n${line.slice(1)}`;
    else { const at = line.indexOf(' '); headers.push([line.slice(0, at), line.slice(at + 1)]); }
  }
  const field = key => headers.find(([k]) => k === key)?.[1];
  return {
    treeSha: field('tree'),
    parents: headers.filter(([k]) => k === 'parent').map(([, v]) => v),
    author: parseIdentity(field('author') ?? ''),
    committer: parseIdentity(field('committer') ?? ''),
    ...(field('encoding') ? { encoding: field('encoding') } : {}),
    signed: headers.some(([k]) => k === 'gpgsig' || k === 'gpgsig-sha256'),
    message: decoder.decode(raw.subarray(split + 2)),
    headers,
  };
}

// ---- repository --------------------------------------------------------------------------------

function cleanFileMode(mode) {
  const value = mode ?? '100644';
  if (value !== '100644' && value !== '100755' && value !== '120000') throw failure('source_mode_invalid', `Unsupported file mode ${value}`);
  return value;
}

/** A bounded map (oldest entries evicted first). */
function boundedMap(limit) {
  const map = new Map();
  return {
    get: key => map.get(key),
    has: key => map.has(key),
    set(key, value) { map.delete(key); map.set(key, value); if (map.size > limit) map.delete(map.keys().next().value); },
  };
}

/**
 * The page's Git repository. Every listing is paginated; tree and file reads verify bytes against
 * the Git SHAs of the commit, so a peer or mirror serving content cannot alter it.
 */
/**
 * Every regular file of a public source tree (`treeHash`, `cas:sha256-…`) read from CAS alone, each
 * directory and blob verified against its Git SHA: `Map<path, { mode, bytes }>`. A verifier needs
 * no session for this (symlinks and submodules are skipped: a page build reads neither).
 */
export async function readPublicSourceTree(cas, treeHash) {
  const files = new Map();
  const get = async (hash, what) => {
    const bytes = await readBlobDag(cas, hash, 'public');
    if (!bytes) throw failure('source_object_unavailable', `${what} ${hash} is not in public CAS.`, { hash });
    return bytes;
  };
  const visit = async (bytes, prefix) => {
    let parsed;
    try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw failure('source_tree_invalid', 'Not a source tree'); }
    if (parsed?.format !== SOURCE_TREE_FORMAT || !Array.isArray(parsed.entries)) throw failure('source_tree_invalid', 'Not a source tree');
    for (const [name, mode, sha, ref] of parsed.entries) {
      if (!sourcePathPolicy.validSegment(name) || !MODE_RE.test(mode ?? '') || !SHA1_RE.test(sha ?? '')) throw failure('source_tree_invalid', 'Invalid source tree entry');
      if (mode === GITLINK_MODE || mode === '120000') continue;
      if (ref?.visibility !== 'public' || !/^[0-9a-f]{64}$/u.test(ref?.hash ?? '')) throw failure('source_object_private', `${prefix}${name} is not public content.`);
      const body = await get(ref.hash, mode === TREE_MODE ? 'tree' : 'blob');
      if (gitObjectSha(mode === TREE_MODE ? 'tree' : 'blob', mode === TREE_MODE ? encodeGitTree(JSON.parse(decoder.decode(body)).entries.map(([n, m, h]) => ({ name: n, mode: m, sha: h }))) : body) !== sha) {
        throw failure('source_hash_mismatch', `${prefix}${name} does not match its Git SHA`);
      }
      if (mode === TREE_MODE) await visit(body, `${prefix}${name}/`);
      else files.set(`${prefix}${name}`, { mode, bytes: body });
    }
  };
  await visit(await get(parseCasRef(treeHash), 'tree'), '');
  return files;
}

export function createSourceRepo(session, { topic = SOURCE_TOPIC } = {}) {
  if (!session?.content || typeof session.query !== 'function') throw failure('source_session_invalid', 'createSourceRepo needs an application session with content.');
  let cachedPrivateLog = typeof session.genesis?.privateLog === 'boolean' ? session.genesis.privateLog : null;
  const trees = boundedMap(4096); // tree sha -> { entries: [{ name, mode, sha, ref }], files, bytes }
  const objects = boundedMap(262_144); // git sha -> content reference (blobs and trees)

  const topicState = async name => {
    if (typeof session.topic === 'function') return await session.topic(name);
    return (await session.query(name))?.value ?? null;
  };
  const isPrivateLog = async () => {
    if (cachedPrivateLog !== null) return cachedPrivateLog;
    if (typeof session.extensions?.call === 'function') {
      try {
        const meta = await session.extensions.call('source.meta', []);
        if (typeof meta?.privateLog === 'boolean') return (cachedPrivateLog = meta.privateLog);
      } catch { /* fall through */ }
    }
    // A private log's genesis always defines the default key group. Unknown is never public:
    // a failed read must not turn private source into public CAS blobs.
    let keys;
    try { keys = await topicState('$keys'); }
    catch (error) { throw failure('source_visibility_unknown', `Cannot tell whether this page's source is private (${error?.message ?? error}); refusing to store it.`); }
    return (cachedPrivateLog = Boolean(keys?.groups?.default));
  };
  const publicCas = session.cas ?? (typeof session.extensions?.call === 'function' ? {
    put: (bytes, links = [], partition = 'public') => session.extensions.call('cas.put', [bytes, links, partition]),
    get: (hash, partition = 'public') => session.extensions.call('cas.get', [hash, partition]),
    has: (hash, partition = 'public') => session.extensions.call('cas.has', [hash, partition]),
  } : null);

  // On a page log the page's owner answers for the repository's binding (`source.meta|init`,
  // session/log-source.mjs) and its published branches (`branches.*`, the log's releases, routes
  // and read policies); releases there name no derivation.
  let logMetaRead = null, logKnown = false, logBound = false;
  const ownerCall = (name, args = []) => session.extensions.call(name, args);
  const logMeta = async () => {
    if (typeof session.extensions?.call !== 'function') return null;
    logMetaRead ??= ownerCall('source.meta').then(meta => (meta?.log === true ? meta : null), () => null);
    const meta = await logMetaRead;
    if (meta) { logKnown = true; logBound ||= meta.bound === true; }
    return meta;
  };

  // The binding is added on first write (`init`), so pages without source never load SQLite.
  // Direct sessions return topic state synchronously; attached WorkerApplicationSessions return a Promise.
  const PRIVATE_REDUCERS_DEFAULT = 'chronolog.reducers.default';
  const HEX64 = /^[0-9a-f]{64}$/u;
  const syncGroup = () => {
    if (typeof session.groups?.groupOf === 'function') {
      const value = session.groups.groupOf(topic);
      if (value && typeof value.then === 'function') return null;
      if (typeof value === 'string' && HEX64.test(value)) return value;
    }
    const pub = session.topic?.('$reducers');
    if (pub && typeof pub.then === 'function') return null;
    if (typeof pub?.topics?.[topic]?.group === 'string' && HEX64.test(pub.topics[topic].group)) return pub.topics[topic].group;
    return 'default';
  };
  const sourceGroup = async () => {
    const sync = syncGroup();
    if (sync !== null && sync !== 'default') return sync;
    if (typeof session.groups?.groupOf === 'function') {
      const value = await Promise.resolve(session.groups.groupOf(topic)).catch(() => null);
      if (typeof value === 'string' && HEX64.test(value)) return value;
    }
    const pub = await topicState('$reducers').catch(() => null);
    if (typeof pub?.topics?.[topic]?.group === 'string' && HEX64.test(pub.topics[topic].group)) return pub.topics[topic].group;
    return 'default';
  };
  const syncBound = () => {
    if (logKnown) return logBound ? true : null;
    const grp = syncGroup();
    if (grp === null) return null;
    if (grp !== 'default') return true;
    const pub = session.topic?.('$reducers');
    if (pub && typeof pub.then === 'function') return null;
    if (pub?.topics?.[topic]) return true;
    const priv = session.topic?.(PRIVATE_REDUCERS_DEFAULT);
    if (priv && typeof priv.then === 'function') return null;
    return Boolean(priv?.topics?.[topic]);
  };
  const isBound = async () => {
    if (await logMeta()) {
      if (!logBound) logBound = (await ownerCall('source.meta'))?.bound === true;
      return logBound;
    }
    const sync = syncBound();
    if (sync !== null) return sync;
    const grp = await sourceGroup();
    if (grp !== 'default') return true;
    const pub = await topicState('$reducers');
    if (pub?.topics?.[topic]) return true;
    const priv = await topicState(PRIVATE_REDUCERS_DEFAULT);
    return Boolean(priv?.topics?.[topic]);
  };
  const EMPTY = { summary: { format: SOURCE_FORMAT, defaultBranch: 'main', head: null, refCount: 0, commitCount: 0, mirror: null },
    refs: { defaultBranch: 'main', refs: [], cursor: null }, log: { head: null, commits: [], cursor: null }, commits: { commits: [] }, tags: { tags: [] }, has: { present: [] } };
  // A page log's session answers a query with its value; earlier sessions wrapped it (`{ value }`)
  const query = async input => {
    if (!(await isBound())) return EMPTY[input.kind] ?? null;
    const answer = await session.query(topic, input);
    return logKnown ? answer ?? null : answer.value;
  };
  /** Bind the `source` topic (encrypted `chronolog.reducers.default` on private pages, public `$reducers` on public pages). */
  async function init({ operationId = `source-init-${topic}` } = {}) {
    if (await isBound()) return { topic, bound: true, created: false };
    if (await logMeta()) {
      const done = await ownerCall('source.init');
      logBound = true;
      return done;
    }
    const isPriv = await isPrivateLog();
    const op = isPriv
      ? await session.submit({ operationId, updates: [{ topic: PRIVATE_REDUCERS_DEFAULT, input: { topics: { [topic]: SOURCE_BINDING } } }] })
      : await session.submit({ operationId, visibility: 'public', updates: [{ topic: '$reducers', input: { topics: { [topic]: SOURCE_BINDING } } }] });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted' && !(await isBound())) {
      throw failure('source_uninitialized', `This page has no source repository yet and ${settled.rejectionCode ?? 'this device'} could not add it: an administrator runs \`tendril source init\` (or commits first).`);
    }
    return { topic, bound: true, created: true, opId: op.id };
  }
  // Public blobs stored since the last commit was prepared; the commit names them through one
  // linking CAS node, so host sync carries them to the host's public CAS mirror with the push.
  let fresh = new Set();
  const put = async (bytes, mediaType) => {
    const isPriv = await isPrivateLog();
    const group = isPriv ? await sourceGroup() : 'default';
    const ref = await session.content.put(bytes, isPriv
      ? { visibility: 'private', durability: 'peer-only', deduplicate: true, mediaType, ...(group !== 'default' ? { group } : {}) }
      : { visibility: 'public', mediaType });
    if (!isPriv) fresh.add(ref.hash);
    return ref;
  };
  const takeFreshObjects = async () => {
    const links = [...fresh].sort();
    fresh = new Set();
    // A page log keeps the page's content at its service already: no linking node there
    if (!links.length || typeof publicCas?.put !== 'function' || (await logMeta())) return undefined;
    return publicCas.put(encoder.encode('chronolog-source-objects/v1'), links, 'public');
  };

  async function fetchVerified(ref, type, sha) {
    if (!ref) throw failure('source_object_unavailable', `No content reference for ${type} ${sha}`);
    const bytes = await session.content.get(ref);
    if (!bytes) throw failure('source_object_unavailable', `${type} ${sha} is not available from this device or its connected peers yet.`, { sha });
    return bytes;
  }

  /** A directory of the tree, verified against its Git tree SHA. */
  async function readTree(sha, ref) {
    const cached = trees.get(sha);
    if (cached) return cached;
    const bytes = await fetchVerified(ref, 'tree', sha);
    let parsed;
    try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw failure('source_tree_invalid', `Tree ${sha} is not a source tree`); }
    if (parsed?.format !== SOURCE_TREE_FORMAT || !Array.isArray(parsed.entries)) throw failure('source_tree_invalid', `Tree ${sha} is not a source tree`);
    const entries = parsed.entries.map(item => {
      const [name, mode, entrySha, entryRef] = Array.isArray(item) ? item : [];
      if (!sourcePathPolicy.validSegment(name) || !MODE_RE.test(mode ?? '') || !SHA1_RE.test(entrySha ?? '') ||
          (mode === GITLINK_MODE ? entryRef !== null : !entryRef || typeof entryRef !== 'object')) {
        throw failure('source_tree_invalid', `Tree ${sha} has an invalid entry`);
      }
      return { name, mode, sha: entrySha, ref: entryRef };
    });
    if (gitObjectSha('tree', encodeGitTree(entries)) !== sha) throw failure('source_tree_hash_mismatch', `Tree ${sha} does not match its Git SHA`);
    const node = { entries, files: Number(parsed.files) || 0, bytes: Number(parsed.bytes) || 0 };
    trees.set(sha, node);
    objects.set(sha, ref);
    for (const entry of entries) if (entry.ref) objects.set(entry.sha, entry.ref);
    return node;
  }

  async function readBlob(sha, ref) {
    const bytes = await fetchVerified(ref, 'blob', sha);
    if (gitObjectSha('blob', bytes) !== sha) throw failure('source_blob_hash_mismatch', `Blob ${sha} does not match its Git SHA`);
    return bytes;
  }

  /**
   * Store a Git tree (and every subtree and blob not stored yet). `loadTree(sha)` returns entries
   * `[{ name, mode, sha }]`; `loadBlob(sha)` returns bytes. Known objects are reused unread.
   */
  async function writeGitTree(sha, { loadTree, loadBlob, publicCheck, prefix = '' }) {
    const checkPublic = publicCheck ?? !(await isPrivateLog());
    const known = trees.get(sha);
    if (known && objects.get(sha)) return { sha, ref: objects.get(sha), files: known.files, bytes: known.bytes };
    const entries = [];
    let files = 0, bytes = 0;
    for (const entry of await loadTree(sha)) {
      if (!sourcePathPolicy.validSegment(entry.name) || !MODE_RE.test(entry.mode)) throw failure('source_path_invalid', `Invalid tree entry ${prefix}${entry.name}`);
      const path = prefix + entry.name;
      if (entry.mode === TREE_MODE) {
        const sub = await writeGitTree(entry.sha, { loadTree, loadBlob, publicCheck: checkPublic, prefix: `${path}/` });
        entries.push({ ...entry, ref: sub.ref });
        files += sub.files; bytes += sub.bytes;
      } else if (entry.mode === GITLINK_MODE) {
        entries.push({ ...entry, ref: null });
      } else {
        if (checkPublic) assertPublicSourceSafe([path]);
        let ref = objects.get(entry.sha);
        if (!ref) {
          const blob = await loadBlob(entry.sha);
          if (gitObjectSha('blob', blob) !== entry.sha) throw failure('source_blob_hash_mismatch', `${path} does not match blob ${entry.sha}`);
          ref = await put(blob, 'application/octet-stream');
          objects.set(entry.sha, ref);
        }
        entries.push({ ...entry, ref });
        files += 1; bytes += ref.bytes;
      }
    }
    if (gitObjectSha('tree', encodeGitTree(entries)) !== sha) throw failure('source_tree_hash_mismatch', `Tree ${prefix || '/'} does not match ${sha}`);
    const sorted = [...entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)));
    const body = encoder.encode(JSON.stringify({ format: SOURCE_TREE_FORMAT, files, bytes, entries: sorted.map(e => [e.name, e.mode, e.sha, e.ref]) }));
    const ref = await put(body, SOURCE_TREE_MEDIA_TYPE);
    trees.set(sha, { entries: sorted, files, bytes });
    objects.set(sha, ref);
    return { sha, ref, files, bytes, body };
  }

  /** Store a flat `{ path: { bytes, mode } | { sha, mode } }` map as a Git tree. */
  async function writeFileTree(fileMap, { allowUnignored = false } = {}) {
    const isPriv = await isPrivateLog();
    const dirs = new Map([['', new Map()]]);
    const blobs = new Map();
    for (const [path, file] of fileMap) {
      if (!isPriv) assertPublicSourceSafe([path], { allowUnignored });
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (!dirs.has(dir)) {
          dirs.set(dir, new Map());
          const parent = dirs.get(parts.slice(0, i - 1).join('/'));
          if (parent.has(parts[i - 1])) throw failure('source_path_conflict', `${dir} is both a file and a directory`);
          parent.set(parts[i - 1], { dir });
        }
      }
      const parent = dirs.get(parts.slice(0, -1).join('/'));
      const name = parts.at(-1);
      if (parent.has(name)) throw failure('source_path_conflict', `${path} is both a file and a directory`);
      const sha = file.sha ?? gitObjectSha('blob', file.bytes);
      if (file.bytes) blobs.set(sha, file.bytes);
      parent.set(name, { mode: cleanFileMode(file.mode), sha });
    }
    const shaOf = new Map();
    const treeSha = dir => {
      if (shaOf.has(dir)) return shaOf.get(dir);
      const entries = [...dirs.get(dir)].map(([name, e]) => e.dir !== undefined ? { name, mode: TREE_MODE, sha: treeSha(e.dir).sha } : { name, ...e });
      const sha = gitObjectSha('tree', encodeGitTree(entries));
      shaOf.set(dir, { sha, entries });
      return shaOf.get(dir);
    };
    const bySha = new Map([...dirs.keys()].map(dir => [treeSha(dir).sha, treeSha(dir).entries]));
    return writeGitTree(treeSha('').sha, {
      loadTree: async sha => bySha.get(sha),
      loadBlob: async sha => { const b = blobs.get(sha); if (!b) throw failure('source_object_unavailable', `Blob ${sha} is not available`); return b; },
      publicCheck: false,
    });
  }

  /** Commit rows of the reducer, decoded. */
  const decodeCommit = row => {
    const raw = base64ToBytes(row.raw);
    const fields = parseGitCommit(raw);
    return {
      sha: row.sha, raw, parents: row.parents, treeSha: row.treeSha, treeRef: row.treeRef, treeHash: `cas:sha256-${row.treeHash}`,
      files: row.files, bytes: row.bytes, author: fields.author, committer: fields.committer, message: fields.message,
      ...(fields.encoding ? { encoding: fields.encoding } : {}), signed: fields.signed,
    };
  };

  async function commitOf(refOrSha) {
    const sha = SHA1_RE.test(refOrSha ?? '') ? refOrSha : (await query({ kind: 'resolve', ref: refOrSha ?? null, peel: true }))?.sha;
    if (!sha) return null;
    const [row] = (await query({ kind: 'commits', shas: [sha] }))?.commits ?? [];
    return row ? decodeCommit(row) : null;
  }

  async function tagOf(sha) {
    if (!SHA1_RE.test(sha ?? '')) return null;
    const [row] = (await query({ kind: 'tags', shas: [sha] }))?.tags ?? [];
    if (!row) return null;
    return { sha: row.sha, raw: base64ToBytes(row.raw), targetSha: row.targetSha, targetType: row.targetType };
  }

  async function requireCommit(refOrSha) {
    const commit = await commitOf(refOrSha);
    if (!commit) throw failure('source_ref_not_found', `No source commit at ${refOrSha ?? 'HEAD'}`);
    return commit;
  }

  /** Depth-first walk of a tree in path order; skips subtrees `skip(path, sha)` returns true for. */
  async function* walk(sha, ref, prefix = '') {
    const node = await readTree(sha, ref);
    for (const entry of [...node.entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)))) {
      const path = prefix + entry.name;
      if (entry.mode === TREE_MODE) yield* walk(entry.sha, entry.ref, `${path}/`);
      else yield { path, mode: entry.mode, sha: entry.sha, ref: entry.ref, bytes: entry.ref?.bytes ?? 0 };
    }
  }

  async function lookup(commit, path) {
    let node = await readTree(commit.treeSha, commit.treeRef);
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const entry = node.entries.find(e => e.name === parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) return entry;
      if (entry.mode !== TREE_MODE) return null;
      node = await readTree(entry.sha, entry.ref);
    }
    return null;
  }

  async function flatFiles(commit) {
    const files = new Map();
    if (commit) for await (const f of walk(commit.treeSha, commit.treeRef)) files.set(f.path, { mode: f.mode, sha: f.sha });
    return files;
  }

  /** The recorded outcome of an earlier request by this author (null when there is none). */
  async function request(operationId) {
    const existing = await session.operations?.get?.(operationId);
    if (existing) {
      const settled = await existing.materialized();
      if (settled?.outcome === 'rejected') return { operationId, outcome: 'rejected', rejectionCode: settled.rejectionCode };
    }
    const record = await query({ kind: 'request', author: session.identity.publicKey, operationId });
    return record ? { operationId, ...record } : null;
  }

  async function submit(operationId, input) {
    await init();
    const op = await session.submit({ ...(operationId ? { operationId } : {}), updates: [{ topic, input }] });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw failure(settled.rejectionCode ?? 'source_rejected', `Source update rejected: ${settled.rejectionCode ?? 'rejected'}`, { opId: op.id });
    }
    return op;
  }

  /** One signed `$publications` update (branch policies and routes live there, never host-side). */
  async function publications(operationId, input) {
    const op = await session.submit({ ...(operationId ? { operationId } : {}), visibility: 'public', updates: [{ topic: '$publications', input }] });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw failure(settled.rejectionCode ?? 'publications_rejected', `Branch update rejected: ${settled.rejectionCode ?? 'rejected'}`, { opId: op.id });
    }
    return { opId: op.id, accepted: true };
  }

  /**
   * Store `commits` (topologically ordered `{ raw, treeRef, treeHash, files, bytes }`) and `tags`
   * (`{ raw }`) and move `ref` to `newSha`. Chunks of 256 store first; the last chunk moves the ref.
   */
  async function push({ ref, newSha, commits = [], tags = [], expectedOldSha = null, force = false, cas = false, operationId = `source-push-${crypto.randomUUID()}` }) {
    if (ref !== undefined && !SHA1_RE.test(newSha ?? '')) throw failure('source_sha_invalid', `Invalid target SHA: ${newSha}`);
    // A retry returns the first outcome, whatever the ref did since: re-pushing would act on a
    // newer ref state the caller never saw. Callers scope ids to the ref state they read (the Git
    // remote helper names the ref's last opId), so a later A -> B -> A -> B gets a fresh id.
    const effectiveOpId = operationId;
    const recorded = await request(operationId);
    if (recorded && recorded.outcome !== 'rejected') return { ...recorded, replayed: true };
    // Only send commits and tags the repository does not hold yet.
    const missing = [];
    for (let i = 0; i < commits.length; i += 1024) {
      const shas = commits.slice(i, i + 1024).map(c => c.sha);
      const present = new Set((await query({ kind: 'has', shas }))?.present ?? []);
      missing.push(...commits.slice(i, i + 1024).filter(c => !present.has(c.sha)));
    }
    const missingTags = [];
    for (let i = 0; i < tags.length; i += 1024) {
      const shas = tags.slice(i, i + 1024).map(t => t.sha);
      const present = new Set((await query({ kind: 'has', shas }))?.present ?? []);
      missingTags.push(...tags.slice(i, i + 1024).filter(t => !present.has(t.sha)));
    }
    const wire = c => ({ sha: c.sha, raw: bytesToBase64(c.raw), treeRef: c.treeRef, treeHash: c.treeHash.replace(/^cas:sha256-/u, ''), files: c.files, bytes: c.bytes,
      ...(c.objects ? { objects: c.objects } : {}) });
    const wireTag = t => ({ sha: t.sha, raw: bytesToBase64(t.raw) });
    const chunks = [];
    for (let i = 0; i < missing.length; i += MAX_COMMITS_PER_PUSH) chunks.push(missing.slice(i, i + MAX_COMMITS_PER_PUSH));
    if (!chunks.length) chunks.push([]);
    // Storing chunks are named by their first commit, so a retry after a partial push reuses them.
    for (const chunk of chunks.slice(0, -1)) await submit(`${effectiveOpId.slice(0, 480)}#${chunk[0].sha.slice(0, 16)}`, { action: 'push', commits: chunk.map(wire) });
    const tagChunks = [];
    for (let i = 0; i < missingTags.length; i += MAX_COMMITS_PER_PUSH) tagChunks.push(missingTags.slice(i, i + MAX_COMMITS_PER_PUSH));
    for (const chunk of tagChunks.slice(0, -1)) await submit(`${effectiveOpId.slice(0, 480)}#t-${chunk[0].sha.slice(0, 16)}`, { action: 'push', tags: chunk.map(wireTag) });
    const lastTags = tagChunks.length ? tagChunks.at(-1).map(wireTag) : undefined;
    const last = await submit(effectiveOpId, {
      action: 'push',
      commits: chunks.at(-1).map(wire),
      ...(lastTags?.length ? { tags: lastTags } : {}),
      ...(ref !== undefined ? { ref, newSha, expectedOldSha, ...(force ? { force: true } : {}), ...(cas ? { cas: true } : {}) } : {}),
    });
    const record = await query({ kind: 'request', author: session.identity.publicKey, operationId: last.operationId ?? effectiveOpId });
    return { operationId: last.operationId ?? effectiveOpId, opId: last.id, ...(record ?? {}), stored: missing.length + missingTags.length };
  }

  /** Build a commit object over a stored tree. */
  async function prepareCommit(tree, { parents, message, author, committer = author }) {
    const raw = encodeGitCommitPayload({ treeSha: tree.sha, parents, author, committer, message: message.endsWith('\n') ? message : `${message}\n` });
    const objects = await takeFreshObjects();
    return { sha: gitObjectSha('commit', raw), raw, treeRef: tree.ref, files: tree.files, bytes: tree.bytes, treeHash: await treeHashOf(tree), ...(objects ? { objects } : {}) };
  }

  /**
   * Store the publication derivation of `ref`'s commit (source tree -> published tree) in public
   * CAS. The input is the commit's tree (`treeHash`); a private page salts it under its source
   * key group's current epoch, so the public node reveals nothing about private source.
   */
  async function derivation(options = {}) {
    if (await logMeta()) {
      const commit = await commitOf(options.ref ?? null);
      if (!commit) throw failure('source_ref_not_found', `This page's source has no commit at ${options.ref ?? 'its default branch'}.`);
      return { commitSha: commit.sha, treeHash: commit.treeHash, derivation: null, verifiable: false };
    }
    if (!session.cas && typeof session.extensions?.call === 'function') {
      return session.extensions.call('source.derivation', [{ ...options, topic }]);
    }
    const { ref, fn: builder = SOURCE_BUILD_FN, profile, params = {}, inputs } = options;
    const pinned = /^cas:sha256-[0-9a-f]{64}$/u.test(builder);
    const fn = pinned ? builder : `cas:sha256-${await session.cas.put(encoder.encode(builder), [], 'public')}`;
    const commit = await commitOf(ref ?? null);
    if (!commit) throw failure('source_ref_not_found', `This page's source has no commit at ${ref ?? 'its default branch'}.`);
    let salt;
    if (await isPrivateLog()) {
      const group = await sourceGroup(), epoch = session.currentEpoch(group), epochKey = epoch >= 0 ? session.epochKey(epoch, group) : null;
      if (!epochKey) throw failure('source_key_unavailable', 'This device holds no current key for the page\'s source, so it cannot salt the derivation input.');
      salt = { group, epoch, epochKey };
    }
    const drv = await putPublicationDerivation(session.cas, {
      source: commit.treeHash, fn, profile: profile ?? (pinned ? 'wasi-cas-v1' : 'external'), params,
      ...(inputs ? { inputs } : {}), ...(salt ? { salt } : {}),
    });
    return { commitSha: commit.sha, treeHash: commit.treeHash, derivation: drv.ref, verifiable: (profile ?? (pinned ? 'wasi-cas-v1' : 'external')) !== 'external' };
  }

  /** Read private releases across held key groups (`chronolog.publications.<group>`). */
  async function readPrivateReleases(filterGroup) {
    if (!(await isPrivateLog())) return [];
    const groups = filterGroup
      ? [filterGroup]
      : [...new Set(['default', ...(typeof session.groups?.list === 'function' ? (await Promise.resolve(session.groups.list()).catch(() => [])) : [])])]
          .filter(g => g === 'default' || HEX64.test(g));
    const out = [];
    for (const group of groups) {
      const state = (await session.query(`chronolog.publications.${group}`, {}).catch(() => null))?.value ?? null;
      if (!state || typeof state !== 'object') continue;
      for (const [name, entry] of Object.entries(state.branches ?? {})) {
        if (entry?.current) out.push({ group, branch: name, revision: entry.revision ?? entry.current.revision ?? 0, current: entry.current, policy: entry.policy ?? null });
      }
    }
    return out;
  }

  /**
   * The served release's provenance against `ref` (default branch, or explicit `branch`):
   * `source` is the commit tree its derivation names, and `drift` is true when that is not `ref`'s
   * tree (null when the release names no derivation, or its node or salt key is not on this device).
   * Checks both public `$publications` and encrypted `chronolog.publications.<group>` releases,
   * preferring an encrypted release over a generic boot shell (`shell.mjs`).
   */
  async function publication(options = {}) {
    if (await logMeta()) return logPublication(options);
    if (!session.cas && typeof session.extensions?.call === 'function') {
      return session.extensions.call('source.publication', [{ ...options, topic }]);
    }
    const { ref, branch, group: requestedGroup } = options;
    const pubState = (await session.query('$publications', branch ? { branch } : {}))?.value ?? null;
    const resolvedBranch = branch ?? pubState?.branch ?? pubState?.defaultBranch ?? 'main';
    const commit = await commitOf(ref ?? (branch ? `refs/heads/${branch}` : null));
    const head = commit ? { commitSha: commit.sha, treeHash: commit.treeHash } : null;

    const pubCurrent = pubState?.current ?? null;
    const isGenericShell = Boolean(pubCurrent?.files?.some(f => f?.path === 'shell.mjs'));
    const privateReleases = await readPrivateReleases(requestedGroup);
    // Prefer a private release when: explicitly scoped to a group, `$publications` has no release
    // for this branch, or `$publications` holds only the generic two-layer boot shell.
    const matchingPrivate = privateReleases
      .filter(r => r.branch === resolvedBranch)
      .sort((a, b) => (a.group === 'default' ? 1 : 0) - (b.group === 'default' ? 1 : 0) || (b.current.timestampMs ?? 0) - (a.current.timestampMs ?? 0))[0] ?? null;
    const usePrivate = Boolean(matchingPrivate && (requestedGroup || !pubCurrent || isGenericShell));
    const current = usePrivate ? matchingPrivate.current : (requestedGroup ? null : pubCurrent);
    const visibility = usePrivate ? 'private' : 'public';
    const releaseGroup = usePrivate ? matchingPrivate.group : undefined;

    if (!current) return { branch: resolvedBranch, published: null, head, source: null, drift: head !== null };
    const published = {
      branch: current.branch ?? resolvedBranch,
      revision: current.revision,
      opId: current.opId,
      treeRoot: current.treeRoot ?? null,
      derivation: current.derivation ?? null,
      signer: current.claim?.signer ?? null,
      visibility,
      ...(releaseGroup ? { group: releaseGroup } : {}),
    };
    if (!current.derivation) return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'no_derivation' };
    const node = await session.cas.get(parseCasRef(current.derivation), 'public');
    if (!node) return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'derivation_unavailable' };
    const drv = decodeDerivationNode(node.bytes);
    published.build = { fn: drv.fn, profile: drv.profile, verifiable: drv.verifiable,
      ...(drv.verifiable ? {} : { note: 'external build: trusted on its claim only; re-derivation is impossible (a custom build.mjs or no pinned builder)' }) };
    const input = drv.inputs.find(i => i.name === 'source');
    if (!input) return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'no_source_input' };
    let source;
    try {
      source = 'salted' in input ? await openSaltedDerivationInput(input, (group, epoch) => session.epochKey(epoch, group)) : input.ref;
    } catch {
      return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'source_key_unavailable' };
    }
    return { branch: resolvedBranch, published, head, source, drift: head === null || source !== head.treeHash };
  }

  /** The page log's published branches, with each branch's private release (on a private page) beside its public one. */
  async function logBranches() {
    const listed = await ownerCall('branches.list');
    const meta = await logMeta();
    const privateReleases = new Map();
    if (meta?.privateLog) {
      const byGroup = (await ownerCall('privatePub.list').catch(() => null))?.publicationsByGroup ?? {};
      for (const [group, state] of Object.entries(byGroup)) {
        for (const [name, entry] of Object.entries(state?.branches ?? {})) {
          const existing = privateReleases.get(name);
          if (entry?.current && (!existing || (existing.group === 'default' && group !== 'default'))) privateReleases.set(name, { group, entry });
        }
      }
    }
    return { listed, privateReleases };
  }
  const logPublished = (name, release, privateRelease) => privateRelease
    ? { branch: name, revision: privateRelease.entry.revision ?? 0, treeRoot: privateRelease.entry.current.treeRoot ?? null, derivation: null, visibility: 'private', group: privateRelease.group }
    : release?.treeRoot ? { branch: name, treeRoot: release.treeRoot, derivation: null, visibility: 'public' } : null;
  async function logPublication({ ref, branch } = {}) {
    const { listed, privateReleases } = await logBranches();
    const resolvedBranch = branch ?? listed.defaultBranch ?? 'main';
    const commit = await commitOf(ref ?? (branch ? `refs/heads/${branch}` : null));
    const head = commit ? { commitSha: commit.sha, treeHash: commit.treeHash } : null;
    const published = logPublished(resolvedBranch, listed.branches.find(b => b.name === resolvedBranch), privateReleases.get(resolvedBranch));
    if (!published) return { branch: resolvedBranch, published: null, head, source: null, drift: head !== null };
    return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'no_derivation' };
  }

  async function treeHashOf(tree) {
    if (tree.body) return `cas:sha256-${computeBlobDagHash(tree.body)}`;
    return `cas:sha256-${computeBlobDagHash(await fetchVerified(tree.ref, 'tree', tree.sha))}`;
  }

  return Object.freeze({
    get privateLog() { return cachedPrivateLog === true; },
    isPrivateLog,
    get cas() { return logKnown ? null : publicCas; },
    /** The public CAS a build is recorded in (null on a page log: its releases name no derivation). */
    buildCas: async () => ((await logMeta()) ? null : publicCas),
    init,
    initialized: () => syncBound() ?? false,
    isInitialized: isBound,
    summary: async () => ({ ...await query({ kind: 'summary' }), initialized: await isBound() }),

    /** `{ defaultBranch, refs: [{ name, sha, opId? }], cursor }`, 256 per page. */
    refs: ({ prefix, cursor, limit } = {}) => query({ kind: 'refs', ...(prefix ? { prefix } : {}), ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) }),
    resolve: async (ref, { peel = false } = {}) => (await query({ kind: 'resolve', ref: ref ?? null, ...(peel ? { peel: true } : {}) }))?.sha ?? null,
    getCommit: commitOf,
    getTag: tagOf,
    derivation,
    publication,
    /** List published branches & policies from `$publications` and encrypted `chronolog.publications.<group>` together with source branch heads. */
    async branches() {
      if (await logMeta()) {
        const { listed, privateReleases } = await logBranches();
        const heads = new Map();
        let next;
        do {
          const page = await query({ kind: 'refs', prefix: 'refs/heads/', ...(next ? { cursor: next } : {}) });
          for (const r of page?.refs ?? []) heads.set(r.name.slice('refs/heads/'.length), r.sha);
          next = page?.cursor;
        } while (next);
        const released = new Map(listed.branches.map(b => [b.name, b]));
        const names = [...new Set([...released.keys(), ...privateReleases.keys(), ...heads.keys()])].sort();
        return {
          defaultBranch: listed.defaultBranch ?? 'main',
          routes: listed.routes ?? {},
          branches: names.map(name => ({
            name,
            sourceSha: heads.get(name) ?? null,
            published: logPublished(name, released.get(name), privateReleases.get(name)),
            policy: released.get(name)?.policy ?? null,
          })),
        };
      }
      const pub = (await session.query('$publications', { kind: 'branches' }))?.value ?? { defaultBranch: 'main', branches: [], routes: {} };
      const privateReleases = await readPrivateReleases();
      const privMap = new Map();
      for (const r of privateReleases) {
        const existing = privMap.get(r.branch);
        if (!existing || (existing.group === 'default' && r.group !== 'default')) privMap.set(r.branch, r);
      }
      const sourceRefs = new Map();
      let cursor;
      do {
        const page = await query({ kind: 'refs', prefix: 'refs/heads/', ...(cursor ? { cursor } : {}) });
        for (const r of page?.refs ?? []) sourceRefs.set(r.name.slice('refs/heads/'.length), r.sha);
        cursor = page?.cursor;
      } while (cursor);
      const pubMap = new Map((pub.branches ?? []).map(b => [b.name, b]));
      const names = [...new Set([...pubMap.keys(), ...privMap.keys(), ...sourceRefs.keys()])].sort();
      return {
        defaultBranch: pub.defaultBranch ?? 'main',
        routes: pub.routes ?? {},
        branches: names.map(name => {
          const b = pubMap.get(name) ?? null;
          const p = privMap.get(name) ?? null;
          const isShell = Boolean(b?.current?.files?.some(f => f?.path === 'shell.mjs'));
          const usePriv = Boolean(p && (!b?.current || isShell));
          return {
            name,
            sourceSha: sourceRefs.get(name) ?? null,
            published: usePriv
              ? { revision: p.revision, opId: p.current.opId, timestampMs: p.current.timestampMs, derivation: p.current.derivation ?? null, treeRoot: p.current.treeRoot ?? null, visibility: 'private', group: p.group }
              : (b?.current ? { revision: b.revision, opId: b.current.opId, timestampMs: b.current.timestampMs, derivation: b.current.derivation ?? null, treeRoot: b.current.treeRoot ?? null, visibility: 'public' } : null),
            policy: b?.policy ?? p?.policy ?? null,
          };
        }),
      };
    },
    /** All verified regular files of `ref` (skipping symlinks & submodules): `Map<path, { mode, bytes }>`. */
    async readAllFiles(ref) {
      const commit = await requireCommit(ref);
      const out = new Map();
      for await (const f of walk(commit.treeSha, commit.treeRef)) {
        if (f.mode === '120000' || f.mode === GITLINK_MODE) continue;
        out.set(f.path, { mode: f.mode, bytes: await readBlob(f.sha, f.ref) });
      }
      return { commit, files: out };
    },
    has: async shas => (await query({ kind: 'has', shas }))?.present ?? [],

    /** `{ head, commits, cursor }` newest first; at most 256 per page. */
    async log({ ref, limit = 32, cursor } = {}) {
      const page = await query({ kind: 'log', ...(ref ? { ref } : {}), limit: Math.min(limit, MAX_SOURCE_PAGE), ...(cursor ? { cursor } : {}) });
      return { head: page?.head ?? null, commits: (page?.commits ?? []).map(decodeCommit), cursor: page?.cursor ?? null };
    },

    /** Files of `ref` in path order: `{ commitSha, treeSha, treeHash, files: [{ path, mode, sha, bytes }], cursor }`. */
    async tree(ref, { cursor, limit = 1000 } = {}) {
      const commit = await commitOf(ref);
      if (!commit) return { commitSha: null, treeSha: null, treeHash: null, files: [], cursor: null };
      const files = [];
      let next = null;
      for await (const file of walk(commit.treeSha, commit.treeRef)) {
        if (cursor && compareBytes(file.path, cursor) <= 0) continue;
        if (files.length === Math.min(limit, 10_000)) { next = files.at(-1).path; break; }
        files.push({ path: file.path, mode: file.mode, sha: file.sha, bytes: file.bytes });
      }
      return { commitSha: commit.sha, treeSha: commit.treeSha, treeHash: commit.treeHash, files, cursor: next };
    },

    /** One file's verified bytes at `ref`. */
    async read(ref, path) {
      const normalized = normalizeSourcePath(path);
      const commit = await requireCommit(ref);
      const entry = await lookup(commit, normalized);
      if (!entry || entry.mode === TREE_MODE || entry.mode === GITLINK_MODE) throw failure('source_file_not_found', `${normalized} is not a file at ${commit.sha.slice(0, 10)}`);
      return { path: normalized, commitSha: commit.sha, mode: entry.mode, sha: entry.sha, bytes: await readBlob(entry.sha, entry.ref) };
    },

    /** Changed paths between two commits (`base` defaults to `head`'s first parent), paginated by path. */
    async diff(base, head, { cursor, limit = 1000 } = {}) {
      const headCommit = await requireCommit(head);
      const baseCommit = base ? await requireCommit(base) : headCommit.parents[0] ? await requireCommit(headCommit.parents[0]) : null;
      const changes = [];
      let next = null;
      const emit = change => {
        if (next || (cursor && compareBytes(change.path, cursor) <= 0)) return;
        if (changes.length === Math.min(limit, 10_000)) { next = changes.at(-1).path; return; }
        changes.push(change);
      };
      const entriesOf = async (sha, ref) => sha ? new Map((await readTree(sha, ref)).entries.map(e => [e.name, e])) : new Map();
      const compare = async (a, b, prefix) => {
        if (next || (a?.sha && a.sha === b?.sha)) return;
        const left = await entriesOf(a?.sha, a?.ref), right = await entriesOf(b?.sha, b?.ref);
        const key = name => treeSortKey(left.get(name) ?? right.get(name));
        for (const name of [...new Set([...left.keys(), ...right.keys()])].sort((a, b) => compareBytes(key(a), key(b)))) {
          const x = left.get(name), y = right.get(name), path = prefix + name;
          const xDir = x?.mode === TREE_MODE, yDir = y?.mode === TREE_MODE;
          if (xDir || yDir) await compare(xDir ? x : null, yDir ? y : null, `${path}/`);
          const xf = xDir ? null : x, yf = yDir ? null : y;
          if (xf && !yf) emit({ path, status: 'deleted', oldSha: xf.sha, oldMode: xf.mode });
          else if (!xf && yf) emit({ path, status: 'added', newSha: yf.sha, newMode: yf.mode, bytes: yf.ref?.bytes ?? 0 });
          else if (xf && yf && (xf.sha !== yf.sha || xf.mode !== yf.mode)) emit({ path, status: 'modified', oldSha: xf.sha, newSha: yf.sha, oldMode: xf.mode, newMode: yf.mode });
        }
      };
      await compare(baseCommit ? { sha: baseCommit.treeSha, ref: baseCommit.treeRef } : null, { sha: headCommit.treeSha, ref: headCommit.treeRef }, '');
      return { baseSha: baseCommit?.sha ?? null, headSha: headCommit.sha, changes, cursor: next };
    },

    /**
     * Commit a patch (`{ path: string | bytes | null }`, null deletes) or a full `files` map on top
     * of `ref`. A retry with the same `operationId` returns the first outcome without rebuilding.
     */
    async commit({ patch, files, fileModes = {}, ref, message = 'Update source', author = defaultGitIdentity(), committer = author,
      expectedOldSha, force = false, allowUnignored = false, skipIfUnchanged = false, operationId = `source-commit-${crypto.randomUUID()}` } = {}) {
      const recorded = await request(operationId);
      if (recorded && recorded.outcome !== 'rejected') return { ...recorded, replayed: true };
      const summary = await query({ kind: 'summary' });
      const normalizedRef = ref ? (ref.startsWith('refs/') ? ref : `refs/heads/${ref}`) : `refs/heads/${summary?.defaultBranch || 'main'}`;
      const base = expectedOldSha !== undefined ? expectedOldSha : await this.resolve(normalizedRef, { peel: true });
      const baseCommit = base ? await requireCommit(base) : null;
      const next = patch ? await flatFiles(baseCommit) : new Map();
      for (const [rawPath, content] of Object.entries(patch ?? files ?? {})) {
        const path = normalizeSourcePath(rawPath);
        if (content === null || content === undefined) { next.delete(path); continue; }
        next.set(path, { bytes: asBytes(content), mode: fileModes[path] ?? next.get(path)?.mode });
      }
      for (const [rawPath, mode] of Object.entries(fileModes)) {
        const path = normalizeSourcePath(rawPath);
        if (next.has(path)) next.set(path, { ...next.get(path), mode });
      }
      const tree = await writeFileTree(next, { allowUnignored });
      if (skipIfUnchanged && baseCommit && baseCommit.treeSha === tree.sha) {
        return { operationId, ref: normalizedRef, sha: baseCommit.sha, outcome: 'unchanged', conflictRef: null, commitSha: baseCommit.sha, treeSha: baseCommit.treeSha, treeHash: baseCommit.treeHash };
      }
      const prepared = await prepareCommit(tree, { parents: baseCommit ? [baseCommit.sha] : [], message, author, committer });
      const result = await push({ ref: normalizedRef, newSha: prepared.sha, commits: [prepared], expectedOldSha: base ?? null, force, operationId });
      return { ...result, commitSha: prepared.sha, treeSha: tree.sha, treeHash: prepared.treeHash };
    },

    /**
     * Import Git commits (topological order, `{ raw }` bodies whose trees `loadTree` / `loadBlob`
     * read from a local object database) and optional annotated `tags` and move `ref`. Hashes are
     * verified on the way in; parent commits already in the repository seed known objects so new
     * branches upload only changed files.
     */
    async importGit({ ref, newSha, commits = [], tags = [], expectedOldSha = null, force = false, cas = false, allowUnignored = false, operationId, loadTree, loadBlob }) {
      const present = new Set(await (async () => {
        const out = [];
        for (let i = 0; i < commits.length; i += 1024) out.push(...await this.has(commits.slice(i, i + 1024).map(c => c.sha)));
        return out;
      })());
      // Seed known trees/blobs from expectedOldSha and any already-remote parent commits of the pushed range.
      const seedCommits = new Set();
      if (expectedOldSha) seedCommits.add(expectedOldSha);
      const incomingShas = new Set(commits.map(c => c.sha).filter(Boolean));
      for (const commit of commits) {
        if (commit.sha && present.has(commit.sha)) continue;
        const fields = parseGitCommit(commit.raw);
        for (const p of fields.parents) if (!incomingShas.has(p) || present.has(p)) seedCommits.add(p);
      }
      for (const seedSha of seedCommits) {
        if (seedCommits.size > 16) break;
        const c = await commitOf(seedSha).catch(() => null);
        if (c) await flatFiles(c).catch(() => null);
      }
      const isPriv = await isPrivateLog();
      const prepared = [];
      for (const commit of commits) {
        const sha = gitObjectSha('commit', commit.raw);
        if (commit.sha && sha !== commit.sha) throw failure('source_commit_hash_mismatch', `Commit ${commit.sha} does not hash to its id`);
        if (present.has(sha)) continue;
        const fields = parseGitCommit(commit.raw);
        let tree;
        try {
          tree = await writeGitTree(fields.treeSha, { loadTree, loadBlob, publicCheck: !isPriv && !allowUnignored });
        } catch (error) {
          if (error?.code === 'source_secret_blocked') {
            throw failure(error.code, `Commit ${sha.slice(0, 10)}: ${error.message}`, { commitSha: sha, paths: error.paths });
          }
          throw error;
        }
        const objects = await takeFreshObjects();
        prepared.push({ sha, raw: commit.raw, treeRef: tree.ref, files: tree.files, bytes: tree.bytes, treeHash: await treeHashOf(tree), ...(objects ? { objects } : {}) });
      }
      const preparedTags = [];
      for (const tag of tags) {
        const sha = gitObjectSha('tag', tag.raw);
        if (tag.sha && sha !== tag.sha) throw failure('source_tag_hash_mismatch', `Tag ${tag.sha} does not hash to its id`);
        preparedTags.push({ sha, raw: tag.raw });
      }
      return push({ ref, newSha, commits: prepared, tags: preparedTags, expectedOldSha, force, cas, operationId });
    },

    /**
     * Export the objects reachable from `tips` and not from `exclude` (commits newest last) to
     * `write(type, sha, body)`, verifying every object. `skip(sha)` / `has(shas)` skip objects the
     * target already holds (commits, trees, blobs and annotated tags).
     */
    async exportGit({ tips, exclude = [], write, skip = () => false, has }) {
      const checkHas = async shas => {
        const uniq = [...new Set(shas)].filter(s => !skip(s));
        if (!uniq.length || typeof has !== 'function') return new Set();
        const found = await has(uniq);
        return found instanceof Set ? found : new Set(found);
      };
      const excluded = new Set();
      const seen = new Set();
      const order = [];
      const tagObjects = [];
      const visitCommit = async sha => {
        const stack = [[sha, false]];
        while (stack.length) {
          const [cur, expanded] = stack.pop();
          if (expanded) { order.push(cur); continue; }
          if (seen.has(cur) || excluded.has(cur) || skip(cur)) continue;
          if ((await checkHas([cur])).has(cur)) { excluded.add(cur); continue; }
          seen.add(cur);
          const commit = await requireCommit(cur);
          stack.push([cur, true]);
          for (const parent of [...commit.parents].reverse()) stack.push([parent, false]);
        }
      };
      for (const sha of exclude) if (await commitOf(sha)) excluded.add(sha);
      for (const tip of tips) {
        let cur = tip;
        for (let depth = 0; depth < 8 && cur; depth++) {
          const tag = await tagOf(cur);
          if (!tag) break;
          if (!skip(tag.sha) && !(await checkHas([tag.sha])).has(tag.sha)) tagObjects.push(tag);
          cur = tag.targetType === 'commit' || tag.targetType === 'tag' ? tag.targetSha : null;
        }
        if (cur) await visitCommit(cur);
      }
      const written = new Set();
      const writeTree = async (sha, ref) => {
        if (written.has(sha) || skip(sha)) return;
        if ((await checkHas([sha])).has(sha)) { written.add(sha); return; }
        written.add(sha);
        const node = await readTree(sha, ref);
        const childHeld = await checkHas(node.entries.filter(e => e.mode !== GITLINK_MODE).map(e => e.sha));
        for (const entry of node.entries) {
          if (entry.mode === GITLINK_MODE || childHeld.has(entry.sha)) continue;
          if (entry.mode === TREE_MODE) await writeTree(entry.sha, entry.ref);
          else if (!written.has(entry.sha) && !skip(entry.sha)) {
            written.add(entry.sha);
            await write('blob', entry.sha, await readBlob(entry.sha, entry.ref));
          }
        }
        await write('tree', sha, encodeGitTree(node.entries));
      };
      for (const sha of order) {
        const commit = await requireCommit(sha);
        if (gitObjectSha('commit', commit.raw) !== sha) throw failure('source_commit_hash_mismatch', `Commit ${sha} does not hash to its id`);
        await writeTree(commit.treeSha, commit.treeRef);
        await write('commit', sha, commit.raw);
      }
      for (const tag of tagObjects.reverse()) {
        if (gitObjectSha('tag', tag.raw) !== tag.sha) throw failure('source_tag_hash_mismatch', `Tag ${tag.sha} does not hash to its id`);
        await write('tag', tag.sha, tag.raw);
      }
      return { commits: order.length, tags: tagObjects.length };
    },

    push,
    request,
    async deleteRef({ ref, expectedOldSha, operationId }) {
      await submit(operationId, { action: 'deleteRef', ref, ...(expectedOldSha ? { expectedOldSha } : {}) });
      return { ref, deleted: true };
    },
    async setDefaultBranch(branch, { operationId } = {}) { await submit(operationId, { action: 'setDefaultBranch', branch }); },
    /**
     * Set a published branch's `$publications` policy (who reads and writes it, e.g.
     * `{ read: { mode: 'restricted', groups: ['github-team:acme/eng'] } }`). The reducer decides
     * who may: administrators for anything, a branch writer for its label and description only.
     */
    async configureBranch(branch, policy, { operationId } = {}) {
      if (await logMeta()) return { ...(await ownerCall('branches.setPolicy', [branch, policy])), accepted: true };
      return publications(operationId, { action: 'configureBranch', branch, policy });
    },
    /** Route `target` (`account:<id>`, `pk:<hex>`, `invite:<id>`, `link:<id>`) to `branch` at the page address, or clear it (`branch: null`). */
    async route(target, branch, { operationId } = {}) {
      if (await logMeta()) return { ...(await ownerCall('branches.route', [target, branch])), accepted: true };
      return publications(operationId, branch === null ? { action: 'deleteRoute', target } : { action: 'setRoute', target, branch });
    },
    /** Record the mirror remote (credentials, query and fragment are stripped first). */
    async setMirror({ url, lastSha, operationId } = {}) {
      await submit(operationId, { action: 'setMirror', url: url === null ? null : redactGitRemoteUrl(url), ...(lastSha ? { lastSha } : {}) });
    },
    /** Read upstream template/remote metadata from `tendril.json` and `refs/remotes/upstream/<branch>`. */
    async upstream({ ref } = {}) {
      if (!(await isBound())) return null;
      const head = await commitOf(ref ?? null);
      let manifest = null;
      if (head) {
        try {
          const entry = await readTreePath(head.treeSha, head.treeRef, 'tendril.json');
          if (entry && entry.mode !== TREE_MODE) {
            manifest = JSON.parse(decoder.decode(await readBlob(entry.sha, entry.ref)));
          }
        } catch { /* optional manifest */ }
      }
      const raw = manifest?.upstream && typeof manifest.upstream === 'object' ? manifest.upstream : null;
      const url = raw?.url || manifest?.upstreamUrl || null;
      if (!url) return null;
      const branch = typeof raw?.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main';
      const trackedRefSha = (await query({ kind: 'resolve', ref: `refs/remotes/upstream/${branch}` }))?.sha ?? null;
      return {
        name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'upstream',
        url: redactGitRemoteUrl(url),
        ...(typeof raw?.logId === 'string' && /^[0-9a-f]{64}$/u.test(raw.logId) ? { logId: raw.logId } : {}),
        ...(typeof raw?.manifestHash === 'string' && /^[0-9a-f]{64}$/u.test(raw.manifestHash) ? { manifestHash: raw.manifestHash } : {}),
        branch,
        baseCommitSha: trackedRefSha || (typeof raw?.baseCommitSha === 'string' && /^[0-9a-f]{40}$/u.test(raw.baseCommitSha) ? raw.baseCommitSha : null),
        baseReleaseRev: Number.isInteger(raw?.baseReleaseRev) ? raw.baseReleaseRev : null,
        baseTreeRoot: typeof raw?.baseTreeRoot === 'string' ? raw.baseTreeRoot : null,
        policy: raw?.policy === 'auto-ff' || raw?.policy === 'manual' ? raw.policy : 'prompt',
        ...(Array.isArray(raw?.trustedSigners) ? { trustedSigners: raw.trustedSigners.filter(s => typeof s === 'string') } : {}),
      };
    },
    /** True when `ancestorSha` is reachable from `descendantSha` by walking commit parents. */
    async isAncestor(ancestorSha, descendantSha, { maxDepth = 512 } = {}) {
      if (!ancestorSha || !descendantSha) return false;
      if (ancestorSha === descendantSha) return true;
      const visited = new Set([descendantSha]);
      const queue = [descendantSha];
      let steps = 0;
      while (queue.length && steps < maxDepth) {
        const cur = queue.shift();
        steps++;
        const commit = await commitOf(cur);
        if (!commit) continue;
        for (const parent of commit.parents ?? []) {
          if (parent === ancestorSha) return true;
          if (!visited.has(parent)) {
            visited.add(parent);
            queue.push(parent);
          }
        }
      }
      return false;
    },
    /** Classify local branch vs upstream base/tip: `{ status, localSha, baseSha, ahead, behind }`. */
    async divergence({ branch = 'main', baseSha = null, upstreamSha = null, maxDepth = 256 } = {}) {
      const localSha = (await query({ kind: 'resolve', ref: `refs/heads/${branch}` }))?.sha ?? null;
      const effectiveBase = baseSha ?? (await query({ kind: 'resolve', ref: `refs/remotes/upstream/${branch}` }))?.sha ?? null;
      if (!localSha) return { status: 'untracked', localSha: null, baseSha: effectiveBase, ahead: 0, behind: upstreamSha ? 1 : 0 };
      if (upstreamSha && localSha === upstreamSha) return { status: 'up-to-date', localSha, baseSha: effectiveBase, ahead: 0, behind: 0 };
      if (!effectiveBase) return { status: upstreamSha ? 'diverged' : 'untracked', localSha, baseSha: null, ahead: 1, behind: upstreamSha ? 1 : 0 };
      if (localSha === effectiveBase) {
        return { status: upstreamSha && upstreamSha !== localSha ? 'fast-forward' : 'up-to-date', localSha, baseSha: effectiveBase, ahead: 0, behind: upstreamSha && upstreamSha !== localSha ? 1 : 0 };
      }
      // Count local commits since effectiveBase (BFS bounded by maxDepth).
      let ahead = 0;
      let reachesBase = false;
      const visited = new Set([localSha]);
      const queue = [localSha];
      while (queue.length && visited.size <= maxDepth) {
        const cur = queue.shift();
        if (cur === effectiveBase) { reachesBase = true; continue; }
        ahead++;
        const commit = await commitOf(cur);
        if (!commit) continue;
        for (const parent of commit.parents ?? []) {
          if (parent === effectiveBase) { reachesBase = true; continue; }
          if (!visited.has(parent)) { visited.add(parent); queue.push(parent); }
        }
      }
      if (!reachesBase) return { status: 'diverged', localSha, baseSha: effectiveBase, ahead: Math.max(1, ahead), behind: upstreamSha ? 1 : 0 };
      if (upstreamSha && upstreamSha !== effectiveBase) {
        return { status: ahead === 0 ? 'fast-forward' : 'diverged', localSha, baseSha: effectiveBase, ahead, behind: 1 };
      }
      return { status: 'up-to-date', localSha, baseSha: effectiveBase, ahead, behind: 0 };
    },
  });
}

/**
 * A `session.content` source over a public CAS mirror (`/_tendril/cas`), so read-only visitors can
 * read a public page's source without a connected peer. The content layer verifies every blob.
 */
export function casMirrorContentSource(mirror, { maxBytes = 16 * 1024 * 1024 } = {}) {
  const cache = boundedMap(64);
  const load = async hash => {
    if (cache.has(hash)) return cache.get(hash);
    const nodes = await mirror.fetchSubgraph(hash, { maxNodes: 512, maxBytes });
    const { ContentAddressedStore, MemoryBytesStore, readBlobDag } = await import('@chronolog/peer-session/kernel');
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    for (const node of nodes) await cas.putRaw(node.hash, node.bytes, 'public');
    const bytes = await readBlobDag(cas, hash, 'public', { maxBytes }).catch(() => null);
    cache.set(hash, bytes);
    return bytes;
  };
  return {
    manifest: async () => null,
    chunk: async () => null,
    async blobInfo(hash) { const bytes = await load(hash); return bytes ? { hash, bytes: bytes.byteLength } : null; },
    async blobChunk(hash, index) { const bytes = await load(hash); return bytes ? bytes.subarray(index * CONTENT_CHUNK_BYTES, (index + 1) * CONTENT_CHUNK_BYTES) : null; },
  };
}

/**
 * Owner-side extensions for native agents (`createApplicationOwner(session, { extensions })`).
 * Keeps raw epoch keys inside the owner while letting attached CLI/Git processes put/get public
 * CAS nodes, compute salted source derivations, verify provenance, and read one signed `$publications` op.
 */
export function createSourceOwnerExtensions(session) {
  const actions = {
    async 'cas.put'(bytes, links = [], partition = 'public') {
      if (partition !== 'public') throw failure('CAS_PARTITION_FORBIDDEN', 'Only public CAS nodes may be written through owner extensions.');
      return session.cas.put(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), links, 'public');
    },
    async 'cas.get'(hash, partition = 'public') {
      if (partition !== 'public') throw failure('CAS_PARTITION_FORBIDDEN', 'Only public CAS nodes may be read through owner extensions.');
      return session.cas.get(hash, 'public');
    },
    async 'cas.has'(hash, partition = 'public') {
      if (partition !== 'public') throw failure('CAS_PARTITION_FORBIDDEN', 'Only public CAS nodes may be queried through owner extensions.');
      return session.cas.has(hash, 'public');
    },
    async 'source.meta'() {
      return {
        privateLog: Boolean(session.genesis?.privateLog),
        paranoid: Boolean(session.topic?.('$admission')?.paranoid),
      };
    },
    async 'source.derivation'(opts = {}) {
      return createSourceRepo(session, opts?.topic ? { topic: opts.topic } : {}).derivation(opts);
    },
    async 'source.publication'(opts = {}) {
      return createSourceRepo(session, opts?.topic ? { topic: opts.topic } : {}).publication(opts);
    },
    async 'publication.publicOp'(opId) {
      if (typeof opId !== 'string' || !/^[0-9a-f]{64}$/u.test(opId)) throw failure('PUBLICATION_OP_ID_INVALID', 'Expected a 64-hex publication operation id.');
      const { bytesToHex, decodeSignedOperation, operationIdDigest } = await import('@chronolog/peer-session');
      // One fact by id, never the whole log: publishing stays O(1) however long the history is.
      const facts = typeof session.exportFactsById === 'function' ? await session.exportFactsById('public', [opId]) : await session.exportFacts();
      return facts.publicOps.find(raw => bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes)) === opId) ?? null;
    },
  };
  return Object.freeze({
    async call(name, args = []) {
      const action = actions[name];
      if (!action) throw failure('EXTENSION_UNKNOWN', `Unknown extension ${name}`);
      return action(...args);
    },
  });
}
