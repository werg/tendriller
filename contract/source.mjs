// Self-hosted Git source repository of a Tendriller page (`chronolog/source`).
//
// One storage layer: the reducer keeps commits (exact Git objects whose SHA-1 it verifies),
// parents, refs and request records in SQL; every tree and file lives in `session.content`
// (public blobs on public pages, convergent-encrypted content on private ones). Trees are Git's
// own Merkle structure, one content blob per directory, so readers verify each directory and file
// against the Git SHAs the commit names and unchanged subtrees are never stored twice.
//
// `createSourceRepo(session)` is the single interface for the CLI, `git-remote-tendril`, hosted and
// stdio MCP and the browser kit, over a page log session whose owner serves `source.meta|init`
// and `branches.*` (session/log-source.mjs). It works in Node, browsers, Workers and hosted MCP
// (zero `node:*`).
import { contentResourceHashes, encodeGitCommitPayload, openContentList, parseCasRef, readBlobDag, sha1Bytes } from '@chronolog/peer-session/kernel';
import { hexToBytes } from './codec.mjs';
import { principalIdOf } from './principal.mjs';
import { upstreamLayers } from './source-layers.mjs';

/** @typedef {import('./source-types.mjs').SourceSession} SourceSession */
/** @typedef {import('./source-types.mjs').PageManifest} PageManifest */
/** @typedef {import('./source-types.mjs').PageSources} PageSources */
/** @typedef {import('./source-types.mjs').GitObjectType} GitObjectType */
/** @typedef {import('./source-types.mjs').GitTreeEntry} GitTreeEntry */
/** @typedef {import('./source-types.mjs').ParsedGitCommit} ParsedGitCommit */
/** @typedef {import('./source-types.mjs').SourceContentRef} SourceContentRef */
/** @typedef {import('./source-types.mjs').SourceObjectRef} SourceObjectRef */
/** @typedef {import('./source-types.mjs').SourceCommit} SourceCommit */
/** @typedef {import('./source-types.mjs').SourcePushResult} SourcePushResult */
/** @typedef {import('./source-types.mjs').MergeReview} MergeReview */
/** @typedef {import('./source-types.mjs').SourceRepo} SourceRepo */
/** @typedef {import('./source-types.mjs').SourcePublished} SourcePublished */
/** @typedef {import('./source-types.mjs').SourcePublication} SourcePublication */
/** @typedef {import('./source-types.mjs').SourceState} SourceState */
/** @typedef {import('./source-types.mjs').SourceApprovalStatus} SourceApprovalStatus */
/** @typedef {import('./source-types.mjs').SourceRefs} SourceRefs */
/** @import { ApprovalRule, Approver, GitIdentity } from '@chronolog/peer-session' */
/** @import { ApprovalObject } from '@chronolog/peer-session/approval' */
/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @import { PrivateReleasesState } from './private-publication.mjs' */
/** @import { PreparedCommit, SourceOwnerAnswers, SourceQueryAnswers, SourceCommitRow, SourceTreeEntry, SourceTreeNode, StoredTree } from './source-types.mjs' */
/** @typedef {PrivateReleasesState['branches'][string]} PrivateReleaseEntry */
/** A file to commit: new bytes, or a blob the base commit holds. @typedef {{ readonly mode?: string, readonly bytes: Uint8Array, readonly sha?: undefined } | { readonly mode?: string, readonly sha: string, readonly bytes?: undefined }} SourceFile */
/** @typedef {{ readonly dir: string } | { readonly mode: string, readonly sha: string }} DirectoryEntry */
/**
 * What a caught value may carry (`catch` gives `unknown`).
 * @typedef {{ readonly code?: string, readonly message?: string, readonly paths?: readonly string[] } | null | undefined} Caught
 */

export const SOURCE_TOPIC = 'source';
export const SOURCE_FORMAT = 'chronolog-source/v2';
export const SOURCE_TREE_FORMAT = 'chronolog-source-tree/v2';
export const SOURCE_TREE_MEDIA_TYPE = 'application/vnd.chronolog.source-tree+json';
export const PAGE_MANIFEST_FILE = 'tendril.json';
export const PAGE_MANIFEST_FORMAT = 'tendriller-page/v1';
/** The reducer's per-operation commit bound; longer pushes are split into storing chunks. */
export const MAX_COMMITS_PER_PUSH = 64;
export const MAX_SOURCE_PAGE = 256;
/** The program a page log binds its `source` topic to. */
export const SOURCE_BINDING = Object.freeze({ module: 'chronolog/source', export: 'sourceRepo' });

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });
const NAME_RE = /^[a-z][a-z0-9-]{0,47}$/u;
const SHA1_RE = /^[0-9a-f]{40}$/u;
const MODE_RE = /^(?:100644|100755|100664|120000|40000|160000)$/u;
const TREE_MODE = '40000';
const GITLINK_MODE = '160000';
/** The reference of a directory: its content list. */
const DIRECTORY_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u;
const HEX = '0123456789abcdef';

/**
 * A coded error; `extra` adds what the caller needs to act on it.
 * @param {string} code @param {string} [message] @param {Record<string, unknown>} [extra]
 */
const failure = (code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
/** The loader of an import that brought none. @param {string} type @returns {(sha: string) => Promise<never>} */
const notGiven = type => async sha => { throw failure('source_object_unavailable', `The import has no ${type} ${sha} and no way to load it`); };
/** @param {Uint8Array} bytes */
const toHex = bytes => { let out = ''; for (const b of bytes) out += HEX[b >>> 4] + HEX[b & 15]; return out; };
/** @param {readonly Uint8Array[]} parts */
const concat = parts => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
};
/** @param {string | Uint8Array | ArrayBuffer} value */
const asBytes = value => typeof value === 'string' ? encoder.encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);

/** @param {Uint8Array} bytes */
export function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
/** @param {string} text @returns {Uint8Array} */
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
  /**
   * Whether one tree-entry name is allowed.
   * @param {string} name
   */
  validSegment(name) {
    if (typeof name !== 'string' || name.length === 0 || encoder.encode(name).byteLength > 255) return false;
    if (name === '.' || name === '..' || name === '__proto__' || /^\.git[. ]*$/iu.test(name) || /^git~\d+$/iu.test(name)) return false;
    return !/[\u0000-\u001f\u007f/\\]/u.test(name);
  },
  /** @param {string} path @returns {boolean} */
  isSecret(path) { return SECRET_FILE_PATTERNS.some(re => re.test(path)); },
  /** @param {string} path @returns {boolean} */
  isIgnored(path) {
    const segments = path.split('/');
    return segments.some(seg => DEFAULT_SOURCE_IGNORE.includes(seg) || seg.startsWith('.env')) || this.isSecret(path);
  },
});

/**
 * Canonical relative path (leading slashes dropped) or a `source_path_invalid` error.
 * @param {string} raw
 */
export function normalizeSourcePath(raw) {
  const path = String(raw ?? '').replace(/^\/+/u, '');
  const segments = path.split('/');
  if (!path || encoder.encode(path).byteLength > sourcePathPolicy.maxPathBytes || segments.length > sourcePathPolicy.maxDepth ||
      !segments.every(seg => sourcePathPolicy.validSegment(seg))) {
    throw failure('source_path_invalid', `Invalid source path: ${JSON.stringify(String(raw ?? '').slice(0, 200))}`);
  }
  return path;
}

/** @param {string} rawPath */
export function isIgnoredSourcePath(rawPath) {
  return sourcePathPolicy.isIgnored(String(rawPath ?? '').replace(/^\/+/u, ''));
}

/**
 * Fail closed if secret-like paths appear in a public source tree unless explicitly bypassed.
 * @param {Iterable<string>} paths @param {{ readonly allowUnignored?: boolean }} [options]
 */
export function assertPublicSourceSafe(paths, { allowUnignored = false } = {}) {
  if (allowUnignored) return;
  const blocked = [...paths].filter(path => sourcePathPolicy.isSecret(path));
  if (blocked.length) {
    throw failure('source_secret_blocked', `Refusing to publish sensitive or ignored paths to public source: ${blocked.join(', ')}`, { paths: blocked });
  }
}

/**
 * Validate declarative `tendril.json` (`format: "tendriller-page/v1"`).
 * @param {unknown} manifest
 * @returns {PageManifest}
 */
export function validatePageManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('tendril.json must be a JSON object.');
  const value = /** @type {Record<string, unknown>} */ (manifest);
  if (value.format !== PAGE_MANIFEST_FORMAT) throw new Error(`tendril.json requires "format": "${PAGE_MANIFEST_FORMAT}".`);
  if (typeof value.name !== 'string' || !NAME_RE.test(value.name)) throw new Error('tendril.json "name" must be lowercase letters, digits and dashes (1-48 chars).');
  const entry = value.entry ?? 'page.mjs';
  const html = value.html ?? 'index.html';
  const worker = value.worker ?? null;
  if (typeof entry !== 'string' || !entry.length) throw new Error('tendril.json "entry" must be a relative file path.');
  if (typeof html !== 'string' || !html.length) throw new Error('tendril.json "html" must be a relative file path.');
  const workerIsConfig = worker !== null && typeof worker === 'object' && !Array.isArray(worker);
  if (worker !== null && !workerIsConfig && (typeof worker !== 'string' || !worker.length)) {
    throw new Error('tendril.json "worker" must be a relative file path, a worker options object, or null.');
  }
  const reducers = value.reducers ?? {};
  if (typeof reducers !== 'object' || Array.isArray(reducers)) throw new Error('tendril.json "reducers" must be an object mapping topic -> module path or spec.');
  const modules = value.modules ?? [];
  if (!Array.isArray(modules) || modules.some(m => typeof m !== 'string' || !m.length)) {
    throw new Error('tendril.json "modules" must be an array of relative file or directory paths.');
  }
  const copy = value.copy ?? [];
  if (!Array.isArray(copy) || copy.some(c => typeof c !== 'string' || !c.length)) {
    throw new Error('tendril.json "copy" must be an array of relative file paths.');
  }
  if (value.compactPage !== undefined && typeof value.compactPage !== 'boolean') {
    throw new TypeError('tendril.json "compactPage" must be a boolean.');
  }
  if (value.sharedRuntime !== undefined && typeof value.sharedRuntime !== 'boolean') {
    throw new TypeError('tendril.json "sharedRuntime" must be a boolean.');
  }
  if (value.sharedRuntime === true && value.compactPage === true) {
    throw new TypeError('tendril.json "sharedRuntime" requires splitting; remove "compactPage".');
  }
  return Object.freeze({
    format: PAGE_MANIFEST_FORMAT,
    name: value.name,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : value.name,
    description: typeof value.description === 'string' ? value.description.trim() : '',
    entry: normalizeSourcePath(entry),
    html: normalizeSourcePath(html),
    worker: workerIsConfig ? Object.freeze({ .../** @type {Record<string, unknown>} */ (worker) }) : worker ? normalizeSourcePath(/** @type {string} */ (worker)) : null,
    reducers: Object.freeze({ .../** @type {Record<string, unknown>} */ (reducers) }),
    ...(modules.length ? { modules: Object.freeze(modules.map(m => normalizeSourcePath(m))) } : {}),
    ...(copy.length ? { copy: Object.freeze(copy.map(c => normalizeSourcePath(c))) } : {}),
    ...(value.publication !== undefined ? { publication: value.publication } : {}),
    ...(value.sharedRuntime === true ? { sharedRuntime: true } : {}),
    ...(value.compactPage === true ? { compactPage: true } : {}),
    ...(value.groups && typeof value.groups === 'object' && !Array.isArray(value.groups) ? { groups: value.groups } : {}),
    ...(value.sandbox === false || (value.sandbox && typeof value.sandbox === 'object' && !Array.isArray(value.sandbox)) ? { sandbox: value.sandbox } : {}),
    ...(value.configuration && typeof value.configuration === 'object' && !Array.isArray(value.configuration) ? { configuration: Object.freeze({ ...value.configuration }) } : {}),
    ...(value.sources !== undefined ? { sources: value.sources } : {}),
    ...(value.icon ? { icon: String(value.icon) } : {}),
    ...(value.themeColor ? { themeColor: String(value.themeColor) } : {}),
    ...(value.kit ? { kit: String(value.kit) } : {}),
    ...(value.starter && typeof value.starter === 'object' ? { starter: value.starter } : {}),
    ...(value.upstreamUrl ? { upstreamUrl: String(value.upstreamUrl) } : {}),
    // A list: the pages this one builds on (contract/source-layers.mjs). An object: the older template upstream
    ...(Array.isArray(value.upstream) ? { upstream: upstreamLayers(value) }
      : value.upstream && typeof value.upstream === 'object' ? { upstream: Object.freeze(/** @type {import('./source-types.mjs').TemplateUpstream} */ ({ ...value.upstream })) } : {}),
  });
}

/**
 * A Git remote URL without credentials, query or fragment (safe to keep on the log or print).
 * @param {string} raw
 */
export function redactGitRemoteUrl(raw) {
  const text = String(raw ?? '').trim();
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)/iu.exec(text);
  if (!match) return text.replace(/[?#].*$/su, '');
  return match[1] + match[2].replace(/^.*@/su, '') + match[3];
}

// ---- Git objects -------------------------------------------------------------------------------

/** @param {Partial<GitIdentity>} [options] @returns {GitIdentity} */
export function defaultGitIdentity({ name = 'Tendriller Agent', email = 'agent@tendriller.local', timestampSec = Math.floor(Date.now() / 1000), tzOffset = '+0000' } = {}) {
  return { name, email, timestampSec, tzOffset };
}

/**
 * Git object id (SHA-1 hex) of a raw object body.
 * @param {GitObjectType} type @param {Uint8Array} body
 */
export function gitObjectSha(type, body) {
  return toHex(sha1Bytes(concat([encoder.encode(`${type} ${body.byteLength}\0`), body])));
}

/** @param {{ readonly mode: string, readonly name: string }} entry */
const treeSortKey = entry => entry.mode === TREE_MODE ? `${entry.name}/` : entry.name;
/** @param {string} a @param {string} b */
const compareBytes = (a, b) => {
  const x = encoder.encode(a), y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
};

/**
 * Raw Git tree object body for `[{ name, mode, sha }]` in Git's canonical entry order.
 * @param {readonly GitTreeEntry[]} entries
 */
export function encodeGitTree(entries) {
  const sorted = [...entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)));
  return concat(sorted.flatMap(e => [encoder.encode(`${e.mode} ${e.name}\0`), hexToBytes(e.sha)]));
}

/**
 * Entries of a raw Git tree object body. Names must be UTF-8 and satisfy the path policy.
 * @param {Uint8Array} body
 * @returns {GitTreeEntry[]}
 */
export function decodeGitTree(body) {
  /** @type {GitTreeEntry[]} */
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

/** @param {string} text @returns {GitIdentity | null} */
function parseIdentity(text) {
  const m = /^(.*) <([^<>]*)> (\d+) ([+-]\d{4})$/u.exec(text);
  return m ? { name: m[1], email: m[2], timestampSec: Number(m[3]), tzOffset: m[4] } : null;
}

/**
 * Decode a raw Git commit body into its fields; `headers` keeps every header line verbatim.
 * @param {Uint8Array} raw
 * @returns {ParsedGitCommit}
 */
export function parseGitCommit(raw) {
  const split = raw.findIndex((b, i) => b === 10 && raw[i + 1] === 10);
  if (split < 0) throw failure('source_commit_invalid', 'Malformed Git commit object');
  const headerText = decoder.decode(raw.subarray(0, split));
  /** @type {[string, string][]} */
  const headers = [];
  for (const line of headerText.split('\n')) {
    if (line.startsWith(' ') && headers.length) headers[headers.length - 1][1] += `\n${line.slice(1)}`;
    else { const at = line.indexOf(' '); headers.push([line.slice(0, at), line.slice(at + 1)]); }
  }
  /** @param {string} key */
  const field = key => headers.find(([k]) => k === key)?.[1];
  const treeSha = field('tree');
  if (!treeSha) throw failure('source_commit_invalid', 'Malformed Git commit object');
  return {
    treeSha,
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

/** @param {string | undefined} mode */
function cleanFileMode(mode) {
  const value = mode ?? '100644';
  if (value !== '100644' && value !== '100755' && value !== '120000') throw failure('source_mode_invalid', `Unsupported file mode ${value}`);
  return value;
}

/**
 * A bounded map from Git SHAs (oldest entries evicted first).
 * @template V
 * @param {number} limit
 */
function boundedMap(limit) {
  /** @type {Map<string, V>} */
  const map = new Map();
  return {
    /** @param {string} key */
    get: key => map.get(key),
    /** @param {string} key */
    has: key => map.has(key),
    /** @param {string} key @param {V} value */
    set(key, value) { map.delete(key); map.set(key, value); if (map.size > limit) map.delete(/** @type {string} */ (map.keys().next().value)); },
  };
}

const SOURCE_CAS_CONCURRENCY = 16;
/** Most objects, and bytes, one `source.put` call carries (the owner puts each call on the host together). */
const PUT_BATCH_OBJECTS = 1024;
const PUT_BATCH_BYTES = 4 * 1024 * 1024;

/**
 * Runs at most `limit` jobs at a time, in order.
 * @param {number} [limit]
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>}
 */
function createLimiter(limit = SOURCE_CAS_CONCURRENCY) {
  let active = 0;
  /** @type {(() => void)[]} */
  const queue = [];
  const next = () => {
    while (active < limit && queue.length > 0) {
      active += 1;
      queue.shift()?.();
    }
  };
  return fn => new Promise((resolve, reject) => {
    queue.push(() => {
      Promise.resolve().then(fn).then(
        val => { active -= 1; next(); resolve(val); },
        err => { active -= 1; next(); reject(err); },
      );
    });
    next();
  });
}

/**
 * The text of the content list `ref` (a directory of a source tree, the file list of a drive
 * write). `nodes` gets nodes of the list and `text` the content the list's text reference names.
 * `check` throws unless the list links all of `hashes`, those the reader takes from the text.
 * @param {string} ref
 * @param {{
 *   readonly nodes: (hashes: readonly string[]) => Promise<readonly import('@chronolog/peer-session/kernel').CasNode[]>,
 *   readonly text: (ref: unknown) => Promise<Uint8Array>,
 * }} load
 * @returns {Promise<{ readonly bytes: Uint8Array, readonly check: (hashes: Iterable<string>) => void }>}
 */
export async function readContentList(ref, { nodes, text }) {
  /** @type {Map<string, import('@chronolog/peer-session/kernel').CasNode>} */
  const held = new Map();
  for (;;) {
    /** @type {string[]} */
    let wanted = [];
    let list;
    try {
      // `openContentList` asks without waiting: a level it asks for that is not held is fetched, then it starts over
      list = openContentList(parseCasRef(ref), hashes => {
        wanted = hashes.filter(hash => !held.has(hash));
        if (wanted.length) throw new Error('not held yet');
        return hashes.map(hash => /** @type {import('@chronolog/peer-session/kernel').CasNode} */ (held.get(hash)));
      });
    } catch (error) {
      if (!wanted.length) throw error;
      const got = await nodes(wanted);
      wanted.forEach((hash, i) => held.set(hash, got[i]));
      continue;
    }
    return { bytes: await text(list.text), check: list.check };
  }
}

/**
 * A directory of a source tree: its text, checked against its content list.
 * @param {string} ref @param {Parameters<typeof readContentList>[1]} load
 */
export async function readDirectoryText(ref, load) {
  if (!DIRECTORY_REF_RE.test(ref)) throw failure('source_tree_invalid', 'Not a source directory');
  const { bytes, check } = await readContentList(ref, load);
  /** @type {{ format?: unknown, entries?: unknown, files?: unknown, bytes?: unknown }} */
  let parsed;
  try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw failure('source_tree_invalid', 'Not a source tree'); }
  if (parsed?.format !== SOURCE_TREE_FORMAT || !Array.isArray(parsed.entries)) throw failure('source_tree_invalid', 'Not a source tree');
  check(contentResourceHashes(parsed.entries.map(entry => (Array.isArray(entry) ? entry[3] : null))));
  return { bytes, parsed };
}

/** @type {WeakMap<import('./source-types.mjs').SourceLogApp, { readonly wanted: Set<string>, readonly done: Promise<void> }>} */
const gathering = new WeakMap();
/**
 * Fetch the named nodes, in one request with those asked for at the same moment: the folders of one
 * level of a tree are read side by side.
 * @param {import('./source-types.mjs').SourceLogApp} app @param {readonly string[]} hashes
 */
async function fetchTogether(app, hashes) {
  const absent = [];
  for (const hash of hashes) if (!(await app.cas.get(hash))) absent.push(hash);
  if (!absent.length) return;
  let next = gathering.get(app);
  if (!next) {
    const wanted = new Set();
    const done = new Promise(resolve => setTimeout(resolve, 0)).then(async () => {
      gathering.delete(app);
      await app.session.fetchContent([...wanted], undefined, { links: false });
    });
    next = { wanted, done };
    gathering.set(app, next);
  }
  for (const hash of absent) next.wanted.add(hash);
  await next.done;
}

/**
 * What an owner answers to `source.tree`: the text of the source directory `ref`, a content list: its nodes and its text are fetched as this
 * device lacks them, never what the list links besides.
 * @param {import('./source-types.mjs').SourceLogApp} app
 * @param {string} ref
 */
export async function readSourceTreeText(app, ref) {
  const missing = (/** @type {string} */ hash) => failure('source_object_unavailable', `${hash} is not available from this device or the page's log.`);
  const { bytes } = await readDirectoryText(ref, {
    nodes: async hashes => {
      await fetchTogether(app, hashes);
      return Promise.all(hashes.map(async hash => {
        const node = await app.cas.get(hash);
        if (!node) throw missing(hash);
        return node;
      }));
    },
    text: async text => {
      await fetchTogether(app, contentResourceHashes([text]));
      const held = await app.content.get(/** @type {Parameters<import('./source-types.mjs').SourceLogApp['content']['get']>[0]} */ (text));
      if (!held) throw missing(ref);
      return held;
    },
  });
  return bytes;
}

/**
 * Every regular file of a public source tree (`treeHash`, `cas:sha256-…`) read from CAS alone, each
 * directory and file verified against its Git SHA: `Map<path, { mode, bytes }>`. A verifier needs
 * no session for this (symlinks and submodules are skipped: a page build reads neither).
 * @param {ContentAddressedStore} cas
 * @param {string} treeHash
 * @returns {Promise<Map<string, { readonly mode: string, readonly bytes: Uint8Array }>>}
 */
export async function readPublicSourceTree(cas, treeHash) {
  /** @type {Map<string, { readonly mode: string, readonly bytes: Uint8Array }>} */
  const files = new Map();
  const runLimited = createLimiter(SOURCE_CAS_CONCURRENCY);
  const unavailable = (/** @type {string} */ what, /** @type {string} */ hash) =>
    failure('source_object_unavailable', `${what} ${hash} is not in public CAS.`, { hash });
  /** @param {string} hash @param {string} what */
  const get = (hash, what) => runLimited(async () => {
    const bytes = await readBlobDag(cas, hash, 'public');
    if (!bytes) throw unavailable(what, hash);
    return bytes;
  });
  /** @param {string} ref @param {string} prefix */
  const directory = (ref, prefix) => readDirectoryText(ref, {
    nodes: hashes => Promise.all(hashes.map(hash => runLimited(async () => {
      const node = await cas.get(hash, 'public');
      if (!node) throw unavailable(`Directory ${prefix || '/'}:`, hash);
      return node;
    }))),
    text: text => {
      const { visibility, hash } = /** @type {{ visibility?: unknown, hash?: string }} */ (text ?? {});
      if (visibility !== 'public' || !hash) throw failure('source_object_private', `${prefix || '/'} is not public content.`);
      return get(hash, `Directory ${prefix || '/'}:`);
    },
  });
  /** @param {string} ref @param {string} prefix @param {string | null} sha @returns {Promise<void>} */
  const visit = async (ref, prefix, sha) => {
    const { parsed } = await directory(ref, prefix);
    const entries = /** @type {[string, string, string, any][]} */ (parsed.entries);
    for (const [name, mode, entrySha] of entries) {
      if (!sourcePathPolicy.validSegment(name) || !MODE_RE.test(mode ?? '') || !SHA1_RE.test(entrySha ?? '')) throw failure('source_tree_invalid', 'Invalid source tree entry');
    }
    if (sha !== null && gitObjectSha('tree', encodeGitTree(entries.map(([n, m, h]) => ({ name: n, mode: m, sha: h })))) !== sha) {
      throw failure('source_hash_mismatch', `${prefix} does not match its Git SHA`);
    }
    await Promise.all(entries.map(async ([name, mode, entrySha, entryRef]) => {
      const path = prefix + name;
      if (mode === GITLINK_MODE || mode === '120000') return;
      if (mode === TREE_MODE) return visit(entryRef, `${path}/`, entrySha);
      if (entryRef?.visibility !== 'public' || !/^[0-9a-f]{64}$/u.test(entryRef?.hash ?? '')) throw failure('source_object_private', `${path} is not public content.`);
      const bytes = await get(entryRef.hash, path);
      if (gitObjectSha('blob', bytes) !== entrySha) throw failure('source_hash_mismatch', `${path} does not match its Git SHA`);
      files.set(path, { mode, bytes });
    }));
  };
  await visit(treeHash, '', null);
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The page's Git repository. Every listing is paginated; tree and file reads verify bytes against
 * the Git SHAs of the commit, so a peer or mirror serving content cannot alter it.
 * @param {SourceSession} session
 * @param {{ readonly topic?: string }} [options]
 * @returns {SourceRepo}
 */
export function createSourceRepo(session, { topic = SOURCE_TOPIC } = {}) {
  /** This device's principal id as the log records `tx.author`, in 64-char hex. A page read without signing in has none. */
  const self = () => {
    const id = /** @type {{ readonly id?: unknown }} */ (session).id ?? /** @type {{ readonly id?: unknown }} */ (session.identity)?.id;
    if (typeof id === 'string' && id.length === 64) return id;
    const key = session.publicKeyHex ?? session.identity?.publicKey;
    if (!key) throw failure('source_identity_required', 'This session reads the page without a device key.');
    const hex = typeof key === 'string' ? key : toHex(key);
    return principalIdOf(hex) ?? hex;
  };
  if (!session?.content || typeof session.query !== 'function' || typeof session.extensions?.call !== 'function') {
    throw failure('source_session_invalid', 'createSourceRepo needs a page log session with content and its owner (source.meta).');
  }
  /** By tree SHA. @type {ReturnType<typeof boundedMap<SourceTreeNode>>} */
  const trees = boundedMap(4096);
  /** Blobs and trees, by Git SHA. @type {ReturnType<typeof boundedMap<SourceObjectRef>>} */
  const objects = boundedMap(262_144);

  // The page's owner answers for the repository's binding (`source.meta|init`,
  // session/log-source.mjs) and its published branches (`branches.*`, the log's releases, routes
  // and read policies); releases on the log name no derivation.
  /**
   * @template {keyof SourceOwnerAnswers} K
   * @param {K} name @param {readonly unknown[]} [args]
   * @returns {Promise<SourceOwnerAnswers[K]>}
   */
  const ownerCall = (name, args = []) => /** @type {Promise<SourceOwnerAnswers[K]>} */ (session.extensions.call(name, args));
  /** @type {Promise<SourceState> | null} */
  let metaRead = null;
  /** @type {SourceState | null} */
  let meta = null;
  const sourceMeta = async () => {
    metaRead ??= ownerCall('source.meta', [topic]).then(value => {
      if (value?.log !== true || typeof value.privateLog !== 'boolean') throw failure('source_session_invalid', 'This session\'s owner does not serve a page log\'s source (source.meta).');
      return (meta = value);
    }, error => { metaRead = null; throw error; });
    return metaRead;
  };
  // Unknown is never public: a failed read must not turn private source into public content.
  const isPrivateLog = async () => {
    try { return (await sourceMeta()).privateLog; }
    catch (error) { throw failure('source_visibility_unknown', `Cannot tell whether this page's source is private (${/** @type {Caught} */ (error)?.message ?? error}); refusing to store it.`); }
  };
  let bound = false;
  const isBound = async () => {
    if (!bound) bound = (await ownerCall('source.meta', [topic]))?.bound === true;
    return bound;
  };
  /** What an unbound page answers. @type {Partial<SourceQueryAnswers>} */
  const EMPTY = { summary: { format: SOURCE_FORMAT, defaultBranch: 'main', head: null, refCount: 0, commitCount: 0, mirror: null },
    refs: { defaultBranch: 'main', refs: [], cursor: null }, log: { head: null, commits: [], cursor: null }, commits: { commits: [] }, tags: { tags: [] }, has: { present: [] } };
  /**
   * @template {keyof SourceQueryAnswers} K
   * @param {{ readonly kind: K, readonly [field: string]: unknown }} input
   * @returns {Promise<SourceQueryAnswers[K]>}
   */
  const query = async input => {
    const answer = (await isBound()) ? await session.query(topic, input) : EMPTY[input.kind];
    return /** @type {SourceQueryAnswers[K]} */ (answer ?? null);
  };
  /**
   * Bind the `source` topic (the page owner's `source.init`; a device that may `bind`).
   * @returns {ReturnType<SourceRepo['init']>}
   */
  async function init() {
    if (await isBound()) return { topic, bound: true, created: false };
    const done = await ownerCall('source.init', [topic]);
    bound = true;
    return done;
  }
  /**
   * Store trees and files (`[{ bytes, mediaType }]`) as the page's content, in order: the page's
   * owner stores each batch and puts it on the host together (`source.put`,
   * session/log-source.mjs), so a commit costs a few content requests, not one per object.
   * @param {readonly { readonly bytes: Uint8Array, readonly mediaType: string }[]} items
   */
  async function putObjects(items) {
    /** @type {SourceObjectRef[]} */
    const refs = [];
    for (let at = 0; at < items.length;) {
      let size = 0, end = at;
      while (end < items.length && end - at < PUT_BATCH_OBJECTS && (end === at || size + items[end].bytes.byteLength <= PUT_BATCH_BYTES)) size += items[end++].bytes.byteLength;
      const stored = await ownerCall('source.put', [topic, items.slice(at, end)]);
      if (!Array.isArray(stored) || stored.length !== end - at) throw failure('source_put_failed', 'The page\'s owner did not store the source objects.');
      refs.push(...stored);
      at = end;
    }
    return refs;
  }


  /** @param {string} what @param {string} sha @param {unknown} [cause] */
  const notAvailable = (what, sha, cause) => failure('source_object_unavailable', `${what} is not available from this device or the page's log yet.`, { sha, ...(cause ? { cause } : {}) });

  /**
   * A directory of the tree, verified against its Git tree SHA. The page's owner reads its
   * content list (`source.tree`).
   * @param {string} sha @param {SourceObjectRef | null | undefined} ref @param {string} [path] its folder, for what is said of it
   * @returns {Promise<SourceTreeNode>}
   */
  async function readTree(sha, ref, path = '') {
    const cached = trees.get(sha);
    if (cached) return cached;
    const what = path ? `The folder ${path}` : 'The top folder';
    let bytes;
    try { bytes = /** @type {Uint8Array} */ (await ownerCall('source.tree', [topic, String(ref)])); }
    catch (cause) { throw notAvailable(what, sha, cause); }
    let parsed;
    try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw failure('source_tree_invalid', `${what} is not a source tree`); }
    /** @type {SourceTreeEntry[]} */
    const entries = parsed.entries.map((/** @type {unknown} */ item) => {
      const [name, mode, entrySha, entryRef] = Array.isArray(item) ? item : [];
      if (!sourcePathPolicy.validSegment(name) || !MODE_RE.test(mode ?? '') || !SHA1_RE.test(entrySha ?? '') ||
          (mode === GITLINK_MODE ? entryRef !== null : mode === TREE_MODE ? !DIRECTORY_REF_RE.test(entryRef ?? '') : !entryRef || typeof entryRef !== 'object')) {
        throw failure('source_tree_invalid', `Tree ${sha} has an invalid entry`);
      }
      return { name, mode, sha: entrySha, ref: entryRef };
    });
    if (gitObjectSha('tree', encodeGitTree(entries)) !== sha) throw failure('source_tree_hash_mismatch', `Tree ${sha} does not match its Git SHA`);
    const node = { entries, files: Number(parsed.files) || 0, bytes: Number(parsed.bytes) || 0 };
    trees.set(sha, node);
    if (ref) objects.set(sha, ref);
    for (const entry of entries) if (entry.ref) objects.set(entry.sha, entry.ref);
    return node;
  }

  /** The bytes a file's reference states; a directory's and a submodule's state none. @param {SourceObjectRef | null | undefined} ref */
  const sizeOf = ref => ref && typeof ref === 'object' ? ref.bytes : 0;

  /** @param {string} sha @param {SourceObjectRef | null | undefined} ref @param {string} path */
  async function readBlob(sha, ref, path) {
    let bytes = null, cause;
    if (ref && typeof ref === 'object') try { bytes = await session.content.get(ref); } catch (error) { cause = error; }
    if (!bytes) throw notAvailable(path, sha, cause);
    if (gitObjectSha('blob', bytes) !== sha) throw failure('source_blob_hash_mismatch', `${path} does not match blob ${sha}`);
    return bytes;
  }

  /**
   * Store a Git tree and every subtree and blob not stored yet. Every tree is read and checked
   * (names, modes, its Git SHA, public paths) and every blob checked against its SHA before
   * anything is stored; then the blobs go out in batches, and the trees level by level from the
   * leaves up, each level once the refs it names are known (`putObjects`). Tree bodies are encoded
   * sorted, bit for bit deterministic.
   * @param {string} rootSha
   * @param {{ loadTree(sha: string): Promise<readonly GitTreeEntry[]>, loadBlob(sha: string): Promise<Uint8Array>, publicCheck?: boolean }} source
   * @returns {Promise<StoredTree>}
   */
  async function writeGitTree(rootSha, { loadTree, loadBlob, publicCheck }) {
    const checkPublic = publicCheck ?? !(await isPrivateLog());
    // What this write knows by Git SHA: a tree `{ ref, files, bytes }`, a blob `{ ref }`. Held here,
    // not in the bounded caches, which a large import could evict mid-write
    /** @type {Map<string, { readonly ref: SourceObjectRef, readonly files?: number, readonly bytes?: number }>} */
    const known = new Map();
    /** @param {string} sha */
    const knownTree = sha => {
      if (known.has(sha)) return true;
      const tree = trees.get(sha), ref = objects.get(sha);
      if (!tree || !ref) return false;
      known.set(sha, { ref, files: tree.files, bytes: tree.bytes });
      return true;
    };
    /** By tree SHA. @type {Map<string, { readonly entries: readonly GitTreeEntry[] }>} */
    const pending = new Map();
    /** Blob SHA to path. @type {Map<string, string>} */
    const blobs = new Map();
    /** @param {string} sha @param {string} prefix @returns {Promise<void>} */
    const visit = async (sha, prefix) => {
      if (knownTree(sha) || pending.has(sha)) return;
      const entries = await loadTree(sha);
      if (knownTree(sha) || pending.has(sha)) return;
      for (const entry of entries) {
        if (!sourcePathPolicy.validSegment(entry.name) || !MODE_RE.test(entry.mode)) throw failure('source_path_invalid', `Invalid tree entry ${prefix}${entry.name}`);
        if (entry.mode !== TREE_MODE && entry.mode !== GITLINK_MODE && checkPublic) assertPublicSourceSafe([prefix + entry.name]);
      }
      if (gitObjectSha('tree', encodeGitTree(entries)) !== sha) throw failure('source_tree_hash_mismatch', `Tree ${prefix || '/'} does not match ${sha}`);
      pending.set(sha, { entries });
      for (const entry of entries) {
        if (entry.mode === TREE_MODE || entry.mode === GITLINK_MODE || known.has(entry.sha) || blobs.has(entry.sha)) continue;
        const ref = objects.get(entry.sha);
        if (ref) known.set(entry.sha, { ref });
        else blobs.set(entry.sha, prefix + entry.name);
      }
      await Promise.all(entries.filter(entry => entry.mode === TREE_MODE).map(entry => visit(entry.sha, `${prefix}${entry.name}/`)));
    };
    await visit(rootSha, '');

    const runLimited = createLimiter(SOURCE_CAS_CONCURRENCY);
    const blobItems = await Promise.all([...blobs].map(([sha, path]) => runLimited(async () => {
      const bytes = await loadBlob(sha);
      if (gitObjectSha('blob', bytes) !== sha) throw failure('source_blob_hash_mismatch', `${path} does not match blob ${sha}`);
      return { sha, bytes, mediaType: 'application/octet-stream' };
    })));
    const blobRefs = await putObjects(blobItems);
    blobItems.forEach((item, i) => { known.set(item.sha, { ref: blobRefs[i] }); objects.set(item.sha, blobRefs[i]); });

    while (pending.size > 0) {
      const ready = [...pending].filter(([, { entries }]) => entries.every(e => e.mode !== TREE_MODE || known.has(e.sha)));
      if (ready.length === 0) throw failure('source_tree_invalid', 'A tree names a subtree that never resolves');
      const items = ready.map(([sha, { entries }]) => {
        let files = 0, bytes = 0;
        const resolved = entries.map(entry => {
          if (entry.mode === GITLINK_MODE) return { ...entry, ref: null };
          // Every blob was stored above, and `ready` waits for the subtrees, which bring their size along
          const held = /** @type {{ readonly ref: SourceObjectRef, readonly files?: number, readonly bytes?: number }} */ (known.get(entry.sha));
          const { ref, files: subFiles = 1, bytes: subBytes = /** @type {SourceContentRef} */ (ref).bytes } = held;
          files += subFiles; bytes += subBytes;
          return { ...entry, ref };
        });
        const sorted = resolved.sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)));
        const encoded = encoder.encode(JSON.stringify({ format: SOURCE_TREE_FORMAT, files, bytes, entries: sorted.map(e => [e.name, e.mode, e.sha, e.ref]) }));
        return { sha, entries: sorted, files, bytes, encoded };
      });
      // Each directory's text, and the content list that links it and all it names: the owner answers its reference
      const refs = await putObjects(items.map(item => ({ bytes: item.encoded, mediaType: SOURCE_TREE_MEDIA_TYPE, names: item.entries.map(e => e.ref) })));
      items.forEach((item, i) => {
        known.set(item.sha, { ref: refs[i], files: item.files, bytes: item.bytes });
        trees.set(item.sha, { entries: item.entries, files: item.files, bytes: item.bytes });
        objects.set(item.sha, refs[i]);
        pending.delete(item.sha);
      });
    }
    const root = /** @type {{ readonly ref: SourceObjectRef, readonly files: number, readonly bytes: number }} */ (known.get(rootSha));
    return { sha: rootSha, ref: /** @type {string} */ (root.ref), files: root.files, bytes: root.bytes };
  }

  /**
   * Store a flat `{ path: { bytes, mode } | { sha, mode } }` map as a Git tree.
   * @param {ReadonlyMap<string, SourceFile>} fileMap @param {{ allowUnignored?: boolean }} [options]
   */
  async function writeFileTree(fileMap, { allowUnignored = false } = {}) {
    const isPriv = await isPrivateLog();
    /** @type {Map<string, Map<string, DirectoryEntry>>} */
    const dirs = new Map([['', new Map()]]);
    /** Every directory is made before what it holds. @param {string} dir */
    const entriesOf = dir => /** @type {Map<string, DirectoryEntry>} */ (dirs.get(dir));
    /** @type {Map<string, Uint8Array>} */
    const blobs = new Map();
    for (const [path, file] of fileMap) {
      if (!isPriv) assertPublicSourceSafe([path], { allowUnignored });
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (!dirs.has(dir)) {
          dirs.set(dir, new Map());
          const parent = entriesOf(parts.slice(0, i - 1).join('/'));
          if (parent.has(parts[i - 1])) throw failure('source_path_conflict', `${dir} is both a file and a directory`);
          parent.set(parts[i - 1], { dir });
        }
      }
      const parent = entriesOf(parts.slice(0, -1).join('/'));
      const name = parts[parts.length - 1];
      if (parent.has(name)) throw failure('source_path_conflict', `${path} is both a file and a directory`);
      const sha = file.sha === undefined ? gitObjectSha('blob', file.bytes) : file.sha;
      if (file.bytes) blobs.set(sha, file.bytes);
      parent.set(name, { mode: cleanFileMode(file.mode), sha });
    }
    /** @type {Map<string, { readonly sha: string, readonly entries: readonly GitTreeEntry[] }>} */
    const shaOf = new Map();
    /** @param {string} dir @returns {{ readonly sha: string, readonly entries: readonly GitTreeEntry[] }} */
    const treeSha = dir => {
      const held = shaOf.get(dir);
      if (held) return held;
      /** @type {GitTreeEntry[]} */
      const entries = [...entriesOf(dir)].map(([name, e]) => 'dir' in e ? { name, mode: TREE_MODE, sha: treeSha(e.dir).sha } : { name, ...e });
      const sha = gitObjectSha('tree', encodeGitTree(entries));
      const tree = { sha, entries };
      shaOf.set(dir, tree);
      return tree;
    };
    const bySha = new Map([...dirs.keys()].map(dir => [treeSha(dir).sha, treeSha(dir).entries]));
    return writeGitTree(treeSha('').sha, {
      loadTree: async sha => /** @type {readonly GitTreeEntry[]} */ (bySha.get(sha)),
      loadBlob: async sha => { const b = blobs.get(sha); if (!b) throw failure('source_object_unavailable', `Blob ${sha} is not available`); return b; },
      publicCheck: false,
    });
  }

  /** Commit rows of the reducer, decoded. @param {SourceCommitRow} row @returns {SourceCommit} */
  const decodeCommit = row => {
    const raw = base64ToBytes(row.raw);
    const fields = parseGitCommit(raw);
    return {
      sha: row.sha, raw, parents: row.parents, treeSha: row.treeSha, treeRef: row.treeRef, treeHash: `cas:sha256-${row.treeHash}`,
      files: row.files, bytes: row.bytes, author: fields.author, committer: fields.committer, message: fields.message,
      ...(fields.encoding ? { encoding: fields.encoding } : {}), signed: fields.signed,
    };
  };

  /** @param {string | null} [refOrSha] */
  async function commitOf(refOrSha) {
    const sha = SHA1_RE.test(refOrSha ?? '') ? refOrSha : (await query({ kind: 'resolve', ref: refOrSha ?? null, peel: true }))?.sha;
    if (!sha) return null;
    const [row] = (await query({ kind: 'commits', shas: [sha] }))?.commits ?? [];
    return row ? decodeCommit(row) : null;
  }

  /** @param {string | null | undefined} sha */
  async function tagOf(sha) {
    if (!SHA1_RE.test(sha ?? '')) return null;
    const [row] = (await query({ kind: 'tags', shas: [sha] }))?.tags ?? [];
    if (!row) return null;
    return { sha: row.sha, raw: base64ToBytes(row.raw), targetSha: row.targetSha, targetType: row.targetType };
  }

  /** @param {string | null} [refOrSha] */
  async function requireCommit(refOrSha) {
    const commit = await commitOf(refOrSha);
    if (!commit) throw failure('source_ref_not_found', `No source commit at ${refOrSha ?? 'HEAD'}`);
    return commit;
  }

  /**
   * Depth-first walk of a tree in path order.
   * @param {string} sha @param {SourceObjectRef | null} ref @param {string} [prefix]
   * @returns {AsyncGenerator<{ readonly path: string, readonly mode: string, readonly sha: string, readonly ref: SourceObjectRef | null, readonly bytes: number }, void, void>}
   */
  async function* walk(sha, ref, prefix = '') {
    const node = await readTree(sha, ref, prefix);
    for (const entry of [...node.entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)))) {
      const path = prefix + entry.name;
      if (entry.mode === TREE_MODE) yield* walk(entry.sha, entry.ref, `${path}/`);
      else yield { path, mode: entry.mode, sha: entry.sha, ref: entry.ref, bytes: sizeOf(entry.ref) };
    }
  }

  /** @param {SourceCommit} commit @param {string} path */
  async function lookup(commit, path) {
    let node = await readTree(commit.treeSha, commit.treeRef);
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const entry = node.entries.find(e => e.name === parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) return entry;
      if (entry.mode !== TREE_MODE) return null;
      node = await readTree(entry.sha, entry.ref, `${parts.slice(0, i + 1).join('/')}/`);
    }
    return null;
  }

  /** @param {SourceCommit | null} commit */
  async function flatFiles(commit) {
    /** @type {Map<string, SourceFile>} */
    const files = new Map();
    if (commit) for await (const f of walk(commit.treeSha, commit.treeRef)) files.set(f.path, { mode: f.mode, sha: f.sha });
    return files;
  }

  /**
   * The recorded outcome of an earlier request by this author (null when there is none).
   * @param {string} operationId
   * @returns {Promise<SourcePushResult | null>}
   */
  async function request(operationId) {
    const existing = await session.operations?.get?.(operationId);
    if (existing) {
      const settled = await existing.materialized();
      if (settled?.outcome === 'rejected') return { operationId, outcome: 'rejected', rejectionCode: settled.rejectionCode };
    }
    const record = await query({ kind: 'request', author: self(), operationId });
    return record ? { operationId, ...record } : null;
  }

  /**
   * @param {string | undefined} operationId @param {Readonly<Record<string, unknown>>} input
   * @param {readonly PreparedCommit[]} [commits] those `input` stores: the write declares their directories
   * @param {Approver} [approved]
   */
  async function submit(operationId, input, commits = [], approved = undefined) {
    await init();
    const content = [...new Set(commits.map(c => parseCasRef(c.treeRef)))];
    const op = await session.submit({
      ...(operationId ? { operationId } : {}),
      updates: [{ topic, input }],
      ...(content.length ? { content } : {}),
      ...(approved !== undefined ? { approved } : {}),
    });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw failure(settled.rejectionCode ?? 'source_rejected', `Source update rejected: ${settled.rejectionCode ?? 'rejected'}`, { opId: op.id });
    }
    return op;
  }

  /**
   * Store `commits` (topologically ordered `{ raw, treeRef, treeHash, files, bytes }`) and `tags`
   * (`{ raw }`) and move `ref` to `newSha`. Chunks of 256 store first; the last chunk moves the ref.
   * @param {Parameters<SourceRepo['push']>[0]} options
   * @returns {Promise<SourcePushResult>}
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
    /** @type {PreparedCommit[]} */
    const missing = [];
    for (let i = 0; i < commits.length; i += 1024) {
      const shas = commits.slice(i, i + 1024).map(c => c.sha);
      const present = new Set((await query({ kind: 'has', shas }))?.present ?? []);
      missing.push(...commits.slice(i, i + 1024).filter(c => !present.has(c.sha)));
    }
    /** @type {{ readonly sha: string, readonly raw: Uint8Array }[]} */
    const missingTags = [];
    for (let i = 0; i < tags.length; i += 1024) {
      const shas = tags.slice(i, i + 1024).map(t => t.sha);
      const present = new Set((await query({ kind: 'has', shas }))?.present ?? []);
      missingTags.push(...tags.slice(i, i + 1024).filter(t => !present.has(t.sha)));
    }
    /** @param {PreparedCommit} c */
    const wire = c => ({ sha: c.sha, raw: bytesToBase64(c.raw), treeRef: c.treeRef, files: c.files, bytes: c.bytes });
    /** @param {{ readonly sha: string, readonly raw: Uint8Array }} t */
    const wireTag = t => ({ sha: t.sha, raw: bytesToBase64(t.raw) });
    /** @type {PreparedCommit[][]} */
    const chunks = [];
    for (let i = 0; i < missing.length; i += MAX_COMMITS_PER_PUSH) chunks.push(missing.slice(i, i + MAX_COMMITS_PER_PUSH));
    if (!chunks.length) chunks.push([]);
    // Storing chunks are named by their first commit, so a retry after a partial push reuses them.
    for (const chunk of chunks.slice(0, -1)) await submit(`${effectiveOpId.slice(0, 480)}#${chunk[0].sha.slice(0, 16)}`, { action: 'push', commits: chunk.map(wire) }, chunk);
    const tagChunks = [];
    for (let i = 0; i < missingTags.length; i += MAX_COMMITS_PER_PUSH) tagChunks.push(missingTags.slice(i, i + MAX_COMMITS_PER_PUSH));
    for (const chunk of tagChunks.slice(0, -1)) await submit(`${effectiveOpId.slice(0, 480)}#t-${chunk[0].sha.slice(0, 16)}`, { action: 'push', tags: chunk.map(wireTag) });
    const lastTags = tagChunks.at(-1)?.map(wireTag);
    const last = await submit(effectiveOpId, {
      action: 'push',
      commits: chunks[chunks.length - 1].map(wire),
      ...(lastTags?.length ? { tags: lastTags } : {}),
      ...(ref !== undefined ? { ref, newSha, expectedOldSha, ...(force ? { force: true } : {}), ...(cas ? { cas: true } : {}) } : {}),
    }, chunks[chunks.length - 1]);
    const record = await query({ kind: 'request', author: self(), operationId: last.operationId ?? effectiveOpId });
    return { operationId: last.operationId ?? effectiveOpId, opId: last.id, ...(record ?? {}), stored: missing.length + missingTags.length };
  }

  /**
   * Build a commit object over a stored tree.
   * @param {StoredTree} tree
   * @param {{ readonly parents: readonly string[], readonly message: string, readonly author: GitIdentity, readonly committer?: GitIdentity }} commit
   * @returns {Promise<PreparedCommit>}
   */
  async function prepareCommit(tree, { parents, message, author, committer = author }) {
    const raw = encodeGitCommitPayload({ treeSha: tree.sha, parents, author, committer, message: message.endsWith('\n') ? message : `${message}\n` });
    return { sha: gitObjectSha('commit', raw), raw, treeRef: tree.ref, files: tree.files, bytes: tree.bytes };
  }

  /**
   * The commit a publication of `ref` would build: a release on the page log names no derivation,
   * so `derivation` is null and the build is not re-derivable (`verifiable: false`).
   * @param {{ readonly ref?: string }} [options]
   * @returns {ReturnType<SourceRepo['derivation']>}
   */
  async function derivation(options = {}) {
    const commit = await commitOf(options.ref ?? null);
    if (!commit) throw failure('source_ref_not_found', `This page's source has no commit at ${options.ref ?? 'its default branch'}.`);
    return { commitSha: commit.sha, treeHash: commit.treeHash, derivation: null, verifiable: false };
  }

  /** The page log's published branches, with each branch's private release (on a private page) beside its public one. */
  async function logBranches() {
    const listed = await ownerCall('branches.list');
    /** @type {Map<string, { readonly group: string, readonly entry: PrivateReleaseEntry }>} */
    const privateReleases = new Map();
    /** @type {Record<string, string>} */
    const privateRoutes = {};
    /** @type {string | null} */
    let privateDefaultBranch = null;
    if (await isPrivateLog()) {
      const byGroup = (await ownerCall('privatePub.list').catch(() => null))?.publicationsByGroup ?? {};
      for (const [group, state] of Object.entries(byGroup)) {
        if (group === 'default' && typeof state?.defaultBranch === 'string') privateDefaultBranch = state.defaultBranch;
        if (state?.routes && typeof state.routes === 'object') {
          for (const [k, v] of Object.entries(state.routes)) {
            if (typeof v === 'string' && (!(k in privateRoutes) || group !== 'default')) privateRoutes[k] = v;
          }
        }
        for (const [name, entry] of Object.entries(state?.branches ?? {})) {
          const existing = privateReleases.get(name);
          if (entry?.current && (!existing || (existing.group === 'default' && group !== 'default'))) privateReleases.set(name, { group, entry });
        }
      }
    }
    return { listed, privateReleases, privateRoutes, privateDefaultBranch };
  }
  /**
   * @param {string} name @param {{ readonly treeRoot?: string } | undefined} release
   * @param {{ readonly group: string, readonly entry: PrivateReleaseEntry } | undefined} privateRelease
   * @returns {SourcePublished | null}
   */
  const logPublished = (name, release, privateRelease) => privateRelease
    ? { branch: name, revision: privateRelease.entry.revision ?? 0, treeRoot: privateRelease.entry.current.treeRoot ?? null, derivation: null, visibility: 'private', group: privateRelease.group }
    : release?.treeRoot ? { branch: name, treeRoot: release.treeRoot, derivation: null, visibility: 'public' } : null;
  /**
   * The published release of `branch` (default: the page's default branch) beside `ref`'s head:
   * a public release, or the branch's private release on a private page. Releases on the page log
   * name no derivation, so `source` and `drift` are null (`reason: 'no_derivation'`).
   * @param {{ readonly ref?: string, readonly branch?: string }} [options]
   * @returns {Promise<SourcePublication>}
   */
  async function publication({ ref, branch } = {}) {
    const { listed, privateReleases } = await logBranches();
    const resolvedBranch = branch ?? listed.defaultBranch ?? 'main';
    const commit = await commitOf(ref ?? (branch ? `refs/heads/${branch}` : null));
    const head = commit ? { commitSha: commit.sha, treeHash: commit.treeHash } : null;
    const published = logPublished(resolvedBranch, listed.branches.find(b => b.name === resolvedBranch), privateReleases.get(resolvedBranch));
    if (!published) return { branch: resolvedBranch, published: null, head, source: null, drift: head !== null };
    return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'no_derivation' };
  }

  /** @returns {Promise<SourceApprovalStatus>} */
  async function readApproval() {
    const rule = typeof session.approval === 'function'
      ? await session.approval()
      : (await ownerCall('source.meta', [topic])).approval ?? null;
    return { rule, guarded: Boolean(rule && rule.on.includes(`topic:${topic}`)) };
  }

  /**
   * Lazily index Git tree and blob objects reachable from `commitShas` so `/passkey/approve`
   * (`openApproval({ object })`) can independently verify every commit, tree and file by SHA-1.
   * @type {Map<string, Uint8Array>}
   */
  const approvalTrees = new Map();
  /** @type {Map<string, { readonly ref: SourceObjectRef, readonly path: string }>} */
  const approvalBlobs = new Map();
  /** @type {Set<string>} */
  const indexedCommits = new Set();

  /** @param {string | null | undefined} sha */
  async function indexCommitObjects(sha) {
    if (!sha || indexedCommits.has(sha)) return;
    const commit = await commitOf(sha);
    if (!commit) return;
    indexedCommits.add(sha);
    /** @param {string} treeSha @param {SourceObjectRef | null} treeRef @param {string} prefix */
    const visit = async (treeSha, treeRef, prefix) => {
      if (approvalTrees.has(treeSha)) return;
      const node = await readTree(treeSha, treeRef);
      approvalTrees.set(treeSha, encodeGitTree(node.entries));
      for (const entry of node.entries) {
        const path = prefix + entry.name;
        if (entry.mode === TREE_MODE) {
          await visit(entry.sha, entry.ref, `${path}/`);
        } else if (entry.mode !== GITLINK_MODE && entry.ref) {
          approvalBlobs.set(entry.sha, { ref: entry.ref, path });
        }
      }
    };
    await visit(commit.treeSha, commit.treeRef, '');
  }

  /**
   * Resolve an object requested by the passkey approval window (`@chronolog/peer-session/approval`).
   * Serves Git commits, raw Git trees, and blobs from this repository, forwarding everything else
   * to `session.approvalObject`.
   * @param {ApprovalObject} what
   * @param {MergeReview} [review]
   * @returns {Promise<Uint8Array | null>}
   */
  async function approvalObject(what, review = undefined) {
    if (what && typeof what === 'object' && 'git' in what) {
      const git = /** @type {{ readonly git: 'commit' | 'tree' | 'blob', readonly sha: string }} */ (what);
      if (git.git === 'commit') {
        const commit = await commitOf(git.sha);
        if (commit) await indexCommitObjects(commit.sha);
        return commit?.raw ?? null;
      }
      if (review) {
        await indexCommitObjects(review.base);
        await indexCommitObjects(review.head);
      }
      if (git.git === 'tree') return approvalTrees.get(git.sha) ?? null;
      if (git.git === 'blob') {
        const found = approvalBlobs.get(git.sha);
        return found ? readBlob(git.sha, found.ref, found.path) : null;
      }
      return null;
    }
    return typeof session.approvalObject === 'function' ? session.approvalObject(what) : null;
  }

  return Object.freeze(/** @satisfies {SourceRepo} */ ({
    get privateLog() { return meta?.privateLog === true; },
    isPrivateLog,
    /** The CAS a build is recorded in: none, a release on the page log names no derivation. */
    buildCas: async () => null,
    init,
    isInitialized: isBound,
    repositories: async () => (await sourceMeta()).repositories,
    repositoryInfo: () => ownerCall('source.meta', [topic]),
    sealProgram: () => ownerCall('source.seal', [topic]),
    approval: readApproval,
    async protectMain({ origin, need, approved }) {
      if (typeof session.setApproval !== 'function') throw failure('source_approval_unsupported', 'This session cannot change log approval rules.');
      await init();
      const target = `topic:${topic}`;
      const current = (await readApproval()).rule;
      const on = [...new Set([...(current?.on ?? []), target])].sort();
      /** @type {ApprovalRule} */
      const next = {
        origin,
        on,
        ...(need === 2 ? { need: 2 } : current?.need === 2 && need !== 1 ? { need: 2 } : {}),
        ...(current?.by ? { by: current.by } : {}),
      };
      await session.setApproval(next, approved !== undefined ? { approved } : undefined);
      return (await readApproval()).rule;
    },
    async unprotectMain({ approved } = {}) {
      if (typeof session.setApproval !== 'function') throw failure('source_approval_unsupported', 'This session cannot change log approval rules.');
      const target = `topic:${topic}`;
      const current = (await readApproval()).rule;
      if (!current || !current.on.includes(target)) return current;
      const on = current.on.filter(item => item !== target);
      const next = on.length > 0 ? { ...current, on } : null;
      await session.setApproval(next, approved !== undefined ? { approved } : undefined);
      return (await readApproval()).rule;
    },
    async mergeReview(branch) {
      const from = branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`;
      const summary = await query({ kind: 'summary' });
      const defaultBranch = summary?.defaultBranch || 'main';
      const ref = `refs/heads/${defaultBranch}`;
      if (from === ref) throw failure('source_review_invalid', `Proposal branch must differ from ${defaultBranch}.`);
      /** @type {Map<string, { readonly sha: string, readonly opId?: string }>} */
      const headRefs = new Map();
      /** @type {string | undefined} */
      let cursor;
      do {
        const page = await query({ kind: 'refs', prefix: 'refs/heads/', ...(cursor ? { cursor } : {}) });
        for (const entry of page?.refs ?? []) headRefs.set(entry.name, entry);
        cursor = page?.cursor ?? undefined;
      } while (cursor);
      const sourceRef = headRefs.get(from);
      if (!sourceRef) throw failure('source_review_unavailable', `Branch ${from} was not found.`);
      const baseRef = headRefs.get(ref) ?? null;
      if (baseRef && baseRef.sha !== sourceRef.sha) {
        const check = await query({ kind: 'ancestry', ancestor: baseRef.sha, descendant: sourceRef.sha });
        if (!check?.isAncestor) {
          throw failure('source_review_not_fast_forward', `${from} is not a fast-forward of ${ref}. Rebase or merge ${defaultBranch} into ${from} first.`);
        }
      }
      const headCommit = await requireCommit(sourceRef.sha);
      return {
        topic,
        defaultBranch,
        ref,
        from,
        base: baseRef?.sha ?? null,
        baseRevision: baseRef?.opId ?? null,
        head: headCommit.sha,
        treeHash: headCommit.treeHash,
      };
    },
    async mergeMain(review, { approved, operationId = `source-merge-${crypto.randomUUID()}` } = {}) {
      if (!review || review.topic !== topic || !SHA1_RE.test(review.head ?? '')) throw failure('source_review_invalid', 'Invalid merge review.');
      await indexCommitObjects(review.base);
      await indexCommitObjects(review.head);
      const last = await submit(
        operationId,
        {
          action: 'push',
          ref: review.ref,
          newSha: review.head,
          expectedOldSha: review.base,
          expectedRevision: review.baseRevision,
          cas: true,
        },
        [],
        approved,
      );
      const record = await query({ kind: 'request', author: self(), operationId: last.operationId ?? operationId });
      return {
        operationId: last.operationId ?? operationId,
        opId: last.id,
        ref: review.ref,
        sha: review.head,
        outcome: 'updated',
        conflictRef: null,
        ...(record ?? {}),
      };
    },
    approvalObject,
    summary: async () => ({ ...await query({ kind: 'summary' }), initialized: await isBound() }),

    /** `{ defaultBranch, refs: [{ name, sha, opId? }], cursor }`, 256 per page. */
    refs: ({ prefix, cursor, limit } = {}) => query({ kind: 'refs', ...(prefix ? { prefix } : {}), ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) }),
    resolve: async (ref, { peel = false } = {}) => (await query({ kind: 'resolve', ref: ref ?? null, ...(peel ? { peel: true } : {}) }))?.sha ?? null,
    getCommit: commitOf,
    getTag: tagOf,
    derivation,
    publication,
    /** Published branches and their policies (the log's releases, routes and read rules) beside the source branch heads. */
    async branches() {
      const { listed, privateReleases, privateRoutes, privateDefaultBranch } = await logBranches();
      /** @type {Map<string, string>} */
      const heads = new Map();
      /** @type {string | null | undefined} */
      let next;
      do {
        const page = await query({ kind: 'refs', prefix: 'refs/heads/', ...(next ? { cursor: next } : {}) });
        for (const r of page?.refs ?? []) heads.set(r.name.slice('refs/heads/'.length), r.sha);
        next = page?.cursor;
      } while (next);
      const released = new Map(listed.branches.map(b => [b.name, b]));
      const names = [...new Set([...released.keys(), ...privateReleases.keys(), ...heads.keys()])].sort();
      return {
        defaultBranch: privateDefaultBranch ?? listed.defaultBranch ?? 'main',
        routes: { ...(listed.routes ?? {}), ...privateRoutes },
        branches: names.map(name => ({
          name,
          sourceSha: heads.get(name) ?? null,
          published: logPublished(name, released.get(name), privateReleases.get(name)),
          policy: released.get(name)?.policy ?? null,
        })),
      };
    },
    /** All verified regular files of `ref` (skipping symlinks & submodules): `Map<path, { mode, bytes }>`. */
    async readAllFiles(ref) {
      const commit = await requireCommit(ref);
      /** @type {Map<string, { readonly mode: string, readonly bytes: Uint8Array }>} */
      const out = new Map();
      for await (const f of walk(commit.treeSha, commit.treeRef)) {
        if (f.mode === '120000' || f.mode === GITLINK_MODE) continue;
        out.set(f.path, { mode: f.mode, bytes: await readBlob(f.sha, f.ref, f.path) });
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
      /** @type {{ readonly path: string, readonly mode: string, readonly sha: string, readonly bytes: number }[]} */
      const files = [];
      let next = null;
      for await (const file of walk(commit.treeSha, commit.treeRef)) {
        if (cursor && compareBytes(file.path, cursor) <= 0) continue;
        if (files.length === Math.min(limit, 10_000)) { next = files[files.length - 1].path; break; }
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
      return { path: normalized, commitSha: commit.sha, mode: entry.mode, sha: entry.sha, bytes: await readBlob(entry.sha, entry.ref, normalized) };
    },

    /** Changed paths between two commits (`base` defaults to `head`'s first parent), paginated by path. */
    async diff(base, head, { cursor, limit = 1000 } = {}) {
      const headCommit = await requireCommit(head);
      const baseCommit = base ? await requireCommit(base) : headCommit.parents[0] ? await requireCommit(headCommit.parents[0]) : null;
      /** @typedef {Awaited<ReturnType<SourceRepo['diff']>>['changes'][number]} Change */
      /** @type {Change[]} */
      const changes = [];
      /** @type {string | null} */
      let next = null;
      /** @param {Change} change */
      const emit = change => {
        if (next || (cursor && compareBytes(change.path, cursor) <= 0)) return;
        if (changes.length === Math.min(limit, 10_000)) { next = changes[changes.length - 1].path; return; }
        changes.push(change);
      };
      /** @typedef {{ readonly sha: string, readonly ref: SourceObjectRef | null } | null | undefined} Side */
      /** @param {string | undefined} sha @param {SourceObjectRef | null | undefined} ref @returns {Promise<Map<string, SourceTreeEntry>>} */
      const entriesOf = async (sha, ref) => sha ? new Map((await readTree(sha, ref)).entries.map(e => [e.name, e])) : new Map();
      /** @param {Side} a @param {Side} b @param {string} prefix @returns {Promise<void>} */
      const compare = async (a, b, prefix) => {
        if (next || (a?.sha && a.sha === b?.sha)) return;
        const left = await entriesOf(a?.sha, a?.ref), right = await entriesOf(b?.sha, b?.ref);
        /** @param {string} name one of either side */
        const key = name => treeSortKey(/** @type {SourceTreeEntry} */ (left.get(name) ?? right.get(name)));
        for (const name of [...new Set([...left.keys(), ...right.keys()])].sort((a, b) => compareBytes(key(a), key(b)))) {
          const x = left.get(name), y = right.get(name), path = prefix + name;
          const xDir = x?.mode === TREE_MODE, yDir = y?.mode === TREE_MODE;
          if (xDir || yDir) await compare(xDir ? x : null, yDir ? y : null, `${path}/`);
          const xf = xDir ? null : x, yf = yDir ? null : y;
          if (xf && !yf) emit({ path, status: 'deleted', oldSha: xf.sha, oldMode: xf.mode });
          else if (!xf && yf) emit({ path, status: 'added', newSha: yf.sha, newMode: yf.mode, bytes: sizeOf(yf.ref) });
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
      expectedOldSha, force = false, allowUnignored = false, skipIfUnchanged = false, onProgress = null, operationId = `source-commit-${crypto.randomUUID()}` } = {}) {
      const recorded = await request(operationId);
      if (recorded && recorded.outcome !== 'rejected') return { ...recorded, replayed: true };
      const summary = await query({ kind: 'summary' });
      const normalizedRef = ref ? (ref.startsWith('refs/') ? ref : `refs/heads/${ref}`) : `refs/heads/${summary?.defaultBranch || 'main'}`;
      const base = expectedOldSha !== undefined ? expectedOldSha : await this.resolve(normalizedRef, { peel: true });
      const baseCommit = base ? await requireCommit(base) : null;
      // Seed `trees` & `objects` from `baseCommit` for both `patch` AND full `files` commits
      // so unchanged blobs and subtrees skip re-uploading completely (O(changed) uploads).
      const preloadLimit = createLimiter(SOURCE_CAS_CONCURRENCY);
      /** @param {string} sha @param {SourceObjectRef | null} treeRef @returns {Promise<void>} */
      const preloadBase = async (sha, treeRef) => {
        const node = await preloadLimit(() => readTree(sha, treeRef));
        await Promise.all(node.entries.filter(e => e.mode === TREE_MODE && e.ref).map(e => preloadBase(e.sha, e.ref)));
      };
      const next = patch ? await flatFiles(baseCommit) : new Map();
      if (!patch && baseCommit) {
        onProgress?.({ step: 'source:preload' });
        await preloadBase(baseCommit.treeSha, baseCommit.treeRef).catch(() => {});
      }
      for (const [rawPath, content] of Object.entries(/** @type {NonNullable<typeof patch>} */ (patch ?? files ?? {}))) {
        const path = normalizeSourcePath(rawPath);
        if (content === null || content === undefined) { next.delete(path); continue; }
        next.set(path, { bytes: asBytes(content), mode: fileModes[path] ?? next.get(path)?.mode });
      }
      for (const [rawPath, mode] of Object.entries(fileModes)) {
        const path = normalizeSourcePath(rawPath);
        const file = next.get(path);
        if (file) next.set(path, { ...file, mode });
      }
      onProgress?.({ step: 'source:upload', files: next.size });
      const tree = await writeFileTree(next, { allowUnignored });
      if (skipIfUnchanged && baseCommit && baseCommit.treeSha === tree.sha) {
        return { operationId, ref: normalizedRef, sha: baseCommit.sha, outcome: 'unchanged', conflictRef: null, commitSha: baseCommit.sha, treeSha: baseCommit.treeSha, treeHash: baseCommit.treeHash };
      }
      onProgress?.({ step: 'source:push' });
      const prepared = await prepareCommit(tree, { parents: baseCommit ? [baseCommit.sha] : [], message, author, committer });
      const result = await push({ ref: normalizedRef, newSha: prepared.sha, commits: [prepared], expectedOldSha: base ?? null, force, operationId });
      return { ...result, commitSha: prepared.sha, treeSha: tree.sha, treeHash: tree.ref };
    },

    /**
     * Import Git commits (topological order, `{ raw }` bodies whose trees `loadTree` / `loadBlob`
     * read from a local object database) and optional annotated `tags` and move `ref`. Hashes are
     * verified on the way in; parent commits already in the repository seed known objects so new
     * branches upload only changed files. A ref move to a stored commit needs neither commits nor loaders.
     */
    async importGit({ ref, newSha, commits = [], tags = [], expectedOldSha = null, force = false, cas = false, allowUnignored = false, operationId, loadTree = notGiven('tree'), loadBlob = notGiven('blob') }) {
      const present = new Set(await (async () => {
        /** @type {string[]} */
        const out = [];
        for (let i = 0; i < commits.length; i += 1024) out.push(...await this.has(commits.slice(i, i + 1024).flatMap(c => c.sha ? [c.sha] : [])));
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
      /** @type {PreparedCommit[]} */
      const prepared = [];
      for (const commit of commits) {
        const sha = gitObjectSha('commit', commit.raw);
        if (commit.sha && sha !== commit.sha) throw failure('source_commit_hash_mismatch', `Commit ${commit.sha} does not hash to its id`);
        if (present.has(sha)) continue;
        const fields = parseGitCommit(commit.raw);
        let tree;
        try {
          tree = await writeGitTree(fields.treeSha, { loadTree, loadBlob, publicCheck: !isPriv && !allowUnignored });
        } catch (cause) {
          const error = /** @type {Caught} */ (cause);
          if (error?.code === 'source_secret_blocked') {
            throw failure(error.code, `Commit ${sha.slice(0, 10)}: ${error.message}`, { commitSha: sha, paths: error.paths });
          }
          throw cause;
        }
        prepared.push({ sha, raw: commit.raw, treeRef: tree.ref, files: tree.files, bytes: tree.bytes });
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
      /** @param {readonly string[]} shas @returns {Promise<ReadonlySet<string>>} */
      const checkHas = async shas => {
        const uniq = [...new Set(shas)].filter(s => !skip(s));
        if (!uniq.length || typeof has !== 'function') return new Set();
        const found = await has(uniq);
        return found instanceof Set ? found : new Set(found);
      };
      /** @type {Set<string>} */
      const excluded = new Set();
      /** @type {Set<string>} */
      const seen = new Set();
      /** @type {string[]} */
      const order = [];
      /** @type {{ readonly sha: string, readonly raw: Uint8Array }[]} */
      const tagObjects = [];
      /** @param {string} sha */
      const visitCommit = async sha => {
        /** @type {[sha: string, expanded: boolean][]} */
        const stack = [[sha, false]];
        while (stack.length) {
          const [cur, expanded] = /** @type {[string, boolean]} */ (stack.pop());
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
        /** @type {string | null} */
        let cur = tip;
        for (let depth = 0; depth < 8 && cur; depth++) {
          const tag = await tagOf(cur);
          if (!tag) break;
          if (!skip(tag.sha) && !(await checkHas([tag.sha])).has(tag.sha)) tagObjects.push(tag);
          cur = tag.targetType === 'commit' || tag.targetType === 'tag' ? tag.targetSha : null;
        }
        if (cur) await visitCommit(cur);
      }
      /** @type {Set<string>} */
      const written = new Set();
      /** @param {string} sha @param {SourceObjectRef | null} ref @returns {Promise<void>} */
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
            await write('blob', entry.sha, await readBlob(entry.sha, entry.ref, entry.name));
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
     * Set a published branch's read policy (who the host serves it to, e.g.
     * `{ read: { mode: 'restricted', groups: ['github-team:acme/eng'] } }`; an administrator).
     */
    async configureBranch(branch, policy) {
      return { ...(await ownerCall('branches.setPolicy', [branch, policy])), accepted: true };
    },
    /** Route `target` (`account:<id>`, `pk:<hex>`, `invite:<id>`, `link:<id>`) to `branch` at the page address, or clear it (`branch: null`). */
    async route(target, branch, { group = 'default' } = {}) {
      if (await isPrivateLog()) {
        if (target === 'default') {
          if (!branch) throw failure('private_release_branch_invalid', 'Default branch cannot be cleared.');
          return { ...(await ownerCall('privatePub.defaultBranch', [{ branch, group }])), encrypted: true, accepted: true };
        }
        return { ...(await ownerCall('privatePub.route', [{ target, branch, group }])), encrypted: true, accepted: true };
      }
      return { ...(await ownerCall('branches.route', [target, branch])), accepted: true };
    },
    /** Record the mirror remote (credentials, query and fragment are stripped first). */
    async setMirror({ url, lastSha, operationId } = /** @type {{ url: string | null }} */ ({})) {
      await submit(operationId, { action: 'setMirror', url: url === null ? null : redactGitRemoteUrl(url), ...(lastSha ? { lastSha } : {}) });
    },
    /** Read upstream template/remote metadata from `tendril.json` and `refs/remotes/upstream/<branch>`. */
    async upstream({ ref } = {}) {
      if (!(await isBound())) return null;
      const head = await commitOf(ref ?? null);
      /** @type {{ readonly upstream?: Record<string, unknown> | null, readonly upstreamUrl?: string } | null} */
      let manifest = null;
      if (head) {
        try {
          const entry = await lookup(head, PAGE_MANIFEST_FILE);
          if (entry && entry.mode !== TREE_MODE) {
            manifest = JSON.parse(decoder.decode(await readBlob(entry.sha, entry.ref, PAGE_MANIFEST_FILE)));
          }
        } catch { /* optional manifest */ }
      }
      const raw = manifest?.upstream && typeof manifest.upstream === 'object' && !Array.isArray(manifest.upstream) ? manifest.upstream : null;
      const url = /** @type {string | undefined} */ (raw?.url) || manifest?.upstreamUrl || null;
      if (!url) return null;
      const branch = typeof raw?.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main';
      const trackedRefSha = (await query({ kind: 'resolve', ref: `refs/remotes/upstream/${branch}` }))?.sha ?? null;
      return {
        name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'upstream',
        url: redactGitRemoteUrl(url),
        ...(typeof raw?.logId === 'string' && /^[0-9a-f]{64}$/u.test(raw.logId) ? { logId: raw.logId } : {}),
        ...(raw?.kind === 'home-bundle' ? { kind: 'home-bundle' } : {}),
        ...(typeof raw?.releaseKey === 'string' ? { releaseKey: raw.releaseKey } : {}),
        ...(raw?.releaseChannel && typeof raw.releaseChannel === 'object' && !Array.isArray(raw.releaseChannel)
          ? { releaseChannel: /** @type {Record<string, unknown>} */ (raw.releaseChannel) } : {}),
        ...(typeof raw?.manifestHash === 'string' && /^[0-9a-f]{64}$/u.test(raw.manifestHash) ? { manifestHash: raw.manifestHash } : {}),
        branch,
        baseCommitSha: trackedRefSha || (typeof raw?.baseCommitSha === 'string' && /^[0-9a-f]{40}$/u.test(raw.baseCommitSha) ? raw.baseCommitSha : null),
        baseReleaseRev: typeof raw?.baseReleaseRev === 'number' && Number.isInteger(raw.baseReleaseRev) ? raw.baseReleaseRev : null,
        baseTreeRoot: typeof raw?.baseTreeRoot === 'string' ? raw.baseTreeRoot : null,
        policy: raw?.policy === 'auto' || raw?.policy === 'auto-ff' || raw?.policy === 'manual' ? raw.policy : 'prompt',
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
        const cur = /** @type {string} */ (queue.shift());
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
        const cur = /** @type {string} */ (queue.shift());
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
  }));
}
