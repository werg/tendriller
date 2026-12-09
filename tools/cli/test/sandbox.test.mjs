import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.mjs';
import { callSandboxControl, listSandboxes, loadSandboxRuntime, runSandboxHostDaemon, sandboxCommand } from '../lib/sandbox.mjs';
import { validateManifest } from '../lib/templates.mjs';

const CHRONOLOG_OS = process.env.TENDRIL_SANDBOX_ROOT || resolve(import.meta.dirname, '../../../../chronolog-os');
const TENDRILLER_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_BIN = resolve(import.meta.dirname, '../bin/tendril.mjs');
const HAS_RUNTIME = existsSync(join(CHRONOLOG_OS, 'packages/sandbox/src/index.mjs'));
const HAS_ALPINE = existsSync(join(CHRONOLOG_OS, 'artifacts/linux/alpine-riscv64-initramfs.cpio'));
const HAS_ARM64 = existsSync(join(CHRONOLOG_OS, 'artifacts/linux/Image-arm64')) && existsSync(join(CHRONOLOG_OS, 'artifacts/linux/alpine-aarch64-initramfs.cpio'));

test('tendril sandbox ssh-config generates raw ProxyCommand stanza and --install is idempotent', async () => {
  const res = await sandboxCommand(['ssh-config', 'devbox'], { json: true }, {});
  assert.equal(res.id, 'devbox');
  assert.ok(res.sshConfig.includes('Host devbox.tendril'));
  assert.ok(res.sshConfig.includes('ProxyCommand tendril sandbox ssh-proxy %h'));

  const tmp = mkdtempSync(join(tmpdir(), 'tendril-ssh-cfg-'));
  try {
    const cfgPath = join(tmp, 'config');
    writeFileSync(cfgPath, 'Host existing\n  User alice\n');
    const r1 = await sandboxCommand(['ssh-config'], { install: cfgPath, json: true }, {});
    assert.equal(r1.installed, true);
    const r2 = await sandboxCommand(['ssh-config'], { install: cfgPath, json: true }, {});
    assert.equal(r2.installed, true);
    const content = readFileSync(cfgPath, 'utf8');
    assert.ok(content.includes('Host existing'));
    assert.ok(content.includes('Host *.tendril'));
    assert.equal(content.split('# >>> tendriller-sandbox >>>').length, 2, 'managed block must be idempotent');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('built-in linux-sandbox template validates cleanly and binds chronolog/vfs + app/sandbox', async () => {
  const tplDir = join(TENDRILLER_ROOT, 'docs/tutorial/templates/linux-sandbox');
  const distDir = join(TENDRILLER_ROOT, 'dist/kit/templates/linux-sandbox');
  assert.ok(existsSync(join(tplDir, 'template.json')));
  assert.ok(existsSync(join(distDir, 'template.json')));

  const manifest = JSON.parse(readFileSync(join(tplDir, 'template.json'), 'utf8'));
  const validated = validateManifest(manifest, 'linux-sandbox');
  assert.equal(validated.name, 'linux-sandbox');
  assert.equal(validated.params.image.default, 'alpine:3.21');

  const domainSrc = readFileSync(join(tplDir, 'domain.mjs'), 'utf8');
  assert.ok(domainSrc.includes("'chronolog/vfs'"));
  assert.ok(domainSrc.includes('recordCheckpoint'));
  assert.ok(domainSrc.includes('setDriver'));
});

test('remote ephemeral SSH over Chronolog app.signals enforces ML-DSA-65 $admission authorization', { skip: !HAS_RUNTIME && 'needs a chronolog-os checkout (TENDRIL_SANDBOX_ROOT)' }, async () => {
  const rt = await loadSandboxRuntime();
  const subscribers = new Set();
  const makeSignalsApp = actorId => ({
    signals: {
      available: true,
      async send(topic, payload, { to = null } = {}) {
        const msg = { topic, payload, authorId: actorId, sentAtMs: Date.now() };
        for (const sub of subscribers) {
          if (sub.actorId === actorId) continue;
          if (to && to !== sub.actorId) continue;
          if (!sub.topics || sub.topics.includes(topic)) sub.push(msg);
        }
        return { seq: 1 };
      },
      subscribe({ topics = null, signal = null } = {}) {
        const queue = [];
        let wake = null;
        const sub = { actorId, topics, push(m) { queue.push(m); wake?.(); } };
        subscribers.add(sub);
        signal?.addEventListener('abort', () => wake?.(), { once: true });
        return {
          async *[Symbol.asyncIterator]() {
            try {
              while (!signal?.aborted) {
                while (queue.length) yield queue.shift();
                if (signal?.aborted) break;
                await new Promise(r => { wake = r; });
                wake = null;
              }
            } finally {
              subscribers.delete(sub);
            }
          },
        };
      },
    },
  });

  const hostApp = makeSignalsApp('mldsa65-host');
  const aliceApp = makeSignalsApp('mldsa65-alice');
  const eveApp = makeSignalsApp('mldsa65-eve');

  const sshServer = new rt.TendrilSshServer({
    machine: { exec: async ({ cmd }) => ({ exitCode: 0, stdout: `ephem:${cmd}\n`, stderr: "" }) },
    app: hostApp,
    allowNoAuth: false, // STRICT: rejects anonymous TCP, ONLY allows PQ $admission-authenticated actors!
  });
  const serverChan = rt.createLogSignalsSshChannel({ app: hostApp, topic: 'sandbox/ssh/remote-box' });
  const serverBridge = rt.attachSshServerToEphemeralChannel({
    sshServer,
    channel: serverChan,
    authorizeAuthor: async authorId => authorId === 'mldsa65-alice',
  });

  // Helper to run stock OpenSSH over an in-process ephemeral signal channel using a local TCP shim
  const runViaChannel = async (clientApp, sessionId) => {
    const net = await import('node:net');
    const clientChan = rt.createLogSignalsSshChannel({ app: clientApp, topic: 'sandbox/ssh/remote-box', targetAuthor: 'mldsa65-host' });
    const shim = net.createServer(sock => {
      const b = rt.bridgeStreamToEphemeralChannel({ channel: clientChan, sessionId, stdin: sock, stdout: sock, to: 'mldsa65-host' });
      sock.on('close', () => b.close());
    });
    await new Promise(r => shim.listen(0, '127.0.0.1', r));
    const { port } = shim.address();
    try {
      return await new Promise(resolveRun => {
        const c = spawn('ssh', [
          '-o', 'StrictHostKeyChecking=no',
          '-o', 'UserKnownHostsFile=/dev/null',
          '-o', 'PreferredAuthentications=none',
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-p', String(port),
          'root@127.0.0.1',
          'echo pq-ok',
        ]);
        let stdout = '', stderr = '';
        c.stdout.on('data', d => { stdout += d; });
        c.stderr.on('data', d => { stderr += d; });
        c.on('exit', code => resolveRun({ code, stdout, stderr }));
      });
    } finally {
      await new Promise(r => shim.close(r));
      clientChan.close();
    }
  };

  try {
    // 1. Authorized ML-DSA-65 peer (Alice) succeeds with ZERO SSH keys!
    const aliceRes = await runViaChannel(aliceApp, 'sess-alice');
    assert.equal(aliceRes.code, 0, `Alice should succeed: ${aliceRes.stderr}`);
    assert.equal(aliceRes.stdout.trim(), 'ephem:echo pq-ok');

    // 2. Unauthorized peer (Eve) is rejected by `$admission`!
    const eveRes = await runViaChannel(eveApp, 'sess-eve');
    assert.notEqual(eveRes.code, 0, 'Eve must be rejected by $admission');
  } finally {
    serverBridge.close();
    serverChan.close();
    await sshServer.close();
  }
});

test('tendril sandbox durable persistence, cp, mount, logs, MCP tools, and 1-command auto-start ssh', { skip: !HAS_ALPINE }, async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'tendril-cli-sandbox-'));
  const mountDir = join(wsDir, 'ide-mount');
  const localSrc = join(wsDir, 'hello.txt');
  const localDst = join(wsDir, 'downloaded.txt');
  writeFileSync(localSrc, 'ZERO_VM_CP_PAYLOAD\n');

  const host = await runSandboxHostDaemon({
    id: 'agent-dev',
    workspaceDir: wsDir,
    allowNoAuth: true,
    inMemory: false, // REAL durable node:sqlite NativeBytesStore!
  });

  const mcpPages = {
    workspaceDir: wsDir,
    async list() { return []; },
    async open() { throw new Error('not used for sandbox_* tools'); },
  };

  try {
    assert.equal(host.meta.persistent, true);
    assert.equal(host.meta.mode, 'durable-local');
    assert.ok(existsSync(host.meta.sshSocket), 'mode-0600 local Unix SSH socket exists');
    assert.ok(existsSync(host.meta.logFile), 'sandbox log file exists');

    // 1. CLI list + MCP `sandbox_list`
    assert.equal(listSandboxes({ workspaceDir: wsDir }).length, 1);
    const listResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'sandbox_list', arguments: {} },
    });
    assert.equal(listResp.result.isError, undefined);
    assert.equal(listResp.result.structuredContent.sandboxes[0].id, 'agent-dev');

    // 2. Zero-VM `cp` upload -> read inside Alpine -> Zero-VM `cp` download
    const cpUp = await sandboxCommand(['cp', localSrc, 'agent-dev:/hello.txt'], {}, { workspaceDir: wsDir });
    assert.equal(cpUp.outcome, 'accepted');
    const inVm = await callSandboxControl('agent-dev', 'exec', { cmd: 'cat /mnt/hello.txt' }, { workspaceDir: wsDir });
    assert.equal(inVm.stdout.trim(), 'ZERO_VM_CP_PAYLOAD');
    const cpDown = await sandboxCommand(['cp', 'agent-dev:/hello.txt', localDst], {}, { workspaceDir: wsDir });
    assert.equal(cpDown.copied, true);
    assert.equal(readFileSync(localDst, 'utf8').trim(), 'ZERO_VM_CP_PAYLOAD');

    // 3. Live bidirectional `mount` -> edit host file -> visible inside Linux over 9P!
    const mRes = await callSandboxControl('agent-dev', 'mount.start', { mountDir }, { workspaceDir: wsDir });
    assert.equal(mRes.mounted, true);
    assert.equal(readFileSync(join(mountDir, 'hello.txt'), 'utf8').trim(), 'ZERO_VM_CP_PAYLOAD');
    await callSandboxControl('agent-dev', 'mount.stop', { mountDir }, { workspaceDir: wsDir });

    // 4. MCP `sandbox_exec`, checkpoint -> mutate -> `sandbox_rewind`
    const execResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'sandbox_exec',
        arguments: { sandbox: 'agent-dev', cmd: 'echo "AGENT_MCP_OK" > /tmp/state.txt && cat /tmp/state.txt' },
      },
    });
    assert.equal(execResp.result.structuredContent.exitCode, 0);
    assert.equal(execResp.result.structuredContent.stdout.trim(), 'AGENT_MCP_OK');

    const cpResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'sandbox_lifecycle', arguments: { sandbox: 'agent-dev', action: 'checkpoint', label: 'clean' } },
    });
    const cpRoot = cpResp.result.structuredContent.checkpointRoot;
    assert.equal(cpRoot.length, 64);

    await callSandboxControl('agent-dev', 'exec', { cmd: 'echo "BROKEN" > /tmp/state.txt' }, { workspaceDir: wsDir });
    const rwResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'sandbox_rewind', arguments: { sandbox: 'agent-dev', checkpointRoot: cpRoot } },
    });
    assert.equal(rwResp.result.structuredContent.rewound, true);
    const afterRw = await callSandboxControl('agent-dev', 'exec', { cmd: 'cat /tmp/state.txt' }, { workspaceDir: wsDir });
    assert.equal(afterRw.stdout.trim(), 'AGENT_MCP_OK');

    // 5. MCP `sandbox_fork`, `sandbox_ports`, hibernate -> wake
    const forkResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'sandbox_fork', arguments: { sandbox: 'agent-dev', newId: 'agent-exp-1' } },
    });
    assert.equal(forkResp.result.structuredContent.id, 'agent-exp-1');
    assert.ok(forkResp.result.structuredContent.sshPort > 0);

    const portResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'sandbox_ports', arguments: { sandbox: 'agent-dev', action: 'expose', guestPort: 5173 } },
    });
    assert.equal(portResp.result.structuredContent.guestPort, 5173);

    const hibResp = await handleStdioMcpMessage(mcpPages, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'sandbox_lifecycle', arguments: { sandbox: 'agent-dev', action: 'hibernate' } },
    });
    assert.equal(hibResp.result.structuredContent.hibernated, true);

    // 6. Durable persistence across daemon shutdown + 1-command auto-start via `tendril ssh`!
    await host.shutdown();

    const sshOneCmd = await new Promise((resolveCli, rejectCli) => {
      const child = spawn(
        process.execPath,
        [CLI_BIN, 'ssh', 'agent-dev', 'cat /mnt/hello.txt', '--workspace', wsDir],
        { env: { ...process.env } },
      );
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', rejectCli);
      child.on('exit', code => resolveCli({ code, stdout, stderr }));
    });
    assert.equal(sshOneCmd.code, 0, `One-command tendril ssh failed: ${sshOneCmd.stderr}`);
    assert.equal(sshOneCmd.stdout.trim(), 'ZERO_VM_CP_PAYLOAD', 'Durable /mnt file must survive restart and warm-restore via 1-command tendril ssh!');

    // Cleanly stop the auto-started background daemon
    await callSandboxControl('agent-dev', 'stop', {}, { workspaceDir: wsDir });
    await new Promise(r => setTimeout(r, 400));
  } finally {
    try { await host.shutdown(); } catch {}
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('an arm64 sandbox keeps its architecture: MCP auto-starts it as arm64, and a riscv64 restart is refused', { skip: !(HAS_ARM64 && HAS_ALPINE) }, async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'tendril-cli-sandbox-arm64-'));
  const mcpPages = { workspaceDir: wsDir, async list() { return []; }, async open() { throw new Error('unused'); } };
  const call = (name, args) => handleStdioMcpMessage(mcpPages, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const host = await runSandboxHostDaemon({ id: 'arm-dev', workspaceDir: wsDir, allowNoAuth: true, arch: 'arm64' });
  try {
    assert.equal(host.meta.arch, 'aarch64');
    assert.equal((await callSandboxControl('arm-dev', 'exec', { cmd: 'uname -m' }, { workspaceDir: wsDir })).stdout.trim(), 'aarch64');
    await host.shutdown();

    // stopped: a sandbox tool starts the daemon (detached) from the saved state, still arm64
    const resp = await call('sandbox_exec', { sandbox: 'arm-dev', cmd: 'uname -m' });
    assert.equal(resp.result.isError, undefined, JSON.stringify(resp.result));
    assert.equal(resp.result.structuredContent.stdout.trim(), 'aarch64');
    assert.equal(listSandboxes({ workspaceDir: wsDir })[0].arch, 'aarch64');
    await callSandboxControl('arm-dev', 'stop', {}, { workspaceDir: wsDir });
    for (let i = 0; i < 100 && existsSync(join(wsDir, '.tendriller/sandboxes/arm-dev.ctrl.sock')); i++) await new Promise(r => setTimeout(r, 100));

    // its checkpoints only restore on an aarch64 core: an explicit riscv64 restart fails loudly
    await assert.rejects(
      runSandboxHostDaemon({ id: 'arm-dev', workspaceDir: wsDir, allowNoAuth: true, arch: 'riscv64' }),
      err => err.code === 'sandbox_arch_mismatch',
    );
  } finally {
    try { await host.shutdown(); } catch {}
    try { await callSandboxControl('arm-dev', 'stop', {}, { workspaceDir: wsDir }); } catch {}
    rmSync(wsDir, { recursive: true, force: true });
  }
});
