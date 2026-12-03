import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
const execFileAsync = promisify(execFile);
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bytesToHex, createApplicationSession, createLogGenesis, encodeRecord, MemoryBytesStore, openApplicationDevice,
} from '@chronolog/peer-session';
import {
  createCasMirrorHandler, createHttpSyncHandler, encodeHttpSyncPayload,
} from '@chronolog/peer-session/mirror';
import { authorityRecord } from '@tendriller/core/authority';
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
 * In-process HTTP server exposing one Chronolog session's control + mailbox + CAS endpoints
 * (`_tendril/application?bootstrap=1`, `_tendril/sync/{control,mailbox}`, `_tendril/cas/*`),
 * AND a tiny `/api/merge` + `/api/export` endpoint so spawned `git-remote-tendril` helper
 * processes can drive real read/write `git` commands against the live session!
 */
async function startSessionTestServer(session, created, { allowPublicSync = true, archiveExisting = false, segmentsMissing = false, snapshot = false } = {}) {
  const casMap = new Map();
  for (const n of created.casNodes) casMap.set(n.hash, new Uint8Array(n.bytes));
  // Keep CAS map synced with session CAS whenever ops are written.
  const indexSessionCas = async () => {
    const facts = await session.exportFacts();
    for (const node of facts.casNodes ?? []) {
      casMap.set(node.hash, new Uint8Array(node.bytes));
    }
    return facts;
  };
  const startOps = (await indexSessionCas()).publicOps ?? [];
  // `snapshot`: the host's state snapshot (`peers/snapshot`), sealed over the ops held at start.
  const snapshotBytes = snapshot ? await session.exportMaterializedSnapshot({ includeReachableCas: true }) : null;
  let snapshotsServed = 0, segmentsServed = 0;
  // `archiveExisting`: like the host's HistoryArchive, the ops held at start move to one history
  // segment the manifest lists; sync still lists their ids but serves them as unavailable.
  const archivedOps = archiveExisting ? startOps : [];
  const bootstrapOps = archiveExisting ? [] : startOps;
  const { decodeSignedOperation, operationIdDigest } = await import('@chronolog/peer-session');
  const opId = raw => bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes));
  const archivedIds = new Set(archivedOps.map(opId));
  const segmentBytes = encodeRecord({ format: 'tendril-history-segment/v1', logId: session.logId, kind: 'ops', ops: archivedOps });
  const segmentHash = createHash('sha256').update(segmentBytes).digest('hex');
  const manifest = { format: 'tendril-history-manifest/v1', logId: session.logId, revision: archiveExisting ? 'h1' : 'h0',
    segments: archiveExisting ? [{ kind: 'ops', hash: segmentHash, bytes: segmentBytes.byteLength, count: archivedOps.length, lastSeq: archivedOps.length }] : [] };

  const casStore = {
    async hasNode(hash) {
      if (!casMap.has(hash)) await indexSessionCas();
      if (casMap.has(hash)) return true;
      const got = await session.cas.get(hash).catch(() => null);
      if (got) { casMap.set(hash, new Uint8Array(got.bytes)); return true; }
      return false;
    },
    async getNode(hash) {
      if (!casMap.has(hash)) await indexSessionCas();
      if (casMap.has(hash)) return casMap.get(hash);
      const got = await session.cas.get(hash).catch(() => null);
      if (got) { casMap.set(hash, new Uint8Array(got.bytes)); return casMap.get(hash); }
      return null;
    },
    async putNode(hash, bytes) {
      casMap.set(hash, new Uint8Array(bytes));
      await session.cas.put(new Uint8Array(bytes), 'public').catch(() => {});
    },
    async listAttestations() { return []; },
    async putAttestation() {},
    async listAudits() { return []; },
    async putAudit() {},
  };

  // The host's sync-v3 store (`BlindSyncStore`): on a public log every signed operation, `source`
  // included, is a public fact of the `control` scope; this log has no encrypted envelopes.
  const controlFacts = async () => {
    const facts = await indexSessionCas();
    return (facts.publicOps ?? []).map(raw => ({ id: opId(raw), bytes: raw }));
  };
  const syncStore = {
    async listIds(scope) {
      return scope === 'control' ? (await controlFacts()).map(fact => fact.id) : [];
    },
    async getFacts(scope, ids) {
      if (scope !== 'control') return [];
      const want = new Set(ids);
      return (await controlFacts()).filter(fact => want.has(fact.id) && !archivedIds.has(fact.id));
    },
    async getMeta(scope) { return scope === 'control' ? { historyRevision: manifest.revision } : undefined; },
    async putFacts() { return { accepted: 0 }; },
    async getCasNodes(_scope, hashes) {
      const out = [];
      for (const h of hashes) {
        const bytes = await casStore.getNode(h);
        if (bytes) out.push({ hash: h, bytes });
      }
      return out;
    },
  };

  const casHandler = createCasMirrorHandler({
    store: casStore,
    resolveMediaType: () => 'application/octet-stream',
    isServableTree: () => false,
    authorizeWrite: () => false,
  });
  const syncHandler = createHttpSyncHandler({ store: syncStore });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;

      if (url.pathname === '/_tendril/application' && req.method === 'GET') {
        // Like the host, bootstrap carries control ops only (here: those that existed at start);
        // application ops (`source` commits) reach a reader through sync-v3 alone.
        const payload = {
          id: 'testpage1234',
          genesis: authorityRecord(created.genesisBytes),
          controlOps: bootstrapOps.map(op => authorityRecord(op)),
          controlCas: created.casNodes.map(node => ({ hash: node.hash, bytes: authorityRecord(new Uint8Array(node.bytes)) })),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }

      if (allowPublicSync && (url.pathname === '/_tendril/sync/control' || url.pathname === '/_tendril/sync/mailbox')) {
        const sub = url.pathname.slice('/_tendril'.length);
        const request = new Request(`http://127.0.0.1${sub}${url.search}`, {
          method: req.method,
          headers: req.headers,
          ...(body ? { body } : {}),
        });
        const response = await syncHandler(request);
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }

      if (url.pathname === '/_tendril/peers/snapshot' && snapshotBytes) {
        snapshotsServed++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(snapshotBytes));
        return;
      }
      if (url.pathname === '/_tendril/history/head' && allowPublicSync) {
        const body = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [],
          meta: { logId: session.logId, historyRevision: manifest.revision, controlTail: 0, manifest: encodeRecord(manifest) }, more: true });
        res.writeHead(200, { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor', ETag: `"${manifest.revision}"` });
        res.end(Buffer.from(body));
        return;
      }
      if (url.pathname === `/_tendril/history/segment/${segmentHash}` && archiveExisting && !segmentsMissing) {
        segmentsServed++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(segmentBytes));
        return;
      }

      if (url.pathname.startsWith('/_tendril/cas/')) {
        const sub = url.pathname.slice('/_tendril'.length);
        const request = new Request(`http://127.0.0.1${sub}${url.search}`, {
          method: req.method,
          headers: req.headers,
        });
        const response = await casHandler(request);
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }

      res.writeHead(404);
      res.end('not found');
    } catch (err) {
      console.error('test server error', req.url, err?.stack ?? err);
      res.writeHead(500);
      res.end(String(err));
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    served: () => ({ snapshots: snapshotsServed, segments: segmentsServed }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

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

test('public openRead page supports zero-setup `git clone tendril::http://...` via real git-remote-tendril binary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-public-clone-'));
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  // Put the real `git-remote-tendril.mjs` on PATH as `git-remote-tendril`.
  const wrapper = join(binDir, 'git-remote-tendril');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${BIN_HELPER}" "$@"\n`);
  chmodSync(wrapper, 0o755);

  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: false,
    topics: { source: { module: 'chronolog/source', export: 'sourceRepo' } },
  });
  const session = await createApplicationSession({
    device,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });
  const server = await startSessionTestServer(session, created);
  try {
    const repo = createSourceRepo(session);
    const committed = await repo.commit({
      files: {
        'tendril.json': '{"format":"tendriller-page/v1","name":"public-starter"}\n',
        'page.mjs': 'export const greeting = "hello public world";\n',
      },
      message: 'Public starter commit',
      operationId: 'pub-init',
    });

    const dest = join(root, 'public-clone');
    // Run with NO TENDRIL_WORKSPACE and from `/tmp` (outside any Tendriller workspace)!
    const gitEnv = { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' };
    await gitAsync(root, ['clone', '-q', `tendril::${server.url}/`, dest], gitEnv);
    assert.equal(await gitAsync(dest, ['rev-parse', 'HEAD'], gitEnv), committed.commitSha);
    assert.equal(readFileSync(join(dest, 'page.mjs'), 'utf8'), 'export const greeting = "hello public world";\n');

    // Bootstrap carries no `source` op: the clone above came through sync-v3 and the CAS mirror.
    // A host whose sync fails must fail the clone instead of listing an empty repository.
    const noSync = await startSessionTestServer(session, created, { allowPublicSync: false });
    try {
      await assert.rejects(() => gitAsync(root, ['clone', '-q', `tendril::${noSync.url}/`, join(root, 'no-sync')], gitEnv), /Could not sync/u);
    } finally { await noSync.close(); }

    // Pushing to a read-only public clone fails cleanly with a clear error message.
    writeFileSync(join(dest, 'page.mjs'), 'export const greeting = "cannot push";\n');
    await gitAsync(dest, ['commit', '-q', '-am', 'Attempt write'], { ...gitEnv, ...at(1_700_000_500) });
    await assert.rejects(
      () => gitAsync(dest, ['push', 'origin', 'main'], gitEnv),
      /read-only|fork|push/iu,
    );
  } finally {
    await server.close();
    await session.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a public clone is complete when the host archived the source history into segments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-archived-clone-'));
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'git-remote-tendril'), `#!/bin/sh\nexec "${process.execPath}" "${BIN_HELPER}" "$@"\n`);
  chmodSync(join(binDir, 'git-remote-tendril'), 0o755);
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: false,
    topics: { source: { module: 'chronolog/source', export: 'sourceRepo' } },
  });
  const session = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes });
  try {
    const repo = createSourceRepo(session);
    const who = t => ({ name: 'A', email: 'a@example.com', timestampSec: t, tzOffset: '+0000' });
    for (let i = 1; i <= 3; i++) await repo.commit({ files: { 'page.mjs': `export const n = ${i};\n` }, message: `Archived ${i}`, operationId: `old-${i}`, author: who(i * 100) });
    // Everything so far is archived; one newer commit stays on the sync path.
    const server = await startSessionTestServer(session, created, { archiveExisting: true });
    try {
      const last = await repo.commit({ files: { 'page.mjs': 'export const n = 4;\n' }, message: 'Fresh', operationId: 'new-4', author: who(400) });
      const dest = join(root, 'clone');
      const gitEnv = { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' };
      await gitAsync(root, ['clone', '-q', `tendril::${server.url}/`, dest], gitEnv);
      assert.equal(await gitAsync(dest, ['rev-parse', 'HEAD'], gitEnv), last.commitSha);
      assert.equal(await gitAsync(dest, ['rev-list', '--count', 'HEAD'], gitEnv), '4');
      assert.equal(readFileSync(join(dest, 'page.mjs'), 'utf8'), 'export const n = 4;\n');
      await gitAsync(dest, ['fsck', '--strict', '--no-dangling'], gitEnv);
    } finally { await server.close(); }
    // A host whose segments cannot be read fails the clone instead of serving part of the history.
    const broken = await startSessionTestServer(session, created, { archiveExisting: true, segmentsMissing: true });
    try {
      await assert.rejects(() => gitAsync(root, ['clone', '-q', `tendril::${broken.url}/`, join(root, 'partial')], { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' }),
        /archived operation/u);
    } finally { await broken.close(); }
    // A snapshot candidate still requires every signed source operation from archived segments.
    const candidate = await startSessionTestServer(session, created, { archiveExisting: true, snapshot: true });
    try {
      const dest = join(root, 'candidate-clone');
      const gitEnv = { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' };
      await gitAsync(root, ['clone', '-q', `tendril::${candidate.url}/`, dest], gitEnv);
      assert.equal(await gitAsync(dest, ['rev-list', '--count', 'HEAD'], gitEnv), '4');
      assert.equal(readFileSync(join(dest, 'page.mjs'), 'utf8'), 'export const n = 4;\n');
      await gitAsync(dest, ['fsck', '--strict', '--no-dangling'], gitEnv);
      assert.ok(candidate.served().snapshots > 0);
      assert.ok(candidate.served().segments > 0);
    } finally { await candidate.close(); }
    // Candidate coverage cannot hide missing originals or make an empty clone report success.
    const stateOnly = await startSessionTestServer(session, created, { archiveExisting: true, segmentsMissing: true, snapshot: true });
    try {
      await assert.rejects(() => gitAsync(root, ['clone', '-q', `tendril::${stateOnly.url}/`, join(root, 'state-only')],
        { PATH: `${binDir}:${process.env.PATH}`, TENDRIL_WORKSPACE: '' }), /archived operation/u);
      assert.ok(stateOnly.served().snapshots > 0);
    } finally { await stateOnly.close(); }
  } finally {
    await session.close();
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
