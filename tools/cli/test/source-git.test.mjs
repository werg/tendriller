import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createApplicationSession, createLogGenesis, MemoryBytesStore, openApplicationDevice } from '@chronolog/peer-session';
import {
  applyFastExportToSession,
  checkoutSourceToDirectory,
  commitDirectoryToSource,
  mirrorSourceWithGitRemote,
  runGitRemoteHelper,
} from '../lib/source-git.mjs';

function git(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alice Dev',
      GIT_AUTHOR_EMAIL: 'alice@example.com',
      GIT_COMMITTER_NAME: 'Alice Dev',
      GIT_COMMITTER_EMAIL: 'alice@example.com',
      ...env,
    },
  }).trim();
}

async function openPublicSourceSession() {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: {
      publicKey: device.identity.publicKey,
      wrapKey: device.wrapKey.publicKey,
      reader: true,
      writer: true,
      administrator: true,
      publisher: true,
    },
    privateLog: false,
    topics: {
      source: { module: 'chronolog/source', export: 'sourceRepo' },
    },
  });
  const session = await createApplicationSession({
    device,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });
  return { session, created, device };
}

test('lossless two-way Git round-trip through chronolog/source preserves bit-identical commit SHAs, file modes, symlinks, merges, and GitHub mirror', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-source-git-'));
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  const bareMirror = join(root, 'github-mirror.git');
  const { session } = await openPublicSourceSession();

  try {
    mkdirSync(repoA, { recursive: true });
    git(repoA, ['init', '-b', 'main']);
    writeFileSync(join(repoA, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'notes' }, null, 2) + '\n');
    writeFileSync(join(repoA, 'page.mjs'), 'export const version = 1;\n');
    mkdirSync(join(repoA, 'bin'), { recursive: true });
    writeFileSync(join(repoA, 'bin/check.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(repoA, 'bin/check.sh'), 0o755);
    symlinkSync('page.mjs', join(repoA, 'entry-link.mjs'));
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'Initial commit'], {
      GIT_AUTHOR_DATE: '1700000000 +0100',
      GIT_COMMITTER_DATE: '1700000000 +0100',
    });

    // Feature branch + merge commit to verify multi-parent DAG SHA fidelity
    git(repoA, ['checkout', '-b', 'feat']);
    writeFileSync(join(repoA, 'extra.mjs'), 'export const extra = true;\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'Add extra feature'], {
      GIT_AUTHOR_DATE: '1700000060 -0500',
      GIT_COMMITTER_DATE: '1700000060 -0500',
    });

    git(repoA, ['checkout', 'main']);
    writeFileSync(join(repoA, 'page.mjs'), 'export const version = 2;\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'Bump version'], {
      GIT_AUTHOR_DATE: '1700000120 +0200',
      GIT_COMMITTER_DATE: '1700000120 +0200',
    });

    git(repoA, ['merge', '--no-ff', 'feat', '-m', 'Merge feat into main'], {
      GIT_AUTHOR_DATE: '1700000180 +0000',
      GIT_COMMITTER_DATE: '1700000180 +0000',
    });

    const expectedRevList = git(repoA, ['rev-list', 'main']).split('\n');
    assert.equal(expectedRevList.length, 4);

    // Push all 4 commits in ONE atomic Chronolog operation via fast-export
    const exported = execFileSync('git', ['fast-export', '--show-original-ids', 'main'], { cwd: repoA });
    const pushResults = await applyFastExportToSession(session, new Uint8Array(exported));
    assert.equal(pushResults.length, 1);
    assert.equal(pushResults[0].ok, true);
    assert.equal(pushResults[0].newSha, expectedRevList[0]);

    // Checkout from Chronolog into fresh directory repoB with origin + upstream remotes
    const checked = await checkoutSourceToDirectory(session, repoB, {
      originUrl: 'tendril://page/notes',
      upstreamUrl: 'https://starters.tendriller.dev/notes',
    });
    assert.equal(checked.headSha, expectedRevList[0]);
    assert.deepEqual(git(repoB, ['rev-list', 'main']).split('\n'), expectedRevList);
    assert.equal(git(repoB, ['remote', 'get-url', 'origin']), 'tendril://page/notes');
    assert.equal(git(repoB, ['remote', 'get-url', 'upstream']), 'tendril://https/starters.tendriller.dev/notes');
    assert.equal(readlinkSync(join(repoB, 'entry-link.mjs')), 'page.mjs');
    assert.notEqual(statSync(join(repoB, 'bin/check.sh')).mode & 0o111, 0);

    // Two-way lossless GitHub bare-repo mirror test
    mkdirSync(bareMirror, { recursive: true });
    git(bareMirror, ['init', '--bare']);
    const pushedMirror = await mirrorSourceWithGitRemote(session, bareMirror, { direction: 'push' });
    assert.equal(pushedMirror.pushedSha, expectedRevList[0]);
    assert.deepEqual(git(bareMirror, ['rev-list', 'main']).split('\n'), expectedRevList);

    // Commit directly to GitHub mirror (via repoB) and pull back into Chronolog with exact SHA
    git(repoB, ['remote', 'add', 'github', bareMirror]);
    writeFileSync(join(repoB, 'page.mjs'), 'export const version = 3;\n');
    git(repoB, ['add', '-A']);
    git(repoB, ['commit', '-m', 'Update from GitHub'], {
      GIT_AUTHOR_DATE: '1700000300 +0000',
      GIT_COMMITTER_DATE: '1700000300 +0000',
    });
    const githubTip = git(repoB, ['rev-parse', 'HEAD']);
    git(repoB, ['push', 'github', 'main']);

    const pulledMirror = await mirrorSourceWithGitRemote(session, bareMirror, { direction: 'pull' });
    assert.equal(pulledMirror.pulledSha, githubTip);
    const summary = (await session.query('source', { kind: 'summary' })).value;
    assert.equal(summary.headSha, githubTip);
    assert.equal(summary.commitCount, 5);

    // Exercise gitremote-helpers(7) capabilities + list + import directly over stdio streams
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outBuf = Buffer.alloc(0);
    stdout.on('data', chunk => { outBuf = Buffer.concat([outBuf, chunk]); });

    const helperDone = runGitRemoteHelper({
      remoteName: 'origin',
      remoteUrl: 'tendril://page/notes',
      stdin,
      stdout,
      stderr,
      withTargetSession: (_target, fn) => fn(session),
    });
    stdin.write('capabilities\nlist\n\n');
    stdin.end();
    await helperDone;
    const output = outBuf.toString('utf8');
    assert.match(output, /import\nexport\n/);
    assert.match(output, new RegExp(`${githubTip} refs/heads/main`));

    // Verify full `import refs/heads/main` stream emitted by runGitRemoteHelper imports cleanly into a fresh Git repo with bit-identical SHAs
    const importIn = new PassThrough();
    const importOut = new PassThrough();
    const importErr = new PassThrough();
    let importBuf = Buffer.alloc(0);
    importOut.on('data', chunk => { importBuf = Buffer.concat([importBuf, chunk]); });
    const importDone = runGitRemoteHelper({
      remoteName: 'origin',
      remoteUrl: 'tendril://page/notes',
      stdin: importIn,
      stdout: importOut,
      stderr: importErr,
      withTargetSession: (_target, fn) => fn(session),
    });
    importIn.write('import refs/heads/main\n\n');
    importIn.end();
    await importDone;
    const importedRepo = join(root, 'imported-via-helper');
    mkdirSync(importedRepo, { recursive: true });
    git(importedRepo, ['init', '--bare']);
    execFileSync('git', ['fast-import', '--quiet'], { cwd: importedRepo, input: importBuf });
    assert.equal(git(importedRepo, ['rev-parse', 'refs/tendril/origin/heads/main']), githubTip);
  } finally {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('local stdio MCP exposes source_tree, source_read, source_log, source_diff, and source_commit for git-less agents', async () => {
  const { serveStdioMcp } = await import('../lib/mcp-stdio.mjs');
  const { session } = await openPublicSourceSession();
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = [];
  let buf = '';
  output.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });
  const ac = new AbortController();
  const pages = {
    list: async () => [{ slug: 'notes', id: 'aaaaaaaaaaaa', name: 'Notes', running: true }],
    open: async () => ({ session, notify: async () => ({}), close: async () => {} }),
  };
  const running = serveStdioMcp(pages, { input, output, signal: ac.signal });
  const rpc = async (id, method, params) => {
    const before = responses.length;
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    while (responses.length === before) await new Promise(r => setTimeout(r, 10));
    return responses[before];
  };
  try {
    const list = await rpc(1, 'tools/list', {});
    const toolNames = list.result.tools.map(t => t.name);
    for (const expected of ['source_tree', 'source_read', 'source_log', 'source_diff', 'source_commit']) {
      assert.ok(toolNames.includes(expected), `Missing MCP tool ${expected}`);
    }
    const committed = await rpc(2, 'tools/call', {
      name: 'source_commit',
      arguments: {
        page: 'notes',
        patch: { 'tendril.json': '{"format":"tendriller-page/v1","name":"notes"}\n', 'page.mjs': 'export const hi = "mcp";\n' },
        message: 'Commit via git-less MCP\n',
      },
    });
    const commitData = JSON.parse(committed.result.content[0].text);
    assert.match(commitData.commitSha, /^[0-9a-f]{40}$/u);
    assert.equal(commitData.receipt.outcome, 'accepted');

    const tree = JSON.parse((await rpc(3, 'tools/call', { name: 'source_tree', arguments: { page: 'notes' } })).result.content[0].text);
    assert.deepEqual(tree.files.map(f => f.path), ['page.mjs', 'tendril.json']);

    const read = JSON.parse((await rpc(4, 'tools/call', { name: 'source_read', arguments: { page: 'notes', path: 'page.mjs' } })).result.content[0].text);
    assert.equal(read.content, 'export const hi = "mcp";\n');

    const log = JSON.parse((await rpc(5, 'tools/call', { name: 'source_log', arguments: { page: 'notes' } })).result.content[0].text);
    assert.equal(log.commits.length, 1);
    assert.equal(log.drifted, true);
  } finally {
    ac.abort();
    input.end();
    await running.catch(() => {});
    await session.close();
  }
});

test('declarative tendril.json page with @tendriller/kit bare imports and zero worker/build shims bundles cleanly', async () => {
  const { build } = await import('esbuild');
  const { bundlePage } = await import('../../../docs/tutorial/shared/page-build.mjs');
  const { pathToFileURL } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'tendril-kit-decl-'));
  const out = join(root, 'dist');
  try {
    writeFileSync(join(root, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'mini' }, null, 2) + '\n');
    writeFileSync(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>Mini</title></head><body><script type="module" src="./page.mjs"></script></body></html>');
    writeFileSync(join(root, 'domain.mjs'), 'export const definition = { id: "mini", commands: {}, queries: {} };\n');
    writeFileSync(join(root, 'page.mjs'), 'import { browserProfileId } from "@tendriller/kit";\nconsole.log(typeof browserProfileId);\n');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'index.html'), readFileSync(join(root, 'index.html'), 'utf8'));
    await bundlePage(build, {
      root: pathToFileURL(root + '/'),
      output: pathToFileURL(out + '/'),
      nodePaths: [join(import.meta.dirname, '../../node_modules'), join(import.meta.dirname, '../../../node_modules')],
      extra: { logLevel: 'silent' },
    });
    assert.ok(statSync(join(out, 'page.mjs')).size > 0);
    assert.ok(statSync(join(out, 'worker.mjs')).size > 0);
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /modulepreload.*page\.mjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('public source commit strips/blocks .env secrets by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tendril-source-secret-'));
  const { session } = await openPublicSourceSession();
  try {
    writeFileSync(join(dir, 'page.mjs'), 'export const ok = true;\n');
    writeFileSync(join(dir, '.env'), 'API_SECRET=do-not-leak\n');
    const res = await commitDirectoryToSource(session, dir, { message: 'Clean commit' });
    assert.equal(res.receipt.outcome, 'accepted');
    assert.equal(Object.hasOwn(res.commit.files, '.env'), false);
    assert.equal(Object.hasOwn(res.commit.files, 'page.mjs'), true);
  } finally {
    await session.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
