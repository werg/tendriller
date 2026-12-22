import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
const execFileAsync = promisify(execFile);
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, createLogServiceHandler, encodeLogWire, openLogServiceHost, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner } from '@tendriller/core/native-owner';
import { createSourceRepo } from '@tendriller/core/source';
import { openPublicSource } from '@tendriller/core/log-public-source';

/** A worker port, which the log owner protocol takes. @typedef {import('node:worker_threads').MessagePort & import('@chronolog/peer-session/log-service').LogOwnerPort} OwnerPort */
import {
  checkoutSourceToDirectory, formatTendrilRemoteUrl, mirrorSourceWithGitRemote, parseTendrilRemoteUrl,
} from '../lib/source-git.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS_ROOT = resolve(HERE, '..');
const BIN_HELPER = resolve(TOOLS_ROOT, 'bin/git-remote-tendril.mjs');
const SOURCE_GIT_MODULE = resolve(TOOLS_ROOT, 'lib/source-git.mjs');
const PAGE_LOG_MODULE = resolve(HERE, 'fixtures/source-page-log.mjs');

const BASE_GIT_ENV = {
  GIT_AUTHOR_NAME: 'Alice Dev',
  GIT_AUTHOR_EMAIL: 'alice@example.com',
  GIT_COMMITTER_NAME: 'Alice Dev',
  GIT_COMMITTER_EMAIL: 'alice@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: tmpdir(),
};

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...BASE_GIT_ENV, ...extraEnv },
  }).trim();
}

async function gitAsync(cwd, args, extraEnv = {}) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...BASE_GIT_ENV, ...extraEnv },
  });
  return stdout.trim();
}

const at = sec => ({ GIT_AUTHOR_DATE: `${sec} +0000`, GIT_COMMITTER_DATE: `${sec} +0000` });

/**
 * Create a real executable `git-remote-tendril` wrapper in `binDir` that runs
 * `runGitRemoteHelper` against a file-backed page log in `stateDir` (its log service, the owner's
 * store and identity; fixtures/source-page-log.mjs). Every `git clone/fetch/pull/push` spawns
 * this real subprocess.
 */
function installLocalHelperBin(binDir, stateDir) {
  mkdirSync(binDir, { recursive: true });
  const helperPath = join(binDir, 'git-remote-tendril');
  const script = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { withSourcePageLog } from ${JSON.stringify(PAGE_LOG_MODULE)};
import { runGitRemoteHelper } from ${JSON.stringify(SOURCE_GIT_MODULE)};

const remoteName = process.argv[2] || 'origin';
const remoteUrl = process.argv[3] || remoteName;
const stateDir = ${JSON.stringify(stateDir)};

await runGitRemoteHelper({
  remoteName,
  remoteUrl,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  async onCloning() {
    execFileSync('git', ['config', 'tendril.workspace', stateDir], { stdio: 'ignore' });
    execFileSync('git', ['config', '--add', \`remote.\${remoteName}.fetch\`, \`+refs/conflicts/*:refs/remotes/\${remoteName}/conflicts/*\`], { stdio: 'ignore' });
  },
  withTargetSession: (_target, fn) => withSourcePageLog(stateDir, session => fn(session, { slug: 'notes', workspaceRoot: stateDir })),
});
`;
  writeFileSync(helperPath, script, 'utf8');
  chmodSync(helperPath, 0o755);
  return helperPath;
}

async function initPersistedState(stateDir) {
  const { withSourcePageLog } = await import(PAGE_LOG_MODULE);
  const initial = await withSourcePageLog(stateDir, session => createSourceRepo(session).commit({
    files: { 'tendril.json': '{"format":"tendriller-page/v1","name":"notes"}\n', 'page.mjs': 'export const n = 1;\n' },
    message: 'Initial commit',
    operationId: 'init-1',
  }), { create: true });
  return { initial };
}

const cleanups = [];
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {}); });

/** A page log with a `source` topic in memory, and the page owner's port to it. */
async function sourcePage() {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['source'] }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = /** @type {{ port1: OwnerPort, port2: OwnerPort }} */ (new MessageChannel());
  const stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app) });
  const session = await connectPageOwner(port2, { applicationId: 'source-app' });
  cleanups.push(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return session;
}

test('URL parser and formatter support clean tendril://, tendril::, .git suffix, and legacy forms', () => {
  assert.deepEqual(parseTendrilRemoteUrl('tendril://notes/repo.admin.git'), { kind: 'workspace-page', slug: 'notes', topic: 'repo.admin' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://notes'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://notes.git'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://page/notes'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril::notes'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril::https://abc.pages.example/s/key/'), { kind: 'url', url: 'https://abc.pages.example/s/key/' });
  assert.deepEqual(parseTendrilRemoteUrl('https://abc.pages.example/s/key/'), { kind: 'url', url: 'https://abc.pages.example/s/key/' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://https/abc.pages.example/s/key/'), { kind: 'url', url: 'https://abc.pages.example/s/key/' });
  assert.equal(formatTendrilRemoteUrl('notes'), 'tendril://notes');
  assert.equal(formatTendrilRemoteUrl('https://abc.pages.example/s/key/'), 'tendril::https://abc.pages.example/s/key/');
  const logId = 'a'.repeat(64);
  assert.equal(formatTendrilRemoteUrl(`chronolog://${logId}/feat/test`), `tendril::chronolog://${logId}/feat/test`);
  assert.deepEqual(parseTendrilRemoteUrl(`tendril::chronolog+peer://${logId}/feat/test`), {
    kind: 'chronolog', transport: 'peer', logId, hostUrl: null, branch: 'feat/test',
  });
  assert.throws(() => parseTendrilRemoteUrl(`chronolog+https://user:password@chronolog.example/${logId}`), {
    code: 'chronolog_git_url_invalid',
  });
  assert.throws(() => parseTendrilRemoteUrl('chronolog://notes'), { code: 'chronolog_git_url_invalid' });
});

test('real git clone, push --dry-run, --force-with-lease, annotated tags, A->B->A->B re-push, delete/recreate/delete, and conflict auto-fetch', async () => {
  const root = ownedTempDir('tendril-git-e2e-');
  const binDir = join(root, 'bin');
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  try {
    const { initial } = await initPersistedState(stateDir);
    installLocalHelperBin(binDir, stateDir);
    const gitEnv = { PATH: `${binDir}:${process.env.PATH}` };

    // 1. Real `git clone tendril://notes` into a directory outside any workspace.
    const cloneA = join(root, 'clone-a');
    git(root, ['clone', '-q', 'tendril://notes', cloneA], gitEnv);
    assert.equal(git(cloneA, ['rev-parse', 'HEAD'], gitEnv), initial.commitSha);
    assert.equal(readFileSync(join(cloneA, 'page.mjs'), 'utf8'), 'export const n = 1;\n');
    // Clone persisted `tendril.workspace` and the conflicts fetch refspec.
    assert.equal(git(cloneA, ['config', '--get', 'tendril.workspace'], gitEnv), stateDir);
    assert.match(git(cloneA, ['config', '--get-all', 'remote.origin.fetch'], gitEnv), /refs\/conflicts\/\*/u);

    // A named repository shares the page without touching its primary refs.
    const named = 'tendril://notes/repo.admin';
    git(cloneA, ['push', '-q', named, 'HEAD:refs/heads/review'], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', named, 'refs/heads/review'], gitEnv).split(/\s+/)[0], initial.commitSha);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/review'], gitEnv), '');

    // 2. Real `git push --dry-run` validates without mutating remote ref.
    writeFileSync(join(cloneA, 'page.mjs'), 'export const n = 2;\n');
    git(cloneA, ['commit', '-q', '-am', 'Commit B'], { ...gitEnv, ...at(1_700_000_100) });
    const shaB = git(cloneA, ['rev-parse', 'HEAD'], gitEnv);
    git(cloneA, ['push', '--dry-run', 'origin', 'main'], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], initial.commitSha);

    // 3. Real `git push` actually updates remote to B, then `A -> B -> A -> B` re-push (idempotency guard!).
    git(cloneA, ['push', '-q', '-o', 'propose', 'origin', 'main'], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], shaB);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/proposals/main'], gitEnv).split(/\s+/)[0], shaB);

    // Force-push back to A (initial), then push B again — MUST NOT be skipped by idempotency!
    git(cloneA, ['push', '-q', '--force-with-lease', 'origin', `${initial.commitSha}:refs/heads/main`], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], initial.commitSha);
    git(cloneA, ['push', '-q', 'origin', 'main'], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], shaB);

    // 4. Real `git push --force-with-lease` rejects when remote moved concurrently!
    const cloneB = join(root, 'clone-b');
    git(root, ['clone', '-q', 'tendril://notes', cloneB], gitEnv);
    writeFileSync(join(cloneB, 'page.mjs'), 'export const n = 3;\n');
    git(cloneB, ['commit', '-q', '-am', 'Commit C from B'], { ...gitEnv, ...at(1_700_000_200) });
    const shaC = git(cloneB, ['rev-parse', 'HEAD'], gitEnv);
    git(cloneB, ['push', '-q', 'origin', 'main'], gitEnv);

    // cloneA still thinks origin/main is shaB, tries --force-with-lease with a diverged commit -> MUST FAIL!
    writeFileSync(join(cloneA, 'page.mjs'), 'export const n = 99;\n');
    git(cloneA, ['commit', '-q', '-am', 'Diverged from A'], { ...gitEnv, ...at(1_700_000_300) });
    assert.throws(
      () => git(cloneA, ['push', '--force-with-lease', 'origin', 'main'], gitEnv),
      /rejected|stale|non_fast_forward|failed to push/iu,
    );
    assert.equal(git(cloneB, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], shaC);

    // 5. Annotated AND lightweight tags survive push + fresh clone with identical SHAs and `git fsck --strict`!
    git(cloneB, ['tag', 'v1-light', shaC], gitEnv);
    git(cloneB, ['tag', '-a', 'v1-annot', '-m', 'Annotated release v1', shaC], { ...gitEnv, ...at(1_700_000_250) });
    const annotTagSha = git(cloneB, ['rev-parse', 'refs/tags/v1-annot'], gitEnv);
    git(cloneB, ['push', '-q', 'origin', '--tags'], gitEnv);

    const cloneC = join(root, 'clone-c');
    git(root, ['clone', '-q', 'tendril://notes', cloneC], gitEnv);
    git(cloneC, ['fsck', '--strict', '--no-dangling'], gitEnv);
    assert.equal(git(cloneC, ['rev-parse', 'refs/tags/v1-light'], gitEnv), shaC);
    assert.equal(git(cloneC, ['rev-parse', 'refs/tags/v1-annot'], gitEnv), annotTagSha);
    assert.equal(git(cloneC, ['cat-file', '-t', annotTagSha], gitEnv), 'tag');
    assert.match(git(cloneC, ['cat-file', 'tag', annotTagSha], gitEnv), /Annotated release v1/u);

    // 6. Delete -> recreate -> delete branch cycle (plus --dry-run --delete checks!).
    git(cloneB, ['checkout', '-q', '-b', 'temp-branch'], gitEnv);
    git(cloneB, ['push', '-q', 'origin', 'temp-branch'], gitEnv);
    assert.ok(git(cloneB, ['ls-remote', 'origin', 'refs/heads/temp-branch'], gitEnv).includes(shaC));
    git(cloneB, ['push', '-q', 'origin', '--dry-run', '--delete', 'temp-branch'], gitEnv);
    assert.ok(git(cloneB, ['ls-remote', 'origin', 'refs/heads/temp-branch'], gitEnv).includes(shaC));
    git(cloneB, ['push', '-q', 'origin', '--delete', 'temp-branch'], gitEnv);
    assert.equal(git(cloneB, ['ls-remote', 'origin', 'refs/heads/temp-branch'], gitEnv), '');
    git(cloneB, ['push', '-q', 'origin', 'temp-branch'], gitEnv);
    assert.ok(git(cloneB, ['ls-remote', 'origin', 'refs/heads/temp-branch'], gitEnv).includes(shaC));
    git(cloneB, ['push', '-q', 'origin', '--delete', 'temp-branch'], gitEnv);
    assert.equal(git(cloneB, ['ls-remote', 'origin', 'refs/heads/temp-branch'], gitEnv), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a page URL outside every workspace is read anonymously: an unreachable service fails the clone', async () => {
  const root = ownedTempDir('tendril-public-clone-');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  // Put the real `git-remote-tendril.mjs` on PATH as `git-remote-tendril`.
  writeFileSync(join(binDir, 'git-remote-tendril'), `#!/bin/sh\nexec "${process.execPath}" "${BIN_HELPER}" "$@"\n`);
  chmodSync(join(binDir, 'git-remote-tendril'), 0o755);
  // Nothing listens there: the anonymous read's request fails, and the clone with it
  const gitEnv = { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' };
  try {
    await assert.rejects(() => gitAsync(root, ['clone', '-q', 'tendril::http://127.0.0.1:9/t/abcdefgh2345/', join(root, 'clone')], gitEnv),
      /git-remote-tendril: fetch failed/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pinned public source reads its log by ID and refuses a substituted genesis', async () => {
  const host = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'app', isDefaultDomain: true, topics: ['source'] }] });
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  let reader;
  try {
    const { port1, port2 } = /** @type {{ port1: OwnerPort, port2: OwnerPort }} */ (new MessageChannel());
    const stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app) });
    const session = await connectPageOwner(port2, { applicationId: 'source-app' });
    let c;
    try { c = await createSourceRepo(session).commit({ files: { 'README.md': 'release plan\n' }, message: 'initial' }); }
    finally { session.close?.(); stop(); port1.close(); port2.close(); }
    await app.sync();
    const handler = createLogServiceHandler(host, { prefix: '/_tendril/log' });
    const fetch = async (input, init) => {
      assert.equal(init?.credentials, 'omit');
      assert.equal(new URL(input).pathname === '/_tendril/log/page', false, 'use the pinned log, with no page-discovery request');
      return await handler(new Request(input, init)) ?? new Response(null, { status: 404 });
    };
    const url = 'https://release.example/';
    reader = await openPublicSource(url, { logId: genesis.logId, fetch });
    assert.equal(await createSourceRepo(reader.session).resolve('refs/heads/main'), c.commitSha);
    await assert.rejects(() => reader.session.content.put(new Uint8Array()), { code: 'PUBLIC_SOURCE_READ_ONLY' });
    const wrongLogId = '0'.repeat(64);
    const wrongFetch = async (/** @type {Parameters<typeof fetch>[0]} */ input, /** @type {RequestInit=} */ init) => new URL(/** @type {string | URL} */ (input)).pathname.endsWith('/genesisOf')
      ? new Response(encodeLogWire({ result: genesis }), { headers: { 'Content-Type': 'application/json' } })
      : fetch(input, init);
    await assert.rejects(() => openPublicSource(url, { logId: wrongLogId, fetch: wrongFetch }), { code: 'PUBLIC_LOG_GENESIS_MISMATCH' });
  } finally {
    await reader?.close();
    await app.close();
  }
});

test('checkout creates clean tracking repo and mirror handles --all and divergence cleanly', async () => {
  const root = ownedTempDir('tendril-mirror-e2e-');
  const session = await sourcePage();
  try {
    const repo = createSourceRepo(session);
    const c1 = await repo.commit({ files: { 'a.txt': 'v1\n' }, message: 'v1', operationId: 'c1' });
    await repo.commit({ ref: 'supervisor', files: { 'a.txt': 'supervisor view\n' }, message: 'sup v1', operationId: 'c2' });

    const dir = join(root, 'work');
    await checkoutSourceToDirectory(session, dir, { originUrl: 'tendril://notes' });
    assert.equal(git(dir, ['status', '--porcelain']), '');
    assert.equal(git(dir, ['rev-parse', 'origin/main']), c1.commitSha);

    // Mirror `--all` pushes both `main` and `supervisor` branches to a bare repo.
    const bare = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', bare]);
    const pushedAll = await mirrorSourceWithGitRemote(session, bare, { direction: 'push', all: true });
    assert.equal(pushedAll.pushedSha, c1.commitSha);
    assert.ok(git(bare, ['show-ref', '--heads']).includes('refs/heads/main'));
    assert.ok(git(bare, ['show-ref', '--heads']).includes('refs/heads/supervisor'));

    // Diverge both sides -> mirror reports clean `non_fast_forward` error!
    await repo.commit({ patch: { 'a.txt': 'local-diverge\n' }, message: 'local diverge', operationId: 'c3' });
    const other = join(root, 'other');
    git(root, ['clone', '-q', bare, other]);
    writeFileSync(join(other, 'a.txt'), 'remote-diverge\n');
    git(other, ['commit', '-q', '-am', 'remote diverge'], at(1_700_000_900));
    git(other, ['push', '-q', 'origin', 'main']);

    await assert.rejects(
      () => mirrorSourceWithGitRemote(session, bare, { direction: 'both' }),
      (/** @type {Error & { code?: string, status?: number }} */ err) => err.code === 'non_fast_forward',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
