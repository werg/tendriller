import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLog,
  createLogIdentity,
  detectHostJetAbi,
  JetRegistry,
  LogApplicationSession,
  LogService,
} from '@chronolog/peer-session';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { discoverLogTools, invokeLogTool } from '../../session/tool-discovery.mjs';
import { execOsCmd } from '../../contract/sandbox-tools.mjs';
import { runComputerTool } from '../../tools/cli/lib/computer-tools.mjs';
import { importWasmOsModule } from '../../tools/cli/lib/wasm-os-runtime.mjs';
const { createOs } = await importWasmOsModule('os.mjs');

test('chronolog-tool/v1 auto-discovery and branch-preview-by-default invocation across os/<name> and chronolog/proc-tree', async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const alice = createLogIdentity();
  const genesis = await createLog(host, {
    creator: alice, creatorAccountId: 'alice',
    domains: [{
      domain: 'os',
      privacy: { content: 'public' },
      isDefaultDomain: true,
      topics: ['vfs', 'procs', 'os/commons', 'source/commons'],
    }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
    jetRegistry: new JetRegistry({ auditSampleRate: 0.05 }),
  });
  try {
    await app.sync();
    const std = await seedStandardModules(app.cas);
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true);
    await app.sync();

    // Create standalone bundled Wasm OS (zero sibling chronolog-os checkout required!)
    const os = await createOs(app, { name: 'commons', domain: 'os', drive: 'vfs' });
    assert.equal((await app.session.bindTopic({
      domain: 'os',
      topic: 'source/commons',
      module: std['chronolog/source'],
      exportName: 'sourceRepo',
      imports: std,
      config: { allowPublicPush: true },
    })).ok, true);
    assert.equal((await app.session.bindTopic({
      domain: 'os',
      topic: 'procs',
      module: std['chronolog/proc-tree'],
      imports: std,
      config: { derive: { descriptors: [os.descriptor] } },
    })).ok, true);
    await app.sync();

    // 1. Auto-discover every chronolog-tool/v1 topic on the log (os/commons + procs)
    const tools = await discoverLogTools(app);
    const osTool = tools.find(t => t.topic === 'os/commons');
    const procTool = tools.find(t => t.topic === 'procs');
    assert.ok(osTool, 'expected os/commons to be auto-discovered');
    assert.equal(osTool.format, 'chronolog-tool/v1');
    assert.equal(osTool.runtime, 'chronolog-shell/cposix-v1');
    assert.ok(procTool, 'expected procs (chronolog/proc-tree) to be auto-discovered');
    assert.equal(procTool.format, 'chronolog-tool/v1');
    assert.equal(procTool.specFormat, 'chronolog-proc-spec/v1');

    // 2. Invoke os/commons with default preview: true (runs on isolated app.branch()!)
    const prev = await invokeLogTool(app, {
      topic: 'os/commons',
      cmd: 'echo preview-only > /mnt/preview.txt && cat /mnt/preview.txt',
    });
    assert.equal(prev.preview, true);
    assert.equal(prev.accepted, true);
    assert.equal(prev.result?.exitCode, 0);
    assert.equal(prev.result?.stdout?.trim(), 'preview-only');
    // Shared VFS must NOT have /preview.txt!
    const previewStat = await app.query('vfs', { query: 'stat', arguments: { path: '/preview.txt' } });
    assert.equal(previewStat, null, 'preview-by-default must not mutate the shared log');

    // 3. Explicit preview: false commits modifying commands with attestation and atomically updates vfs!
    const committed = await invokeLogTool(app, {
      topic: 'os/commons',
      cmd: 'echo committed-ok > /mnt/committed.txt && cat /mnt/committed.txt',
      preview: false,
    });
    assert.equal(committed.preview, false);
    assert.equal(committed.ephemeral, false);
    assert.equal(committed.modified, true);
    assert.equal(committed.accepted, true);
    assert.equal(committed.result?.exitCode, 0);
    assert.equal(committed.result?.stdout?.trim(), 'committed-ok');
    const committedFile = /** @type {import('../../session/os-bridge-types.mjs').VfsContent | null} */ (await app.query('vfs', { query: 'readRange', arguments: { path: '/committed.txt', encoding: 'utf8' } }));
    assert.equal(committedFile?.text?.trim(), 'committed-ok');

    // 3b. Execution-proven auto-ephemeral read even with preview: false (0 log facts written!)
    const cmdsBeforeRead = (/** @type {{ commands: unknown }} the OS topic's state */ (await app.query('os/commons', null))).commands;
    const readOnly = await invokeLogTool(app, {
      topic: 'os/commons',
      cmd: 'cat /mnt/committed.txt | wc -c',
      preview: false,
    });
    assert.equal(readOnly.ephemeral, true);
    assert.equal(readOnly.modified, false);
    assert.equal(readOnly.accepted, true);
    assert.equal(readOnly.result?.exitCode, 0);
    assert.equal((/** @type {{ commands: unknown }} the OS topic's state */ (await app.query('os/commons', null))).commands, cmdsBeforeRead);

    // The topic still holds the files of the run before: a command that writes none answers none, on the
    // log, in a preview and in a fork
    const read = { topic: 'os/commons', cmd: 'cat /mnt/committed.txt' };
    assert.deepEqual((await execOsCmd(app, { ...read, domain: 'os' })).driveCommands, []);
    const branch = await app.branch({ domain: 'os' });
    try { assert.deepEqual((await execOsCmd(branch, { ...read, isBranch: true })).driveCommands, []); } finally { await branch.close(); }
    const { branchId } = /** @type {{ branchId: string }} */ (await runComputerTool(/** @type {any} */ (app), 'page_branch_fork', {}));
    for (const [cmd, writeCount] of /** @type {const} */ ([['cat /mnt/committed.txt', 0], ['echo two > /mnt/two.txt', 1], ['cat /mnt/two.txt', 0]])) {
      const change = /** @type {{ writeCount: number }} */ (await runComputerTool(/** @type {any} */ (app), 'page_branch_run', { branchId, topic: 'os/commons', cmd }));
      assert.equal(change.writeCount, writeCount, cmd);
    }
    await runComputerTool(/** @type {any} */ (app), 'page_branch_discard', { branchId });

    // 3c. Shared-machine fast path (`attest: 'deferred'`) commits & settles cleanly
    const deferred = await invokeLogTool(app, {
      topic: 'os/commons',
      cmd: 'printf "deferred-ok" > /mnt/deferred.txt && cat /mnt/deferred.txt',
      preview: false,
      attest: 'deferred',
    });
    assert.equal(deferred.accepted, true);
    assert.equal(deferred.ephemeral, false);
    assert.equal(deferred.result?.stdout?.trim(), 'deferred-ok');
    const deferredFile = /** @type {import('../../session/os-bridge-types.mjs').VfsContent | null} */ (await app.query('vfs', { query: 'readRange', arguments: { path: '/deferred.txt', encoding: 'utf8' } }));
    assert.equal(deferredFile?.text?.trim(), 'deferred-ok');

    // 3d. Unlock 3 (Self-Hosting Pages) & structured cwd: git commit + push from inside os/commons
    //     atomically updates `source/commons` AND emits structured `result.cwd` with zero WRAP hack!
    const selfHost = await invokeLogTool(app, {
      topic: 'os/commons',
      cmd: [
        'set -e',
        'mkdir -p /mnt/selfhost && cd /mnt/selfhost',
        'git init -b ada >/dev/null',
        'git config user.name Ada && git config user.email ada@example.test',
        'printf "export const theme = \'sun\';\\n" > theme.mjs',
        'git add theme.mjs',
        'GIT_AUTHOR_DATE="1700000000 +0000" GIT_COMMITTER_DATE="1700000000 +0000" git commit -m "self-host edit" >/dev/null',
        'git remote add origin chronolog::source/commons',
        'git push origin ada >/dev/null',
        'git rev-parse HEAD',
      ].join(' && '),
      writes: ['source/commons'],
      preview: false,
    });
    assert.equal(selfHost.accepted, true);
    assert.equal(selfHost.result?.exitCode, 0, selfHost.result?.stderr);
    assert.equal(selfHost.result?.cwd, '/mnt/selfhost', 'chronolog-shell emits structured cwd directly (no WRAP hack)');
    const pushedSha = selfHost.result.stdout.trim();
    assert.match(pushedSha, /^[0-9a-f]{40}$/u);
    const resolved = /** @type {import('../../contract/source-types.mjs').SourceQueryAnswers['resolve'] | null} */ (await app.query('source/commons', { kind: 'resolve', ref: 'ada' }));
    assert.equal(resolved?.sha, pushedSha, 'source/commons must hold the pushed self-hosting commit atomically');

    // 4. Jet diagnostics API & host ABI detection are exposed directly on @chronolog/peer-session
    assert.equal(typeof detectHostJetAbi(), 'string');
    const diag = app.jetDiagnostics();
    assert.equal(diag.auditMode, false);
    assert.ok(diag.registry && typeof diag.registry === 'object');
    assert.equal(diag.registry.auditSampleRate, 0.05);
    assert.equal(diag.registry.hostAbi, detectHostJetAbi());
    assert.ok(Array.isArray(diag.registry.registered));
    assert.ok(Array.isArray(diag.registry.quarantined));
  } finally {
    await app.close();
  }
});
