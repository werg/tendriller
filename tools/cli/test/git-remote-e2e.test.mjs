import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createApplicationSession, createLogGenesis, MemoryBytesStore, openApplicationDevice,
} from '@chronolog/peer-session';
import { createSourceRepo } from '@tendriller/core/source';
import {
  checkoutSourceToDirectory, formatTendrilRemoteUrl, mirrorSourceWithGitRemote, parseTendrilRemoteUrl,
} from '../lib/source-git.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS_ROOT = resolve(HERE, '..');
const BIN_HELPER = resolve(TOOLS_ROOT, 'bin/git-remote-tendril.mjs');
const SOURCE_GIT_MODULE = resolve(TOOLS_ROOT, 'lib/source-git.mjs');
const PEER_SESSION_MODULE = import.meta.resolve('@chronolog/peer-session');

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
 * `runGitRemoteHelper` against a file-persisted Chronolog log in `stateDir`.
 * Every `git clone/fetch/pull/push` spawns this real subprocess!
 */
function installLocalHelperBin(binDir, stateDir) {
  mkdirSync(binDir, { recursive: true });
  const helperPath = join(binDir, 'git-remote-tendril');
  const script = `#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplicationSession, openApplicationDevice, MemoryBytesStore } from ${JSON.stringify(PEER_SESSION_MODULE)};
import { runGitRemoteHelper } from ${JSON.stringify(SOURCE_GIT_MODULE)};

const remoteName = process.argv[2] || 'origin';
const remoteUrl = process.argv[3] || remoteName;
const stateDir = ${JSON.stringify(stateDir)};

function loadSnapshot() {
  const file = join(stateDir, 'state.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const toBytes = b64 => new Uint8Array(Buffer.from(b64, 'base64'));
  return {
    genesisBytes: toBytes(raw.genesis),
    deviceStore: raw.deviceStore,
    epoch0Key: raw.epoch0Key ? toBytes(raw.epoch0Key) : null,
    facts: {
      publicOps: (raw.facts.publicOps || []).map(toBytes),
      encryptedEnvelopes: (raw.facts.encryptedEnvelopes || []).map(toBytes),
      casNodes: (raw.facts.casNodes || []).map(n => ({ hash: n.hash, bytes: toBytes(n.bytes), partition: n.partition || 'public' })),
      retentions: (raw.facts.retentions || []).map(toBytes),
      evidence: (raw.facts.evidence || []).map(toBytes),
    },
  };
}

function saveSnapshot(snap, facts) {
  const toB64 = u => Buffer.from(u).toString('base64');
  const out = {
    genesis: toB64(snap.genesisBytes),
    deviceStore: snap.deviceStore,
    epoch0Key: snap.epoch0Key ? toB64(snap.epoch0Key) : null,
    facts: {
      publicOps: (facts.publicOps || []).map(toB64),
      encryptedEnvelopes: (facts.encryptedEnvelopes || []).map(toB64),
      casNodes: (facts.casNodes || []).map(n => ({ hash: n.hash, bytes: toB64(n.bytes), partition: n.partition || 'public' })),
      retentions: (facts.retentions || []).map(toB64),
      evidence: (facts.evidence || []).map(toB64),
    },
  };
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify(out));
}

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
  async withTargetSession(_target, fn) {
    const snap = loadSnapshot();
    const store = new MemoryBytesStore();
    for (const [k, v] of Object.entries(snap.deviceStore)) {
      await store.put(k, new Uint8Array(Buffer.from(v, 'base64')));
    }
    const device = await openApplicationDevice({ store });
    const session = await createApplicationSession({
      device,
      genesis: snap.genesisBytes,
      casNodes: snap.facts.casNodes,
      ...(snap.epoch0Key ? { epochKeys: new Map([[0, snap.epoch0Key]]) } : {}),
    });
    try {
      await session.mergeFacts(snap.facts);
      const res = await fn(session, { slug: 'notes', workspaceRoot: stateDir });
      saveSnapshot(snap, await session.exportFacts());
      return res;
    } finally {
      await session.close();
    }
  },
});
`;
  writeFileSync(helperPath, script, 'utf8');
  chmodSync(helperPath, 0o755);
  return helperPath;
}

async function initPersistedState(stateDir, { privateLog = false } = {}) {
  const store = new MemoryBytesStore();
  const device = await openApplicationDevice({ store, create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog,
    topics: { source: { module: 'chronolog/source', export: 'sourceRepo' } },
  });
  const session = await createApplicationSession({
    device,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    ...(created.epoch0Key ? { epochKeys: new Map([[0, created.epoch0Key]]) } : {}),
  });
  const repo = createSourceRepo(session);
  const initial = await repo.commit({
    files: { 'tendril.json': '{"format":"tendriller-page/v1","name":"notes"}\n', 'page.mjs': 'export const n = 1;\n' },
    message: 'Initial commit',
    operationId: 'init-1',
  });
  const facts = await session.exportFacts();
  await session.close();

  const deviceStore = {};
  // Persist the same atomic backend contract that the helper restores,
  // including the CAS retention catalogue and its durable owners.
  for (const { key, value } of await store.entries()) {
    deviceStore[key] = Buffer.from(value).toString('base64');
  }
  const toB64 = u => Buffer.from(u).toString('base64');
  writeFileSync(join(stateDir, 'state.json'), JSON.stringify({
    genesis: toB64(created.genesisBytes),
    deviceStore,
    epoch0Key: created.epoch0Key ? toB64(created.epoch0Key) : null,
    facts: {
      publicOps: (facts.publicOps || []).map(toB64),
      encryptedEnvelopes: (facts.encryptedEnvelopes || []).map(toB64),
      casNodes: (facts.casNodes || []).map(n => ({ hash: n.hash, bytes: toB64(n.bytes), partition: n.partition || 'public' })),
      retentions: (facts.retentions || []).map(toB64),
      evidence: (facts.evidence || []).map(toB64),
    },
  }));
  return { initial, created, device };
}

test('URL parser and formatter support clean tendril://, tendril::, .git suffix, and legacy forms', () => {
  assert.deepEqual(parseTendrilRemoteUrl('tendril://notes'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://notes.git'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://page/notes'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril::notes'), { kind: 'workspace-page', slug: 'notes' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril::https://abc.pages.example/s/key/'), { kind: 'url', url: 'https://abc.pages.example/s/key/' });
  assert.deepEqual(parseTendrilRemoteUrl('https://abc.pages.example/s/key/'), { kind: 'url', url: 'https://abc.pages.example/s/key/' });
  assert.deepEqual(parseTendrilRemoteUrl('tendril://https/abc.pages.example/s/key/'), { kind: 'url', url: 'https://abc.pages.example/s/key/' });
  assert.equal(formatTendrilRemoteUrl('notes'), 'tendril://notes');
  assert.equal(formatTendrilRemoteUrl('https://abc.pages.example/s/key/'), 'tendril::https://abc.pages.example/s/key/');
});

test('real git clone, push --dry-run, --force-with-lease, annotated tags, A->B->A->B re-push, delete/recreate/delete, and conflict auto-fetch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-git-e2e-'));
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

    // 2. Real `git push --dry-run` validates without mutating remote ref.
    writeFileSync(join(cloneA, 'page.mjs'), 'export const n = 2;\n');
    git(cloneA, ['commit', '-q', '-am', 'Commit B'], { ...gitEnv, ...at(1_700_000_100) });
    const shaB = git(cloneA, ['rev-parse', 'HEAD'], gitEnv);
    git(cloneA, ['push', '--dry-run', 'origin', 'main'], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], initial.commitSha);

    // 3. Real `git push` actually updates remote to B, then `A -> B -> A -> B` re-push (idempotency guard!).
    git(cloneA, ['push', '-q', 'origin', 'main'], gitEnv);
    assert.equal(git(cloneA, ['ls-remote', 'origin', 'refs/heads/main'], gitEnv).split(/\s+/)[0], shaB);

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

test('a page URL outside every workspace fails clearly: anonymous public read is not on the page log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-public-clone-'));
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  // Put the real `git-remote-tendril.mjs` on PATH as `git-remote-tendril`.
  writeFileSync(join(binDir, 'git-remote-tendril'), `#!/bin/sh\nexec "${process.execPath}" "${BIN_HELPER}" "$@"\n`);
  chmodSync(join(binDir, 'git-remote-tendril'), 0o755);
  // Nothing listens there: the helper refuses before any request
  const gitEnv = { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' };
  try {
    await assert.rejects(() => gitAsync(root, ['clone', '-q', 'tendril::http://127.0.0.1:9/t/abcdefgh2345/', join(root, 'clone')], gitEnv),
      /reading a page anonymously is not on the page log yet/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkout creates clean tracking repo and mirror handles --all and divergence cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-mirror-e2e-'));
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: false,
    topics: { source: { module: 'chronolog/source', export: 'sourceRepo' } },
  });
  const session = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes });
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
      err => err.code === 'non_fast_forward',
    );
  } finally {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  }
});
