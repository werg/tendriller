// Git <-> chronolog/source bridge: lossless two-way Git fast-import/fast-export,
// git-remote-tendril helper protocol, fork-as-remote sync, and GitHub mirroring.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Lazy-load `@tendriller/core/source` so standalone `bin/tendril.mjs` (used during
// `workspace upgrade` before workspace node_modules exist) has zero top-level core imports.
let _sourceCore;
const loadSourceCore = () => (_sourceCore ??= import('@tendriller/core/source'));

const SOURCE_TOPIC = 'source';
const DEFAULT_IGNORE = new Set(['.git', '.tendriller', 'node_modules', 'dist', '.DS_Store', 'configuration.json', 'wrap-key.json', '.env']);
const SECRET_RE = [
  /(?:^|\/)\.env(?:\..+)?$/iu,
  /(?:^|\/)\.tendriller(?:\/|$)/u,
  /(?:^|\/)wrap-key\.json$/iu,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/iu,
  /\.(?:pem|key|p12|pfx|keystore)$/iu,
  /(?:^|\/)node_modules(?:\/|$)/u,
];
const isIgnoredSourcePath = raw => {
  const path = String(raw ?? '').replace(/^\/+/u, '').replaceAll('\\', '/');
  const segs = path.split('/');
  return segs.some(s => DEFAULT_IGNORE.has(s) || s.startsWith('.env')) || SECRET_RE.some(re => re.test(path));
};
const normalizeSourcePath = raw => {
  const cleaned = String(raw ?? '').replace(/^\/+/u, '').replaceAll('\\', '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error(`Invalid source path: ${raw}`);
  }
  return cleaned;
};
const assertPublicSourceSafe = (files, { allowUnignored = false } = {}) => {
  if (allowUnignored) return;
  const blocked = Object.keys(files).filter(p => SECRET_RE.some(re => re.test(p)));
  if (blocked.length) {
    const err = new Error(`Refusing to publish sensitive or ignored paths to public source: ${blocked.join(', ')}`);
    err.code = 'source_secret_blocked';
    throw err;
  }
};
const readSourceState = session => {
  const raw = session?.topic?.(SOURCE_TOPIC);
  return raw && typeof raw === 'object' && raw.format === 'chronolog-source/v1' ? raw : null;
};
export function resolveSourceCommit(state, refOrSha = undefined) {
  if (!state || state.format !== 'chronolog-source/v1') return null;
  const key = refOrSha || `refs/heads/${state.defaultBranch || 'main'}`;
  const sha = state.refs?.[key] ?? state.refs?.[`refs/heads/${key}`] ?? state.refs?.[`refs/tags/${key}`] ?? (state.commits?.[key] ? key : null);
  return sha ? (state.commits?.[sha] ?? null) : null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SHA1_RE = /^[0-9a-f]{40}$/u;
const ZERO_SHA = '0'.repeat(40);

export function parseTendrilRemoteUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (text.startsWith('tendril://page/')) {
    const slug = text.slice('tendril://page/'.length).replace(/\/+$/u, '');
    return { kind: 'workspace-page', slug };
  }
  if (text.startsWith('tendril://https/')) {
    return { kind: 'url', url: `https://${text.slice('tendril://https/'.length)}` };
  }
  if (text.startsWith('tendril://http/')) {
    return { kind: 'url', url: `http://${text.slice('tendril://http/'.length)}` };
  }
  if (text.startsWith('tendril://file/')) {
    return { kind: 'file', path: text.slice('tendril://file/'.length) };
  }
  if (/^https?:\/\//u.test(text)) return { kind: 'url', url: text };
  return { kind: 'workspace-page', slug: text };
}

export function formatTendrilRemoteUrl(target) {
  if (/^https:\/\//u.test(target)) return `tendril://https/${target.slice('https://'.length)}`;
  if (/^http:\/\//u.test(target)) return `tendril://http/${target.slice('http://'.length)}`;
  return `tendril://page/${target}`;
}

/** Walk a local page directory into `{ files, fileModes }`, skipping ignored/secret files. */
export async function collectDirectorySourceFiles(dir, { allowUnignored = false, privateLog = false } = {}) {
  const files = {};
  const fileModes = {};
  const walk = async (cur, prefix = '') => {
    for (const entry of (await readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnoredSourcePath(rel)) {
        if (!allowUnignored) continue;
      }
      const full = join(cur, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        const target = await readlink(full);
        files[rel] = encoder.encode(target);
        fileModes[rel] = '120000';
      } else if (st.isDirectory()) {
        await walk(full, rel);
      } else if (st.isFile()) {
        files[rel] = new Uint8Array(await readFile(full));
        if ((st.mode & 0o111) !== 0) fileModes[rel] = '100755';
      }
    }
  };
  await walk(dir);
  if (!privateLog) assertPublicSourceSafe(files, { allowUnignored });
  return { files, fileModes };
}

/** Topological order (parents before children) for all commits reachable from `refs`. */
export function collectReachableCommitsTopo(state, targetRefs = null) {
  const commits = state?.commits ?? {};
  const refEntries = targetRefs
    ? targetRefs.map(r => [r, state?.refs?.[r]]).filter(([, sha]) => Boolean(sha))
    : Object.entries(state?.refs ?? {});
  const visited = new Set();
  const order = [];
  const visit = sha => {
    if (!sha || visited.has(sha) || !commits[sha]) return;
    visited.add(sha);
    for (const p of commits[sha].parents ?? []) visit(p);
    order.push(commits[sha]);
  };
  for (const [, sha] of refEntries) visit(sha);
  return order;
}

function quoteFastImportPath(path) {
  if (/[\n"\\]/u.test(path)) {
    return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
  }
  return path;
}

function unquoteFastImportPath(raw) {
  if (!raw.startsWith('"')) return raw;
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length - 1) {
      const next = raw[++i];
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === '"' || next === '\\') out += next;
      else if (/[0-7]/u.test(next)) {
        const oct = next + raw.slice(i + 1, i + 3);
        i += 2;
        out += String.fromCharCode(parseInt(oct, 8));
      } else out += next;
    } else {
      out += raw[i];
    }
  }
  return out;
}

/**
 * Emit a bit-identical `git fast-import` byte stream for `commits` and `refs`,
 * preserving exact author/committer timestamps, timezones, parents, message, encoding,
 * and file modes (`100644`, `100755`, `120000`) so imported Git commit SHAs match 100%.
 */
export function buildFastImportStream({ state, commits, filesByCommitSha, targetRefs = null }) {
  const chunks = [];
  const pushText = text => chunks.push(encoder.encode(text));
  const markBySha = new Map();
  let nextMark = 1;

  for (const commit of commits) {
    const mark = nextMark++;
    markBySha.set(commit.gitSha, mark);
    // Attach commit to a temporary scratch ref; final `reset` lines set exact refs at the end.
    pushText(`commit refs/tendril-import/tmp\n`);
    pushText(`mark :${mark}\n`);
    pushText(`author ${commit.author.name} <${commit.author.email}> ${commit.author.timestampSec} ${commit.author.tzOffset}\n`);
    pushText(`committer ${commit.committer.name} <${commit.committer.email}> ${commit.committer.timestampSec} ${commit.committer.tzOffset}\n`);
    if (commit.encoding) pushText(`encoding ${commit.encoding}\n`);
    const msgBytes = encoder.encode(commit.message);
    pushText(`data ${msgBytes.byteLength}\n`);
    chunks.push(msgBytes);
    pushText('\n');
    if (commit.parents.length > 0) {
      const p0 = markBySha.get(commit.parents[0]);
      pushText(`from ${p0 ? `:${p0}` : commit.parents[0]}\n`);
      for (let i = 1; i < commit.parents.length; i++) {
        const pi = markBySha.get(commit.parents[i]);
        pushText(`merge ${pi ? `:${pi}` : commit.parents[i]}\n`);
      }
    }
    pushText('deleteall\n');
    const files = filesByCommitSha.get(commit.gitSha) ?? {};
    for (const path of Object.keys(files).sort()) {
      const bytes = files[path];
      const mode = commit.fileModes?.[path] ?? '100644';
      pushText(`M ${mode} inline ${quoteFastImportPath(path)}\n`);
      pushText(`data ${bytes.byteLength}\n`);
      chunks.push(bytes);
      pushText('\n');
    }
    pushText('\n');
  }

  const refs = targetRefs ?? Object.keys(state?.refs ?? {});
  for (const ref of refs) {
    const sha = state?.refs?.[ref];
    if (!sha) continue;
    const mark = markBySha.get(sha);
    pushText(`reset ${ref}\n`);
    pushText(`from ${mark ? `:${mark}` : sha}\n\n`);
  }
  pushText('done\n');

  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

function parseGitIdentityLine(rest) {
  const m = /^(.*) <([^>]*)> (\d+) ([+-]\d{4})$/u.exec(rest);
  if (!m) throw new Error(`Invalid Git identity line: ${rest}`);
  return { name: m[1], email: m[2], timestampSec: Number(m[3]), tzOffset: m[4] };
}

/**
 * Parse a `git fast-export` byte stream into commits, file trees, and ref updates.
 * Supports `blob`, `commit`, `reset`, `from`, `merge`, `M`, `D`, `deleteall`, `encoding`, `done`.
 */
export function parseFastExportStream(bytes, { existingCommits = {}, existingFilesBySha = new Map() } = {}) {
  let pos = 0;
  const len = bytes.byteLength;

  const readLine = () => {
    if (pos >= len) return null;
    let end = pos;
    while (end < len && bytes[end] !== 0x0a) end++;
    const line = decoder.decode(bytes.subarray(pos, end));
    pos = end < len ? end + 1 : len;
    return line;
  };

  const readData = sizeLine => {
    const n = Number(sizeLine.slice(5).trim());
    const slice = bytes.slice(pos, pos + n);
    pos += n;
    if (pos < len && bytes[pos] === 0x0a) pos++;
    return slice;
  };

  const blobsByMark = new Map();
  const commitsByMark = new Map();
  const filesByMark = new Map();
  const filesBySha = new Map(existingFilesBySha);
  const parsedCommits = [];
  const refUpdates = new Map(); // ref -> targetMarkOrSha

  const resolveMarkOrSha = token => {
    if (token.startsWith(':')) {
      const rec = commitsByMark.get(token);
      if (!rec) throw new Error(`Unknown fast-export commit mark: ${token}`);
      return { sha: token, files: filesByMark.get(token) ?? {}, modes: rec.fileModes ?? {} };
    }
    const existing = existingCommits[token];
    return { sha: token, files: filesBySha.get(token) ?? {}, modes: existing?.fileModes ?? {} };
  };

  while (pos < len) {
    const line = readLine();
    if (line === null) break;
    if (line === '' || line.startsWith('#') || line.startsWith('feature ') || line.startsWith('progress ')) continue;
    if (line === 'done') break;

    if (line === 'blob') {
      let mark = null;
      let next = readLine();
      while (next !== null && !next.startsWith('data ')) {
        if (next.startsWith('mark ')) mark = next.slice(5).trim();
        next = readLine();
      }
      if (!next) break;
      const data = readData(next);
      if (mark) blobsByMark.set(mark, data);
      continue;
    }

    if (line.startsWith('reset ')) {
      const ref = line.slice(6).trim();
      const savePos = pos;
      const next = readLine();
      if (next && next.startsWith('from ')) {
        const target = next.slice(5).trim();
        refUpdates.set(ref, target);
      } else {
        pos = savePos;
        refUpdates.set(ref, null);
      }
      continue;
    }

    if (line.startsWith('commit ')) {
      const ref = line.slice(7).trim();
      let mark = null;
      let originalOid = null;
      let author = null;
      let committer = null;
      let encoding;
      let message = '';
      const parents = [];
      let baseFiles = {};
      let baseModes = {};
      let initializedTree = false;

      while (pos < len) {
        const l = readLine();
        if (l === null || l === '') break;
        if (l.startsWith('mark ')) { mark = l.slice(5).trim(); continue; }
        if (l.startsWith('original-oid ')) { originalOid = l.slice(13).trim(); continue; }
        if (l.startsWith('author ')) { author = parseGitIdentityLine(l.slice(7)); continue; }
        if (l.startsWith('committer ')) { committer = parseGitIdentityLine(l.slice(10)); continue; }
        if (l.startsWith('encoding ')) { encoding = l.slice(9).trim(); continue; }
        if (l.startsWith('data ')) { message = decoder.decode(readData(l)); continue; }
        if (l.startsWith('from ')) {
          const resolved = resolveMarkOrSha(l.slice(5).trim());
          parents.push(resolved.sha);
          baseFiles = { ...resolved.files };
          baseModes = { ...resolved.modes };
          initializedTree = true;
          continue;
        }
        if (l.startsWith('merge ')) {
          const resolved = resolveMarkOrSha(l.slice(6).trim());
          parents.push(resolved.sha);
          continue;
        }
        if (l === 'deleteall') {
          baseFiles = {};
          baseModes = {};
          initializedTree = true;
          continue;
        }
        if (l.startsWith('D ')) {
          const p = normalizeSourcePath(unquoteFastImportPath(l.slice(2).trim()));
          delete baseFiles[p];
          delete baseModes[p];
          initializedTree = true;
          continue;
        }
        if (l.startsWith('M ')) {
          const m = /^M (\d{6}) (:\d+|inline|[0-9a-f]{40}) (.+)$/u.exec(l);
          if (!m) throw new Error(`Unsupported fast-export M command: ${l}`);
          const mode = m[1];
          const dataref = m[2];
          const p = normalizeSourcePath(unquoteFastImportPath(m[3]));
          let content;
          if (dataref === 'inline') {
            const dataLine = readLine();
            content = readData(dataLine);
          } else if (dataref.startsWith(':')) {
            content = blobsByMark.get(dataref);
            if (!content) throw new Error(`Unknown blob mark ${dataref} for ${p}`);
          } else {
            throw new Error(`Unsupported raw blob oid in fast-export: ${dataref}`);
          }
          baseFiles[p] = content;
          if (mode === '100755' || mode === '120000') baseModes[p] = mode;
          else delete baseModes[p];
          initializedTree = true;
          continue;
        }
      }

      if (!committer) throw new Error(`Missing committer in fast-export commit for ${ref}`);
      if (!author) author = committer;
      const cleanModes = Object.keys(baseModes).length ? baseModes : undefined;
      const entry = {
        ref,
        mark,
        originalOid,
        parents,
        author,
        committer,
        message,
        ...(encoding !== undefined ? { encoding } : {}),
        files: baseFiles,
        fileModes: cleanModes,
      };
      parsedCommits.push(entry);
      if (mark) {
        commitsByMark.set(mark, entry);
        filesByMark.set(mark, baseFiles);
      }
      refUpdates.set(ref, mark ?? entry);
      void initializedTree;
      continue;
    }
  }

  return { parsedCommits, refUpdates, commitsByMark, filesByMark };
}

/**
 * Push a parsed `git fast-export` stream into `session`'s `source` topic in one atomic Chronolog op per updated ref.
 */
export async function applyFastExportToSession(session, exportBytes, { forceRefs = new Set(), allowUnignored = false } = {}) {
  const { prepareSourceCommit, pushSourceCommitBatch, readAllSourceFiles } = await loadSourceCore();
  const privateLog = Boolean(session?.genesis?.privateLog);
  const partition = privateLog ? 'private' : 'public';
  const state = readSourceState(session) ?? { format: 'chronolog-source/v1', defaultBranch: 'main', hashAlgorithm: 'sha1', refs: {}, commits: {} };

  // Preload files for existing ref tips so incremental fast-export streams (`from <sha>`) inherit unchanged files
  const existingFilesBySha = new Map();
  for (const sha of new Set(Object.values(state.refs ?? {}))) {
    const loaded = await readAllSourceFiles(session, sha);
    if (loaded) existingFilesBySha.set(sha, loaded.files);
  }

  const parsed = parseFastExportStream(exportBytes, { existingCommits: state.commits ?? {}, existingFilesBySha });
  const preparedByMark = new Map();
  const preparedCommits = [];
  const allCasNodes = [];
  const seenCas = new Set();
  const inlineBlobs = privateLog ? {} : undefined;

  for (const item of parsed.parsedCommits) {
    if (!privateLog) assertPublicSourceSafe(item.files, { allowUnignored });
    const resolvedParents = item.parents.map(p => (p.startsWith(':') ? preparedByMark.get(p).commit.gitSha : p));
    const prep = await prepareSourceCommit(item.files, {
      fileModes: item.fileModes,
      parents: resolvedParents,
      message: item.message,
      author: item.author,
      committer: item.committer,
      ...(item.encoding !== undefined ? { encoding: item.encoding } : {}),
      partition,
      includeInlineBlobs: privateLog,
    });
    if (item.originalOid && SHA1_RE.test(item.originalOid) && prep.commit.gitSha !== item.originalOid) {
      throw new Error(`GIT_SHA_MISMATCH: expected ${item.originalOid}, computed ${prep.commit.gitSha}`);
    }
    if (item.mark) preparedByMark.set(item.mark, prep);
    preparedCommits.push({ ref: item.ref, prep });
    for (const node of prep.casNodes) {
      const k = `${node.partition}:${node.hash}`;
      if (!seenCas.has(k)) { seenCas.add(k); allCasNodes.push(node); }
    }
    if (privateLog && prep.inlineBlobs) {
      for (const [refKey, b64] of Object.entries(prep.inlineBlobs)) {
        if (!state.inlineBlobs?.[refKey]) inlineBlobs[refKey] = b64;
      }
    }
  }

  const results = [];
  for (const [ref, target] of parsed.refUpdates.entries()) {
    const expectedOldSha = state.refs?.[ref] ?? null;
    if (target === null) {
      const op = await session.submit({
        operationId: `source-del-${ref}-${Date.now()}`,
        updates: [{ topic: SOURCE_TOPIC, input: { action: 'deleteRef', ref, expectedOldSha } }],
      });
      const receipt = await op.materialized();
      results.push({ ref, ok: receipt.outcome === 'accepted', reason: receipt.rejectionCode });
      continue;
    }
    const newSha = typeof target === 'string'
      ? (target.startsWith(':') ? preparedByMark.get(target).commit.gitSha : target)
      : preparedCommits.find(c => c.ref === ref)?.prep.commit.gitSha;
    const commitsForRef = preparedCommits.map(c => c.prep.commit);
    const { receipt } = await pushSourceCommitBatch(session, {
      ref,
      expectedOldSha,
      newSha,
      force: forceRefs.has(ref),
      commits: commitsForRef,
      casNodes: allCasNodes,
      inlineBlobs,
    });
    results.push({ ref, newSha, ok: receipt.outcome === 'accepted', reason: receipt.rejectionCode });
  }
  return results;
}

/**
 * Full `gitremote-helpers(7)` protocol loop (`import` + `export` capabilities).
 * Invoked by `git-remote-tendril` when Git runs `git clone|fetch|push tendril://...`.
 */
export async function runGitRemoteHelper({ remoteName, remoteUrl, stdin, stdout, stderr, withTargetSession }) {
  const chunks = [];
  let lineBuffer = '';
  let eof = false;
  const lineQueue = [];
  let lineWaiter = null;

  const pushChunk = buf => {
    chunks.push(buf);
    lineBuffer += decoder.decode(buf, { stream: true });
    let idx;
    while ((idx = lineBuffer.indexOf('\n')) >= 0) {
      const line = lineBuffer.slice(0, idx);
      lineBuffer = lineBuffer.slice(idx + 1);
      if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(line); }
      else lineQueue.push(line);
    }
  };

  // For `export`, Git streams raw binary fast-export bytes directly on stdin until `done\n`.
  // Reading chunks manually avoids corrupting binary blob bytes inside UTF-8 line buffers.
  const rawChunks = [];
  let rawWaiter = null;
  stdin.on('data', chunk => {
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (rawWaiter) { const w = rawWaiter; rawWaiter = null; w(u8); }
    else rawChunks.push(u8);
  });
  stdin.on('end', () => {
    eof = true;
    if (rawWaiter) { const w = rawWaiter; rawWaiter = null; w(null); }
  });

  let pending = new Uint8Array(0);
  const nextBytes = async () => {
    if (pending.byteLength > 0) { const out = pending; pending = new Uint8Array(0); return out; }
    if (rawChunks.length > 0) return rawChunks.shift();
    if (eof) return null;
    return new Promise(resolve => { rawWaiter = resolve; });
  };

  const readCommandLine = async () => {
    while (true) {
      const nl = pending.indexOf(0x0a);
      if (nl >= 0) {
        const line = decoder.decode(pending.subarray(0, nl));
        pending = pending.subarray(nl + 1);
        return line;
      }
      const more = await (rawChunks.length > 0 ? Promise.resolve(rawChunks.shift()) : eof ? Promise.resolve(null) : new Promise(r => { rawWaiter = r; }));
      if (more === null) {
        if (pending.byteLength === 0) return null;
        const line = decoder.decode(pending);
        pending = new Uint8Array(0);
        return line;
      }
      const joined = new Uint8Array(pending.byteLength + more.byteLength);
      joined.set(pending);
      joined.set(more, pending.byteLength);
      pending = joined;
    }
  };

  const readUntilFastExportDone = async () => {
    // Parse fast-export framing directly so binary `data <N>` payloads containing `done\n` never prematurely terminate.
    const collected = [];
    const ensure = async needed => {
      while (pending.byteLength < needed) {
        const more = await (rawChunks.length > 0 ? Promise.resolve(rawChunks.shift()) : eof ? Promise.resolve(null) : new Promise(r => { rawWaiter = r; }));
        if (more === null) return false;
        const joined = new Uint8Array(pending.byteLength + more.byteLength);
        joined.set(pending);
        joined.set(more, pending.byteLength);
        pending = joined;
      }
      return true;
    };
    while (true) {
      const line = await readCommandLine();
      if (line === null) break;
      collected.push(encoder.encode(`${line}\n`));
      if (line === 'done') break;
      if (line.startsWith('data ')) {
        const n = Number(line.slice(5).trim());
        if (Number.isSafeInteger(n) && n > 0) {
          await ensure(n);
          collected.push(pending.slice(0, n));
          pending = pending.subarray(n);
          if (await ensure(1) && pending[0] === 0x0a) {
            collected.push(new Uint8Array([0x0a]));
            pending = pending.subarray(1);
          }
        }
      }
    }
    let total = 0;
    for (const c of collected) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of collected) { out.set(c, off); off += c.byteLength; }
    return out;
  };

  void chunks; void pushChunk; void lineQueue; void nextBytes;
  const writeOut = text => stdout.write(text);
  const remotePrefix = `refs/tendril/${remoteName || 'origin'}`;

  return withTargetSession(parseTendrilRemoteUrl(remoteUrl), async session => {
    while (true) {
      const line = await readCommandLine();
      if (line === null || line === '') break;

      if (line === 'capabilities') {
        writeOut('import\n');
        writeOut('export\n');
        writeOut(`refspec refs/heads/*:${remotePrefix}/heads/*\n`);
        writeOut(`refspec refs/tags/*:${remotePrefix}/tags/*\n`);
        writeOut('\n');
        continue;
      }

      if (line === 'list' || line === 'list for-push') {
        const state = readSourceState(session);
        const refs = state?.refs ?? {};
        for (const [ref, sha] of Object.entries(refs).sort(([a], [b]) => a.localeCompare(b))) {
          writeOut(`${sha} ${ref}\n`);
        }
        const defaultRef = `refs/heads/${state?.defaultBranch || 'main'}`;
        if (refs[defaultRef]) {
          writeOut(`@${defaultRef} HEAD\n`);
        }
        writeOut('\n');
        continue;
      }

      if (line.startsWith('option ')) {
        writeOut('unsupported\n');
        continue;
      }

      if (line.startsWith('import ')) {
        const wanted = [line.slice(7).trim()];
        while (true) {
          const next = await readCommandLine();
          if (!next) break;
          if (next.startsWith('import ')) wanted.push(next.slice(7).trim());
        }
        const { readAllSourceFiles } = await loadSourceCore();
        const state = readSourceState(session);
        const commits = collectReachableCommitsTopo(state, wanted);
        const filesByCommitSha = new Map();
        for (const c of commits) {
          const loaded = await readAllSourceFiles(session, c.gitSha);
          filesByCommitSha.set(c.gitSha, loaded?.files ?? {});
        }
        // Rewrite ref targets to the helper's private tracking namespace as required by gitremote-helpers(7).
        const mappedState = {
          ...state,
          refs: Object.fromEntries(
            wanted
              .filter(r => state?.refs?.[r])
              .map(r => [r.replace(/^refs\//u, `${remotePrefix}/`), state.refs[r]]),
          ),
        };
        const stream = buildFastImportStream({
          state: mappedState,
          commits,
          filesByCommitSha,
          targetRefs: Object.keys(mappedState.refs),
        });
        writeOut('feature done\n');
        stdout.write(stream);
        continue;
      }

      if (line === 'export') {
        const exportBytes = await readUntilFastExportDone();
        try {
          const results = await applyFastExportToSession(session, exportBytes);
          for (const res of results) {
            if (res.ok) writeOut(`ok ${res.ref}\n`);
            else writeOut(`error ${res.ref} ${res.reason || 'rejected'}\n`);
          }
          writeOut('\n');
        } catch (err) {
          stderr.write(`git-remote-tendril export error: ${err?.message ?? err}\n`);
          writeOut(`error refs/heads/main ${String(err?.code ?? err?.message ?? 'export_failed').replaceAll('\n', ' ')}\n\n`);
        }
        continue;
      }

      stderr.write(`git-remote-tendril: unsupported command ${line}\n`);
    }
  });
}

/**
 * Materialize a Tendril's `source` topic into a clean local Git repo with `origin` = `tendril://...`,
 * automatically configuring `upstream` if the page is a fork and `fork-*` remotes from `$branches`.
 */
export async function checkoutSourceToDirectory(session, targetDir, { originUrl, upstreamUrl = null, forkRemotes = [] } = {}) {
  const dir = resolve(targetDir);
  await mkdir(dir, { recursive: true });
  const state = readSourceState(session);
  const defaultBranch = state?.defaultBranch || 'main';
  if (!existsSync(join(dir, '.git'))) {
    execFileSync('git', ['init', '-b', defaultBranch], { cwd: dir, stdio: 'pipe' });
  }
  if (originUrl) {
    try { execFileSync('git', ['remote', 'remove', 'origin'], { cwd: dir, stdio: 'pipe' }); } catch {}
    execFileSync('git', ['remote', 'add', 'origin', originUrl], { cwd: dir, stdio: 'pipe' });
  }
  if (upstreamUrl) {
    try { execFileSync('git', ['remote', 'remove', 'upstream'], { cwd: dir, stdio: 'pipe' }); } catch {}
    execFileSync('git', ['remote', 'add', 'upstream', formatTendrilRemoteUrl(upstreamUrl)], { cwd: dir, stdio: 'pipe' });
  }
  for (const fork of forkRemotes) {
    if (!fork?.name || !fork?.url) continue;
    try { execFileSync('git', ['remote', 'remove', fork.name], { cwd: dir, stdio: 'pipe' }); } catch {}
    execFileSync('git', ['remote', 'add', fork.name, formatTendrilRemoteUrl(fork.url)], { cwd: dir, stdio: 'pipe' });
  }
  const commits = collectReachableCommitsTopo(state);
  if (commits.length > 0) {
    const { readAllSourceFiles } = await loadSourceCore();
    const filesByCommitSha = new Map();
    for (const c of commits) {
      const loaded = await readAllSourceFiles(session, c.gitSha);
      filesByCommitSha.set(c.gitSha, loaded?.files ?? {});
    }
    const stream = buildFastImportStream({ state, commits, filesByCommitSha });
    execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream, stdio: ['pipe', 'pipe', 'pipe'] });
    const headRef = `refs/heads/${defaultBranch}`;
    if (state?.refs?.[headRef]) {
      execFileSync('git', ['checkout', '-f', defaultBranch], { cwd: dir, stdio: 'pipe' });
    }
  }
  return {
    directory: dir,
    defaultBranch,
    headSha: state?.refs?.[`refs/heads/${defaultBranch}`] ?? null,
    commitCount: commits.length,
    originUrl,
    upstreamUrl,
  };
}

/**
 * Lossless two-way Git mirror between a Tendril's `source` topic and a GitHub / bare Git remote URL.
 * Uses exact bit-identical Git SHAs (fast-forward only; never force-pushes).
 */
export async function mirrorSourceWithGitRemote(session, gitRemoteUrl, { direction = 'both', branch = undefined } = {}) {
  if (!['push', 'pull', 'both'].includes(direction)) {
    throw new Error(`Invalid mirror direction: ${direction}. Use push, pull, or both.`);
  }
  const state = readSourceState(session);
  const targetBranch = branch ?? state?.defaultBranch ?? 'main';
  const ref = `refs/heads/${targetBranch}`;
  const scratch = await mkdtemp(join(tmpdir(), 'tendril-mirror-'));
  try {
    const { readAllSourceFiles } = await loadSourceCore();
    execFileSync('git', ['init', '--bare'], { cwd: scratch, stdio: 'pipe' });
    // 1. Load Tendril commits into scratch bare repo
    const commits = collectReachableCommitsTopo(state);
    if (commits.length > 0) {
      const filesByCommitSha = new Map();
      for (const c of commits) {
        const loaded = await readAllSourceFiles(session, c.gitSha);
        filesByCommitSha.set(c.gitSha, loaded?.files ?? {});
      }
      const stream = buildFastImportStream({ state, commits, filesByCommitSha });
      execFileSync('git', ['fast-import', '--quiet'], { cwd: scratch, input: stream, stdio: ['pipe', 'pipe', 'pipe'] });
    }

    execFileSync('git', ['remote', 'add', 'github', gitRemoteUrl], { cwd: scratch, stdio: 'pipe' });
    let pulledSha = null;
    let pushedSha = null;

    // 2. Pull from GitHub -> Tendril (if direction is pull or both)
    if (direction === 'pull' || direction === 'both') {
      try {
        execFileSync('git', ['fetch', 'github', `${ref}:refs/remotes/github/${targetBranch}`], { cwd: scratch, stdio: 'pipe' });
        const remoteSha = execFileSync('git', ['rev-parse', `refs/remotes/github/${targetBranch}`], { cwd: scratch, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
        const localSha = state?.refs?.[ref] ?? null;
        if (remoteSha && remoteSha !== localSha) {
          // Verify fast-forward if local exists
          let canPull = !localSha;
          if (localSha) {
            try {
              execFileSync('git', ['merge-base', '--is-ancestor', localSha, remoteSha], { cwd: scratch, stdio: 'pipe' });
              canPull = true;
            } catch { canPull = false; }
          }
          if (canPull) {
            const range = localSha ? `${localSha}..refs/remotes/github/${targetBranch}` : `refs/remotes/github/${targetBranch}`;
            const exported = execFileSync('git', ['fast-export', '--show-original-ids', '--reference-excluded-parents', '--refspec', `refs/remotes/github/${targetBranch}:${ref}`, range], { cwd: scratch, maxBuffer: 64 * 1024 * 1024 });
            const res = await applyFastExportToSession(session, new Uint8Array(exported));
            if (res.some(r => !r.ok)) throw new Error(`Mirror pull rejected: ${res.map(r => `${r.ref}:${r.reason}`).join(', ')}`);
            pulledSha = remoteSha;
            execFileSync('git', ['update-ref', ref, remoteSha], { cwd: scratch, stdio: 'pipe' });
          } else if (direction === 'pull') {
            throw Object.assign(new Error(`GitHub ${ref} (${remoteSha.slice(0, 10)}) is not a fast-forward of Tendril (${localSha.slice(0, 10)}). Merge locally first.`), { code: 'non_fast_forward' });
          }
        }
      } catch (err) {
        if (err?.code === 'non_fast_forward') throw err;
        // Remote branch may not exist yet when direction === 'both'
        if (direction === 'pull') throw err;
      }
    }

    // 3. Push from Tendril -> GitHub (if direction is push or both)
    if (direction === 'push' || direction === 'both') {
      const updatedState = readSourceState(session);
      const tipSha = updatedState?.refs?.[ref] ?? null;
      if (tipSha && tipSha !== ZERO_SHA) {
        execFileSync('git', ['push', 'github', `${ref}:${ref}`], { cwd: scratch, stdio: 'pipe' });
        pushedSha = tipSha;
      }
    }

    const latestSha = pushedSha ?? pulledSha ?? readSourceState(session)?.refs?.[ref] ?? null;
    if (latestSha) {
      await (await session.submit({
        operationId: `source-mirror-${latestSha.slice(0, 12)}-${Date.now()}`,
        updates: [{ topic: SOURCE_TOPIC, input: { action: 'setMirror', upstreamGitUrl: gitRemoteUrl, lastMirroredSha: latestSha } }],
      })).materialized();
    }
    return { branch: targetBranch, ref, pulledSha, pushedSha, latestSha, remote: gitRemoteUrl };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Commit a local directory directly into the Tendril's `source` topic (used by `tendril source push`). */
export async function commitDirectoryToSource(session, dir, { message = 'Update Tendril source\n', ref, published, allowUnignored = false, author } = {}) {
  const { commitSourceFiles, defaultGitIdentity } = await loadSourceCore();
  const privateLog = Boolean(session?.genesis?.privateLog);
  const { files, fileModes } = await collectDirectorySourceFiles(dir, { allowUnignored, privateLog });
  return commitSourceFiles(session, {
    files,
    fileModes,
    ref,
    message,
    published,
    allowUnignored,
    author: author ?? defaultGitIdentity(),
  });
}

/** Write a source tree snapshot directly onto disk (non-Git helper for checkout/tests). */
export async function writeSourceTreeToDirectory(session, targetDir, refOrSha = undefined) {
  const { readAllSourceFiles } = await loadSourceCore();
  const loaded = await readAllSourceFiles(session, refOrSha);
  if (!loaded) return null;
  const dir = resolve(targetDir);
  await mkdir(dir, { recursive: true });
  for (const [path, bytes] of Object.entries(loaded.files)) {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true });
    const mode = loaded.commit.fileModes?.[path];
    if (mode === '120000') {
      await rm(full, { force: true });
      await symlink(decoder.decode(bytes), full);
    } else {
      await writeFile(full, bytes);
      if (mode === '100755') await chmod(full, 0o755);
    }
  }
  return loaded;
}
