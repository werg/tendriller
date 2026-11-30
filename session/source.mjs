// Self-hosted Git-compatible source repository helpers for Tendriller pages (`chronolog/source`).
// Works identically in Node CLI, `git-remote-tendril`, browser Workers, and Hosted MCP (zero `node:*` imports).
import {
  casRef,
  computeBlobDagHash,
  computeGitCommitSha1,
  ContentAddressedStore,
  decodeTreeNode,
  gitTreeHashFromFiles,
  MemoryBytesStore,
  parseCasRef,
  putSourceTreeToCas,
  readBlobDag,
  readSourceTreeFromCas,
} from '@chronolog/peer-session/kernel';

export const SOURCE_TOPIC = 'source';
export const SOURCE_FORMAT = 'chronolog-source/v1';
export const PAGE_MANIFEST_FILE = 'tendril.json';
export const PAGE_MANIFEST_FORMAT = 'tendriller-page/v1';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const NAME_RE = /^[a-z][a-z0-9-]{0,47}$/u;
const SHA1_RE = /^[0-9a-f]{40}$/u;
const MAX_PRIVATE_INLINE_BYTES = 192 * 1024;

function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes).toString('base64');
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Paths excluded by default from self-hosted Tendril source trees. */
export const DEFAULT_SOURCE_IGNORE = Object.freeze([
  '.git',
  '.tendriller',
  'node_modules',
  'dist',
  '.DS_Store',
  'configuration.json',
  'wrap-key.json',
  '.env',
]);

const SECRET_FILE_PATTERNS = Object.freeze([
  /(?:^|\/)\.env(?:\..+)?$/iu,
  /(?:^|\/)\.tendriller(?:\/|$)/u,
  /(?:^|\/)wrap-key\.json$/iu,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/iu,
  /\.(?:pem|key|p12|pfx|keystore)$/iu,
  /(?:^|\/)node_modules(?:\/|$)/u,
]);

export function normalizeSourcePath(raw) {
  const cleaned = String(raw ?? '').replace(/^\/+/u, '').replaceAll('\\', '/');
  if (!cleaned || cleaned.includes('\0')) throw new Error(`Invalid source path: ${raw}`);
  const parts = cleaned.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git' || p === '__proto__')) throw new Error(`Invalid source path: ${raw}`);
  return cleaned;
}

export function isIgnoredSourcePath(rawPath) {
  const path = String(rawPath ?? '').replace(/^\/+/u, '').replaceAll('\\', '/');
  const segments = path.split('/');
  if (segments.some(seg => DEFAULT_SOURCE_IGNORE.includes(seg))) return true;
  if (segments.some(seg => seg.startsWith('.env'))) return true;
  return SECRET_FILE_PATTERNS.some(re => re.test(path));
}

/** Fail closed if secret-like paths appear in a public source tree unless explicitly bypassed. */
export function assertPublicSourceSafe(files, { allowUnignored = false } = {}) {
  if (allowUnignored) return;
  const blocked = Object.keys(files).filter(path => SECRET_FILE_PATTERNS.some(re => re.test(path)));
  if (blocked.length) {
    const err = new Error(`Refusing to publish sensitive or ignored paths to public source: ${blocked.join(', ')}`);
    err.code = 'source_secret_blocked';
    err.paths = blocked;
    throw err;
  }
}

/** Validate declarative `tendril.json` (`format: "tendriller-page/v1"`). */
export function validatePageManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('tendril.json must be a JSON object.');
  }
  if (value.format !== PAGE_MANIFEST_FORMAT) {
    throw new Error(`tendril.json requires "format": "${PAGE_MANIFEST_FORMAT}".`);
  }
  if (typeof value.name !== 'string' || !NAME_RE.test(value.name)) {
    throw new Error('tendril.json "name" must be lowercase letters, digits and dashes (1-48 chars).');
  }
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
  });
}

export function defaultGitIdentity({ name = 'Tendriller Agent', email = 'agent@tendriller.local', timestampSec = Math.floor(Date.now() / 1000), tzOffset = '+0000' } = {}) {
  return { name, email, timestampSec, tzOffset };
}

export function readSourceState(session) {
  const raw = session?.topic?.(SOURCE_TOPIC);
  if (!raw || typeof raw !== 'object' || raw.format !== SOURCE_FORMAT) return null;
  return raw;
}

export function resolveSourceCommit(state, refOrSha = undefined) {
  if (!state || state.format !== SOURCE_FORMAT) return null;
  const defaultRef = `refs/heads/${state.defaultBranch || 'main'}`;
  const key = refOrSha || defaultRef;
  const sha = state.refs?.[key]
    ?? state.refs?.[`refs/heads/${key}`]
    ?? state.refs?.[`refs/tags/${key}`]
    ?? (state.commits?.[key] ? key : null);
  return sha ? (state.commits?.[sha] ?? null) : null;
}

/** Read a single file's bytes from a source commit (CAS -> inlineBlobs -> session.content fallback). */
export async function readSourceFileBytes(session, commit, path, { state = readSourceState(session), publicMirror } = {}) {
  const normalized = normalizeSourcePath(path);
  const entry = commit?.files?.[normalized];
  const partition = session?.genesis?.privateLog ? 'any' : 'public';
  const verifiedFile = (bytes, ref) => bytes && casRef(computeBlobDagHash(bytes)) === ref ? bytes : null;

  // 1. Try CAS directly via session.readCasPayload / exportCasNodes
  if (entry?.casRef && typeof session?.exportCasNodes === 'function') {
    const blobHash = parseCasRef(entry.casRef);
    try {
      const nodes = await session.exportCasNodes([blobHash], partition === 'any', { subgraph: true, maxNodes: 256 });
      if (nodes.length > 0) {
        const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        for (const node of nodes) await cas.putRaw(node.hash, node.bytes, node.partition);
        const bytes = await readBlobDag(cas, blobHash, partition);
        if (verifiedFile(bytes, entry.casRef)) return bytes;
      }
    } catch { /* fall through to inline/content */ }
  }

  // 2. Try treeRef in CAS
  if (commit?.treeRef && typeof session?.exportCasNodes === 'function') {
    const treeHash = parseCasRef(commit.treeRef);
    try {
      const nodes = await session.exportCasNodes([treeHash], partition === 'any', { subgraph: true, maxNodes: 512 });
      if (nodes.length > 0) {
        const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        for (const node of nodes) await cas.putRaw(node.hash, node.bytes, node.partition);
        const treeNode = await cas.get(treeHash, partition);
        if (treeNode) {
          const decoded = decodeTreeNode(treeNode.bytes);
          const ref = decoded.entries[normalized];
          if (ref) {
            const bytes = await readBlobDag(cas, parseCasRef(ref), partition);
            if (verifiedFile(bytes, ref)) return bytes;
          }
        }
      }
    } catch { /* fall through */ }
  }

  // 3. Try encrypted inlineBlobs inside private source topic state (for async blind-host sync / Hosted MCP)
  if (entry?.casRef && state?.inlineBlobs?.[entry.casRef]) {
    const bytes = verifiedFile(base64ToBytes(state.inlineBlobs[entry.casRef]), entry.casRef);
    if (bytes) return bytes;
  }

  // 4. Try session.content (lazy P2P encrypted blob)
  if (entry?.contentRef && session?.content?.get) {
    const bytes = await session.content.get(entry.contentRef);
    if (verifiedFile(bytes, entry.casRef)) return bytes;
  }

  if (partition === 'public' && publicMirror && entry?.casRef) {
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    const nodes = await publicMirror.fetchSubgraph(entry.casRef, { maxNodes: 256, maxBytes: 4 * 1024 * 1024 });
    for (const node of nodes) await cas.putRaw(node.hash, node.bytes, 'public');
    return verifiedFile(await readBlobDag(cas, parseCasRef(entry.casRef), 'public'), entry.casRef);
  }
  return null;
}

/** Read all files of a commit as `{ [path]: Uint8Array }`. */
export async function readAllSourceFiles(session, refOrSha = undefined) {
  const state = readSourceState(session);
  const commit = resolveSourceCommit(state, refOrSha);
  if (!commit) return null;
  const partition = session?.genesis?.privateLog ? 'any' : 'public';
  if (computeGitCommitSha1(commit) !== commit.gitSha) throw new Error(`SOURCE_COMMIT_HASH_MISMATCH:${commit.gitSha}`);

  // Fast path: pull whole treeRef subgraph from CAS at once
  if (commit.treeRef && typeof session?.exportCasNodes === 'function') {
    try {
      const treeHash = parseCasRef(commit.treeRef);
      const nodes = await session.exportCasNodes([treeHash], partition === 'any', { subgraph: true, maxNodes: 1024 });
      if (nodes.length > 0) {
        const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        for (const node of nodes) await cas.putRaw(node.hash, node.bytes, node.partition);
        const loaded = await readSourceTreeFromCas(cas, commit.treeRef, partition, commit.fileModes);
        if (loaded.treeSha === commit.treeSha) return { commit, files: loaded.files, treeSha: loaded.treeSha };
      }
    } catch { /* fall through to per-file recovery */ }
  }

  // Fallback path: recover each file from inlineBlobs / session.content
  const files = {};
  const paths = Object.keys(commit.files ?? {}).sort();
  for (const path of paths) {
    const bytes = await readSourceFileBytes(session, commit, path, { state });
    if (!bytes) throw new Error(`SOURCE_FILE_UNAVAILABLE:${path}`);
    files[path] = bytes;
  }
  const treeSha = gitTreeHashFromFiles(files, commit.fileModes);
  if (treeSha !== commit.treeSha) throw new Error(`SOURCE_TREE_HASH_MISMATCH:${commit.gitSha}`);
  return { commit, files, treeSha };
}

/** List file paths & metadata at `refOrSha`. */
export function listSourceFiles(session, refOrSha = undefined) {
  const state = readSourceState(session);
  const commit = resolveSourceCommit(state, refOrSha);
  if (!commit) return null;
  const entries = Object.entries(commit.files ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, meta]) => ({
      path,
      bytes: meta.bytes,
      mode: meta.mode ?? '100644',
      casRef: meta.casRef,
    }));
  return { commitSha: commit.gitSha, treeSha: commit.treeSha, treeRef: commit.treeRef, files: entries };
}

/** Build a single Git-SHA-accurate commit + CAS nodes from a file map (without submitting yet). */
export async function prepareSourceCommit(files, {
  fileModes = undefined,
  parents = [],
  message = 'Update source\n',
  author = defaultGitIdentity(),
  committer = author,
  encoding = undefined,
  gpgsig = undefined,
  extraHeaders = undefined,
  partition = 'public',
  includeInlineBlobs = partition === 'private',
} = {}) {
  const scratchCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const stored = await putSourceTreeToCas(scratchCas, files, partition, fileModes);
  const finalMessage = message.endsWith('\n') ? message : `${message}\n`;
  const gitSha = computeGitCommitSha1({
    treeSha: stored.treeSha,
    parents,
    author,
    committer,
    message: finalMessage,
    ...(encoding !== undefined ? { encoding } : {}),
    ...(gpgsig !== undefined ? { gpgsig } : {}),
    ...(extraHeaders !== undefined ? { extraHeaders } : {}),
  });
  const commit = {
    gitSha,
    treeSha: stored.treeSha,
    treeRef: stored.treeRef,
    ...(fileModes && Object.keys(fileModes).length ? { fileModes } : {}),
    files: stored.fileEntries,
    parents: [...parents],
    author,
    committer,
    message: finalMessage,
    ...(encoding !== undefined ? { encoding } : {}),
    ...(gpgsig !== undefined ? { gpgsig } : {}),
    ...(extraHeaders && extraHeaders.length ? { extraHeaders } : {}),
  };

  const casNodes = [];
  for (const hash of await scratchCas.reachable([stored.treeHash])) {
    const raw = await scratchCas.getRaw(hash, partition);
    if (raw) casNodes.push({ hash, bytes: raw, partition });
  }

  let inlineBlobs;
  if (includeInlineBlobs) {
    inlineBlobs = {};
    for (const [path, bytes] of Object.entries(stored.normalizedFiles)) {
      if (bytes.byteLength <= MAX_PRIVATE_INLINE_BYTES) {
        const ref = stored.fileEntries[path].casRef;
        inlineBlobs[ref] = bytesToBase64(bytes);
      }
    }
  }
  return { commit, casNodes, inlineBlobs, normalizedFiles: stored.normalizedFiles };
}

/**
 * Commit a file map (or incremental patch on top of current HEAD) to the Tendril's `source` topic
 * in a single atomic Chronolog operation.
 */
export async function commitSourceFiles(session, {
  files,
  patch = undefined,
  fileModes = undefined,
  ref = undefined,
  message = 'Update source\n',
  author = defaultGitIdentity(),
  committer = author,
  expectedOldSha = undefined,
  force = false,
  published = undefined,
  allowUnignored = false,
  operationId = undefined,
} = {}) {
  const privateLog = Boolean(session?.genesis?.privateLog);
  const partition = privateLog ? 'private' : 'public';
  const state = readSourceState(session);
  const targetRef = ref ?? `refs/heads/${state?.defaultBranch || 'main'}`;
  const currentHead = state?.refs?.[targetRef] ?? null;
  const baseSha = expectedOldSha !== undefined ? expectedOldSha : currentHead;

  let nextFiles;
  let nextModes = fileModes ? { ...fileModes } : {};
  if (patch && typeof patch === 'object') {
    const existing = currentHead ? await readAllSourceFiles(session, currentHead) : null;
    nextFiles = existing ? { ...existing.files } : {};
    if (existing?.commit?.fileModes) nextModes = { ...existing.commit.fileModes, ...nextModes };
    for (const [rawPath, content] of Object.entries(patch)) {
      const path = normalizeSourcePath(rawPath);
      if (content === null || content === undefined) {
        delete nextFiles[path];
        delete nextModes[path];
      } else {
        nextFiles[path] = typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content);
      }
    }
  } else {
    nextFiles = {};
    for (const [rawPath, content] of Object.entries(files ?? {})) {
      const path = normalizeSourcePath(rawPath);
      nextFiles[path] = typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content);
    }
  }

  if (!privateLog) assertPublicSourceSafe(nextFiles, { allowUnignored });

  const prepared = await prepareSourceCommit(nextFiles, {
    fileModes: Object.keys(nextModes).length ? nextModes : undefined,
    parents: baseSha ? [baseSha] : [],
    message,
    author,
    committer,
    partition,
    includeInlineBlobs: privateLog,
  });

  // For private logs, omit already-stored inlineBlobs to avoid resending unchanged files
  let deltaInlineBlobs;
  if (privateLog && prepared.inlineBlobs) {
    deltaInlineBlobs = {};
    for (const [refKey, b64] of Object.entries(prepared.inlineBlobs)) {
      if (!state?.inlineBlobs?.[refKey]) deltaInlineBlobs[refKey] = b64;
    }
    if (!Object.keys(deltaInlineBlobs).length) deltaInlineBlobs = undefined;
  }

  // Also upload oversized private files via session.content if present
  if (privateLog && session?.content?.put) {
    for (const [path, bytes] of Object.entries(prepared.normalizedFiles)) {
      if (bytes.byteLength > MAX_PRIVATE_INLINE_BYTES) {
        const contentRef = await session.content.put(bytes, { visibility: 'private' });
        prepared.commit.files[path] = { ...prepared.commit.files[path], contentRef };
      }
    }
  }

  await session.mergeFacts({
    publicOps: [],
    encryptedEnvelopes: [],
    casNodes: prepared.casNodes,
    retentions: [],
    evidence: [],
  });

  const op = await session.submit({
    operationId: operationId ?? `source-push-${prepared.commit.gitSha.slice(0, 16)}-${Date.now()}`,
    updates: [{
      topic: SOURCE_TOPIC,
      input: {
        action: 'push',
        ref: targetRef,
        expectedOldSha: baseSha,
        newSha: prepared.commit.gitSha,
        ...(force ? { force: true } : {}),
        commits: [prepared.commit],
        ...(deltaInlineBlobs ? { inlineBlobs: deltaInlineBlobs } : {}),
        ...(published ? { published: { ...published, commitSha: prepared.commit.gitSha } } : {}),
      },
    }],
  });
  const receipt = await op.materialized();
  return { commit: prepared.commit, receipt, casNodes: prepared.casNodes, op };
}

/**
 * Push a multi-commit batch `[C1..Ck]` in a single atomic Chronolog operation (used by `git-remote-tendril`).
 */
export async function pushSourceCommitBatch(session, {
  ref,
  expectedOldSha,
  newSha,
  force = false,
  commits,
  casNodes = [],
  inlineBlobs = undefined,
  published = undefined,
  operationId = undefined,
} = {}) {
  if (!SHA1_RE.test(newSha)) throw new Error(`Invalid target commit SHA: ${newSha}`);
  if (casNodes.length > 0) {
    await session.mergeFacts({
      publicOps: [],
      encryptedEnvelopes: [],
      casNodes,
      retentions: [],
      evidence: [],
    });
  }
  const op = await session.submit({
    operationId: operationId ?? `source-batch-${newSha.slice(0, 16)}-${Date.now()}`,
    updates: [{
      topic: SOURCE_TOPIC,
      input: {
        action: 'push',
        ref,
        expectedOldSha,
        newSha,
        ...(force ? { force: true } : {}),
        commits,
        ...(inlineBlobs && Object.keys(inlineBlobs).length ? { inlineBlobs } : {}),
        ...(published ? { published } : {}),
      },
    }],
  });
  const receipt = await op.materialized();
  return { receipt, op };
}

export async function stampSourcePublished(session, published, { operationId } = {}) {
  const op = await session.submit({
    operationId: operationId ?? `source-published-${published.commitSha.slice(0, 16)}-${Date.now()}`,
    updates: [{ topic: SOURCE_TOPIC, input: { action: 'stampPublished', published } }],
  });
  return op.materialized();
}

/** Produce a compact line-level unified diff summary between two `{ [path]: Uint8Array | string }` trees. */
export function diffSourceTrees(baseFiles = {}, headFiles = {}) {
  const paths = [...new Set([...Object.keys(baseFiles), ...Object.keys(headFiles)])].sort();
  const added = [], modified = [], deleted = [];
  const toText = value => (typeof value === 'string' ? value : decoder.decode(value));
  for (const path of paths) {
    const a = baseFiles[path];
    const b = headFiles[path];
    if (a === undefined && b !== undefined) {
      added.push({ path, bytes: typeof b === 'string' ? encoder.encode(b).byteLength : b.byteLength });
    } else if (a !== undefined && b === undefined) {
      deleted.push({ path, bytes: typeof a === 'string' ? encoder.encode(a).byteLength : a.byteLength });
    } else if (a !== undefined && b !== undefined) {
      const ta = toText(a);
      const tb = toText(b);
      if (ta !== tb) {
        const aLines = ta.split('\n');
        const bLines = tb.split('\n');
        let addedLines = 0, removedLines = 0;
        const aSet = new Map();
        for (const l of aLines) aSet.set(l, (aSet.get(l) ?? 0) + 1);
        for (const l of bLines) {
          const n = aSet.get(l) ?? 0;
          if (n > 0) aSet.set(l, n - 1);
          else addedLines++;
        }
        for (const n of aSet.values()) removedLines += n;
        modified.push({ path, addedLines, removedLines });
      }
    }
  }
  return { added, modified, deleted };
}
