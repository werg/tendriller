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
import {
  contentResourceHashes,
  encodeGitCommitPayload,
  openContentList,
  parseCasRef,
  readBlobDag,
  sha1Bytes,
  type ApprovalRule,
  type Approver,
  type GitIdentity,
} from '@chronolog/peer-session';
import type { ApprovalObject } from '@chronolog/peer-session/approval';
import type { CasNode, ContentAddressedStore } from '@chronolog/peer-session/kernel';
import type { Caught as BaseCaught } from './index-types.d.mts';
import { hexToBytes } from './codec.ts';
import { principalIdOf } from './principal.ts';
import { upstreamLayers } from './source-layers.ts';
import type { PrivateReleasesState } from './private-publication.ts';
import type {
  GitObjectType,
  GitTreeEntry,
  MergeReview,
  PageManifest,
  ParsedGitCommit,
  PreparedCommit,
  SourceApprovalStatus,
  SourceCommit,
  SourceCommitRow,
  SourceContentRef,
  SourceLogApp,
  SourceObjectRef,
  SourceOwnerAnswers,
  SourcePublication,
  SourcePublished,
  SourcePushResult,
  SourceQueryAnswers,
  SourceRepo,
  SourceSession,
  SourceState,
  SourceTreeEntry,
  SourceTreeNode,
  StoredTree,
  TemplateUpstream,
} from './source-types.d.mts';
export type { SourceRepo, SourceCommit, SourceSession, SourcePushResult, SourceState } from './source-types.d.mts';

type PrivateReleaseEntry = PrivateReleasesState['branches'][string];
/** A file to commit: new bytes, or a blob the base commit holds. */
type SourceFile =
  | { readonly mode?: string; readonly bytes: Uint8Array; readonly sha?: undefined }
  | { readonly mode?: string; readonly sha: string; readonly bytes?: undefined };
type DirectoryEntry = { readonly dir: string } | { readonly mode: string; readonly sha: string };
/** What a caught value may carry (`catch` gives `unknown`). */
type Caught = (NonNullable<BaseCaught> & { readonly paths?: readonly string[] }) | null | undefined;
type SourceDiffChange = Awaited<ReturnType<SourceRepo['diff']>>['changes'][number];
type TreeSide = { readonly sha: string; readonly ref: SourceObjectRef | null } | null | undefined;
type PutObjectItem = { readonly bytes: Uint8Array; readonly mediaType: string; readonly names?: readonly (SourceObjectRef | null)[] };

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

/** A coded error; `extra` adds what the caller needs to act on it. */
const failure = (code: string, message = code, extra: Record<string, unknown> = {}): Error & { code: string } =>
  Object.assign(new Error(message), { code, ...extra });
/** The loader of an import that brought none. */
const notGiven = (type: string): ((sha: string) => Promise<never>) => async sha => {
  throw failure('source_object_unavailable', `The import has no ${type} ${sha} and no way to load it`);
};
const toHex = (bytes: Uint8Array): string => {
  let out = '';
  for (const b of bytes) out += (HEX[b >>> 4] ?? '') + (HEX[b & 15] ?? '');
  return out;
};
const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
};
const asBytes = (value: string | Uint8Array | ArrayBuffer): Uint8Array =>
  typeof value === 'string' ? encoder.encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToBytes(text: string): Uint8Array {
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
  validSegment(name: string): boolean {
    if (typeof name !== 'string' || name.length === 0 || encoder.encode(name).byteLength > 255) return false;
    if (name === '.' || name === '..' || name === '__proto__' || /^\.git[. ]*$/iu.test(name) || /^git~\d+$/iu.test(name)) return false;
    return !/[\u0000-\u001f\u007f/\\]/u.test(name);
  },
  isSecret(path: string): boolean {
    return SECRET_FILE_PATTERNS.some(re => re.test(path));
  },
  isIgnored(path: string): boolean {
    const segments = path.split('/');
    return segments.some(seg => DEFAULT_SOURCE_IGNORE.includes(seg) || seg.startsWith('.env')) || this.isSecret(path);
  },
});

/** Canonical relative path (leading slashes dropped) or a `source_path_invalid` error. */
export function normalizeSourcePath(raw: string): string {
  const path = String(raw ?? '').replace(/^\/+/u, '');
  const segments = path.split('/');
  if (
    !path
    || encoder.encode(path).byteLength > sourcePathPolicy.maxPathBytes
    || segments.length > sourcePathPolicy.maxDepth
    || !segments.every(seg => sourcePathPolicy.validSegment(seg))
  ) {
    throw failure('source_path_invalid', `Invalid source path: ${JSON.stringify(String(raw ?? '').slice(0, 200))}`);
  }
  return path;
}

export function isIgnoredSourcePath(rawPath: string): boolean {
  return sourcePathPolicy.isIgnored(String(rawPath ?? '').replace(/^\/+/u, ''));
}

/** Fail closed if secret-like paths appear in a public source tree unless explicitly bypassed. */
export function assertPublicSourceSafe(paths: Iterable<string>, { allowUnignored = false }: { readonly allowUnignored?: boolean } = {}): void {
  if (allowUnignored) return;
  const blocked = [...paths].filter(path => sourcePathPolicy.isSecret(path));
  if (blocked.length) {
    throw failure('source_secret_blocked', `Refusing to publish sensitive or ignored paths to public source: ${blocked.join(', ')}`, { paths: blocked });
  }
}

/** Validate declarative `tendril.json` (`format: "tendriller-page/v1"`). */
export function validatePageManifest(manifest: unknown): PageManifest {
  try { return checkedPageManifest(manifest); }
  catch (error) {
    // Words meant for whoever wrote the file, so they carry a code where they have none
    (error as { code?: string }).code ??= 'manifest_invalid';
    throw error;
  }
}

function checkedPageManifest(manifest: unknown): PageManifest {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('tendril.json must be a JSON object.');
  const value = manifest as Record<string, unknown>;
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
    worker: workerIsConfig ? Object.freeze({ ...(worker as Record<string, unknown>) }) : worker ? normalizeSourcePath(worker as string) : null,
    reducers: Object.freeze({ ...(reducers as Record<string, unknown>) }),
    ...(modules.length ? { modules: Object.freeze(modules.map(m => normalizeSourcePath(m))) } : {}),
    ...(copy.length ? { copy: Object.freeze(copy.map(c => normalizeSourcePath(c))) } : {}),
    ...(value.publication !== undefined ? { publication: value.publication } : {}),
    ...(value.sharedRuntime === true ? { sharedRuntime: true } : {}),
    ...(value.compactPage === true ? { compactPage: true } : {}),
    ...(value.groups && typeof value.groups === 'object' && !Array.isArray(value.groups) ? { groups: value.groups } : {}),
    ...(value.sandbox === false || (value.sandbox && typeof value.sandbox === 'object' && !Array.isArray(value.sandbox)) ? { sandbox: value.sandbox } : {}),
    ...(value.configuration && typeof value.configuration === 'object' && !Array.isArray(value.configuration) ? { configuration: Object.freeze({ ...(value.configuration as Record<string, unknown>) }) } : {}),
    ...(value.icon ? { icon: String(value.icon) } : {}),
    ...(value.themeColor ? { themeColor: String(value.themeColor) } : {}),
    ...(value.kit ? { kit: String(value.kit) } : {}),
    ...(value.starter && typeof value.starter === 'object' ? { starter: value.starter } : {}),
    ...(value.upstreamUrl ? { upstreamUrl: String(value.upstreamUrl) } : {}),
    // A list: the pages this one builds on (contract/source-layers.ts). An object: the older template upstream
    ...(Array.isArray(value.upstream) ? { upstream: upstreamLayers(value) }
      : value.upstream && typeof value.upstream === 'object' ? { upstream: Object.freeze({ ...(value.upstream as TemplateUpstream) }) } : {}),
  });
}

/** A Git remote URL without credentials, query or fragment (safe to keep on the log or print). */
export function redactGitRemoteUrl(raw: string): string {
  const text = String(raw ?? '').trim();
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)/iu.exec(text);
  if (!match || match[1] === undefined || match[2] === undefined || match[3] === undefined) return text.replace(/[?#].*$/su, '');
  return match[1] + match[2].replace(/^.*@/su, '') + match[3];
}

// ---- Git objects -------------------------------------------------------------------------------

export function defaultGitIdentity({
  name = 'Tendriller Agent',
  email = 'agent@tendriller.local',
  timestampSec = Math.floor(Date.now() / 1000),
  tzOffset = '+0000',
}: Partial<GitIdentity> = {}): GitIdentity {
  return { name, email, timestampSec, tzOffset };
}

/** Git object id (SHA-1 hex) of a raw object body. */
export function gitObjectSha(type: GitObjectType, body: Uint8Array): string {
  return toHex(sha1Bytes(concat([encoder.encode(`${type} ${body.byteLength}\0`), body])));
}

const treeSortKey = (entry: { readonly mode: string; readonly name: string }): string =>
  entry.mode === TREE_MODE ? `${entry.name}/` : entry.name;
const compareBytes = (a: string, b: string): number => {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const xi = x[i] ?? 0;
    const yi = y[i] ?? 0;
    if (xi !== yi) return xi - yi;
  }
  return x.length - y.length;
};

/** Raw Git tree object body for `[{ name, mode, sha }]` in Git's canonical entry order. */
export function encodeGitTree(entries: readonly GitTreeEntry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)));
  return concat(sorted.flatMap(e => [encoder.encode(`${e.mode} ${e.name}\0`), hexToBytes(e.sha)]));
}

/** Entries of a raw Git tree object body. Names must be UTF-8 and satisfy the path policy. */
export function decodeGitTree(body: Uint8Array): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (let i = 0; i < body.length;) {
    const space = body.indexOf(0x20, i);
    const nul = body.indexOf(0, space);
    if (space < 0 || nul < 0 || nul + 21 > body.length) throw failure('source_tree_invalid', 'Malformed Git tree object');
    const mode = decoder.decode(body.subarray(i, space));
    let name: string;
    try { name = strictDecoder.decode(body.subarray(space + 1, nul)); } catch { throw failure('source_path_invalid', 'Git tree entry name is not UTF-8'); }
    if (!MODE_RE.test(mode) || !sourcePathPolicy.validSegment(name)) throw failure('source_path_invalid', `Unsupported tree entry ${JSON.stringify(name)} (${mode})`);
    entries.push({ name, mode, sha: toHex(body.subarray(nul + 1, nul + 21)) });
    i = nul + 21;
  }
  return entries;
}

function parseIdentity(text: string): GitIdentity | null {
  const m = /^(.*) <([^<>]*)> (\d+) ([+-]\d{4})$/u.exec(text);
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined || m[4] === undefined) return null;
  return { name: m[1], email: m[2], timestampSec: Number(m[3]), tzOffset: m[4] };
}

/** Decode a raw Git commit body into its fields; `headers` keeps every header line verbatim. */
export function parseGitCommit(raw: Uint8Array): ParsedGitCommit {
  const split = raw.findIndex((b, i) => b === 10 && raw[i + 1] === 10);
  if (split < 0) throw failure('source_commit_invalid', 'Malformed Git commit object');
  const headerText = decoder.decode(raw.subarray(0, split));
  const headers: [string, string][] = [];
  for (const line of headerText.split('\n')) {
    const prev = headers[headers.length - 1];
    if (line.startsWith(' ') && prev) prev[1] += `\n${line.slice(1)}`;
    else {
      const at = line.indexOf(' ');
      headers.push([line.slice(0, at), line.slice(at + 1)]);
    }
  }
  const field = (key: string): string | undefined => headers.find(([k]) => k === key)?.[1];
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

function cleanFileMode(mode: string | undefined): string {
  const value = mode ?? '100644';
  if (value !== '100644' && value !== '100755' && value !== '120000') throw failure('source_mode_invalid', `Unsupported file mode ${value}`);
  return value;
}

/** A bounded map from Git SHAs (oldest entries evicted first). */
function boundedMap<V>(limit: number) {
  const map = new Map<string, V>();
  return {
    get: (key: string): V | undefined => map.get(key),
    has: (key: string): boolean => map.has(key),
    set(key: string, value: V): void {
      map.delete(key);
      map.set(key, value);
      if (map.size > limit) map.delete(map.keys().next().value!);
    },
  };
}

const SOURCE_CAS_CONCURRENCY = 16;
/** Most objects, and bytes, one `source.put` call carries (the owner puts each call on the host together). */
const PUT_BATCH_OBJECTS = 1024;
const PUT_BATCH_BYTES = 4 * 1024 * 1024;

/** Runs at most `limit` jobs at a time, in order. */
function createLimiter(limit = SOURCE_CAS_CONCURRENCY): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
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
 */
export async function readContentList(
  ref: string,
  {
    nodes,
    text,
  }: {
    readonly nodes: (hashes: readonly string[]) => Promise<readonly CasNode[]>;
    readonly text: (ref: unknown) => Promise<Uint8Array>;
  },
): Promise<{ readonly bytes: Uint8Array; readonly check: (hashes: Iterable<string>) => void }> {
  const held = new Map<string, CasNode>();
  for (;;) {
    let wanted: string[] = [];
    let list;
    try {
      // `openContentList` asks without waiting: a level it asks for that is not held is fetched, then it starts over
      list = openContentList(parseCasRef(ref), hashes => {
        wanted = hashes.filter(hash => !held.has(hash));
        if (wanted.length) throw new Error('not held yet');
        return hashes.map(hash => held.get(hash)!);
      });
    } catch (error) {
      if (!wanted.length) throw error;
      const got = await nodes(wanted);
      wanted.forEach((hash, i) => {
        const node = got[i];
        if (node !== undefined) held.set(hash, node);
      });
      continue;
    }
    return { bytes: await text(list.text), check: list.check };
  }
}

/** A directory of a source tree: its text, checked against its content list. */
export async function readDirectoryText(ref: string, load: Parameters<typeof readContentList>[1]) {
  if (!DIRECTORY_REF_RE.test(ref)) throw failure('source_tree_invalid', 'Not a source directory');
  const { bytes, check } = await readContentList(ref, load);
  let parsed: { format?: unknown; entries?: unknown; files?: unknown; bytes?: unknown };
  try { parsed = JSON.parse(decoder.decode(bytes)) as typeof parsed; } catch { throw failure('source_tree_invalid', 'Not a source tree'); }
  if (parsed?.format !== SOURCE_TREE_FORMAT || !Array.isArray(parsed.entries)) throw failure('source_tree_invalid', 'Not a source tree');
  check(contentResourceHashes(parsed.entries.map(entry => (Array.isArray(entry) ? entry[3] : null))));
  return { bytes, parsed };
}

const gathering = new WeakMap<SourceLogApp, { readonly wanted: Set<string>; readonly done: Promise<void> }>();

/**
 * Fetch the named nodes, in one request with those asked for at the same moment: the folders of one
 * level of a tree are read side by side.
 */
async function fetchTogether(app: SourceLogApp, hashes: readonly string[]): Promise<void> {
  const absent: string[] = [];
  for (const hash of hashes) if (!(await app.cas.get(hash))) absent.push(hash);
  if (!absent.length) return;
  let next = gathering.get(app);
  if (!next) {
    const wanted = new Set<string>();
    const done = new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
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
 */
export async function readSourceTreeText(app: SourceLogApp, ref: string): Promise<Uint8Array> {
  const missing = (hash: string) => failure('source_object_unavailable', `${hash} is not available from this device or the page's log.`);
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
      const held = await app.content.get(text as Parameters<SourceLogApp['content']['get']>[0]);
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
 */
export async function readPublicSourceTree(
  cas: ContentAddressedStore,
  treeHash: string,
): Promise<Map<string, { readonly mode: string; readonly bytes: Uint8Array }>> {
  const files = new Map<string, { readonly mode: string; readonly bytes: Uint8Array }>();
  const runLimited = createLimiter(SOURCE_CAS_CONCURRENCY);
  const unavailable = (what: string, hash: string) =>
    failure('source_object_unavailable', `${what} ${hash} is not in public CAS.`, { hash });
  const get = (hash: string, what: string) => runLimited(async () => {
    const bytes = await readBlobDag(cas, hash, 'public');
    if (!bytes) throw unavailable(what, hash);
    return bytes;
  });
  const directory = (ref: string, prefix: string) => readDirectoryText(ref, {
    nodes: hashes => Promise.all(hashes.map(hash => runLimited(async () => {
      const node = await cas.get(hash, 'public');
      if (!node) throw unavailable(`Directory ${prefix || '/'}:`, hash);
      return node;
    }))),
    text: text => {
      const { visibility, hash } = (text ?? {}) as { visibility?: unknown; hash?: string };
      if (visibility !== 'public' || !hash) throw failure('source_object_private', `${prefix || '/'} is not public content.`);
      return get(hash, `Directory ${prefix || '/'}:`);
    },
  });
  const visit = async (ref: string, prefix: string, sha: string | null): Promise<void> => {
    const { parsed } = await directory(ref, prefix);
    const entries = parsed.entries as [string, string, string, unknown][];
    for (const [name, mode, entrySha] of entries) {
      if (!sourcePathPolicy.validSegment(name) || !MODE_RE.test(mode ?? '') || !SHA1_RE.test(entrySha ?? '')) throw failure('source_tree_invalid', 'Invalid source tree entry');
    }
    if (sha !== null && gitObjectSha('tree', encodeGitTree(entries.map(([n, m, h]) => ({ name: n, mode: m, sha: h })))) !== sha) {
      throw failure('source_hash_mismatch', `${prefix} does not match its Git SHA`);
    }
    await Promise.all(entries.map(async ([name, mode, entrySha, entryRef]) => {
      const path = prefix + name;
      if (mode === GITLINK_MODE || mode === '120000') return;
      if (mode === TREE_MODE) return visit(entryRef as string, `${path}/`, entrySha);
      const refObj = entryRef && typeof entryRef === 'object' ? (entryRef as { visibility?: unknown; hash?: unknown }) : null;
      if (refObj?.visibility !== 'public' || typeof refObj.hash !== 'string' || !/^[0-9a-f]{64}$/u.test(refObj.hash)) {
        throw failure('source_object_private', `${path} is not public content.`);
      }
      const bytes = await get(refObj.hash, path);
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
 */
export function createSourceRepo(session: SourceSession, { topic = SOURCE_TOPIC }: { readonly topic?: string } = {}): SourceRepo {
  /** This device's principal id as the log records `tx.author`, in 64-char hex. A page read without signing in has none. */
  const self = (): string => {
    const id = (session as { readonly id?: unknown }).id ?? (session.identity as { readonly id?: unknown } | undefined)?.id;
    if (typeof id === 'string' && id.length === 64) return id;
    const key = session.publicKeyHex ?? session.identity?.publicKey;
    if (!key) throw failure('source_identity_required', 'This session reads the page without a device key.');
    const hex = typeof key === 'string' ? key : toHex(key);
    return principalIdOf(hex) ?? hex;
  };
  if (!session?.content || typeof session.query !== 'function' || typeof session.extensions?.call !== 'function') {
    throw failure('source_session_invalid', 'createSourceRepo needs a page log session with content and its owner (source.meta).');
  }
  /** By tree SHA. */
  const trees = boundedMap<SourceTreeNode>(4096);
  /** Blobs and trees, by Git SHA. */
  const objects = boundedMap<SourceObjectRef>(262_144);

  // The page's owner answers for the repository's binding (`source.meta|init`,
  // session/log-source.mjs) and its published branches (`branches.*`, the log's releases, routes
  // and read policies); releases on the log name no derivation.
  const ownerCall = <K extends keyof SourceOwnerAnswers>(name: K, args: readonly unknown[] = []): Promise<SourceOwnerAnswers[K]> =>
    session.extensions.call(name, args) as Promise<SourceOwnerAnswers[K]>;
  let metaRead: Promise<SourceState> | null = null;
  let meta: SourceState | null = null;
  const sourceMeta = async (): Promise<SourceState> => {
    metaRead ??= ownerCall('source.meta', [topic]).then(value => {
      if (value?.log !== true || typeof value.privateLog !== 'boolean') throw failure('source_session_invalid', 'This session\'s owner does not serve a page log\'s source (source.meta).');
      return (meta = value);
    }, error => { metaRead = null; throw error; });
    return metaRead;
  };
  // Unknown is never public: a failed read must not turn private source into public content.
  const isPrivateLog = async (): Promise<boolean> => {
    try { return (await sourceMeta()).privateLog; }
    catch (error) { throw failure('source_visibility_unknown', `Cannot tell whether this page's source is private (${(error as Caught)?.message ?? error}); refusing to store it.`); }
  };
  let bound = false;
  const isBound = async (): Promise<boolean> => {
    if (!bound) bound = (await ownerCall('source.meta', [topic]))?.bound === true;
    return bound;
  };
  /** What an unbound page answers. */
  const EMPTY: Partial<SourceQueryAnswers> = {
    summary: { format: SOURCE_FORMAT, defaultBranch: 'main', head: null, refCount: 0, commitCount: 0, mirror: null },
    refs: { defaultBranch: 'main', refs: [], cursor: null },
    log: { head: null, commits: [], cursor: null },
    commits: { commits: [] },
    tags: { tags: [] },
    has: { present: [] },
  };
  const query = async <K extends keyof SourceQueryAnswers>(input: { readonly kind: K; readonly [field: string]: unknown }): Promise<SourceQueryAnswers[K]> => {
    const answer = (await isBound()) ? await session.query(topic, input) : EMPTY[input.kind];
    return (answer ?? null) as SourceQueryAnswers[K];
  };
  /** Bind the `source` topic (the page owner's `source.init`; a device that may `bind`). */
  async function init(): ReturnType<SourceRepo['init']> {
    if (await isBound()) return { topic, bound: true, created: false };
    const done = await ownerCall('source.init', [topic]);
    bound = true;
    return done;
  }
  /**
   * Store trees and files (`[{ bytes, mediaType }]`) as the page's content, in order: the page's
   * owner stores each batch and puts it on the host together (`source.put`,
   * session/log-source.mjs), so a commit costs a few content requests, not one per object.
   */
  async function putObjects(items: readonly PutObjectItem[]): Promise<SourceObjectRef[]> {
    const refs: SourceObjectRef[] = [];
    for (let at = 0; at < items.length;) {
      let size = 0;
      let end = at;
      while (end < items.length && end - at < PUT_BATCH_OBJECTS) {
        const nextItem = items[end];
        if (!nextItem) break;
        if (end !== at && size + nextItem.bytes.byteLength > PUT_BATCH_BYTES) break;
        size += nextItem.bytes.byteLength;
        end++;
      }
      const stored = await ownerCall('source.put', [topic, items.slice(at, end)]);
      if (!Array.isArray(stored) || stored.length !== end - at) throw failure('source_put_failed', 'The page\'s owner did not store the source objects.');
      refs.push(...stored);
      at = end;
    }
    return refs;
  }

  const notAvailable = (what: string, sha: string, cause?: unknown) =>
    failure('source_object_unavailable', `${what} is not available from this device or the page's log yet.`, { sha, ...(cause ? { cause } : {}) });

  /**
   * A directory of the tree, verified against its Git tree SHA. The page's owner reads its
   * content list (`source.tree`).
   */
  async function readTree(sha: string, ref: SourceObjectRef | null | undefined, path = ''): Promise<SourceTreeNode> {
    const cached = trees.get(sha);
    if (cached) return cached;
    const what = path ? `The folder ${path}` : 'The top folder';
    let bytes: Uint8Array;
    try { bytes = await ownerCall('source.tree', [topic, String(ref)]); }
    catch (cause) { throw notAvailable(what, sha, cause); }
    let parsed: { entries: unknown[]; files?: unknown; bytes?: unknown };
    try { parsed = JSON.parse(decoder.decode(bytes)) as typeof parsed; } catch { throw failure('source_tree_invalid', `${what} is not a source tree`); }
    const entries: SourceTreeEntry[] = parsed.entries.map((item: unknown) => {
      const [name, mode, entrySha, entryRef] = Array.isArray(item) ? item : [];
      if (
        !sourcePathPolicy.validSegment(name)
        || !MODE_RE.test(mode ?? '')
        || !SHA1_RE.test(entrySha ?? '')
        || (mode === GITLINK_MODE ? entryRef !== null : mode === TREE_MODE ? !DIRECTORY_REF_RE.test(entryRef ?? '') : !entryRef || typeof entryRef !== 'object')
      ) {
        throw failure('source_tree_invalid', `Tree ${sha} has an invalid entry`);
      }
      return { name, mode, sha: entrySha, ref: entryRef as SourceObjectRef | null };
    });
    if (gitObjectSha('tree', encodeGitTree(entries)) !== sha) throw failure('source_tree_hash_mismatch', `Tree ${sha} does not match its Git SHA`);
    const node: SourceTreeNode = { entries, files: Number(parsed.files) || 0, bytes: Number(parsed.bytes) || 0 };
    trees.set(sha, node);
    if (ref) objects.set(sha, ref);
    for (const entry of entries) if (entry.ref) objects.set(entry.sha, entry.ref);
    return node;
  }

  /** The bytes a file's reference states; a directory's and a submodule's state none. */
  const sizeOf = (ref: SourceObjectRef | null | undefined): number =>
    ref && typeof ref === 'object' ? ref.bytes : 0;

  async function readBlob(sha: string, ref: SourceObjectRef | null | undefined, path: string): Promise<Uint8Array> {
    let bytes: Uint8Array | null = null;
    let cause: unknown;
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
   */
  async function writeGitTree(
    rootSha: string,
    {
      loadTree,
      loadBlob,
      publicCheck,
    }: {
      loadTree(sha: string): Promise<readonly GitTreeEntry[]>;
      loadBlob(sha: string): Promise<Uint8Array>;
      publicCheck?: boolean;
    },
  ): Promise<StoredTree> {
    const checkPublic = publicCheck ?? !(await isPrivateLog());
    // What this write knows by Git SHA: a tree `{ ref, files, bytes }`, a blob `{ ref }`. Held here,
    // not in the bounded caches, which a large import could evict mid-write
    const known = new Map<string, { readonly ref: SourceObjectRef; readonly files?: number; readonly bytes?: number }>();
    const knownTree = (sha: string): boolean => {
      if (known.has(sha)) return true;
      const tree = trees.get(sha);
      const ref = objects.get(sha);
      if (!tree || !ref) return false;
      known.set(sha, { ref, files: tree.files, bytes: tree.bytes });
      return true;
    };
    const pending = new Map<string, { readonly entries: readonly GitTreeEntry[] }>();
    const blobs = new Map<string, string>();
    const visit = async (sha: string, prefix: string): Promise<void> => {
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
    blobItems.forEach((item, i) => {
      const ref = blobRefs[i];
      if (ref === undefined) throw failure('source_put_failed', 'Missing stored blob reference.');
      known.set(item.sha, { ref });
      objects.set(item.sha, ref);
    });

    while (pending.size > 0) {
      const ready = [...pending].filter(([, { entries }]) => entries.every(e => e.mode !== TREE_MODE || known.has(e.sha)));
      if (ready.length === 0) throw failure('source_tree_invalid', 'A tree names a subtree that never resolves');
      const items = ready.map(([sha, { entries }]) => {
        let files = 0;
        let bytes = 0;
        const resolved = entries.map(entry => {
          if (entry.mode === GITLINK_MODE) return { ...entry, ref: null as SourceObjectRef | null };
          // Every blob was stored above, and `ready` waits for the subtrees, which bring their size along
          const held = known.get(entry.sha)!;
          const { ref, files: subFiles = 1, bytes: subBytes = (ref as SourceContentRef).bytes } = held;
          files += subFiles;
          bytes += subBytes;
          return { ...entry, ref };
        });
        const sorted = resolved.sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)));
        const encoded = encoder.encode(JSON.stringify({ format: SOURCE_TREE_FORMAT, files, bytes, entries: sorted.map(e => [e.name, e.mode, e.sha, e.ref]) }));
        return { sha, entries: sorted, files, bytes, encoded };
      });
      // Each directory's text, and the content list that links it and all it names: the owner answers its reference
      const refs = await putObjects(items.map(item => ({ bytes: item.encoded, mediaType: SOURCE_TREE_MEDIA_TYPE, names: item.entries.map(e => e.ref) })));
      items.forEach((item, i) => {
        const ref = refs[i];
        if (ref === undefined) throw failure('source_put_failed', 'Missing stored tree reference.');
        known.set(item.sha, { ref, files: item.files, bytes: item.bytes });
        trees.set(item.sha, { entries: item.entries, files: item.files, bytes: item.bytes });
        objects.set(item.sha, ref);
        pending.delete(item.sha);
      });
    }
    const root = known.get(rootSha)!;
    return { sha: rootSha, ref: root.ref as string, files: root.files!, bytes: root.bytes! };
  }

  /** Store a flat `{ path: { bytes, mode } | { sha, mode } }` map as a Git tree. */
  async function writeFileTree(fileMap: ReadonlyMap<string, SourceFile>, { allowUnignored = false }: { readonly allowUnignored?: boolean } = {}) {
    const isPriv = await isPrivateLog();
    const dirs = new Map<string, Map<string, DirectoryEntry>>([['', new Map()]]);
    const entriesOf = (dir: string): Map<string, DirectoryEntry> => dirs.get(dir)!;
    const blobs = new Map<string, Uint8Array>();
    for (const [path, file] of fileMap) {
      if (!isPriv) assertPublicSourceSafe([path], { allowUnignored });
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        const seg = parts[i - 1];
        if (seg === undefined) continue;
        if (!dirs.has(dir)) {
          dirs.set(dir, new Map());
          const parent = entriesOf(parts.slice(0, i - 1).join('/'));
          if (parent.has(seg)) throw failure('source_path_conflict', `${dir} is both a file and a directory`);
          parent.set(seg, { dir });
        }
      }
      const parent = entriesOf(parts.slice(0, -1).join('/'));
      const name = parts[parts.length - 1];
      if (name === undefined) continue;
      if (parent.has(name)) throw failure('source_path_conflict', `${path} is both a file and a directory`);
      const sha = file.sha === undefined ? gitObjectSha('blob', file.bytes) : file.sha;
      if (file.bytes) blobs.set(sha, file.bytes);
      parent.set(name, { mode: cleanFileMode(file.mode), sha });
    }
    const shaOf = new Map<string, { readonly sha: string; readonly entries: readonly GitTreeEntry[] }>();
    const treeSha = (dir: string): { readonly sha: string; readonly entries: readonly GitTreeEntry[] } => {
      const held = shaOf.get(dir);
      if (held) return held;
      const entries: GitTreeEntry[] = [...entriesOf(dir)].map(([name, e]) =>
        'dir' in e ? { name, mode: TREE_MODE, sha: treeSha(e.dir).sha } : { name, ...e },
      );
      const sha = gitObjectSha('tree', encodeGitTree(entries));
      const tree = { sha, entries };
      shaOf.set(dir, tree);
      return tree;
    };
    const bySha = new Map([...dirs.keys()].map(dir => [treeSha(dir).sha, treeSha(dir).entries]));
    return writeGitTree(treeSha('').sha, {
      loadTree: async sha => bySha.get(sha)!,
      loadBlob: async sha => {
        const b = blobs.get(sha);
        if (!b) throw failure('source_object_unavailable', `Blob ${sha} is not available`);
        return b;
      },
      publicCheck: false,
    });
  }

  /** Commit rows of the reducer, decoded. */
  const decodeCommit = (row: SourceCommitRow): SourceCommit => {
    const raw = base64ToBytes(row.raw);
    const fields = parseGitCommit(raw);
    return {
      sha: row.sha,
      raw,
      parents: row.parents,
      treeSha: row.treeSha,
      treeRef: row.treeRef,
      treeHash: `cas:sha256-${row.treeHash}`,
      files: row.files,
      bytes: row.bytes,
      author: fields.author,
      committer: fields.committer,
      message: fields.message,
      ...(fields.encoding ? { encoding: fields.encoding } : {}),
      signed: fields.signed,
    };
  };

  async function commitOf(refOrSha?: string | null): Promise<SourceCommit | null> {
    const sha = SHA1_RE.test(refOrSha ?? '') ? refOrSha : (await query({ kind: 'resolve', ref: refOrSha ?? null, peel: true }))?.sha;
    if (!sha) return null;
    const [row] = (await query({ kind: 'commits', shas: [sha] }))?.commits ?? [];
    return row ? decodeCommit(row) : null;
  }

  async function tagOf(sha: string | null | undefined) {
    if (!SHA1_RE.test(sha ?? '')) return null;
    const [row] = (await query({ kind: 'tags', shas: [sha] }))?.tags ?? [];
    if (!row) return null;
    return { sha: row.sha, raw: base64ToBytes(row.raw), targetSha: row.targetSha, targetType: row.targetType };
  }

  async function requireCommit(refOrSha?: string | null): Promise<SourceCommit> {
    const commit = await commitOf(refOrSha);
    if (!commit) throw failure('source_ref_not_found', `No source commit at ${refOrSha ?? 'HEAD'}`);
    return commit;
  }

  /** Depth-first walk of a tree in path order. */
  async function* walk(
    sha: string,
    ref: SourceObjectRef | null,
    prefix = '',
  ): AsyncGenerator<{ readonly path: string; readonly mode: string; readonly sha: string; readonly ref: SourceObjectRef | null; readonly bytes: number }, void, void> {
    const node = await readTree(sha, ref, prefix);
    for (const entry of [...node.entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)))) {
      const path = prefix + entry.name;
      if (entry.mode === TREE_MODE) yield* walk(entry.sha, entry.ref, `${path}/`);
      else yield { path, mode: entry.mode, sha: entry.sha, ref: entry.ref, bytes: sizeOf(entry.ref) };
    }
  }

  async function lookup(commit: SourceCommit, path: string): Promise<SourceTreeEntry | null> {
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

  async function flatFiles(commit: SourceCommit | null): Promise<Map<string, SourceFile>> {
    const files = new Map<string, SourceFile>();
    if (commit) for await (const f of walk(commit.treeSha, commit.treeRef)) files.set(f.path, { mode: f.mode, sha: f.sha });
    return files;
  }

  /** The recorded outcome of an earlier request by this author (null when there is none). */
  async function request(operationId: string): Promise<SourcePushResult | null> {
    const existing = await session.operations?.get?.(operationId);
    if (existing) {
      const settled = await existing.materialized();
      if (settled?.outcome === 'rejected') return { operationId, outcome: 'rejected', rejectionCode: settled.rejectionCode };
    }
    const record = await query({ kind: 'request', author: self(), operationId });
    return record ? { operationId, ...record } : null;
  }

  async function submit(
    operationId: string | undefined,
    input: Readonly<Record<string, unknown>>,
    commits: readonly PreparedCommit[] = [],
    approved?: Approver,
  ) {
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
   */
  async function push({
    ref,
    newSha,
    commits = [],
    tags = [],
    expectedOldSha = null,
    force = false,
    cas = false,
    operationId = `source-push-${crypto.randomUUID()}`,
  }: Parameters<SourceRepo['push']>[0]): Promise<SourcePushResult> {
    if (ref !== undefined && !SHA1_RE.test(newSha ?? '')) throw failure('source_sha_invalid', `Invalid target SHA: ${newSha}`);
    // A retry returns the first outcome, whatever the ref did since: re-pushing would act on a
    // newer ref state the caller never saw. Callers scope ids to the ref state they read (the Git
    // remote helper names the ref's last opId), so a later A -> B -> A -> B gets a fresh id.
    const effectiveOpId = operationId;
    const recorded = await request(operationId);
    if (recorded && recorded.outcome !== 'rejected') return { ...recorded, replayed: true };
    // Only send commits and tags the repository does not hold yet.
    const missing: PreparedCommit[] = [];
    for (let i = 0; i < commits.length; i += 1024) {
      const shas = commits.slice(i, i + 1024).map(c => c.sha);
      const present = new Set((await query({ kind: 'has', shas }))?.present ?? []);
      missing.push(...commits.slice(i, i + 1024).filter(c => !present.has(c.sha)));
    }
    const missingTags: { readonly sha: string; readonly raw: Uint8Array }[] = [];
    for (let i = 0; i < tags.length; i += 1024) {
      const shas = tags.slice(i, i + 1024).map(t => t.sha);
      const present = new Set((await query({ kind: 'has', shas }))?.present ?? []);
      missingTags.push(...tags.slice(i, i + 1024).filter(t => !present.has(t.sha)));
    }
    const wire = (c: PreparedCommit) => ({ sha: c.sha, raw: bytesToBase64(c.raw), treeRef: c.treeRef, files: c.files, bytes: c.bytes });
    const wireTag = (t: { readonly sha: string; readonly raw: Uint8Array }) => ({ sha: t.sha, raw: bytesToBase64(t.raw) });
    const chunks: PreparedCommit[][] = [];
    for (let i = 0; i < missing.length; i += MAX_COMMITS_PER_PUSH) chunks.push(missing.slice(i, i + MAX_COMMITS_PER_PUSH));
    if (!chunks.length) chunks.push([]);
    // Storing chunks are named by their first commit, so a retry after a partial push reuses them.
    for (const chunk of chunks.slice(0, -1)) {
      const first = chunk[0];
      if (!first) continue;
      await submit(`${effectiveOpId.slice(0, 480)}#${first.sha.slice(0, 16)}`, { action: 'push', commits: chunk.map(wire) }, chunk);
    }
    const tagChunks: { readonly sha: string; readonly raw: Uint8Array }[][] = [];
    for (let i = 0; i < missingTags.length; i += MAX_COMMITS_PER_PUSH) tagChunks.push(missingTags.slice(i, i + MAX_COMMITS_PER_PUSH));
    for (const chunk of tagChunks.slice(0, -1)) {
      const first = chunk[0];
      if (!first) continue;
      await submit(`${effectiveOpId.slice(0, 480)}#t-${first.sha.slice(0, 16)}`, { action: 'push', tags: chunk.map(wireTag) });
    }
    const lastTags = tagChunks.at(-1)?.map(wireTag);
    const lastChunk = chunks[chunks.length - 1] ?? [];
    const last = await submit(effectiveOpId, {
      action: 'push',
      commits: lastChunk.map(wire),
      ...(lastTags?.length ? { tags: lastTags } : {}),
      ...(ref !== undefined ? { ref, newSha, expectedOldSha, ...(force ? { force: true } : {}), ...(cas ? { cas: true } : {}) } : {}),
    }, lastChunk);
    const record = await query({ kind: 'request', author: self(), operationId: last.operationId ?? effectiveOpId });
    return { operationId: last.operationId ?? effectiveOpId, opId: last.id, ...(record ?? {}), stored: missing.length + missingTags.length };
  }

  /** Build a commit object over a stored tree. */
  async function prepareCommit(
    tree: StoredTree,
    { parents, message, author, committer = author }: { readonly parents: readonly string[]; readonly message: string; readonly author: GitIdentity; readonly committer?: GitIdentity },
  ): Promise<PreparedCommit> {
    const raw = encodeGitCommitPayload({ treeSha: tree.sha, parents, author, committer, message: message.endsWith('\n') ? message : `${message}\n` });
    return { sha: gitObjectSha('commit', raw), raw, treeRef: tree.ref, files: tree.files, bytes: tree.bytes };
  }

  /**
   * The commit a publication of `ref` would build: a release on the page log names no derivation,
   * so `derivation` is null and the build is not re-derivable (`verifiable: false`).
   */
  async function derivation(options: { readonly ref?: string } = {}): ReturnType<SourceRepo['derivation']> {
    const commit = await commitOf(options.ref ?? null);
    if (!commit) throw failure('source_ref_not_found', `This page's source has no commit at ${options.ref ?? 'its default branch'}.`);
    return { commitSha: commit.sha, treeHash: commit.treeHash, derivation: null, verifiable: false };
  }

  /** The page log's published branches, with each branch's private release (on a private page) beside its public one. */
  async function logBranches() {
    const listed = await ownerCall('branches.list');
    const privateReleases = new Map<string, { readonly group: string; readonly entry: PrivateReleaseEntry }>();
    const privateRoutes: Record<string, string> = {}, routedIn = new Map<string, string[]>();
    let privateDefaultBranch: string | null = null;
    if (await isPrivateLog()) {
      const byGroup = (await ownerCall('privatePub.list').catch(() => null))?.publicationsByGroup ?? {};
      for (const [group, state] of Object.entries(byGroup)) {
        if (group === 'default' && typeof state?.defaultBranch === 'string') privateDefaultBranch = state.defaultBranch;
        if (state?.routes && typeof state.routes === 'object') {
          for (const [k, v] of Object.entries(state.routes)) {
            if (typeof v !== 'string') continue;
            routedIn.set(k, [...routedIn.get(k) ?? [], group]);
            if (!(k in privateRoutes) || group !== 'default') privateRoutes[k] = v;
          }
        }
        for (const [name, entry] of Object.entries(state?.branches ?? {})) {
          const existing = privateReleases.get(name);
          if (entry?.current && (!existing || (existing.group === 'default' && group !== 'default'))) privateReleases.set(name, { group, entry });
        }
      }
    }
    return { listed, privateReleases, privateRoutes, routedIn, privateDefaultBranch };
  }

  const logPublished = (
    name: string,
    release: { readonly treeRoot?: string } | undefined,
    privateRelease: { readonly group: string; readonly entry: PrivateReleaseEntry } | undefined,
  ): SourcePublished | null => privateRelease
    ? { branch: name, revision: privateRelease.entry.revision ?? 0, treeRoot: privateRelease.entry.current.treeRoot ?? null, derivation: null, visibility: 'private', group: privateRelease.group }
    : release?.treeRoot ? { branch: name, treeRoot: release.treeRoot, derivation: null, visibility: 'public' } : null;

  /**
   * The published release of `branch` (default: the page's default branch) beside `ref`'s head:
   * a public release, or the branch's private release on a private page. Releases on the page log
   * name no derivation, so `source` and `drift` are null (`reason: 'no_derivation'`).
   */
  async function publication({ ref, branch }: { readonly ref?: string; readonly branch?: string } = {}): Promise<SourcePublication> {
    const { listed, privateReleases } = await logBranches();
    const resolvedBranch = branch ?? listed.defaultBranch ?? 'main';
    const commit = await commitOf(ref ?? (branch ? `refs/heads/${branch}` : null));
    const head = commit ? { commitSha: commit.sha, treeHash: commit.treeHash } : null;
    const published = logPublished(resolvedBranch, listed.branches.find(b => b.name === resolvedBranch), privateReleases.get(resolvedBranch));
    if (!published) return { branch: resolvedBranch, published: null, head, source: null, drift: head !== null };
    return { branch: resolvedBranch, published, head, source: null, drift: null, reason: 'no_derivation' };
  }

  async function readApproval(): Promise<SourceApprovalStatus> {
    const rule = typeof session.approval === 'function'
      ? await session.approval()
      : (await ownerCall('source.meta', [topic])).approval ?? null;
    return { rule, guarded: Boolean(rule && rule.on.includes(`topic:${topic}`)) };
  }

  /**
   * Lazily index Git tree and blob objects reachable from `commitShas` so `/passkey/approve`
   * (`openApproval({ object })`) can independently verify every commit, tree and file by SHA-1.
   */
  const approvalTrees = new Map<string, Uint8Array>();
  const approvalBlobs = new Map<string, { readonly ref: SourceObjectRef; readonly path: string }>();
  const indexedCommits = new Set<string>();

  async function indexCommitObjects(sha: string | null | undefined): Promise<void> {
    if (!sha || indexedCommits.has(sha)) return;
    const commit = await commitOf(sha);
    if (!commit) return;
    indexedCommits.add(sha);
    const visit = async (treeSha: string, treeRef: SourceObjectRef | null, prefix: string): Promise<void> => {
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
   */
  async function approvalObject(what: ApprovalObject, review?: MergeReview): Promise<Uint8Array | null> {
    if (what && typeof what === 'object' && 'git' in what) {
      const git = what as { readonly git: 'commit' | 'tree' | 'blob'; readonly sha: string };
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

  const repo: SourceRepo = {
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
      const next: ApprovalRule = {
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
      const headRefs = new Map<string, { readonly sha: string; readonly opId?: string }>();
      let cursor: string | undefined;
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
      const heads = new Map<string, string>();
      let next: string | null | undefined;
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
      const out = new Map<string, { readonly mode: string; readonly bytes: Uint8Array }>();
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
      const files: { readonly path: string; readonly mode: string; readonly sha: string; readonly bytes: number }[] = [];
      let next: string | null = null;
      for await (const file of walk(commit.treeSha, commit.treeRef)) {
        if (cursor && compareBytes(file.path, cursor) <= 0) continue;
        if (files.length === Math.min(limit, 10_000)) { next = files[files.length - 1]?.path ?? null; break; }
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
      const changes: SourceDiffChange[] = [];
      let next: string | null = null;
      const emit = (change: SourceDiffChange): void => {
        if (next || (cursor && compareBytes(change.path, cursor) <= 0)) return;
        if (changes.length === Math.min(limit, 10_000)) { next = changes[changes.length - 1]?.path ?? null; return; }
        changes.push(change);
      };
      const entriesOf = async (sha: string | undefined, ref: SourceObjectRef | null | undefined): Promise<Map<string, SourceTreeEntry>> =>
        sha ? new Map((await readTree(sha, ref)).entries.map(e => [e.name, e])) : new Map();
      const compare = async (a: TreeSide, b: TreeSide, prefix: string): Promise<void> => {
        if (next || (a?.sha && a.sha === b?.sha)) return;
        const left = await entriesOf(a?.sha, a?.ref);
        const right = await entriesOf(b?.sha, b?.ref);
        const key = (name: string): string => treeSortKey((left.get(name) ?? right.get(name))!);
        for (const name of [...new Set([...left.keys(), ...right.keys()])].sort((x, y) => compareBytes(key(x), key(y)))) {
          const x = left.get(name);
          const y = right.get(name);
          const path = prefix + name;
          const xDir = x?.mode === TREE_MODE;
          const yDir = y?.mode === TREE_MODE;
          if (xDir || yDir) await compare(xDir ? x : null, yDir ? y : null, `${path}/`);
          const xf = xDir ? null : x;
          const yf = yDir ? null : y;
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
    async commit({
      patch,
      files,
      fileModes = {},
      ref,
      message = 'Update source',
      author = defaultGitIdentity(),
      committer = author,
      expectedOldSha,
      force = false,
      allowUnignored = false,
      skipIfUnchanged = false,
      onProgress = null,
      operationId = `source-commit-${crypto.randomUUID()}`,
    }) {
      const recorded = await request(operationId);
      if (recorded && recorded.outcome !== 'rejected') return { ...recorded, replayed: true };
      const summary = await query({ kind: 'summary' });
      const normalizedRef = ref ? (ref.startsWith('refs/') ? ref : `refs/heads/${ref}`) : `refs/heads/${summary?.defaultBranch || 'main'}`;
      const base = expectedOldSha !== undefined ? expectedOldSha : await this.resolve(normalizedRef, { peel: true });
      const baseCommit = base ? await requireCommit(base) : null;
      // Seed `trees` & `objects` from `baseCommit` for both `patch` AND full `files` commits
      // so unchanged blobs and subtrees skip re-uploading completely (O(changed) uploads).
      const preloadLimit = createLimiter(SOURCE_CAS_CONCURRENCY);
      const preloadBase = async (sha: string, treeRef: SourceObjectRef | null): Promise<void> => {
        const node = await preloadLimit(() => readTree(sha, treeRef));
        await Promise.all(node.entries.filter(e => e.mode === TREE_MODE && e.ref).map(e => preloadBase(e.sha, e.ref)));
      };
      const next = patch ? await flatFiles(baseCommit) : new Map<string, SourceFile>();
      if (!patch && baseCommit) {
        onProgress?.({ step: 'source:preload' });
        await preloadBase(baseCommit.treeSha, baseCommit.treeRef).catch(() => {});
      }
      for (const [rawPath, content] of Object.entries((patch ?? files ?? {}) as Record<string, string | Uint8Array | null>)) {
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
    async importGit({
      ref,
      newSha,
      commits = [],
      tags = [],
      expectedOldSha = null,
      force = false,
      cas = false,
      allowUnignored = false,
      operationId,
      loadTree = notGiven('tree'),
      loadBlob = notGiven('blob'),
    }) {
      const present = new Set(await (async () => {
        const out: string[] = [];
        for (let i = 0; i < commits.length; i += 1024) out.push(...await this.has(commits.slice(i, i + 1024).flatMap(c => c.sha ? [c.sha] : [])));
        return out;
      })());
      // Seed known trees/blobs from expectedOldSha and any already-remote parent commits of the pushed range.
      const seedCommits = new Set<string>();
      if (expectedOldSha) seedCommits.add(expectedOldSha);
      const incomingShas = new Set(commits.map(c => c.sha).filter((s): s is string => Boolean(s)));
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
      const prepared: PreparedCommit[] = [];
      for (const commit of commits) {
        const sha = gitObjectSha('commit', commit.raw);
        if (commit.sha && sha !== commit.sha) throw failure('source_commit_hash_mismatch', `Commit ${commit.sha} does not hash to its id`);
        if (present.has(sha)) continue;
        const fields = parseGitCommit(commit.raw);
        let tree: StoredTree;
        try {
          tree = await writeGitTree(fields.treeSha, { loadTree, loadBlob, publicCheck: !isPriv && !allowUnignored });
        } catch (cause) {
          const error = cause as Caught;
          if (error?.code === 'source_secret_blocked') {
            throw failure(error.code, `Commit ${sha.slice(0, 10)}: ${error.message}`, { commitSha: sha, paths: error.paths });
          }
          throw cause;
        }
        prepared.push({ sha, raw: commit.raw, treeRef: tree.ref, files: tree.files, bytes: tree.bytes });
      }
      const preparedTags: { readonly sha: string; readonly raw: Uint8Array }[] = [];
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
      const checkHas = async (shas: readonly string[]): Promise<ReadonlySet<string>> => {
        const uniq = [...new Set(shas)].filter(s => !skip(s));
        if (!uniq.length || typeof has !== 'function') return new Set();
        const found = await has(uniq);
        return found instanceof Set ? found : new Set(found);
      };
      const excluded = new Set<string>();
      const seen = new Set<string>();
      const order: string[] = [];
      const tagObjects: { readonly sha: string; readonly raw: Uint8Array }[] = [];
      const visitCommit = async (sha: string): Promise<void> => {
        const stack: [sha: string, expanded: boolean][] = [[sha, false]];
        while (stack.length) {
          const [cur, expanded] = stack.pop()!;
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
        let cur: string | null = tip;
        for (let depth = 0; depth < 8 && cur; depth++) {
          const tag = await tagOf(cur);
          if (!tag) break;
          if (!skip(tag.sha) && !(await checkHas([tag.sha])).has(tag.sha)) tagObjects.push(tag);
          cur = tag.targetType === 'commit' || tag.targetType === 'tag' ? tag.targetSha : null;
        }
        if (cur) await visitCommit(cur);
      }
      const written = new Set<string>();
      const writeTree = async (sha: string, ref: SourceObjectRef | null): Promise<void> => {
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
    async setDefaultBranch(branch, { operationId } = {}) {
      await submit(operationId, { action: 'setDefaultBranch', branch });
    },
    /**
     * Set a published branch's read policy (who the host serves it to, e.g.
     * `{ read: { mode: 'restricted', groups: ['github-team:acme/eng'] } }`; an administrator).
     */
    async configureBranch(branch, policy) {
      return { ...(await ownerCall('branches.setPolicy', [branch, policy])), accepted: true };
    },
    /** Route `target` (`account:<id>`, `pk:<hex>`, `invite:<id>`, `link:<id>`) to `branch` at the page address, or clear it (`branch: null`). */
    async route(target, branch, { group: named } = {}) {
      if (await isPrivateLog()) {
        // Where nobody names a group: the one whose people the branch is published to, and a target is in one group's routes at most
        const { privateReleases, routedIn } = named === undefined ? await logBranches() : {};
        const held = routedIn?.get(target) ?? [], group = named ?? (branch ? privateReleases?.get(branch)?.group : held[0]) ?? 'default';
        if (target === 'default') {
          if (!branch) throw failure('private_release_branch_invalid', 'Default branch cannot be cleared.');
          return { ...(await ownerCall('privatePub.defaultBranch', [{ branch, group }])), encrypted: true, accepted: true };
        }
        const routed = await ownerCall('privatePub.route', [{ target, branch, group }]);
        for (const other of held) if (other !== group) await ownerCall('privatePub.route', [{ target, branch: null, group: other }]);
        return { ...routed, encrypted: true, accepted: true };
      }
      return { ...(await ownerCall('branches.route', [target, branch])), accepted: true };
    },
    async serveDefault(branch) {
      const { listed, privateReleases } = await logBranches();
      if (!privateReleases.has(branch) && !listed.branches.some(at => at.name === branch && at.treeRoot)) return false;
      await repo.route('default', branch);
      return true;
    },
    /** Record the mirror remote (credentials, query and fragment are stripped first). */
    async setMirror({ url, lastSha, operationId } = {} as { readonly url: string | null; readonly lastSha?: string; readonly operationId?: string }) {
      await submit(operationId, { action: 'setMirror', url: url === null ? null : redactGitRemoteUrl(url), ...(lastSha ? { lastSha } : {}) });
    },
    /** Read upstream template/remote metadata from `tendril.json` and `refs/remotes/upstream/<branch>`. */
    async upstream({ ref } = {}) {
      if (!(await isBound())) return null;
      const head = await commitOf(ref ?? null);
      type UpstreamManifestShape = { readonly upstream?: Record<string, unknown> | null; readonly upstreamUrl?: string };
      let manifest: UpstreamManifestShape | null = null;
      if (head) {
        try {
          const entry = await lookup(head, PAGE_MANIFEST_FILE);
          if (entry && entry.mode !== TREE_MODE) {
            const parsed = JSON.parse(decoder.decode(await readBlob(entry.sha, entry.ref, PAGE_MANIFEST_FILE))) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as UpstreamManifestShape;
          }
        } catch { /* optional manifest */ }
      }
      const loaded = manifest as UpstreamManifestShape | null;
      const raw = loaded?.upstream && typeof loaded.upstream === 'object' && !Array.isArray(loaded.upstream) ? loaded.upstream : null;
      const url = (raw?.url as string | undefined) || loaded?.upstreamUrl || null;
      if (!url) return null;
      const branch = typeof raw?.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main';
      const trackedRefSha = (await query({ kind: 'resolve', ref: `refs/remotes/upstream/${branch}` }))?.sha ?? null;
      return {
        name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'upstream',
        url: redactGitRemoteUrl(url),
        ...(typeof raw?.logId === 'string' && /^[0-9a-f]{64}$/u.test(raw.logId) ? { logId: raw.logId } : {}),
        ...(raw?.kind === 'home-bundle' ? { kind: 'home-bundle' as const } : {}),
        ...(typeof raw?.releaseKey === 'string' ? { releaseKey: raw.releaseKey } : {}),
        ...(raw?.releaseChannel && typeof raw.releaseChannel === 'object' && !Array.isArray(raw.releaseChannel)
          ? { releaseChannel: raw.releaseChannel as Record<string, unknown> } : {}),
        ...(typeof raw?.manifestHash === 'string' && /^[0-9a-f]{64}$/u.test(raw.manifestHash) ? { manifestHash: raw.manifestHash } : {}),
        branch,
        baseCommitSha: trackedRefSha || (typeof raw?.baseCommitSha === 'string' && /^[0-9a-f]{40}$/u.test(raw.baseCommitSha) ? raw.baseCommitSha : null),
        baseReleaseRev: typeof raw?.baseReleaseRev === 'number' && Number.isInteger(raw.baseReleaseRev) ? raw.baseReleaseRev : null,
        baseTreeRoot: typeof raw?.baseTreeRoot === 'string' ? raw.baseTreeRoot : null,
        policy: raw?.policy === 'auto' || raw?.policy === 'auto-ff' || raw?.policy === 'manual' ? raw.policy : 'prompt',
        ...(Array.isArray(raw?.trustedSigners) ? { trustedSigners: raw.trustedSigners.filter((s): s is string => typeof s === 'string') } : {}),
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
        const cur = queue.shift()!;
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
        const cur = queue.shift()!;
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
  };
  return Object.freeze(repo);
}
