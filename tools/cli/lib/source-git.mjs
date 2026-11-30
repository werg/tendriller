// Git <-> page source bridge. Everything about the repository (storage, hashing, path policy,
// pushes, conflicts) lives in `createSourceRepo` (`@tendriller/core/source`); this module only
// moves exact Git objects between a local object database and that repository:
// `git-remote-tendril` (fetch/push capabilities), checkout, directory commits and mirroring.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

// Lazy-load core so standalone `bin/tendril.mjs` (used by `workspace upgrade` before workspace
// node_modules exist) has zero top-level core imports.
let _sourceCore;
const loadSourceCore = () => (_sourceCore ??= import('@tendriller/core/source'));
const encoder = new TextEncoder();
const SHA1_RE = /^[0-9a-f]{40}$/u;
const fail = (code, message) => Object.assign(new Error(message), { code });

export function parseTendrilRemoteUrl(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (text.startsWith('tendril://page/')) return { kind: 'workspace-page', slug: text.slice('tendril://page/'.length).replace(/\/+$/u, '') };
  if (text.startsWith('tendril://https/')) return { kind: 'url', url: `https://${text.slice('tendril://https/'.length)}` };
  if (text.startsWith('tendril://http/')) return { kind: 'url', url: `http://${text.slice('tendril://http/'.length)}` };
  if (/^https?:\/\//u.test(text)) return { kind: 'url', url: text };
  return { kind: 'workspace-page', slug: text };
}

export function formatTendrilRemoteUrl(target) {
  if (/^https:\/\//u.test(target)) return `tendril://https/${target.slice('https://'.length)}`;
  if (/^http:\/\//u.test(target)) return `tendril://http/${target.slice('http://'.length)}`;
  return `tendril://page/${target}`;
}

const git = (cwd, args, options = {}) => execFileSync('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, ...options });
const gitText = (cwd, args, options) => git(cwd, args, { encoding: 'utf8', ...options }).trim();

/** Run git against a remote without letting a credential in its URL reach an error message. */
async function gitRemote(cwd, args, url) {
  const { redactGitRemoteUrl } = await loadSourceCore();
  try { return gitText(cwd, args); }
  catch (error) {
    const clean = value => String(value ?? '').replaceAll(url, redactGitRemoteUrl(url));
    throw Object.assign(new Error(clean(error.stderr?.toString?.() || error.message)), { code: error.code === 'non_fast_forward' ? error.code : 'git_remote_failed' });
  }
}

/**
 * A local Git object database: verified reads through one `git cat-file --batch` process and
 * loose-object writes (exact bytes, so signatures and mergetags survive).
 */
export async function openGitObjects(cwd) {
  const gitDir = gitText(cwd, ['rev-parse', '--absolute-git-dir']);
  if (gitText(cwd, ['rev-parse', '--show-object-format']) !== 'sha1') throw fail('git_object_format', 'Tendril source repositories use SHA-1 Git objects.');
  const { gitObjectSha } = await loadSourceCore();
  const child = spawn('git', ['cat-file', '--batch'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = Buffer.alloc(0);
  const waiters = [];
  child.stdout.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); waiters.shift()?.(); });
  const more = () => new Promise(resolve => waiters.push(resolve));
  let queue = Promise.resolve();
  const read = sha => (queue = queue.then(async () => {
    child.stdin.write(`${sha}\n`);
    let nl;
    while ((nl = buffer.indexOf(10)) < 0) await more();
    const header = buffer.subarray(0, nl).toString('utf8');
    if (header.endsWith(' missing')) { buffer = buffer.subarray(nl + 1); return null; }
    const [, type, size] = header.split(' ');
    const length = Number(size);
    while (buffer.length < nl + 1 + length + 1) await more();
    const body = new Uint8Array(buffer.subarray(nl + 1, nl + 1 + length));
    buffer = buffer.subarray(nl + 2 + length);
    if (gitObjectSha(type, body) !== sha) throw fail('git_object_hash_mismatch', `Local object ${sha} does not match its id`);
    return { type, body };
  }));
  const present = new Set();
  return {
    gitDir,
    async read(sha, type) {
      const object = await read(sha);
      if (!object || (type && object.type !== type)) throw fail('git_object_missing', `Local ${type ?? 'object'} ${sha} is missing`);
      return object.body;
    },
    /** Whether `sha` is known to be present (no process spawn). */
    known: sha => present.has(sha),
    /** Which of `shas` the local database holds. */
    has(shas) {
      const want = shas.filter(sha => !present.has(sha));
      if (want.length) {
        const out = git(cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: want.join('\n') + '\n', encoding: 'utf8' });
        for (const line of out.split('\n')) if (/^[0-9a-f]{40} (?:commit|tree|blob|tag)$/u.test(line)) present.add(line.slice(0, 40));
      }
      return new Set(shas.filter(sha => present.has(sha)));
    },
    async write(type, sha, body) {
      if (present.has(sha)) return;
      const path = join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2));
      if (!existsSync(path)) {
        await mkdir(join(gitDir, 'objects', sha.slice(0, 2)), { recursive: true });
        const temp = `${path}.${process.pid}.tmp`;
        await writeFile(temp, deflateSync(Buffer.concat([Buffer.from(`${type} ${body.byteLength}\0`), body])), { mode: 0o444 });
        await rename(temp, path);
      }
      present.add(sha);
    },
    close() { child.stdin.end(); },
  };
}

/** Every ref of the repository (all pages). */
async function allRefs(repo, prefix) {
  const refs = [];
  let cursor;
  let defaultBranch = 'main';
  do {
    const page = await repo.refs({ ...(prefix ? { prefix } : {}), ...(cursor ? { cursor } : {}) });
    defaultBranch = page.defaultBranch;
    refs.push(...page.refs);
    cursor = page.cursor;
  } while (cursor);
  return { defaultBranch, refs };
}

/** Copy the commits reachable from `tips` and missing locally into the local database. */
async function exportToLocal(repo, objects, tips, cwd) {
  const localTips = gitText(cwd, ['for-each-ref', '--format=%(objectname)']).split('\n').filter(sha => SHA1_RE.test(sha));
  const held = objects.has([...new Set([...tips, ...localTips])]);
  const wanted = tips.filter(sha => !held.has(sha));
  if (!wanted.length) return 0;
  const result = await repo.exportGit({
    tips: wanted,
    exclude: localTips.filter(sha => held.has(sha)),
    skip: sha => objects.known(sha),
    write: (type, sha, body) => objects.write(type, sha, body),
  });
  return result.commits;
}

/** Store local commits `base..sha` in the repository and move `ref`. */
async function importFromLocal(repo, objects, cwd, { ref, sha, expectedOldSha, force, operationId }) {
  const known = [];
  for (const candidate of [expectedOldSha, ...(await allRefs(repo)).refs.map(r => r.sha)]) {
    if (candidate && objects.has([candidate]).has(candidate)) known.push(candidate);
  }
  const list = gitText(cwd, ['rev-list', '--topo-order', '--reverse', sha, ...(known.length ? ['--not', ...new Set(known)] : [])]);
  const commits = [];
  for (const commitSha of list ? list.split('\n') : []) commits.push({ sha: commitSha, raw: await objects.read(commitSha, 'commit') });
  const { decodeGitTree } = await loadSourceCore();
  return repo.importGit({
    ref, newSha: sha, commits, expectedOldSha: expectedOldSha ?? null, force, operationId,
    loadTree: async treeSha => decodeGitTree(await objects.read(treeSha, 'tree')),
    loadBlob: blobSha => objects.read(blobSha, 'blob'),
  });
}

/** A stable id for one ref update, so a retried `git push` replays rather than repeats. */
const pushOperationId = (ref, oldSha, newSha) => `git-push-${createHash('sha256').update(`${ref}\0${oldSha ?? ''}\0${newSha}`).digest('hex').slice(0, 40)}`;

/**
 * `gitremote-helpers(7)` loop with the `fetch` and `push` capabilities: objects move verbatim
 * between the local repository (`GIT_DIR`) and the page repository, verified by their Git ids.
 */
export async function runGitRemoteHelper({ remoteUrl, stdin, stdout, stderr, withTargetSession, cwd = process.cwd() }) {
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
  const batch = async first => { const lines = [first]; for (let l; (l = await readLine()); ) lines.push(l); return lines; };
  const out = text => stdout.write(text);
  const { createSourceRepo } = await loadSourceCore();

  return withTargetSession(parseTendrilRemoteUrl(remoteUrl), async session => {
    const repo = createSourceRepo(session);
    let objects;
    const local = async () => (objects ??= await openGitObjects(cwd));
    const remoteRefs = new Map();
    try {
      while (true) {
        const line = await readLine();
        if (line === null || line === '') break;
        if (line === 'capabilities') { out('fetch\npush\noption\n\n'); continue; }
        if (line.startsWith('option ')) { out('unsupported\n'); continue; }
        if (line === 'list' || line === 'list for-push') {
          const { defaultBranch, refs } = await allRefs(repo);
          remoteRefs.clear();
          for (const { name, sha } of refs) { remoteRefs.set(name, sha); out(`${sha} ${name}\n`); }
          if (remoteRefs.has(`refs/heads/${defaultBranch}`)) out(`@refs/heads/${defaultBranch} HEAD\n`);
          out('\n');
          continue;
        }
        if (line.startsWith('fetch ')) {
          const tips = (await batch(line)).map(l => l.split(' ')[1]).filter(sha => SHA1_RE.test(sha));
          await exportToLocal(repo, await local(), [...new Set(tips)], cwd);
          out('\n');
          continue;
        }
        if (line.startsWith('push ')) {
          for (const spec of await batch(line)) {
            const m = /^push (\+?)([^:]*):(.+)$/u.exec(spec);
            if (!m) { out(`error ${spec.slice(5)} invalid refspec\n`); continue; }
            const [, plus, src, dst] = m;
            const oldSha = remoteRefs.get(dst) ?? null;
            try {
              if (!src) {
                await repo.deleteRef({ ref: dst, ...(oldSha ? { expectedOldSha: oldSha } : {}), operationId: pushOperationId(dst, oldSha, 'delete') });
                out(`ok ${dst}\n`);
                continue;
              }
              const sha = gitText(cwd, ['rev-parse', '--verify', `${src}^{commit}`]);
              const result = await importFromLocal(repo, await local(), cwd, { ref: dst, sha, expectedOldSha: oldSha, force: plus === '+', operationId: pushOperationId(dst, oldSha, sha) });
              if (result.outcome === 'conflict') out(`error ${dst} ${dst} moved concurrently; your commits are kept as ${result.conflictRef ?? sha}\n`);
              else if (result.outcome === 'rejected') out(`error ${dst} ${result.rejectionCode ?? 'rejected'}\n`);
              else out(`ok ${dst}\n`);
            } catch (error) {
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

export function configureSourceRemotes(dir, { originUrl, upstreamUrl = null, forkRemotes = [] } = {}) {
  if (!existsSync(join(dir, '.git'))) throw new Error('Open an existing Git checkout before configuring Tendril remotes.');
  const setRemote = (name, url) => {
    try { git(dir, ['remote', 'remove', name]); } catch { /* not configured */ }
    git(dir, ['remote', 'add', name, url]);
  };
  if (originUrl) setRemote('origin', originUrl);
  if (upstreamUrl) setRemote('upstream', formatTendrilRemoteUrl(upstreamUrl));
  for (const fork of forkRemotes) if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/u.test(fork?.name ?? '') && fork?.url) setRemote(fork.name, formatTendrilRemoteUrl(fork.url));
  return { directory: dir, originUrl, upstreamUrl };
}

/** Materialize the page repository into an empty directory with `origin` (and `upstream`) remotes. */
export async function checkoutSourceToDirectory(session, targetDir, { originUrl, upstreamUrl = null, forkRemotes = [] } = {}) {
  const dir = resolve(targetDir);
  await mkdir(dir, { recursive: true });
  if ((await readdir(dir)).length > 0) throw new Error('Source checkout needs an empty directory. Use source remotes to configure an existing checkout.');
  const { createSourceRepo } = await loadSourceCore();
  const repo = createSourceRepo(session);
  const { defaultBranch, refs } = await allRefs(repo);
  git(dir, ['init', '-q', '-b', defaultBranch]);
  configureSourceRemotes(dir, { originUrl, upstreamUrl, forkRemotes });
  const objects = await openGitObjects(dir);
  let commits = 0;
  try { commits = await exportToLocal(repo, objects, [...new Set(refs.map(r => r.sha))], dir); } finally { objects.close(); }
  for (const { name, sha } of refs) git(dir, ['update-ref', name, sha]);
  const head = refs.find(r => r.name === `refs/heads/${defaultBranch}`)?.sha ?? null;
  if (head) git(dir, ['checkout', '-q', defaultBranch]);
  return { directory: dir, defaultBranch, headSha: head, commitCount: commits, originUrl, upstreamUrl };
}

/**
 * Two-way fast-forward mirror between the page repository and a Git remote (GitHub or any URL).
 * Never force-pushes; the recorded mirror URL never carries credentials.
 */
export async function mirrorSourceWithGitRemote(session, gitRemoteUrl, { direction = 'both', branch = undefined } = {}) {
  if (!['push', 'pull', 'both'].includes(direction)) throw new Error(`Invalid mirror direction: ${direction}. Use push, pull, or both.`);
  const { createSourceRepo, redactGitRemoteUrl } = await loadSourceCore();
  const repo = createSourceRepo(session);
  const summary = await repo.summary();
  const targetBranch = branch ?? summary.defaultBranch ?? 'main';
  const ref = `refs/heads/${targetBranch}`;
  const scratch = await mkdtemp(join(tmpdir(), 'tendril-mirror-'));
  try {
    git(scratch, ['init', '-q', '--bare']);
    const objects = await openGitObjects(scratch);
    let pulledSha = null, pushedSha = null;
    try {
      let localSha = await repo.resolve(ref);
      if (localSha) { await exportToLocal(repo, objects, [localSha], scratch); git(scratch, ['update-ref', ref, localSha]); }
      if (direction !== 'push') {
        let remoteSha = null;
        try {
          await gitRemote(scratch, ['fetch', '-q', gitRemoteUrl, `+${ref}:refs/remotes/mirror/${targetBranch}`], gitRemoteUrl);
          remoteSha = gitText(scratch, ['rev-parse', `refs/remotes/mirror/${targetBranch}`]);
        } catch (error) { if (direction === 'pull') throw error; }
        if (remoteSha && remoteSha !== localSha) {
          let fastForward = !localSha;
          if (localSha) { try { git(scratch, ['merge-base', '--is-ancestor', localSha, remoteSha]); fastForward = true; } catch { fastForward = false; } }
          if (fastForward) {
            const result = await importFromLocal(repo, objects, scratch, { ref, sha: remoteSha, expectedOldSha: localSha, force: false, operationId: pushOperationId(ref, localSha, remoteSha) });
            if (result.outcome !== 'updated' && result.outcome !== 'unchanged') throw fail(result.outcome === 'conflict' ? 'non_fast_forward' : 'mirror_pull_rejected', `Mirror pull did not move ${ref}: ${result.outcome}`);
            pulledSha = localSha = remoteSha;
            git(scratch, ['update-ref', ref, remoteSha]);
          } else if (direction === 'pull') {
            throw fail('non_fast_forward', `${redactGitRemoteUrl(gitRemoteUrl)} ${ref} (${remoteSha.slice(0, 10)}) is not a fast-forward of the page (${localSha.slice(0, 10)}). Merge locally first.`);
          }
        }
      }
      if (direction !== 'pull' && localSha) {
        await gitRemote(scratch, ['push', '-q', gitRemoteUrl, `${ref}:${ref}`], gitRemoteUrl);
        pushedSha = localSha;
      }
    } finally { objects.close(); }
    const latestSha = pushedSha ?? pulledSha ?? await repo.resolve(ref);
    await repo.setMirror({ url: gitRemoteUrl, ...(latestSha ? { lastSha: latestSha } : {}) });
    return { branch: targetBranch, ref, pulledSha, pushedSha, latestSha, remote: redactGitRemoteUrl(gitRemoteUrl) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Walk a local page directory into `{ files, fileModes }`, skipping ignored and secret files. */
export async function collectDirectorySourceFiles(dir, { allowUnignored = false } = {}) {
  const { isIgnoredSourcePath, normalizeSourcePath } = await loadSourceCore();
  const files = {}, fileModes = {};
  const walk = async (cur, prefix = '') => {
    for (const entry of (await readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (/^\.git[. ]*$/iu.test(entry.name) || (!allowUnignored && isIgnoredSourcePath(rel))) continue;
      const full = join(cur, entry.name);
      const st = await lstat(full);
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

/** Commit a local directory to the page repository (`tendril source push`). */
export async function commitDirectoryToSource(session, dir, { message = 'Update Tendril source\n', ref, allowUnignored = false, author, operationId } = {}) {
  const { createSourceRepo } = await loadSourceCore();
  const { files, fileModes } = await collectDirectorySourceFiles(dir, { allowUnignored });
  return createSourceRepo(session).commit({ files, fileModes, ...(ref ? { ref } : {}), message, allowUnignored, ...(author ? { author } : {}), ...(operationId ? { operationId } : {}) });
}
