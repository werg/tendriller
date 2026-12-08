// Tendriller Sandbox CLI & Agent Control Plane:
// Unifies Linux-on-Chronolog (`TendrilMachine`, `TendrilSshServer`, `ProxyCommand`, Zero-VM SFTP,
// `mountVfsDirectory`, OCI `linux/riscv64` layers, `devcontainer.json`, `fork`, `rewind`,
// `hibernate`/`wake`, port exposure, durable SQLite storage, real Tendril page attachment,
// ML-DSA-65 `$admission` auth, and remote ephemeral SSH over `app.signals`) into `tendril`.

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watchFile,
  unwatchFile,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openWorkspace } from './workspace.mjs';

const fail = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const CLI_BIN = resolve(dirname(fileURLToPath(import.meta.url)), '../bin/tendril.mjs');
const SSH_CONFIG_BEGIN = '# >>> tendriller-sandbox >>>';
const SSH_CONFIG_END = '# <<< tendriller-sandbox <<<';

function resolveChronologOsRoot() {
  const candidates = [
    process.env.TENDRIL_SANDBOX_ROOT,
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../../chronolog-os'),
    resolve(process.cwd(), '../chronolog-os'),
    resolve(homedir(), 'chronolog-os'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'packages/sandbox/src/index.mjs'))) return dir;
  }
  throw fail(
    'sandbox_runtime_missing',
    'Chronolog-OS sandbox runtime not found. Set TENDRIL_SANDBOX_ROOT to your chronolog-os checkout.',
  );
}

export async function loadSandboxRuntime() {
  const root = resolveChronologOsRoot();
  const modUrl = pathToFileURL(join(root, 'packages/sandbox/src/index.mjs')).href;
  const mod = await import(modUrl);
  return { root, ...mod };
}

export function sandboxStateDir(workspaceDir = null) {
  const base = workspaceDir
    ? join(resolve(workspaceDir), '.tendriller', 'sandboxes')
    : join(homedir(), '.tendriller', 'sandboxes');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function sanitizeId(id) {
  const s = String(id || '').trim().replace(/\.tendril$/i, '');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(s)) {
    throw fail('invalid_sandbox_id', `Invalid sandbox id: ${id}`);
  }
  return s;
}

function metaPath(dir, id) {
  return join(dir, `${sanitizeId(id)}.json`);
}

function socketPath(dir, id) {
  return join(dir, `${sanitizeId(id)}.ctrl.sock`);
}

function sshSocketPath(dir, id) {
  return join(dir, `${sanitizeId(id)}.ssh.sock`);
}

function logPath(dir, id) {
  return join(dir, `${sanitizeId(id)}.log`);
}

function dataDirPath(dir, id) {
  return join(dir, sanitizeId(id));
}

function appendSandboxLog(file, text) {
  if (!file || !text) return;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

export function listSandboxes({ workspaceDir = null } = {}) {
  const dir = sandboxStateDir(workspaceDir);
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const sockAlive = Boolean(rec.controlSocket && existsSync(rec.controlSocket));
      if (!sockAlive && rec.state === 'running') rec.state = 'stopped';
      out.push(rec);
    } catch {}
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

export function readSandboxMeta(id, { workspaceDir = null } = {}) {
  const p = metaPath(sandboxStateDir(workspaceDir), id);
  if (!existsSync(p)) {
    throw fail('sandbox_not_found', `Sandbox '${id}' not found. Run: tendril sandbox start ${id}`);
  }
  return JSON.parse(readFileSync(p, 'utf8'));
}

function readSandboxMetaOptional(id, { workspaceDir = null } = {}) {
  const p = metaPath(sandboxStateDir(workspaceDir), id);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/** Check whether a sandbox daemon's control socket responds cleanly. */
async function isSandboxControlLive(id, { workspaceDir = null } = {}) {
  const sockFile = socketPath(sandboxStateDir(workspaceDir), id);
  if (!existsSync(sockFile)) return false;
  try {
    await callSandboxControl(id, 'status', {}, { workspaceDir, timeoutMs: 2_000 });
    return true;
  } catch {
    return false;
  }
}

/** Send one JSON-RPC request over a running sandbox daemon's local Unix control socket. */
export function callSandboxControl(id, method, params = {}, { workspaceDir = null, timeoutMs = 60_000 } = {}) {
  const sockFile = socketPath(sandboxStateDir(workspaceDir), id);
  if (!existsSync(sockFile)) {
    throw fail('sandbox_offline', `Sandbox '${id}' control socket is offline (${sockFile}).`);
  }
  return new Promise((resolveCall, rejectCall) => {
    const client = net.createConnection({ path: sockFile });
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      rejectCall(fail('sandbox_rpc_timeout', `Sandbox RPC '${method}' timed out after ${timeoutMs}ms`, 1));
    }, timeoutMs);
    timer.unref?.();
    client.on('error', err => {
      clearTimeout(timer);
      rejectCall(fail('sandbox_rpc_error', err.message, 1));
    });
    client.on('connect', () => {
      client.write(`${JSON.stringify({ method, params })}\n`);
    });
    client.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl);
        client.end();
        try {
          const parsed = JSON.parse(line);
          if (parsed.error) rejectCall(fail(parsed.error.code || 'sandbox_error', parsed.error.message || 'Sandbox error', 1));
          else resolveCall(parsed.result);
        } catch (err) {
          rejectCall(err);
        }
      }
    });
  });
}

/**
 * Open either a real Tendriller page's live synced `ApplicationSession` (using workspace ML-DSA-65
 * identity + `$admission`), or a durable standalone `NativeBytesStore` Chronolog OS session.
 */
async function openSandboxBackingSession({
  id,
  dir,
  rt,
  pageRef = null,
  workspaceDir = null,
  vfsTopic = 'vfs',
  inMemory = false,
  signal = null,
  log = () => {},
}) {
  // 1. Try attaching to a real Tendriller page when `--page` is specified or when `id` matches a workspace page slug
  let resolvedPageRef = pageRef;
  let workspace = null;
  if (workspaceDir && (resolvedPageRef || !inMemory)) {
    try {
      workspace = await openWorkspace({ root: workspaceDir });
      if (!resolvedPageRef) {
        const candidate = await workspace.page(id).catch(() => null);
        if (candidate) resolvedPageRef = candidate.slug;
      }
    } catch (err) {
      if (pageRef) {
        throw fail('workspace_open_failed', `Cannot open workspace at '${workspaceDir}' for page '${pageRef}': ${err.message}`, 1);
      }
      workspace = null;
    }
  }

  if (resolvedPageRef && workspace) {
    const page = await workspace.page(resolvedPageRef);
    log(`[sandbox] attaching to real Tendril page '${page.slug}' (${page.id})...\n`);
    const context = await workspace.pageContext(page.slug, {
      signal,
      report: info => log(`[tendril:${page.slug}] ${JSON.stringify(info)}\n`),
    });
    const mod = await workspace.pageModule({ slug: page.slug });
    if (typeof mod.openPage !== 'function') {
      throw fail('page_module_invalid', `Page '${page.slug}' module does not export openPage(context).`, 1);
    }
    const owner = await mod.openPage(context);
    const app = owner.app ?? owner.session;

    // Enforce Chronolog `$admission` using the workspace's ML-DSA-65 identity
    const actor = context.signer?.publicKey ?? null;
    let canWrite = true;
    if (typeof app.can === 'function') {
      try {
        canWrite = Boolean(await app.can('writer')) || Boolean(await app.can('administrator'));
      } catch {
        canWrite = app.isMember?.() ?? true;
      }
    }
    if (!canWrite && app.isMember && !app.isMember()) {
      await owner.close?.();
      throw fail('admission_denied', `Workspace ML-DSA-65 identity is not admitted as a writer on page '${page.slug}'.`, 1);
    }

    // Verify whether the page has the VFS topic bound; warn cleanly if non-VFS page
    let effectiveApp = app;
    let sidecarSession = null;
    let hasPageVfs = false;
    try {
      const snap = await app.readView();
      try {
        const topicNames = typeof app.topicNames === 'function' ? app.topicNames() : [];
        hasPageVfs = topicNames.includes(vfsTopic) || (await snap.topic?.(vfsTopic)) !== undefined;
      } finally {
        snap.release?.();
      }
    } catch {
      hasPageVfs = false;
    }

    if (!hasPageVfs) {
      log(`[sandbox] note: page '${page.slug}' has no '${vfsTopic}' topic; pairing durable VFS sidecar under ${page.directory}/sandbox-vfs\n`);
      sidecarSession = await rt.openDurableOsSession({
        dataDir: join(page.directory, 'sandbox-vfs'),
        inMemory: false,
        accountId: context.agent?.handle ?? id,
      });
      effectiveApp = sidecarSession.app;
    }

    const checkpointStateFile = join(page.directory, 'sandbox-checkpoints.json');
    return {
      mode: 'tendril-page',
      app: effectiveApp,
      pageApp: app,
      vfsTopic,
      actor,
      authMode: 'chronolog-mldsa65',
      persistent: true,
      checkpointStateFile,
      page: {
        id: page.id,
        slug: page.slug,
        name: page.name ?? page.slug,
        pageUrl: page.page_url ?? null,
        directory: page.directory,
        hasPageVfs,
      },
      authorizeActor: async candidateActor => {
        if (!candidateActor) return false;
        if (candidateActor === actor) return true;
        if (typeof app.can === 'function') {
          try {
            return Boolean(await app.can('writer', candidateActor)) || Boolean(await app.can('administrator', candidateActor));
          } catch {
            return false;
          }
        }
        return false;
      },
      close: async () => {
        try { await sidecarSession?.close?.(); } catch {}
        try { await owner.close?.(); } catch {}
      },
    };
  }

  // 2. Durable standalone Chronolog OS session (built-in Node 22 `node:sqlite`)
  const dataDir = inMemory ? null : dataDirPath(dir, id);
  const session = await rt.openDurableOsSession({
    dataDir,
    inMemory,
    accountId: `sandbox-${id}`,
  });
  const actor = session.identity?.publicKeyHex ?? null;
  return {
    mode: inMemory ? 'memory' : 'durable-local',
    app: session.app,
    pageApp: session.app,
    vfsTopic,
    actor,
    authMode: 'chronolog-mldsa65',
    persistent: session.persistent,
    checkpointStateFile: dataDir ? join(dataDir, 'sandbox-checkpoints.json') : null,
    page: null,
    authorizeActor: async candidateActor => Boolean(candidateActor && candidateActor === actor),
    replenishSeedPool: () => session.replenishSeedPool?.(),
    close: () => session.close(),
  };
}

/**
 * In-process Sandbox Host Controller (serves CLI daemons, SSH, Zero-VM SFTP, AF_VSOCK exec/PTY,
 * ports, fork, rewind, hibernate/wake, bidirectional mount, Zero-VM cp, remote ephemeral SSH over
 * `app.signals`, and MCP tools over a local mode-0600 Unix control socket!).
 */
export async function runSandboxHostDaemon({
  id,
  workspaceDir = null,
  pageRef = null,
  vfsTopic = 'vfs',
  image = null,
  devcontainerDir = null,
  ports = [],
  sshPort = 0,
  authorizedKeyFiles = [],
  allowNoAuth = false,
  idleHibernateMs = 0,
  inMemory = false,
  arch = null,
  enableEphemeralSsh = true,
  onReady = null,
  signal = null,
}) {
  const cleanId = sanitizeId(id);
  const dir = sandboxStateDir(workspaceDir);
  const ctrlSock = socketPath(dir, cleanId);
  const sshSock = sshSocketPath(dir, cleanId);
  const recPath = metaPath(dir, cleanId);
  const logFile = logPath(dir, cleanId);

  if (existsSync(ctrlSock)) rmSync(ctrlSock, { force: true });
  if (existsSync(sshSock)) rmSync(sshSock, { force: true });

  const log = text => appendSandboxLog(logFile, text);
  log(`\n=== [${new Date().toISOString()}] Starting sandbox '${cleanId}' ===\n`);

  const rt = await loadSandboxRuntime();
  const microNixUrl = pathToFileURL(join(rt.root, 'packages/virtio-9p/src/micro-nix.mjs')).href;
  const { MicroNixLayerRegistry } = await import(microNixUrl);

  const backing = await openSandboxBackingSession({
    id: cleanId,
    dir,
    rt,
    pageRef,
    workspaceDir,
    vfsTopic,
    inMemory,
    signal,
    log,
  });
  const { app } = backing;
  const layers = new MicroNixLayerRegistry();

  let dcConfig = null;
  if (devcontainerDir) {
    dcConfig = rt.loadDevContainerConfig(devcontainerDir);
    if (!image && dcConfig.image) image = dcConfig.image;
    for (const p of dcConfig.forwardPorts) {
      if (!ports.some(x => x.guestPort === p)) ports.push({ guestPort: p, hostPort: 0 });
    }
  }

  const authorizedKeys = [];
  for (const file of authorizedKeyFiles) {
    if (existsSync(file)) authorizedKeys.push(readFileSync(file, 'utf8').trim());
  }
  for (const candidate of ['id_ed25519.pub', 'id_rsa.pub']) {
    const p = join(homedir(), '.ssh', candidate);
    if (authorizedKeys.length === 0 && existsSync(p)) {
      authorizedKeys.push(readFileSync(p, 'utf8').trim());
    }
  }

  // Restore saved durable checkpoint root if available (warm ~615 ms restart!)
  let savedCheckpointState = null;
  if (backing.checkpointStateFile && existsSync(backing.checkpointStateFile)) {
    try { savedCheckpointState = JSON.parse(readFileSync(backing.checkpointStateFile, 'utf8')); } catch {}
  }

  const persistCheckpoints = () => {
    if (!backing.checkpointStateFile) return;
    try {
      mkdirSync(dirname(backing.checkpointStateFile), { recursive: true, mode: 0o700 });
      writeFileSync(
        backing.checkpointStateFile,
        JSON.stringify(
          {
            arch: vm.arch,
            goldenCheckpointRoot: vm.goldenCheckpointRoot,
            hibernatedCheckpointRoot: vm.hibernatedCheckpointRoot,
            checkpoints: vm.checkpoints,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    } catch {}
  };

  // A sandbox keeps the architecture it was created with: its checkpoints only restore on that core.
  const savedArch = savedCheckpointState?.arch ? rt.normalizeArch(savedCheckpointState.arch) : null;
  const machineArch = rt.normalizeArch(arch ?? savedArch ?? 'riscv64');
  if (savedArch && machineArch !== savedArch) {
    await backing.close();
    throw fail('sandbox_arch_mismatch', `Sandbox '${cleanId}' is ${savedArch}; it cannot restart as ${machineArch}. Fork or create a new sandbox for another architecture.`, 1);
  }
  const vm = new rt.TendrilMachine({ id: cleanId, app, vfsTopic: backing.vfsTopic, layers, arch: machineArch });
  vm.on('uart', text => log(text));
  if (idleHibernateMs > 0) vm.setIdleHibernate(idleHibernateMs);

  const resumeRoot = savedCheckpointState?.hibernatedCheckpointRoot ?? savedCheckpointState?.goldenCheckpointRoot ?? null;
  let bootInfo;
  if (resumeRoot) {
    try {
      log(`[sandbox] restoring durable CAS checkpoint ${resumeRoot.slice(0, 16)}...\n`);
      bootInfo = await vm.start({ checkpointRoot: resumeRoot });
      vm.goldenCheckpointRoot = savedCheckpointState?.goldenCheckpointRoot ?? resumeRoot;
      vm.checkpoints = Array.isArray(savedCheckpointState?.checkpoints) ? [...savedCheckpointState.checkpoints] : [];
    } catch (err) {
      log(`[sandbox] warm restore unavailable (${err.message}); cold-booting Alpine 3.21...\n`);
      bootInfo = await vm.start({ captureGolden: true });
    }
  } else {
    bootInfo = await vm.start({ captureGolden: true });
  }
  persistCheckpoints();
  log(`[sandbox] VM ready (restored=${Boolean(bootInfo.restored)}, elapsedMs=${bootInfo.elapsedMs ?? 0})\n`);

  const ssh = new rt.TendrilSshServer({
    machine: vm,
    app,
    vfsTopic: backing.vfsTopic,
    authorizedKeys,
    allowNoAuth: allowNoAuth || authorizedKeys.length === 0,
  });
  const sshListen = await ssh.listen({ host: '127.0.0.1', port: Number(sshPort) || 0 });

  // Mode-0600 local Unix SSH socket authenticated by local OS user + workspace ML-DSA-65 actor
  const sshUnixSockets = new Set();
  const sshUnixServer = net.createServer(sock => {
    sshUnixSockets.add(sock);
    sock.on('close', () => sshUnixSockets.delete(sock));
    sock.chronologActor = backing.actor || `local:${cleanId}`;
    ssh.handleStream(sock);
  });
  await new Promise((resolveListen, rejectListen) => {
    sshUnixServer.once('error', rejectListen);
    sshUnixServer.listen(sshSock, () => {
      try { chmodSync(sshSock, 0o600); } catch {}
      resolveListen();
    });
  });

  // Remote ephemeral SSH listener over Chronolog `app.signals` (PQ ML-DSA-65 + `$admission`!)
  // Activated when attached to a real networked Tendril page (or explicitly forced).
  let ephemeralSshChannel = null;
  let ephemeralSshBridge = null;
  if (enableEphemeralSsh && backing.mode === 'tendril-page' && backing.pageApp?.signals?.available) {
    try {
      ephemeralSshChannel = rt.createLogSignalsSshChannel({
        app: backing.pageApp,
        topic: `sandbox/ssh/${cleanId}`,
        signal,
      });
      ephemeralSshBridge = rt.attachSshServerToEphemeralChannel({
        sshServer: ssh,
        channel: ephemeralSshChannel,
        authorizeAuthor: backing.authorizeActor,
      });
      log(`[sandbox] remote ephemeral SSH listener active on signal topic 'sandbox/ssh/${cleanId}'\n`);
    } catch (err) {
      log(`[sandbox] remote ephemeral SSH inactive: ${err.message}\n`);
    }
  }

  const exposed = [];
  for (const p of ports) {
    exposed.push(await vm.exposePort(p.guestPort, { hostPort: p.hostPort || 0 }));
  }

  const forks = new Map(); // forkId -> { vm, ssh, meta }
  const activeMounts = new Map(); // mountDir -> { close, mountDir }

  const writeMeta = () => {
    const info = {
      id: cleanId,
      pid: process.pid,
      state: vm.state,
      mode: backing.mode,
      persistent: backing.persistent,
      authMode: backing.authMode,
      actor: backing.actor ? `${backing.actor.slice(0, 16)}...` : null,
      page: backing.page,
      vfsTopic: backing.vfsTopic,
      arch: vm.arch,
      image: image ?? `alpine:3.21-${vm.arch}`,
      devcontainer: dcConfig?.name ?? null,
      controlSocket: ctrlSock,
      sshSocket: sshSock,
      sshHost: sshListen.host,
      sshPort: sshListen.port,
      sshHostKey: sshListen.hostKeyPublicLine,
      ephemeralSshTopic: ephemeralSshBridge ? `sandbox/ssh/${cleanId}` : null,
      logFile,
      goldenCheckpointRoot: vm.goldenCheckpointRoot,
      hibernatedCheckpointRoot: vm.hibernatedCheckpointRoot,
      checkpoints: vm.checkpoints,
      ports: vm.listExposedPorts(),
      mounts: [...activeMounts.keys()],
      forks: [...forks.keys()],
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(recPath, JSON.stringify(info, null, 2), { mode: 0o600 });
    return info;
  };

  const handleRpc = async ({ method, params = {} }) => {
    switch (method) {
      case 'status':
        return writeMeta();
      case 'exec':
        return vm.exec({
          cmd: params.cmd ?? '',
          argv: params.argv ?? null,
          cwd: params.cwd ?? dcConfig?.workspaceFolder ?? '/mnt',
          env: { ...(dcConfig?.containerEnv ?? {}), ...(params.env ?? {}) },
          stdin: params.stdin ?? null,
          timeoutMs: params.timeoutMs ?? 30_000,
        });
      case 'checkpoint': {
        const saved = await vm.checkpoint({ label: params.label ?? null });
        persistCheckpoints();
        writeMeta();
        return saved;
      }
      case 'rewind': {
        const res = await vm.rewind(params.checkpointRoot);
        persistCheckpoints();
        writeMeta();
        return res;
      }
      case 'hibernate': {
        const res = await vm.hibernate();
        persistCheckpoints();
        writeMeta();
        return res;
      }
      case 'wake': {
        const res = await vm.wake();
        writeMeta();
        return res;
      }
      case 'ports.list':
        return { ports: vm.listExposedPorts() };
      case 'ports.expose': {
        const bound = await vm.exposePort(Number(params.guestPort), { hostPort: Number(params.hostPort || 0) });
        writeMeta();
        return bound;
      }
      case 'ports.close': {
        const closed = await vm.closePort(Number(params.guestPort));
        writeMeta();
        return { closed };
      }
      case 'mount.start': {
        if (!params.mountDir) throw fail('mount_dir_required', 'mountDir is required');
        const targetDir = resolve(String(params.mountDir));
        if (activeMounts.has(targetDir)) return { mounted: true, mountDir: targetDir, alreadyMounted: true };
        const mounted = await rt.mountVfsDirectory({
          app,
          vfsTopic: backing.vfsTopic,
          mountDir: targetDir,
          watchLocal: params.watchLocal !== false,
        });
        activeMounts.set(targetDir, mounted);
        log(`[sandbox] mounted Prolly VFS (${backing.vfsTopic}) <-> ${targetDir}\n`);
        writeMeta();
        return { mounted: true, mountDir: targetDir, pulledFiles: mounted.initialPulled ?? 0 };
      }
      case 'mount.stop': {
        const targetDir = resolve(String(params.mountDir || ''));
        const existing = activeMounts.get(targetDir);
        if (existing) {
          await (existing.unmount?.() ?? existing.close?.());
          activeMounts.delete(targetDir);
          log(`[sandbox] unmounted ${targetDir}\n`);
          writeMeta();
          return { unmounted: true, mountDir: targetDir };
        }
        return { unmounted: false, mountDir: targetDir };
      }
      case 'vfs.readFile': {
        const vfsPath = String(params.path || '/');
        const snap = await app.readView();
        try {
          const st = await snap.query(backing.vfsTopic, { query: 'stat', arguments: { path: vfsPath } });
          if (!st || st.kind !== 'file') throw fail('vfs_not_found', `No such file in VFS: ${vfsPath}`, 1);
          const res = await snap.query(backing.vfsTopic, {
            query: 'readRange',
            arguments: { path: vfsPath, offset: 0, length: Number(st.size ?? 0) },
          });
          return {
            path: vfsPath,
            size: Number(st.size ?? 0),
            b64: res?.base64 ?? '',
          };
        } finally {
          snap.release();
        }
      }
      case 'vfs.writeFile': {
        const vfsPath = String(params.path || '');
        const b64 = String(params.b64 || '');
        const size = Buffer.byteLength(b64, 'base64');
        const sub = await app.submit({
          updates: [{
            topic: backing.vfsTopic,
            input: { command: 'writeFile', arguments: { path: vfsPath, base64: b64 } },
          }],
        });
        const mat = await sub.finalized();
        if (mat.outcome !== 'accepted') throw fail('vfs_write_rejected', `VFS write rejected for ${vfsPath}`, 1);
        return { path: vfsPath, bytes: size, outcome: mat.outcome };
      }
      case 'vfs.gitSnapshot':
        return rt.exportVfsGitSnapshot({ app, vfsTopic: backing.vfsTopic });
      case 'fork': {
        const forkId = sanitizeId(params.newId || `${cleanId}-fork-${forks.size + 1}`);
        const forked = await vm.fork({ id: forkId, branchId: params.branchId ?? forkId });
        const child = forked.machine;
        const childSsh = new rt.TendrilSshServer({
          machine: child,
          app,
          vfsTopic: backing.vfsTopic,
          authorizedKeys,
          allowNoAuth: allowNoAuth || authorizedKeys.length === 0,
        });
        const childListen = await childSsh.listen({ host: '127.0.0.1', port: 0 });
        const childMeta = {
          id: forkId,
          parentId: cleanId,
          state: child.state,
          checkpointRoot: forked.checkpointRoot,
          vmgenidHex: forked.vmgenidHex,
          forkMs: forked.forkMs,
          sshHost: childListen.host,
          sshPort: childListen.port,
          sshHostKey: childListen.hostKeyPublicLine,
        };
        forks.set(forkId, { vm: child, ssh: childSsh, meta: childMeta });
        writeFileSync(metaPath(dir, forkId), JSON.stringify({ ...childMeta, controlSocket: ctrlSock }, null, 2), { mode: 0o600 });
        writeMeta();
        return childMeta;
      }
      case 'fork.exec': {
        const f = forks.get(sanitizeId(params.forkId));
        if (!f) throw fail('fork_not_found', `Fork '${params.forkId}' not found.`);
        return f.vm.exec({
          cmd: params.cmd ?? '',
          cwd: params.cwd ?? '/mnt',
          timeoutMs: params.timeoutMs ?? 30_000,
        });
      }
      case 'stop': {
        setTimeout(() => { void shutdown(); }, 25);
        return { stopping: true, id: cleanId };
      }
      default:
        throw fail('sandbox_unknown_method', `Unknown sandbox RPC method: ${method}`);
    }
  };

  const ctrlSockets = new Set();
  const ctrlServer = net.createServer(sock => {
    ctrlSockets.add(sock);
    sock.on('close', () => ctrlSockets.delete(sock));
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        void (async () => {
          try {
            const req = JSON.parse(line);
            const result = await handleRpc(req);
            sock.write(`${JSON.stringify({ result })}\n`);
          } catch (err) {
            sock.write(`${JSON.stringify({ error: { code: err.code || 'sandbox_error', message: err.message } })}\n`);
          }
        })();
      }
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    ctrlServer.once('error', rejectListen);
    ctrlServer.listen(ctrlSock, () => {
      try { chmodSync(ctrlSock, 0o600); } catch {}
      resolveListen();
    });
  });

  const initialMeta = { ...writeMeta(), bootInfo, exposed };
  onReady?.(initialMeta);
  // Pre-warm the next unused unique sandbox seed lazily in the background so future brand-new
  // `tendril ssh <new-id>` invocations start in ~250 ms with their own fresh logId + ML-DSA-65 keys!
  if (backing.persistent && backing.mode === 'durable-local' && typeof backing.replenishSeedPool === 'function') {
    const t = setTimeout(() => { void backing.replenishSeedPool(); }, 250);
    t.unref?.();
  }

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    log(`[sandbox] shutting down '${cleanId}'...\n`);
    for (const m of activeMounts.values()) {
      try { await (m.unmount?.() ?? m.close?.()); } catch {}
    }
    activeMounts.clear();
    // Save final durable checkpoint before closing when persistent!
    if (backing.persistent && vm.state === 'running') {
      try {
        await vm.hibernate();
        persistCheckpoints();
      } catch {}
    }
    try { ephemeralSshBridge?.close(); } catch {}
    try { ephemeralSshChannel?.close(); } catch {}
    for (const f of forks.values()) {
      try { await f.ssh.close(); } catch {}
      try { await f.vm.close(); } catch {}
    }
    forks.clear();
    for (const s of [...ctrlSockets]) { try { s.destroy(); } catch {} }
    ctrlSockets.clear();
    for (const s of [...sshUnixSockets]) { try { s.destroy(); } catch {} }
    sshUnixSockets.clear();
    try { await new Promise(r => ctrlServer.close(r)); } catch {}
    try { await new Promise(r => sshUnixServer.close(r)); } catch {}
    try { await ssh.close(); } catch {}
    try { await vm.close(); } catch {}
    try { vm.emit('halt'); } catch {}
    try { await backing.close(); } catch {}
    if (existsSync(ctrlSock)) rmSync(ctrlSock, { force: true });
    if (existsSync(sshSock)) rmSync(sshSock, { force: true });
    try { writeMeta(); } catch {}
  };

  signal?.addEventListener('abort', () => { void shutdown(); }, { once: true });

  return {
    meta: initialMeta,
    vm,
    ssh,
    app,
    backing,
    handleRpc,
    shutdown,
  };
}

/**
 * Spawn a sandbox daemon detached in the background and wait until its control socket is live.
 */
export async function startSandboxDetached(id, flags = {}, { workspaceDir = null } = {}) {
  const cleanId = sanitizeId(id);
  const dir = sandboxStateDir(workspaceDir);
  const logFile = logPath(dir, cleanId);
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });

  const childArgs = [CLI_BIN, 'sandbox', 'start', cleanId, '--foreground'];
  if (workspaceDir) childArgs.push('--workspace', resolve(workspaceDir));
  if (flags.page) childArgs.push('--page', String(flags.page));
  if (flags['vfs-topic']) childArgs.push('--vfs-topic', String(flags['vfs-topic']));
  if (flags.image) childArgs.push('--image', String(flags.image));
  if (flags.arch) childArgs.push('--arch', String(flags.arch));
  if (flags.devcontainer) childArgs.push('--devcontainer', String(flags.devcontainer));
  if (flags['ssh-port']) childArgs.push('--ssh-port', String(flags['ssh-port']));
  if (flags['ssh-key']) childArgs.push('--ssh-key', String(flags['ssh-key']));
  if (flags['no-auth']) childArgs.push('--no-auth');
  if (flags['idle-hibernate']) childArgs.push('--idle-hibernate', String(flags['idle-hibernate']));
  if (flags.port) {
    for (const p of Array.isArray(flags.port) ? flags.port : [flags.port]) {
      childArgs.push('--port', String(p));
    }
  }

  const outFd = openSync(logFile, 'a', 0o600);
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env },
  });
  child.unref();
  closeSync(outFd);

  // Wait up to 45s for the daemon's control socket to respond
  const deadline = Date.now() + 45_000;
  let exitedEarly = null;
  child.once('exit', code => { exitedEarly = code; });

  while (Date.now() < deadline) {
    if (exitedEarly !== null) {
      const tail = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(-800) : '';
      throw fail('sandbox_start_failed', `Background sandbox '${cleanId}' exited early (code ${exitedEarly}).\n${tail}`, 1);
    }
    if (await isSandboxControlLive(cleanId, { workspaceDir })) {
      return callSandboxControl(cleanId, 'status', {}, { workspaceDir });
    }
    await new Promise(r => setTimeout(r, 150));
  }
  throw fail('sandbox_start_timeout', `Timed out waiting for sandbox '${cleanId}' to become ready. Check: tendril sandbox logs ${cleanId}`, 1);
}

/** Ensure a sandbox is running (auto-starting detached if offline!). */
export async function ensureSandboxRunning(id, flags = {}, { workspaceDir = null } = {}) {
  const cleanId = sanitizeId(id);
  if (await isSandboxControlLive(cleanId, { workspaceDir })) {
    return readSandboxMeta(cleanId, { workspaceDir });
  }
  return startSandboxDetached(cleanId, flags, { workspaceDir });
}

function parsePortSpecs(raw) {
  if (!raw) return [];
  const list = (Array.isArray(raw) ? raw : [raw]).flatMap(x => String(x).split(',').map(s => s.trim()).filter(Boolean));
  return list.map(item => {
    const parts = String(item).split(':').map(Number);
    if (parts.length === 1 && parts[0] > 0) return { guestPort: parts[0], hostPort: 0 };
    if (parts.length === 2 && parts[0] > 0 && parts[1] >= 0) return { guestPort: parts[0], hostPort: parts[1] };
    throw fail('invalid_port_spec', `Invalid --port '${item}'. Use GUEST or GUEST:HOST.`);
  });
}

function parseCpEndpoint(spec) {
  const str = String(spec || '');
  const colon = str.indexOf(':');
  if (colon > 0 && !str.startsWith('/') && !str.startsWith('.')) {
    return { kind: 'sandbox', id: sanitizeId(str.slice(0, colon)), path: str.slice(colon + 1) || '/' };
  }
  return { kind: 'local', path: resolve(str) };
}

function formatSshConfigBlock({ hostPattern = '*.tendril', proxyCmd = 'tendril sandbox ssh-proxy %h' } = {}) {
  return [
    SSH_CONFIG_BEGIN,
    `Host ${hostPattern}`,
    `  User root`,
    `  ProxyCommand ${proxyCmd}`,
    `  StrictHostKeyChecking no`,
    `  UserKnownHostsFile /dev/null`,
    SSH_CONFIG_END,
  ].join('\n');
}

function installSshConfigBlock(block, configPath = join(homedir(), '.ssh', 'config')) {
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const startIdx = existing.indexOf(SSH_CONFIG_BEGIN);
  const endIdx = existing.indexOf(SSH_CONFIG_END);
  let next;
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    next = existing.slice(0, startIdx) + block + existing.slice(endIdx + SSH_CONFIG_END.length);
  } else {
    const sep = existing.length > 0 && !existing.endsWith('\n\n') ? (existing.endsWith('\n') ? '\n' : '\n\n') : '';
    next = existing + sep + block + '\n';
  }
  writeFileSync(configPath, next, { mode: 0o600 });
  return { installed: true, path: configPath };
}

function formatSandboxTable(sandboxes) {
  if (!sandboxes.length) return 'No sandboxes yet. Run: tendril ssh dev\n';
  const rows = [
    ['ID', 'STATE', 'BACKING', 'SSH', 'PORTS', 'IMAGE'],
    ...sandboxes.map(s => [
      String(s.id ?? ''),
      String(s.state ?? 'unknown'),
      s.page ? `page:${s.page.slug}` : String(s.mode ?? 'local'),
      s.sshPort ? `127.0.0.1:${s.sshPort}` : '-',
      Array.isArray(s.ports) && s.ports.length ? s.ports.map(p => `${p.hostPort}->${p.guestPort}`).join(',') : '-',
      String(s.image ?? ''),
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
  return rows
    .map((r, idx) => {
      const line = r.map((c, i) => c.padEnd(widths[i])).join('  ');
      return idx === 0 ? `${line}\n${widths.map(w => '-'.repeat(w)).join('  ')}` : line;
    })
    .join('\n') + '\n';
}

/** Top-level `tendril sandbox <subcommand>` CLI dispatcher. */
export async function sandboxCommand(args, flags, { workspaceDir = null, signal, emit } = {}) {
  const [sub, idArg, extraArg] = args;

  if (sub === 'list' || sub === 'ps' || !sub) {
    const sandboxes = listSandboxes({ workspaceDir });
    if (process.stdout.isTTY && !flags.json && !flags.pretty) {
      process.stdout.write(formatSandboxTable(sandboxes));
      return undefined;
    }
    return { sandboxes };
  }

  if (sub === 'ssh-config') {
    const hostPattern = idArg && idArg !== '*' ? `${sanitizeId(idArg)}.tendril` : '*.tendril';
    const proxyCmd = flags['proxy-cmd'] ?? 'tendril sandbox ssh-proxy %h';
    const block = formatSshConfigBlock({ hostPattern, proxyCmd });
    if (flags.install) {
      const target = typeof flags.install === 'string' ? resolve(flags.install) : join(homedir(), '.ssh', 'config');
      const res = installSshConfigBlock(block, target);
      if (flags.json) return { ...res, sshConfig: block };
      process.stdout.write(`Installed Tendriller SSH config in ${target}:\n\n${block}\n`);
      return undefined;
    }
    if (flags.json) {
      return { id: idArg || '*', sshConfig: block };
    }
    process.stdout.write(`${block}\n`);
    return undefined;
  }

  if (sub === 'ssh-proxy') {
    const id = sanitizeId(idArg);
    const rt = await loadSandboxRuntime();

    // Remote Tendril ephemeral SSH tunnel over Chronolog PQ-encrypted `app.signals`!
    if (flags.ephemeral) {
      if (!workspaceDir) {
        throw fail('workspace_required', 'Remote ephemeral SSH requires a Tendriller workspace (--workspace DIR).');
      }
      const workspace = await openWorkspace({ root: workspaceDir });
      const pageRef = flags.page ?? id;
      const page = await workspace.page(pageRef);
      const context = await workspace.pageContext(page.slug, { signal, report: () => {} });
      const mod = await workspace.pageModule({ slug: page.slug });
      const owner = await mod.openPage(context);
      try {
        const channel = rt.createLogSignalsSshChannel({
          app: owner.app ?? owner.session,
          topic: `sandbox/ssh/${id}`,
          targetAuthor: flags.target ?? null,
          signal,
        });
        const sessionId = `ssh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const bridge = rt.bridgeStreamToEphemeralChannel({
          channel,
          sessionId,
          stdin: process.stdin,
          stdout: process.stdout,
          to: flags.target ?? null,
        });
        await bridge.done;
        channel.close();
      } finally {
        await owner.close?.();
      }
      return undefined;
    }

    // Local: auto-start if offline, then bridge over mode-0600 ML-DSA-65-authenticated Unix SSH socket!
    const meta = await ensureSandboxRunning(id, flags, { workspaceDir });
    if (meta.sshSocket && existsSync(meta.sshSocket)) {
      await rt.bridgeStdioToSocket({ unixSocketPath: meta.sshSocket });
    } else {
      await rt.bridgeStdioToSocket({ host: meta.sshHost || '127.0.0.1', port: meta.sshPort });
    }
    return undefined;
  }

  if (sub === 'ssh' || sub === 'shell') {
    const id = sanitizeId(idArg || 'default');
    const cmdStr = args.slice(2).join(' ').trim();

    // Auto-start detached if offline (zero two-terminal babysitting!) unless `--ephemeral`
    if (!flags.ephemeral) {
      await ensureSandboxRunning(id, flags, { workspaceDir });
    }
    const meta = !flags.ephemeral ? readSandboxMeta(id, { workspaceDir }) : null;
    const proxyParts = [
      process.execPath,
      CLI_BIN,
      'sandbox',
      'ssh-proxy',
      id,
      ...(workspaceDir ? ['--workspace', resolve(workspaceDir)] : []),
      ...(flags.ephemeral ? ['--ephemeral'] : []),
      ...(flags.page ? ['--page', String(flags.page)] : []),
      ...(flags.target ? ['--target', String(flags.target)] : []),
    ].map(p => (/[\s"'\\]/.test(p) ? JSON.stringify(p) : p)).join(' ');

    const useProxy = Boolean(flags.ephemeral || (meta?.sshSocket && existsSync(meta.sshSocket)));
    const sshArgs = [
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'LogLevel=ERROR',
      ...(useProxy
        ? ['-o', `ProxyCommand=${proxyParts}`, '-o', 'PreferredAuthentications=none,publickey']
        : ['-p', String(meta.sshPort)]),
      ...(flags['ssh-key'] ? ['-i', String(flags['ssh-key'])] : []),
      `root@${useProxy ? `${id}.tendril` : (meta.sshHost || '127.0.0.1')}`,
      ...(cmdStr ? [cmdStr] : []),
    ];
    await new Promise((resolveExit, rejectExit) => {
      const child = spawn('ssh', sshArgs, { stdio: 'inherit' });
      child.on('error', rejectExit);
      child.on('exit', code => {
        if (code) process.exitCode = code;
        resolveExit();
      });
    });
    return undefined;
  }

  if (sub === 'start' || sub === 'run') {
    const id = sanitizeId(idArg || 'default');
    if (flags.detach) {
      return startSandboxDetached(id, flags, { workspaceDir });
    }
    const host = await runSandboxHostDaemon({
      id,
      workspaceDir,
      pageRef: flags.page ?? null,
      vfsTopic: flags['vfs-topic'] ?? 'vfs',
      image: flags.image ?? null,
      devcontainerDir: flags.devcontainer ?? null,
      ports: parsePortSpecs(flags.port),
      sshPort: flags['ssh-port'] ? Number(flags['ssh-port']) : 0,
      authorizedKeyFiles: flags['ssh-key'] ? [String(flags['ssh-key'])] : [],
      allowNoAuth: Boolean(flags['no-auth']),
      idleHibernateMs: flags['idle-hibernate'] ? Number(flags['idle-hibernate']) : 0,
      arch: flags.arch ?? null,
      signal,
    });
    await emit?.({ sandbox: 'started', ...host.meta });
    await new Promise(resolveDone => {
      signal?.addEventListener('abort', () => resolveDone(), { once: true });
      host.vm.once('halt', () => resolveDone());
    });
    await host.shutdown();
    return { sandbox: 'stopped', id };
  }

  if (sub === 'exec') {
    const id = sanitizeId(idArg);
    const cmd = args.slice(2).join(' ') || String(flags.cmd || '');
    if (!cmd) throw fail('cmd_required', 'Use: tendril sandbox exec <id> "<cmd>" [--cwd /mnt]');
    await ensureSandboxRunning(id, flags, { workspaceDir });
    return callSandboxControl(id, 'exec', {
      cmd,
      cwd: flags.cwd ?? '/mnt',
      timeoutMs: flags.timeout ? Number(flags.timeout) * 1000 : 30_000,
    }, { workspaceDir });
  }

  if (sub === 'mount') {
    const id = sanitizeId(idArg);
    const localDir = extraArg;
    if (!localDir) throw fail('mount_dir_required', 'Use: tendril mount <id> <local-dir> [--detach]');
    const absDir = resolve(localDir);
    await ensureSandboxRunning(id, flags, { workspaceDir });
    const res = await callSandboxControl(id, 'mount.start', { mountDir: absDir, watchLocal: true }, { workspaceDir });
    if (flags.detach) return res;
    await emit?.({ ...res, id, hint: 'Press Ctrl-C to unmount' });
    await new Promise(resolveDone => {
      signal?.addEventListener('abort', () => resolveDone(), { once: true });
    });
    await callSandboxControl(id, 'mount.stop', { mountDir: absDir }, { workspaceDir }).catch(() => {});
    return { unmounted: true, id, mountDir: absDir };
  }

  if (sub === 'cp') {
    if (!idArg || !extraArg) {
      throw fail('cp_usage', 'Use: tendril cp <local-file> <id>:/path  OR  tendril cp <id>:/path <local-file>');
    }
    const src = parseCpEndpoint(idArg);
    const dst = parseCpEndpoint(extraArg);
    if (src.kind === dst.kind) {
      throw fail('cp_usage', 'One of <src> or <dst> must be a sandbox path (<id>:/path).');
    }
    if (src.kind === 'local' && dst.kind === 'sandbox') {
      const bytes = readFileSync(src.path);
      await ensureSandboxRunning(dst.id, flags, { workspaceDir });
      return callSandboxControl(dst.id, 'vfs.writeFile', {
        path: dst.path,
        b64: bytes.toString('base64'),
      }, { workspaceDir });
    }
    await ensureSandboxRunning(src.id, flags, { workspaceDir });
    const got = await callSandboxControl(src.id, 'vfs.readFile', { path: src.path }, { workspaceDir });
    mkdirSync(dirname(dst.path), { recursive: true });
    writeFileSync(dst.path, Buffer.from(got.b64, 'base64'));
    return { copied: true, from: `${src.id}:${src.path}`, to: dst.path, bytes: got.size };
  }

  if (sub === 'logs') {
    const id = sanitizeId(idArg || 'default');
    const file = logPath(sandboxStateDir(workspaceDir), id);
    if (!existsSync(file)) {
      throw fail('sandbox_logs_missing', `No logs found for sandbox '${id}' (${file}).`);
    }
    const maxLines = flags.lines ? Math.max(1, Number(flags.lines)) : 200;
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split('\n');
    const tail = lines.slice(-maxLines).join('\n');
    process.stdout.write(tail.endsWith('\n') ? tail : `${tail}\n`);
    if (flags.follow) {
      let offset = statSync(file).size;
      await new Promise(resolveDone => {
        const listener = curr => {
          if (curr.size > offset) {
            const full = readFileSync(file);
            process.stdout.write(full.subarray(offset, curr.size));
            offset = curr.size;
          }
        };
        watchFile(file, { interval: 200 }, listener);
        signal?.addEventListener('abort', () => {
          unwatchFile(file, listener);
          resolveDone();
        }, { once: true });
      });
    }
    return undefined;
  }

  if (sub === 'ports') {
    const id = sanitizeId(idArg);
    await ensureSandboxRunning(id, flags, { workspaceDir });
    if (extraArg === 'expose' || flags.port !== undefined) {
      const spec = parsePortSpecs(flags.port ?? args[3])[0];
      return callSandboxControl(id, 'ports.expose', spec, { workspaceDir });
    }
    return callSandboxControl(id, 'ports.list', {}, { workspaceDir });
  }

  if (sub === 'fork') {
    const id = sanitizeId(idArg);
    const newId = sanitizeId(extraArg || `${id}-fork`);
    await ensureSandboxRunning(id, flags, { workspaceDir });
    return callSandboxControl(id, 'fork', { newId, branchId: flags.branch ?? newId }, { workspaceDir });
  }

  if (sub === 'rewind') {
    const id = sanitizeId(idArg);
    if (!extraArg) throw fail('checkpoint_required', 'Use: tendril sandbox rewind <id> <checkpointRoot>');
    await ensureSandboxRunning(id, flags, { workspaceDir });
    return callSandboxControl(id, 'rewind', { checkpointRoot: extraArg }, { workspaceDir });
  }

  if (sub === 'checkpoint') {
    const id = sanitizeId(idArg);
    await ensureSandboxRunning(id, flags, { workspaceDir });
    return callSandboxControl(id, 'checkpoint', { label: flags.label ?? null }, { workspaceDir });
  }

  if (sub === 'hibernate') {
    return callSandboxControl(sanitizeId(idArg), 'hibernate', {}, { workspaceDir });
  }

  if (sub === 'wake') {
    const id = sanitizeId(idArg);
    await ensureSandboxRunning(id, flags, { workspaceDir });
    return callSandboxControl(id, 'wake', {}, { workspaceDir });
  }

  if (sub === 'status') {
    const id = sanitizeId(idArg);
    if (await isSandboxControlLive(id, { workspaceDir })) {
      return callSandboxControl(id, 'status', {}, { workspaceDir });
    }
    const meta = readSandboxMetaOptional(id, { workspaceDir });
    if (!meta) throw fail('sandbox_not_found', `Sandbox '${id}' not found.`);
    return { ...meta, state: 'stopped' };
  }

  if (sub === 'stop') {
    return callSandboxControl(sanitizeId(idArg), 'stop', {}, { workspaceDir });
  }

  if (sub === 'image') {
    if (idArg !== 'pull' || !extraArg) {
      throw fail('image_usage', 'Use: tendril sandbox image pull <imageRef> [--arch riscv64|arm64]');
    }
    const rt = await loadSandboxRuntime();
    const microNixUrl = pathToFileURL(join(rt.root, 'packages/virtio-9p/src/micro-nix.mjs')).href;
    const { MicroNixLayerRegistry } = await import(microNixUrl);
    const session = await rt.openDurableOsSession({ inMemory: true });
    try {
      const layers = new MicroNixLayerRegistry();
      return await rt.pullOciImage({
        imageRef: extraArg,
        cas: session.app.cas,
        layers,
        arch: rt.normalizeArch(flags.arch ?? 'riscv64') === 'aarch64' ? 'arm64' : 'riscv64',
      });
    } finally {
      await session.close();
    }
  }

  throw fail(
    'sandbox_action_unknown',
    'Use: tendril sandbox <list|start|exec|ssh|ssh-proxy|ssh-config|mount|cp|logs|ports|fork|checkpoint|rewind|hibernate|wake|status|stop|image pull>',
  );
}
