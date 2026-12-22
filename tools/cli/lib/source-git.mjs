// Git <-> page source bridge. Everything about the repository (storage, hashing, path policy,
// pushes, conflicts) lives in `createSourceRepo` (`@tendriller/core/source`); this module only
// moves exact Git objects between a local object database and that repository:
// `git-remote-tendril` (fetch/push/option capabilities), checkout, directory commits and mirroring.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

// Lazy-load core so standalone `bin/tendril.mjs` (used by `workspace upgrade` before workspace
// node_modules exist) has zero top-level core imports.
/** @type {Promise<typeof import('@tendriller/core/source')> | undefined} */
let _sourceCore;
const loadSourceCore = () => (_sourceCore ??= import('@tendriller/core/source'));
const encoder = new TextEncoder();
const SHA1_RE = /^[0-9a-f]{40}$/u;
const fail = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const stripGitSuffix = (/** @type {string} */ s) => s.replace(/\/+$/u, '').replace(/\.git$/u, '');
const CHRONOLOG_SCHEME = /^chronolog(?:\+https|\+peer)?:\/\//u;
const RELEASE_STREAM = /^(?:channel\/)?[a-z0-9][a-z0-9._-]{0,63}$/u;
const RELEASE_ENTRY_KEY = /^(?:std|pkg|template|verifier|shell|advisory)\/[A-Za-z0-9._:/-]{1,127}$/u;
const RELEASE_MANIFEST = '.chronolog/release.json';

/**
 * What a remote URL names: a Chronolog log, a page of this workspace, or a page's public URL.
 * @typedef {{ kind: 'chronolog', transport: string, logId: string, hostUrl: string | null, branch: string | null, slug?: undefined, topic?: undefined, url?: undefined }
 *   | { kind: 'workspace-page', slug: string, topic?: string, branch?: undefined, url?: undefined }
 *   | { kind: 'url', url: string, slug?: undefined, topic?: undefined, branch?: undefined }} RemoteTarget
 */
/** @returns {RemoteTarget} */
export function parseTendrilRemoteUrl(/** @type {string | null | undefined} */ rawUrl) {
  let text = String(rawUrl ?? '').trim();
  if (text.startsWith('tendril::')) text = text.slice('tendril::'.length);
  if (text.startsWith('chronolog+https://')) {
    let url;
    try { url = new URL(text.slice('chronolog+'.length)); } catch {}
    const match = /^(?:\/logs?)?\/([0-9a-f]{64})(?:\/([a-z0-9._/-]+))?$/iu.exec(stripGitSuffix(url?.pathname ?? ''));
    if (match && url && !url.username && !url.password && !url.search && !url.hash) {
      return {
        kind: 'chronolog',
        transport: 'https',
        logId: match[1].toLowerCase(),
        hostUrl: url.origin,
        branch: match[2] ?? null,
      };
    }
  }
  if (text.startsWith('chronolog+peer://') || text.startsWith('chronolog://')) {
    const isPeer = text.startsWith('chronolog+peer://');
    const rest = stripGitSuffix(text.slice(isPeer ? 'chronolog+peer://'.length : 'chronolog://'.length));
    const match = /^([0-9a-f]{64})(?:\/([a-z0-9._/-]+))?$/iu.exec(rest);
    if (match) {
      return {
        kind: 'chronolog',
        transport: isPeer ? 'peer' : 'local',
        logId: match[1].toLowerCase(),
        hostUrl: null,
        branch: match[2] ?? null,
      };
    }
  }
  if (CHRONOLOG_SCHEME.test(text)) throw fail('chronolog_git_url_invalid', 'A Chronolog remote requires a 64-hex log ID and an optional branch.');
  const named = /^tendril:\/\/(?:page\/)?([a-z0-9-]+)\/(repo\.[a-z][a-z0-9-]{0,47})(?:\.git)?$/u.exec(text);
  if (named) return { kind: 'workspace-page', slug: named[1], topic: named[2] };
  if (text.startsWith('tendril://page/')) return { kind: 'workspace-page', slug: stripGitSuffix(text.slice('tendril://page/'.length)) };
  if (text.startsWith('tendril://https/')) return { kind: 'url', url: `https://${text.slice('tendril://https/'.length)}` };
  if (text.startsWith('tendril://http/')) return { kind: 'url', url: `http://${text.slice('tendril://http/'.length)}` };
  if (/^https?:\/\//u.test(text)) return { kind: 'url', url: text };
  if (text.startsWith('tendril://')) return { kind: 'workspace-page', slug: stripGitSuffix(text.slice('tendril://'.length)) };
  return { kind: 'workspace-page', slug: stripGitSuffix(text) };
}

/** Parse Chronolog-as-Git release push options (`-o ci`, `-o propose`, `-o stage=<stream>`, `-o publish`). */
/** @param {Iterable<unknown>} [rawOptions] */
export function parseReleasePushOptions(rawOptions = []) {
  let ci = false, propose = false, publish = false, stageStream = null;
  for (const raw of rawOptions) {
    const opt = String(raw ?? '').trim();
    if (opt === 'ci') ci = true;
    else if (opt === 'propose') propose = true;
    else if (opt === 'publish') publish = true;
    else if (opt.startsWith('stage=')) {
      const s = opt.slice('stage='.length).trim();
      if (!RELEASE_STREAM.test(s)) throw fail('release_stream_invalid', 'The stage option requires a valid release channel.');
      const stream = s.startsWith('channel/') ? s : `channel/${s}`;
      if (stageStream && stageStream !== stream) throw fail('release_stream_conflict', 'A push may select one release channel.');
      stageStream = stream;
    }
  }
  return { ci, propose, publish, stageStream };
}

export function formatTendrilRemoteUrl(/** @type {string} */ target) {
  if (/^https?:\/\//u.test(target) || CHRONOLOG_SCHEME.test(target)) return `tendril::${target}`;
  return `tendril://${target}`;
}

/** Env scrubbed of outer Git variables so fresh-repo commands stay safe inside Git hooks. */
/** @param {Record<string, string>} [extra] */
function cleanGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_COMMON_DIR;
  return env;
}

const git = (/** @type {string} */ cwd, /** @type {string[]} */ args, /** @type {import('node:child_process').ExecFileSyncOptions} */ options = {}) => {
  try {
    return execFileSync('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, ...options });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') {
      throw fail('git_missing', 'git is not installed on PATH. Use git-less source commands instead: tendril source export|push|publish|read|tree|log|diff.');
    }
    throw error;
  }
};
// execFileSync returns a string when `encoding` is set; the options spread hides that from its overloads.
const gitText = (/** @type {string} */ cwd, /** @type {string[]} */ args, /** @type {import('node:child_process').ExecFileSyncOptions} */ options = {}) => /** @type {string} */ (/** @type {unknown} */ (git(cwd, args, { encoding: 'utf8', ...options }))).trim();

/** Run git against a remote without letting a credential in its URL reach an error message. */
async function gitRemote(/** @type {string} */ cwd, /** @type {string[]} */ args, /** @type {string} */ url, /** @type {import('node:child_process').ExecFileSyncOptions} */ options = {}) {
  const { redactGitRemoteUrl } = await loadSourceCore();
  try { return gitText(cwd, args, options); }
  catch (thrown) {
    const error = /** @type {Error & { code?: string, stderr?: Buffer }} */ (thrown);
    const clean = (/** @type {unknown} */ value) => String(value ?? '').replaceAll(url, redactGitRemoteUrl(url));
    throw Object.assign(new Error(clean(error.stderr?.toString?.() || error.message)), { code: error.code === 'non_fast_forward' ? error.code : 'git_remote_failed' });
  }
}

/** Chunk-backed line/byte reader over a child stdout stream that rejects cleanly on EOF or error. */
function createStreamReader(/** @type {import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, import('node:stream').Readable, null>} */ child, /** @type {string} */ label) {
  /** @type {Buffer[]} */
  const chunks = [];
  let offset = 0;
  let total = 0;
  let ended = false;
  /** @type {Error | null} */
  let streamError = null;
  /** @type {(() => void)[]} */
  const waiters = [];
  const wake = () => { while (waiters.length) /** @type {() => void} */ (waiters.shift())(); };
  child.stdout.on('data', chunk => { chunks.push(chunk); total += chunk.length; wake(); });
  child.stdout.on('end', () => { ended = true; wake(); });
  child.on('error', error => { streamError = error; ended = true; wake(); });
  child.on('close', code => {
    if (code && !streamError) streamError = fail('git_process_failed', `${label} exited with code ${code}`);
    ended = true;
    wake();
  });
  const wait = () => new Promise(/** @param {(value?: undefined) => void} resolveWait */ (resolveWait, rejectWait) => {
    if (streamError) return rejectWait(streamError);
    if (ended) return rejectWait(fail('git_process_eof', `${label} closed unexpectedly`));
    waiters.push(() => {
      if (streamError) rejectWait(streamError);
      else if (total > 0) resolveWait();
      else if (ended) rejectWait(fail('git_process_eof', `${label} closed unexpectedly`));
      else resolveWait();
    });
  });
  const compact = () => {
    if (!chunks.length) return Buffer.alloc(0);
    if (chunks.length === 1 && offset === 0) return chunks[0];
    const merged = Buffer.concat(chunks, total + offset).subarray(offset);
    chunks.length = 0;
    offset = 0;
    if (merged.length) chunks.push(merged);
    return merged;
  };
  const take = (/** @type {number} */ n) => {
    const buf = compact();
    const out = buf.subarray(0, n);
    if (n >= buf.length) { chunks.length = 0; offset = 0; total = 0; }
    else { offset = n; total = buf.length - n; }
    return out;
  };
  return {
    async readLine() {
      while (true) {
        if (total > 0) {
          let scanned = 0;
          for (let i = 0; i < chunks.length; i++) {
            const start = i === 0 ? offset : 0;
            const idx = chunks[i].indexOf(10, start);
            if (idx >= 0) {
              const lineLen = scanned + (idx - start);
              const slice = take(lineLen + 1);
              return slice.subarray(0, lineLen).toString('utf8');
            }
            scanned += chunks[i].length - start;
          }
        }
        await wait();
      }
    },
    async readExact(/** @type {number} */ length) {
      while (total < length) await wait();
      return take(length);
    },
  };
}

/**
 * A local Git object database: verified reads through persistent `git cat-file --batch` and
 * `--batch-check` processes, and loose-object writes (exact bytes, so signatures, annotated tags
 * and mergetags survive).
 * @typedef {'commit' | 'tree' | 'blob' | 'tag'} GitType
 * @typedef {Awaited<ReturnType<typeof openGitObjects>>} GitObjects
 *
 * @param {string} cwd
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
export async function openGitObjects(cwd, { env } = {}) {
  const gitOpts = env ? { env } : {};
  const gitDir = gitText(cwd, ['rev-parse', '--absolute-git-dir'], gitOpts);
  const objectsDir = resolve(cwd, gitText(cwd, ['rev-parse', '--git-path', 'objects'], gitOpts));
  if (gitText(cwd, ['rev-parse', '--show-object-format'], gitOpts) !== 'sha1') throw fail('git_object_format', 'Tendril source repositories use SHA-1 Git objects.');
  const { gitObjectSha } = await loadSourceCore();

  const batchChild = spawn('git', ['cat-file', '--batch'], { cwd, stdio: ['pipe', 'pipe', 'inherit'], ...gitOpts });
  const batchReader = createStreamReader(batchChild, 'git cat-file --batch');
  const checkChild = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { cwd, stdio: ['pipe', 'pipe', 'inherit'], ...gitOpts });
  const checkReader = createStreamReader(checkChild, 'git cat-file --batch-check');

  /** @type {Promise<unknown>} */
  let readQueue = Promise.resolve();
  /** @returns {Promise<{ type: GitType, body: Uint8Array } | null>} */
  const readObj = (/** @type {string} */ sha) => /** @type {Promise<{ type: GitType, body: Uint8Array } | null>} */ (readQueue = readQueue.then(async () => {
    batchChild.stdin.write(`${sha}\n`);
    const header = await batchReader.readLine();
    if (header.endsWith(' missing')) return null;
    const [, type, size] = header.split(' ');
    const length = Number(size);
    const rawWithNl = await batchReader.readExact(length + 1);
    const body = new Uint8Array(rawWithNl.subarray(0, length));
    if (gitObjectSha(/** @type {GitType} */ (type), body) !== sha) throw fail('git_object_hash_mismatch', `Local object ${sha} does not match its id`);
    return { type: /** @type {GitType} */ (type), body };
  }));

  /** @type {Map<string, GitType | null>} */
  const types = new Map();
  let checkQueue = Promise.resolve();
  const checkMissing = (/** @type {string[]} */ shas) => (checkQueue = checkQueue.then(async () => {
    const unknown = [...new Set(shas)].filter(sha => SHA1_RE.test(sha) && !types.has(sha));
    if (!unknown.length) return;
    checkChild.stdin.write(unknown.join('\n') + '\n');
    for (const sha of unknown) {
      const line = await checkReader.readLine();
      const match = /^([0-9a-f]{40}) (commit|tree|blob|tag)$/u.exec(line);
      types.set(sha, match ? /** @type {GitType} */ (match[2]) : null);
    }
  }));

  return {
    gitDir,
    objectsDir,
    async read(/** @type {string} */ sha, /** @type {GitType=} */ type = undefined) {
      const object = await readObj(sha);
      if (!object || (type && object.type !== type)) throw fail('git_object_missing', `Local ${type ?? 'object'} ${sha} is missing`);
      return object.body;
    },
    async readAny(/** @type {string} */ sha) {
      const object = await readObj(sha);
      if (!object) throw fail('git_object_missing', `Local object ${sha} is missing`);
      return object;
    },
    /** Whether `sha` is already known to be present locally. */
    known: (/** @type {string} */ sha) => Boolean(types.get(sha)),
    /** Type of `sha` in the local database, or null if absent. */
    async typeOf(/** @type {string} */ sha) {
      await checkMissing([sha]);
      return types.get(sha) ?? null;
    },
    /** Which of `shas` the local database holds (loose or packed, zero extra process spawns). */
    async has(/** @type {string[]} */ shas) {
      await checkMissing(shas);
      return new Set(shas.filter(sha => Boolean(types.get(sha))));
    },
    async write(/** @type {GitType} */ type, /** @type {string} */ sha, /** @type {Uint8Array} */ body) {
      if (types.get(sha)) return;
      const path = join(objectsDir, sha.slice(0, 2), sha.slice(2));
      if (!existsSync(path)) {
        await mkdir(join(objectsDir, sha.slice(0, 2)), { recursive: true });
        const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
        await writeFile(temp, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.byteLength}\0`), body])), { mode: 0o444 });
        await rename(temp, path);
      }
      types.set(sha, type);
    },
    close() {
      try { batchChild.stdin.end(); } catch { /* closing */ }
      try { checkChild.stdin.end(); } catch { /* closing */ }
    },
  };
}

/** @typedef {import('@tendriller/core/source').SourceRepo} SourceRepo */
/** The page log session a repository lives on. @typedef {Parameters<typeof import('@tendriller/core/source').createSourceRepo>[0]} RepoSession */

/** Every ref of the repository (all pages). */
async function allRefs(/** @type {SourceRepo} */ repo, /** @type {string=} */ prefix = undefined) {
  /** @type {Awaited<ReturnType<SourceRepo['refs']>>['refs'][number][]} */
  const refs = [];
  /** @type {Awaited<ReturnType<SourceRepo['refs']>>['cursor'] | undefined} */
  let cursor;
  let defaultBranch = 'main';
  do {
    /** @type {Awaited<ReturnType<SourceRepo['refs']>>} */
    const page = await repo.refs({ ...(prefix ? { prefix } : {}), ...(cursor ? { cursor } : {}) });
    defaultBranch = page.defaultBranch;
    refs.push(...page.refs);
    cursor = page.cursor;
  } while (cursor);
  return { defaultBranch, refs };
}

/**
 * Copy the commits/tags/trees/blobs reachable from `tips` and missing locally into the local database.
 * @param {SourceRepo} repo
 * @param {GitObjects} objects
 * @param {string[]} tips
 * @param {string} cwd
 * @param {{ cloning?: boolean, env?: NodeJS.ProcessEnv, onProgress?: (note: string) => void }} [options]
 */
async function exportToLocal(repo, objects, tips, cwd, { cloning = false, env, onProgress } = {}) {
  const localTips = cloning
    ? []
    : gitText(cwd, ['for-each-ref', '--format=%(objectname)'], env ? { env } : {}).split('\n').filter(sha => SHA1_RE.test(sha));
  const held = await objects.has([...new Set([...tips, ...localTips])]);
  const wanted = tips.filter(sha => !held.has(sha));
  if (!wanted.length) return 0;
  let writtenObjects = 0;
  const result = await repo.exportGit({
    tips: wanted,
    exclude: localTips.filter(sha => held.has(sha)),
    skip: (/** @type {string} */ sha) => objects.known(sha),
    has: (/** @type {string[]} */ shas) => objects.has(shas),
    write: async (/** @type {GitType} */ type, /** @type {string} */ sha, /** @type {Uint8Array} */ body) => {
      await objects.write(type, sha, body);
      writtenObjects += 1;
      if (onProgress && writtenObjects % 50 === 0) onProgress(`Receiving objects: ${writtenObjects}`);
    },
  });
  return result.commits;
}

/** Parse the target SHA and type of a raw Git annotated tag object. */
function parseTagTarget(/** @type {Uint8Array} */ raw) {
  const text = Buffer.from(raw).toString('utf8');
  const lines = text.split('\n');
  const obj = /^object ([0-9a-f]{40})$/u.exec(lines[0] ?? '');
  const type = /^type (commit|tag|tree|blob)$/u.exec(lines[1] ?? '');
  return obj && type ? { targetSha: obj[1], targetType: type[1] } : null;
}

/**
 * Store local commits (and annotated tags) reachable from `sha` and move `ref`.
 * @param {SourceRepo} repo
 * @param {GitObjects} objects
 * @param {string} cwd
 * @param {{ ref: string, sha: string, expectedOldSha?: string | null, force?: boolean, cas?: boolean, allowUnignored?: boolean, dryRun?: boolean, operationId?: string,
 *   env?: NodeJS.ProcessEnv, onProgress?: (note: string) => void }} options
 * @returns {Promise<Partial<import('@tendriller/core/source').SourcePushResult> & { dryRun?: boolean }>}
 */
async function importFromLocal(repo, objects, cwd, {
  ref, sha, expectedOldSha, force, cas = false, allowUnignored = false, dryRun = false, operationId, env, onProgress,
}) {
  const gitOpts = env ? { env } : {};
  const remoteAll = (await allRefs(repo)).refs.map(r => r.sha);
  const candidates = [...new Set(/** @type {string[]} */ ([expectedOldSha, ...remoteAll].filter(Boolean)))];
  /** @type {Set<string>} */
  const heldCandidates = candidates.length ? await objects.has(candidates) : new Set();
  const known = candidates.filter(c => heldCandidates.has(c));

  // If `sha` is an annotated tag (or chain of tags), collect every tag object and peel to commit.
  /** @type {{ sha: string, raw: Uint8Array }[]} */
  const tags = [];
  /** @type {string | null} */
  let commitTip = sha;
  for (let depth = 0; depth < 8 && commitTip; depth++) {
    const t = await objects.typeOf(commitTip);
    if (t !== 'tag') break;
    const raw = await objects.read(commitTip, 'tag');
    tags.push({ sha: commitTip, raw });
    const parsed = parseTagTarget(raw);
    if (!parsed) throw fail('source_tag_invalid', `Malformed annotated tag ${commitTip}`);
    commitTip = parsed.targetType === 'commit' || parsed.targetType === 'tag' ? parsed.targetSha : null;
  }
  tags.reverse();

  /** @type {{ sha: string, raw: Uint8Array }[]} */
  const commits = [];
  if (commitTip) {
    const list = gitText(cwd, ['rev-list', '--topo-order', '--reverse', commitTip, ...(known.length ? ['--not', ...known] : [])], gitOpts);
    const shas = list ? list.split('\n').filter(Boolean) : [];
    for (let i = 0; i < shas.length; i++) {
      const commitSha = shas[i];
      commits.push({ sha: commitSha, raw: await objects.read(commitSha, 'commit') });
      if (onProgress && (i + 1) % 50 === 0) onProgress(`Reading commits: ${i + 1}/${shas.length}`);
    }
  }

  const { assertPublicSourceSafe, decodeGitTree, parseGitCommit } = await loadSourceCore();
  if (dryRun) {
    // Validate commits, trees, path policy and fast-forward/CAS without mutating the page.
    const seenTrees = new Set();
    const checkTree = async (/** @type {string} */ treeSha, prefix = '') => {
      if (seenTrees.has(treeSha)) return;
      seenTrees.add(treeSha);
      for (const entry of decodeGitTree(await objects.read(treeSha, 'tree'))) {
        if (entry.mode === '40000') await checkTree(entry.sha, `${prefix}${entry.name}/`);
        else if (entry.mode !== '160000' && !(await repo.isPrivateLog()) && !allowUnignored) assertPublicSourceSafe([`${prefix}${entry.name}`]);
      }
    };
    for (const c of commits) await checkTree(parseGitCommit(c.raw).treeSha);
    const current = await repo.resolve(ref);
    if (cas && current !== (expectedOldSha ?? null)) return { outcome: 'rejected', rejectionCode: 'non_fast_forward' };
    if (!force && current && current !== sha) {
      let isAnc = false;
      try { git(cwd, ['merge-base', '--is-ancestor', current, commitTip ?? sha], gitOpts); isAnc = true; } catch { isAnc = false; }
      if (!isAnc) return { outcome: 'rejected', rejectionCode: 'non_fast_forward' };
    }
    return { outcome: current === sha ? 'unchanged' : 'updated', dryRun: true };
  }

  return repo.importGit({
    ref, newSha: sha, commits, tags, expectedOldSha: expectedOldSha ?? null, force, cas, allowUnignored, operationId,
    loadTree: async (/** @type {string} */ treeSha) => decodeGitTree(await objects.read(treeSha, 'tree')),
    loadBlob: (/** @type {string} */ blobSha) => objects.read(blobSha, 'blob'),
  });
}

/**
 * A stable id for one ref update scoped to the prior ref opId, so retries replay while A->B->A->B
 * still applies. An absent ref has no prior op: creating it is scoped to this helper process, so
 * a branch deleted and created again gets a fresh id (a retry in a new process is still safe: the
 * repository answers `unchanged` when the ref already holds the target).
 */
const HELPER_RUN = crypto.randomUUID();
const pushOperationId = (/** @type {string} */ ref, /** @type {string | null} */ oldSha, /** @type {string | null} */ oldOpId, /** @type {string} */ newSha) =>
  `git-push-${createHash('sha256').update(`${ref}\0${oldSha ?? ''}\0${oldOpId ?? HELPER_RUN}\0${newSha}`).digest('hex').slice(0, 40)}`;

/** Read the release entries from the exact commit Git is pushing. */
export function readGitReleaseEntries(/** @type {string} */ cwd, /** @type {string} */ commitSha) {
  let manifest;
  try { manifest = JSON.parse(gitText(cwd, ['show', `${commitSha}:${RELEASE_MANIFEST}`], { maxBuffer: 512 * 1024 })); }
  catch { throw fail('release_manifest_missing', `Commit ${commitSha} must contain a valid ${RELEASE_MANIFEST} to stage artifacts.`); }
  if (manifest?.format !== 'chronolog-release-manifest/v1' || !Array.isArray(manifest.entries) || !manifest.entries.length || manifest.entries.length > 128) {
    throw fail('release_manifest_invalid', 'The release manifest must declare 1 to 128 artifact entries.');
  }
  const keys = new Set();
  return /** @type {Record<string, unknown>[]} */ (manifest.entries).map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.key !== 'string' ||
        !RELEASE_ENTRY_KEY.test(entry.key) || keys.has(entry.key) || typeof entry.version !== 'string' || !entry.version ||
        (entry.commitSha !== undefined && entry.commitSha !== commitSha)) {
      throw fail('release_manifest_invalid', 'Every entry needs a unique key and version for the pushed commit.');
    }
    keys.add(entry.key);
    return { ...entry, commitSha };
  });
}

/** Git accepts a staging receipt once the signed release transaction has folded. */
/** A log session, as far as staging uses it. @typedef {{ query(topic: string, input: unknown): Promise<unknown>, submit(input: unknown): Promise<unknown>, sync?(): Promise<unknown> }} StagingSession */
/** An entry of `.chronolog/release.json`, tied to the pushed commit. @typedef {Record<string, unknown> & { commitSha: string }} ReleaseEntry */

/** @param {StagingSession} session @param {string} stream @param {ReleaseEntry[]} entries */
export async function stageGitRelease(session, stream, entries) {
  const { ReleaseChannelClient } = await import('@chronolog/pack');
  if (typeof ReleaseChannelClient !== 'function') throw fail('release_stage_unavailable', 'Install the release-channel Chronolog package to stage a release.');
  // The client calls only these three methods of a session.
  const release = new ReleaseChannelClient(/** @type {ConstructorParameters<typeof ReleaseChannelClient>[0]} */ (/** @type {unknown} */ ({
    query: (/** @type {string} */ topic, /** @type {unknown} */ input) => session.query(topic, input),
    submit: (/** @type {unknown} */ input) => session.submit(input),
    sync: async () => { await session.sync?.(); },
  })));
  await release.stage(stream, /** @type {Parameters<typeof release.stage>[1]} checked against the release schema by the client */ (/** @type {unknown} */ (entries)));
}

/**
 * `gitremote-helpers(7)` loop with `fetch`, `push` and `option` capabilities: objects move verbatim
 * between the local repository (`GIT_DIR`) and the page repository, verified by their Git ids.
 *
 * @param {{ remoteUrl: string, stdin: AsyncIterable<Buffer | string>, stdout: { write(text: string): unknown }, stderr: { write(text: string): unknown }, cwd?: string,
 *   withTargetSession: (target: RemoteTarget, run: (session: RepoSession & StagingSession, meta?: { readOnly?: boolean, slug?: string | null, workspaceRoot?: string | null }) => Promise<void>) => Promise<unknown>,
 *   onCloning?: (clone: { cwd: string, gitDir: string }) => unknown,
 *   onPublish?: (push: { session: RepoSession & StagingSession, repo: SourceRepo, branch: string, commitSha: string }) => Promise<{ revision?: unknown, version?: unknown, url?: string } | null | undefined>,
 *   onStage?: (push: { session: StagingSession, stream: string, entries: ReleaseEntry[] }) => unknown }} options
 */
export async function runGitRemoteHelper({
  remoteUrl, stdin, stdout, stderr, withTargetSession, cwd = process.cwd(), onCloning, onPublish, onStage,
}) {
  const input = stdin[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  const readLine = async () => {
    while (true) {
      const nl = pending.indexOf(10);
      if (nl >= 0) { const line = pending.subarray(0, nl).toString('utf8'); pending = pending.subarray(nl + 1); return line; }
      if (pending.length > 64 * 1024) throw fail('git_remote_line_too_large', 'Remote helper line too long');
      const { done, value } = await input.next();
      if (done) { if (!pending.length) return null; const line = pending.toString('utf8'); pending = Buffer.alloc(0); return line; }
      pending = Buffer.concat([pending, Buffer.from(value)]);
    }
  };
  const batch = async (/** @type {string} */ first) => { const lines = [first]; for (let l; (l = await readLine()); ) lines.push(l); return lines; };
  const out = (/** @type {string} */ text) => stdout.write(text);
  const { createSourceRepo } = await loadSourceCore();

  const state = {
    verbosity: 1,
    progress: false,
    cloning: false,
    dryRun: false,
    pushOptions: /** @type {Set<string>} */ (new Set()),
    cas: /** @type {Map<string, string | null>} ref -> expectedSha */ (new Map()),
  };
  const note = (/** @type {string} */ msg) => { if (state.verbosity > 0) stderr.write(`remote: ${msg}\n`); };
  const progress = (/** @type {string} */ msg) => { if (state.progress && state.verbosity > 0) stderr.write(`remote: ${msg}\n`); };

  const applyOption = (/** @type {string} */ line) => {
    const rest = line.slice('option '.length);
    const sp = rest.indexOf(' ');
    const name = sp >= 0 ? rest.slice(0, sp) : rest;
    const value = sp >= 0 ? rest.slice(sp + 1) : '';
    if (name === 'verbosity') { state.verbosity = Number(value) || 0; return 'ok\n'; }
    if (name === 'progress') { state.progress = value === 'true'; return 'ok\n'; }
    if (name === 'cloning') { state.cloning = value === 'true'; return 'ok\n'; }
    if (name === 'dry-run') { state.dryRun = value === 'true'; return 'ok\n'; }
    if (name === 'push-option') {
      if (['publish', 'allow-unignored', 'ci', 'propose'].includes(value) ||
          value.startsWith('stage=') && RELEASE_STREAM.test(value.slice('stage='.length))) {
        state.pushOptions.add(value);
        return 'ok\n';
      }
      return `error unsupported push option '${value}' (supported: publish, allow-unignored, ci, propose, stage=<stream>)\n`;
    }
    if (name === 'cas') {
      const colon = value.indexOf(':');
      if (colon < 1) return 'error invalid cas option\n';
      const refName = value.slice(0, colon);
      const expected = value.slice(colon + 1);
      state.cas.set(refName, expected && SHA1_RE.test(expected) ? expected : null);
      return 'ok\n';
    }
    return 'unsupported\n';
  };

  const target = parseTendrilRemoteUrl(remoteUrl);
  return withTargetSession(target, async (session, meta = {}) => {
    const repo = createSourceRepo(session, { topic: target.topic });
    /** @type {GitObjects | undefined} */
    let objects;
    const local = async () => (objects ??= await openGitObjects(cwd));
    /** @type {Map<string, { sha: string | null, opId: string | null }>} by ref name */
    const remoteRefs = new Map();
    let defaultBranch = 'main';
    let cloningPersisted = false;
    const maybePersistCloning = async () => {
      if (cloningPersisted || !state.cloning || typeof onCloning !== 'function') return;
      cloningPersisted = true;
      try { await onCloning({ cwd, gitDir: (await local()).gitDir }); } catch { /* best-effort */ }
    };
    try {
      while (true) {
        const line = await readLine();
        if (line === null || line === '') break;
        if (line === 'capabilities') { out('fetch\npush\noption\npush-option\n\n'); continue; }
        if (line.startsWith('option ')) { out(applyOption(line)); continue; }
        if (line === 'list' || line === 'list for-push') {
          await maybePersistCloning();
          const listed = await allRefs(repo);
          defaultBranch = target.branch ?? listed.defaultBranch;
          remoteRefs.clear();
          for (const { name, sha, opId } of listed.refs) { remoteRefs.set(name, { sha, opId: opId ?? null }); out(`${sha} ${name}\n`); }
          if (remoteRefs.has(`refs/heads/${defaultBranch}`)) out(`@refs/heads/${defaultBranch} HEAD\n`);
          if (!(await repo.isInitialized()) && line === 'list') {
            note('This page has not initialized its self-hosted source repository yet. Push commits here (or run `tendril source push`) to initialize it.');
          }
          out('\n');
          continue;
        }
        if (line.startsWith('fetch ')) {
          await maybePersistCloning();
          const tips = (await batch(line)).map(l => l.split(' ')[1]).filter(sha => SHA1_RE.test(sha));
          await exportToLocal(repo, await local(), [...new Set(tips)], cwd, { cloning: state.cloning, onProgress: progress });
          out('\n');
          continue;
        }
        if (line.startsWith('push ')) {
          if (meta.readOnly) {
            for (const spec of await batch(line)) {
              const m = /^push (\+?)([^:]*):(.+)$/u.exec(spec);
              if (m) out(`error ${m[3]} read-only public remote (fork this page to push)\n`);
            }
            out('\n');
            continue;
          }
          const lines = await batch(line);
          /** @type {string[]} */
          const specs = [];
          /** @type {string | null} */
          let optionError = null;
          for (const entry of lines) {
            if (!entry.startsWith('option ')) {
              specs.push(entry);
            } else {
              const status = applyOption(entry);
              if (status !== 'ok\n') optionError ??= status.trim();
            }
          }
          for (const spec of specs) {
            const m = /^push (\+?)([^:]*):(.+)$/u.exec(spec);
            if (!m) { out(`error ${spec.slice(5)} invalid refspec\n`); continue; }
            const [, plus, src, dst] = m;
            const prev = remoteRefs.get(dst) ?? { sha: null, opId: null };
            const hasCas = state.cas.has(dst);
            const expectedOldSha = hasCas ? state.cas.get(dst) : prev.sha;
            try {
              if (optionError) throw fail('git_remote_push_option_invalid', optionError);
              const { ci, propose, publish, stageStream } = parseReleasePushOptions(state.pushOptions);
              if (target.topic && (publish || stageStream)) throw fail('repository_scope', 'Named repositories do not publish the page or stage its release channel.');
              if (ci) throw fail('release_ci_unavailable', 'This Git helper has no on-log CI runner. Submit the build through the release log before staging.');
              if ((propose || publish || stageStream) && (!src || !dst.startsWith('refs/heads/'))) {
                throw fail('release_push_requires_branch', 'Proposal, publication and staging options require a branch update.');
              }
              if (stageStream === 'channel/production') {
                throw fail('release_production_requires_quorum', 'Production moves only after approvers authorize the exact release candidate.');
              }
              if (Number(propose) + Number(publish) + Number(Boolean(stageStream)) > 1) {
                throw fail('release_push_option_conflict', 'A push may select one of propose, stage, or publish.');
              }
              if (stageStream && typeof onStage !== 'function') throw fail('release_stage_unavailable', 'This remote does not accept release staging.');
              if (publish && typeof onPublish !== 'function') throw fail('publish_unavailable', 'This remote does not accept page publication.');
              if (!src) {
                if (state.dryRun) {
                  const current = await repo.resolve(dst);
                  if (hasCas && current !== (expectedOldSha ?? null)) {
                    out(`error ${dst} non_fast_forward\n`);
                    continue;
                  }
                  if (!current) {
                    out(`error ${dst} ref_not_found\n`);
                    continue;
                  }
                  out(`ok ${dst}\n`);
                  continue;
                }
                await repo.deleteRef({ ref: dst, ...(expectedOldSha ? { expectedOldSha } : {}), operationId: pushOperationId(dst, prev.sha, prev.opId, 'delete') });
                remoteRefs.delete(dst);
                out(`ok ${dst}\n`);
                continue;
              }
              const sha = gitText(cwd, ['rev-parse', '--verify', src]);
              const entries = stageStream ? readGitReleaseEntries(cwd, sha) : null;
              if (entries) {
                const stream = /** @type {{ viewName?: unknown, entries?: unknown } | null | undefined} */ (await session.query('releases', { kind: 'stream', stream: stageStream }));
                if (!stream || stream.viewName !== stageStream || !Array.isArray(stream.entries)) {
                  throw fail('release_stage_unavailable', 'This page needs a bound release-channel topic before staging.');
                }
              }
              const result = await importFromLocal(repo, await local(), cwd, {
                ref: dst,
                sha,
                expectedOldSha,
                force: plus === '+' || hasCas,
                cas: hasCas,
                allowUnignored: state.pushOptions.has('allow-unignored'),
                dryRun: state.dryRun,
                operationId: pushOperationId(dst, prev.sha, prev.opId, sha),
                onProgress: progress,
              });
              if (result.outcome === 'conflict') {
                const branch = dst.startsWith('refs/heads/') ? dst.slice('refs/heads/'.length) : dst;
                const cRef = result.conflictRef ?? sha;
                note(`${dst} moved concurrently; your commits are preserved at ${cRef}.`);
                if (dst.startsWith('refs/heads/')) {
                  note(`To reconcile: git fetch origin && git merge origin/${branch} && git push origin ${branch} :${cRef}`);
                }
                out(`error ${dst} ${dst} moved concurrently; kept as ${cRef}\n`);
              } else if (result.outcome === 'rejected') {
                out(`error ${dst} ${result.rejectionCode ?? 'rejected'}\n`);
              } else {
                if (!state.dryRun) remoteRefs.set(dst, { sha, opId: result.opId ?? null });
                if (!state.dryRun && dst.startsWith('refs/heads/')) {
                  const branch = dst.slice('refs/heads/'.length);
                  if (propose) {
                    const ref = `refs/proposals/${branch}`;
                    const prior = remoteRefs.get(ref) ?? { sha: null, opId: null };
                    const proposal = await repo.importGit({ // the branch push stored the commits
                      ref, newSha: sha, expectedOldSha: prior.sha, cas: true,
                      operationId: pushOperationId(ref, prior.sha, prior.opId, sha),
                    });
                    if (proposal.outcome === 'conflict' || proposal.outcome === 'rejected') throw fail('proposal_update_rejected', 'The branch advanced but the proposal moved concurrently.');
                    remoteRefs.set(ref, { sha, opId: proposal.opId ?? null });
                    note(`Updated ${ref} to ${sha}.`);
                  }
                  if (entries) {
                    try { await /** @type {NonNullable<typeof onStage>} required above for a stage push */ (onStage)({ session, stream: /** @type {string} */ (stageStream), entries }); }
                    catch (cause) {
                      throw Object.assign(new Error(`The branch advanced but staging failed for ${sha}: ${/** @type {Error | undefined} */ (cause)?.message ?? cause}`, { cause }), {
                        code: 'release_stage_failed',
                      });
                    }
                    note(`Staged ${sha} on ${stageStream}.`);
                  } else if (publish) {
                    const pub = await /** @type {NonNullable<typeof onPublish>} required above for a publish push */ (onPublish)({ session, repo, branch, commitSha: sha });
                    note(`Published branch '${branch}' (rev ${pub?.revision ?? pub?.version ?? '?'})${pub?.url ? ` -> ${pub.url}` : ''}`);
                  } else if (!propose) {
                    const pubStatus = await repo.publication({ branch }).catch(() => null);
                    if (pubStatus?.drift === true && (branch === defaultBranch || pubStatus.published !== null)) {
                      const branchFlag = branch === defaultBranch ? '' : ` --branch ${branch}`;
                      note(`Branch '${branch}' is ahead of the live release; publish with \`tendril source publish ${meta.slug ?? '<slug>'}${branchFlag}\` or \`git push -o publish\`.`);
                    }
                  }
                }
                out(`ok ${dst}\n`);
              }
            } catch (thrown) {
              const error = /** @type {Error & { code?: string } | undefined} */ (thrown);
              stderr.write(`git-remote-tendril: ${dst}: ${error?.message ?? error}\n`);
              out(`error ${dst} ${String(error?.code ?? 'push_failed').replaceAll('\n', ' ')}\n`);
            }
          }
          out('\n');
          continue;
        }
        stderr.write(`git-remote-tendril: unsupported command ${line}\n`);
      }
    } finally { objects?.close(); }
  });
}

/**
 * @param {string} dir
 * @param {{ originUrl?: string, upstreamUrl?: string | null, workspaceRoot?: string | null }} [options]
 */
export function configureSourceRemotes(dir, { originUrl, upstreamUrl = null, workspaceRoot = null } = {}) {
  if (!existsSync(join(dir, '.git'))) throw new Error('Open an existing Git checkout before configuring Tendril remotes.');
  const env = cleanGitEnv();
  const setRemote = (/** @type {string} */ name, /** @type {string} */ url, { useVcs = false, includeConflicts = false } = {}) => {
    try { git(dir, ['remote', 'remove', name], { env }); } catch { /* not configured */ }
    if (useVcs && /^https?:\/\//u.test(url)) {
      git(dir, ['remote', 'add', name, url], { env });
      git(dir, ['config', `remote.${name}.vcs`, 'tendril'], { env });
    } else {
      git(dir, ['remote', 'add', name, useVcs ? formatTendrilRemoteUrl(url) : url], { env });
    }
    if (includeConflicts) {
      git(dir, ['config', '--add', `remote.${name}.fetch`, `+refs/conflicts/*:refs/remotes/${name}/conflicts/*`], { env });
    }
  };
  if (originUrl) setRemote('origin', originUrl, { includeConflicts: true });
  if (upstreamUrl) setRemote('upstream', upstreamUrl, { useVcs: true });
  if (workspaceRoot) git(dir, ['config', 'tendril.workspace', resolve(workspaceRoot)], { env });
  return { directory: dir, originUrl, upstreamUrl };
}

/**
 * Materialize the page repository into an empty directory with standard Git tracking refs and remotes.
 * @param {RepoSession} session
 * @param {string} targetDir
 * @param {{ originUrl?: string, upstreamUrl?: string | null, workspaceRoot?: string | null, branch?: string | null }} [options]
 */
export async function checkoutSourceToDirectory(session, targetDir, { originUrl, upstreamUrl = null, workspaceRoot = null, branch = null } = {}) {
  const dir = resolve(targetDir);
  await mkdir(dir, { recursive: true });
  if ((await readdir(dir)).length > 0) throw new Error('Source checkout needs an empty directory. Use source remotes to configure an existing checkout.');
  const { createSourceRepo } = await loadSourceCore();
  const repo = createSourceRepo(session);
  const { defaultBranch, refs } = await allRefs(repo);
  const checkoutBranch = branch || defaultBranch;
  const env = cleanGitEnv();
  git(dir, ['init', '-q', '-b', checkoutBranch], { env });
  configureSourceRemotes(dir, { originUrl, upstreamUrl, workspaceRoot });
  const objects = await openGitObjects(dir, { env });
  let commits = 0;
  try { commits = await exportToLocal(repo, objects, [...new Set(refs.map(r => r.sha))], dir, { cloning: true, env }); } finally { objects.close(); }
  for (const { name, sha } of refs) {
    if (name.startsWith('refs/heads/')) {
      git(dir, ['update-ref', `refs/remotes/origin/${name.slice('refs/heads/'.length)}`, sha], { env });
    } else if (name.startsWith('refs/conflicts/')) {
      git(dir, ['update-ref', `refs/remotes/origin/conflicts/${name.slice('refs/conflicts/'.length)}`, sha], { env });
    } else if (name.startsWith('refs/tags/')) {
      git(dir, ['update-ref', name, sha], { env });
    }
  }
  const headRef = `refs/heads/${checkoutBranch}`;
  const head = refs.find(r => r.name === headRef)?.sha ?? null;
  if (head) {
    git(dir, ['update-ref', headRef, head], { env });
    git(dir, ['config', `branch.${checkoutBranch}.remote`, 'origin'], { env });
    git(dir, ['config', `branch.${checkoutBranch}.merge`, headRef], { env });
    git(dir, ['reset', '-q', '--hard', head], { env });
  }
  return { directory: dir, defaultBranch, branch: checkoutBranch, headSha: head, commitCount: commits, originUrl, upstreamUrl };
}

/**
 * Two-way fast-forward mirror between the page repository and a Git remote (GitHub or any URL).
 * Never force-pushes; the recorded mirror URL never carries credentials.
 */
/** @param {RepoSession} session @param {string} gitRemoteUrl @param {{ direction?: string, branch?: string, all?: boolean }} [options] */
export async function mirrorSourceWithGitRemote(session, gitRemoteUrl, { direction = 'both', branch = undefined, all = false } = {}) {
  if (!['push', 'pull', 'both'].includes(direction)) throw new Error(`Invalid mirror direction: ${direction}. Use push, pull, or both.`);
  const { createSourceRepo, redactGitRemoteUrl } = await loadSourceCore();
  const repo = createSourceRepo(session);
  const summary = await repo.summary();
  const targetBranch = branch ?? summary.defaultBranch ?? 'main';
  const env = cleanGitEnv();
  const scratch = await mkdtemp(join(tmpdir(), 'tendril-mirror-'));
  try {
    git(scratch, ['init', '-q', '--bare'], { env });
    const objects = await openGitObjects(scratch, { env });
    /** @type {{ ref: string, pulledSha: string | null, pushedSha: string | null, latestSha: string | null }[]} */
    const mirrored = [];
    try {
      // Probe the remote up front so auth/network errors fail immediately instead of being swallowed.
      const lsRaw = await gitRemote(scratch, ['ls-remote', '--heads', '--tags', gitRemoteUrl], gitRemoteUrl, { env });
      const remoteMap = new Map();
      for (const line of lsRaw ? lsRaw.split('\n') : []) {
        const [sha, name] = line.split('\t');
        if (SHA1_RE.test(sha ?? '') && name && !name.endsWith('^{}')) remoteMap.set(name, sha);
      }

      const localAll = await allRefs(repo);
      const localMap = new Map(localAll.refs.filter(r => r.name.startsWith('refs/heads/') || r.name.startsWith('refs/tags/')).map(r => [r.name, r]));
      const refsToMirror = all
        ? [...new Set([...localMap.keys(), ...remoteMap.keys()])].sort()
        : [`refs/heads/${targetBranch}`];

      const localTips = /** @type {string[]} */ (refsToMirror.map(r => localMap.get(r)?.sha).filter(Boolean));
      if (localTips.length) {
        await exportToLocal(repo, objects, [...new Set(localTips)], scratch, { cloning: true, env });
        for (const ref of refsToMirror) {
          const entry = localMap.get(ref);
          if (entry) git(scratch, ['update-ref', ref, entry.sha], { env });
        }
      }

      for (const ref of refsToMirror) {
        const localEntry = localMap.get(ref) ?? null;
        let localSha = localEntry?.sha ?? null;
        const remoteSha = remoteMap.get(ref) ?? null;
        /** @type {string | null} */
        let pulledSha = null;
        /** @type {string | null} */
        let pushedSha = null;

        if (direction !== 'push' && remoteSha && remoteSha !== localSha) {
          const tmpRef = `refs/remotes/mirror/${createHash('sha1').update(ref).digest('hex')}`;
          await gitRemote(scratch, ['fetch', '-q', gitRemoteUrl, `+${ref}:${tmpRef}`], gitRemoteUrl, { env });
          let fastForward = !localSha;
          if (localSha) {
            try { git(scratch, ['merge-base', '--is-ancestor', localSha, remoteSha], { env }); fastForward = true; } catch { fastForward = false; }
          }
          if (fastForward) {
            const result = await importFromLocal(repo, objects, scratch, {
              ref, sha: remoteSha, expectedOldSha: localSha, force: false,
              operationId: pushOperationId(ref, localSha, localEntry?.opId ?? null, remoteSha), env,
            });
            if (result.outcome !== 'updated' && result.outcome !== 'unchanged') {
              throw fail(result.outcome === 'conflict' ? 'non_fast_forward' : 'mirror_pull_rejected', `Mirror pull did not move ${ref}: ${result.outcome}`);
            }
            pulledSha = localSha = remoteSha;
            git(scratch, ['update-ref', ref, remoteSha], { env });
          } else {
            // Check whether local is ahead of remote (valid push in 'both' mode) or genuinely diverged.
            let localAhead = false;
            try { git(scratch, ['merge-base', '--is-ancestor', remoteSha, localSha], { env }); localAhead = true; } catch { localAhead = false; }
            if (direction === 'pull' || !localAhead) {
              throw fail('non_fast_forward', `${redactGitRemoteUrl(gitRemoteUrl)} ${ref} (${remoteSha.slice(0, 10)}) and page (${/** @type {string} diverged, so the page has the ref */ (localSha).slice(0, 10)}) have diverged. Merge locally first.`);
            }
          }
        }
        if (direction !== 'pull' && localSha && localSha !== remoteSha) {
          await gitRemote(scratch, ['push', '-q', gitRemoteUrl, `${ref}:${ref}`], gitRemoteUrl, { env });
          pushedSha = localSha;
        }
        mirrored.push({ ref, pulledSha, pushedSha, latestSha: pushedSha ?? pulledSha ?? localSha });
      }
    } finally { objects.close(); }
    const primary = mirrored.find(m => m.ref === `refs/heads/${targetBranch}`) ?? mirrored[0] ?? { ref: `refs/heads/${targetBranch}`, pulledSha: null, pushedSha: null, latestSha: null };
    await repo.setMirror({ url: gitRemoteUrl, ...(primary.latestSha ? { lastSha: primary.latestSha } : {}) });
    return {
      branch: targetBranch,
      ref: primary.ref,
      pulledSha: primary.pulledSha,
      pushedSha: primary.pushedSha,
      latestSha: primary.latestSha,
      ...(all ? { refs: mirrored } : {}),
      remote: redactGitRemoteUrl(gitRemoteUrl),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Simple `.gitignore` matcher for non-Git directory snapshots (`tendril source push`). */
/** @returns {Promise<(rel: string, isDir: boolean) => boolean>} */
async function loadGitignoreMatcher(/** @type {string} */ dir) {
  const path = join(dir, '.gitignore');
  if (!existsSync(path)) return () => false;
  const text = await readFile(path, 'utf8').catch(() => '');
  /** @type {{ negated: boolean, dirOnly: boolean, re: RegExp }[]} */
  const rules = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const pattern = negated ? line.slice(1) : line;
    const dirOnly = pattern.endsWith('/');
    const clean = pattern.replace(/^\/+/u, '').replace(/\/+$/u, '');
    if (!clean) continue;
    const anchored = pattern.startsWith('/') || clean.includes('/');
    const escaped = clean.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*\*/gu, '::GLOBSTAR::').replace(/\*/gu, '[^/]*').replace(/\?/gu, '[^/]').replace(/::GLOBSTAR::/gu, '.*');
    const re = new RegExp(anchored ? `^${escaped}(?:/|$)` : `(?:^|/)${escaped}(?:/|$)`, 'u');
    rules.push({ negated, dirOnly, re });
  }
  return (rel, isDir) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir && !rel.includes('/')) continue;
      if (rule.re.test(rel)) ignored = !rule.negated;
    }
    return ignored;
  };
}

/** Walk a local page directory into `{ files, fileModes }`, skipping ignored, `.gitignore`d, and secret files. */
export async function collectDirectorySourceFiles(/** @type {string} */ dir, { allowUnignored = false } = {}) {
  const { isIgnoredSourcePath, normalizeSourcePath } = await loadSourceCore();
  const gitignored = allowUnignored ? () => false : await loadGitignoreMatcher(dir);
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  /** @type {Record<string, '100755' | '120000'>} Git modes of links and executables */
  const fileModes = {};
  const walk = async (/** @type {string} */ cur, prefix = '') => {
    for (const entry of (await readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (/^\.git[. ]*$/iu.test(entry.name) || (!allowUnignored && isIgnoredSourcePath(rel))) continue;
      const full = join(cur, entry.name);
      const st = await lstat(full);
      if (!allowUnignored && gitignored(rel, st.isDirectory())) continue;
      if (st.isSymbolicLink()) { files[normalizeSourcePath(rel)] = encoder.encode(await readlink(full)); fileModes[rel] = '120000'; }
      else if (st.isDirectory()) await walk(full, rel);
      else if (st.isFile()) {
        files[normalizeSourcePath(rel)] = new Uint8Array(await readFile(full));
        if ((st.mode & 0o111) !== 0) fileModes[rel] = '100755';
      }
    }
  };
  await walk(dir);
  return { files, fileModes };
}

/**
 * Materialize the page repository's files into a plain directory without requiring the `git` binary.
 * Reads every entry via `createSourceRepo` (works anywhere Node or the standalone SEA binary runs).
 */
/** @param {RepoSession} session @param {string} targetDir @param {{ branch?: string | null, ref?: string | null }} [options] */
export async function exportSourceToDirectory(session, targetDir, { branch = null, ref = null } = {}) {
  const dir = resolve(targetDir);
  await mkdir(dir, { recursive: true });
  if ((await readdir(dir)).length > 0) {
    throw fail('source_export_nonempty', 'Source export needs an empty directory.');
  }
  const { createSourceRepo, normalizeSourcePath } = await loadSourceCore();
  const repo = createSourceRepo(session);
  const summary = await repo.summary();
  const resolvedRef = ref || (branch ? (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`) : `refs/heads/${summary.defaultBranch ?? 'main'}`);
  const commitSha = await repo.resolve(resolvedRef, { peel: true });
  if (!commitSha) {
    return { directory: dir, ref: resolvedRef, branch: branch || summary.defaultBranch || 'main', commitSha: null, fileCount: 0, git: false };
  }
  /** @type {string | null | undefined} */
  let cursor;
  let fileCount = 0;
  do {
    /** @type {Awaited<ReturnType<typeof repo.tree>>} */
    const page = await repo.tree(commitSha, { ...(cursor ? { cursor } : {}), limit: 256 });
    for (const entry of page.files ?? []) {
      const rel = normalizeSourcePath(entry.path);
      const outPath = resolve(dir, rel);
      if (!outPath.startsWith(dir + '/') && !outPath.startsWith(dir + '\\')) {
        throw fail('source_path_unsafe', `Refusing path escaping export directory: ${entry.path}`);
      }
      const file = await repo.read(commitSha, rel);
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, file.bytes);
      if (entry.mode === '100755') {
        try { await chmod(outPath, 0o755); } catch { /* Windows ignores POSIX mode bits */ }
      }
      fileCount += 1;
    }
    cursor = page.cursor ?? null;
  } while (cursor);
  return { directory: dir, ref: resolvedRef, branch: branch || summary.defaultBranch || 'main', commitSha, fileCount, git: false };
}

/**
 * Commit a local directory to the page repository (`tendril source push`).
 * @param {RepoSession} session
 * @param {string} dir
 * @param {{ message?: string, ref?: string, allowUnignored?: boolean, author?: Parameters<SourceRepo['commit']>[0]['author'], skipIfUnchanged?: boolean, operationId?: string,
 *   onProgress?: Parameters<SourceRepo['commit']>[0]['onProgress'] | null }} [options]
 */
export async function commitDirectoryToSource(session, dir, { message = 'Update Tendril source\n', ref, allowUnignored = false, author, skipIfUnchanged = true, operationId, onProgress = null } = {}) {
  const { createSourceRepo } = await loadSourceCore();
  const { files, fileModes } = await collectDirectorySourceFiles(dir, { allowUnignored });
  return createSourceRepo(session).commit({ files, fileModes, ...(ref ? { ref } : {}), message, allowUnignored, skipIfUnchanged, ...(author ? { author } : {}), ...(operationId ? { operationId } : {}), ...(onProgress ? { onProgress } : {}) });
}
