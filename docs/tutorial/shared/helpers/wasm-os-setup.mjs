// SPDX-License-Identifier: MIT
/**
 * Shared setup helpers for Tendriller templates backed by `@chronolog/wasm-os` (`os/<name>`,
 * `procs`, `vfs`, and CAS-native `source/<name>`).
 *
 * Used by both `commons` and `desktop` templates so OS provisioning, `/pkg/*` installation,
 * and pre-compiled interactive Asyncify Wasm app registration live in one place.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installSandboxBuilder, installTendrillerSdkPackage } from '@tendriller/core/sandbox-build';
import { setGuestDeciders } from '@tendriller/core/log-admission';
import {
  casRef,
  putBlobDag,
  putPackageDag,
  putTreeDag,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { inflateRawSync } from 'node:zlib';
import { sharedOsImage } from './shared-os-image.mjs';

function extractLibZip(zipBytes) {
  const buf = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid tool lib.zip archive (missing EOCD)');
  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const files = Object.create(null);
  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.includes('..') || name.startsWith('/')) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    files[name] = method === 0 ? new Uint8Array(raw) : new Uint8Array(inflateRawSync(raw));
  }
  return files;
}

function tryWasmOsArtifact(wasmOsDir, name) {
  try { return wasmOsArtifact(wasmOsDir, name); } catch { return null; }
}

const require = createRequire(import.meta.url);

/**
 * Locate the `@chronolog/wasm-os` package root (containing `src/os.mjs` and `artifacts/`).
 * Prefers explicit `TENDRIL_SANDBOX_ROOT`, then installed `@chronolog/wasm-os`, then bundled
 * `@tendriller/kit` / template fallback, then sibling `../chronolog-os/packages/wasm-os`.
 */
export function resolveWasmOsDir({ callerDir = null } = {}) {
  const candidates = [];
  if (process.env.TENDRIL_SANDBOX_ROOT) {
    candidates.push(
      resolve(process.env.TENDRIL_SANDBOX_ROOT, 'packages/wasm-os'),
      resolve(process.env.TENDRIL_SANDBOX_ROOT),
    );
  }
  try {
    candidates.push(resolve(dirname(require.resolve('@chronolog/wasm-os')), '..'));
  } catch { /* not installed directly */ }
  try {
    candidates.push(join(dirname(require.resolve('@tendriller/kit/package.json')), 'wasm-os'));
  } catch { /* standalone checkout */ }
  if (callerDir) {
    candidates.push(
      join(callerDir, 'wasm-os'),
      join(callerDir, '../../wasm-os'),
    );
  }
  candidates.push(
    resolve(import.meta.dirname, '../wasm-os'),
    resolve(import.meta.dirname, '../../../../../chronolog-os/packages/wasm-os'),
    resolve(process.cwd(), '../chronolog-os/packages/wasm-os'),
  );
  for (const dir of [...new Set(candidates)]) {
    if (existsSync(join(dir, 'artifacts/chronolog-shell.wasm')) && existsSync(join(dir, 'src/os.mjs'))) {
      return dir;
    }
  }
  throw Object.assign(
    new Error('Could not locate @chronolog/wasm-os runtime and artifacts. Install @chronolog/wasm-os or set TENDRIL_SANDBOX_ROOT.'),
    { code: 'wasm_os_not_found' },
  );
}

/** Resolve an installed companion artifact or the same file bundled with the kit. */
function wasmOsArtifact(wasmOsDir, name) {
  const companion = name.includes('.continuation.') ? 'wasm-os-apps' : 'wasm-os-tools';
  const explicit = process.env.TENDRIL_SANDBOX_WASM_DIR;
  const path = [
    ...(explicit ? [resolve(explicit, name)] : []),
    join(wasmOsDir, 'artifacts', name),
    join(dirname(wasmOsDir), companion, 'artifacts', name),
  ].find(existsSync);
  if (!path) throw new Error(`Missing ${name}. Install @chronolog/${companion} or set TENDRIL_SANDBOX_WASM_DIR.`);
  return path;
}

/** Load an ESM module from the resolved `@chronolog/wasm-os` package. */
export async function importWasmOs(file = 'os.mjs', options = {}) {
  const dir = resolveWasmOsDir(options);
  return import(pathToFileURL(join(dir, 'src', file)).href);
}

/** Ensure a list of directories exist on the `vfs` topic (idempotent). */
export async function ensureVfsDirs(app, dirs = ['/shared'], { vfsTopic = 'vfs', domain = 'os' } = {}) {
  const stats = await Promise.all(
    dirs.map(path => app.query(vfsTopic, { query: 'stat', arguments: { path } }).catch(() => null)),
  );
  const missing = dirs.filter((_, i) => !stats[i]);
  if (missing.length === 0) return;
  if (missing.length > 1 && typeof app.submit === 'function') {
    const op = await app.submit({
      domain,
      operationId: `setup.dirs.${globalThis.crypto.randomUUID()}`,
      updates: missing.map(path => ({ topic: vfsTopic, command: 'mkdir', input: { command: 'mkdir', arguments: { path } } })),
    });
    await op.materialized().catch(() => {});
    return;
  }
  for (const path of missing) {
    await (await app.write(vfsTopic, 'mkdir', { command: 'mkdir', arguments: { path } })).materialized().catch(() => {});
  }
}

/** Seed starter files on `vfs` without overwriting existing files. */
export async function seedVfsFiles(app, files, { vfsTopic = 'vfs', domain = 'os' } = {}) {
  const stats = await Promise.all(
    files.map(({ path }) => app.query(vfsTopic, { query: 'stat', arguments: { path } }).catch(() => null)),
  );
  const missing = files.filter((_, i) => !stats[i]);
  if (missing.length === 0) return;
  if (missing.length > 1 && typeof app.submit === 'function') {
    const op = await app.submit({
      domain,
      operationId: `setup.seed.${globalThis.crypto.randomUUID()}`,
      updates: missing.map(({ path, text, mediaType = 'text/plain' }) => ({
        topic: vfsTopic,
        command: 'writeFile',
        input: { command: 'writeFile', arguments: { path, text, mediaType } },
      })),
    });
    await op.materialized();
    return;
  }
  for (const { path, text, mediaType = 'text/plain' } of missing) {
    await (await app.write(vfsTopic, 'writeFile', { command: 'writeFile', arguments: { path, text, mediaType } })).materialized();
  }
}

/** Install a single WASI tool binary (`.wasm`) and optional `.lib.zip` as a hot `/pkg/<pkgName>` package on an `os/<name>` topic. */
export async function installWasiToolPackage(app, { topic, domain = 'os', pkgName, wasmPath, libZipPath = null, description = '' }) {
  const state = await app.query(topic, null).catch(() => null);
  if (state?.packages?.[pkgName]) return false;
  const bytes = new Uint8Array(readFileSync(wasmPath));
  const entry = `${pkgName}.wasm`;
  const { hash } = await putBlobDag(app.cas, bytes, 'public');
  let libRoot = null;
  if (libZipPath && existsSync(libZipPath)) {
    const libFiles = extractLibZip(new Uint8Array(readFileSync(libZipPath)));
    if (Object.keys(libFiles).length > 0) {
      libRoot = (await putTreeDag(app.cas, libFiles, 'public')).ref;
    }
  }
  const pkg = await putPackageDag(app.cas, {
    name: `@chronolog/${pkgName}`,
    version: '0.3.0',
    runtime: 'wasi-proc-v3',
    exports: { '.': entry },
    fileRefs: { [entry]: casRef(hash) },
    wasm: { entry, abi: 'wasi-proc-v3' },
    tool: { bin: { [pkgName]: entry }, ...(libRoot ? { libRoot } : {}), description },
  }, 'public');
  const op = await app.submit({
    domain,
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref: pkg.ref, ...(description ? { description } : {}) } }],
  });
  await op.materialized();
  return true;
}

/**
 * Bring a bound `os/<name>` to the image this checkout ships (`upgradeOs` of `@chronolog/wasm-os`):
 * the OS reducer, descriptors, job builds and program limits, in one binding that keeps the OS's
 * state, its settings and the job builds running processes use. Needs the log's bind right (an
 * owner or administrator device). Returns `{ upgraded: false }` when the OS is not bound or is
 * already current, and submits nothing then.
 *
 * With `host` (a page context's), the OS names the host's shared image root of its exceptions
 * profile (`sharedOsImage`, as setup does), so a device without the image package upgrades too.
 * When neither the host nor this device has the image, nothing changes: `{ upgraded: false,
 * skipped }` says why, and the OS keeps its image.
 */
export async function upgradeWasmOsTopic(app, { name, domain = 'os', exceptions } = {}, { callerDir = null, host = null } = {}) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  if (!app.session.authority?.latest().registers.bindings?.has(os.osTopic(name))) return { upgraded: false };
  const profile = exceptions ? { exceptions } : {};
  let image = null;
  try {
    // An upgrade never waits for a host still receiving its image: the next start picks it up
    image = await sharedOsImage(app, os, host, { ...profile, waitMs: 0, log: () => {} });
  } catch (error) {
    if (String(error?.message).startsWith('OS_IMAGE_UNAVAILABLE')) return { upgraded: false, skipped: error.message };
    throw error;
  }
  if (image !== null) return os.upgradeOs(app, { name, domain, image, ...profile });
  try {
    return await os.upgradeOs(app, { name, domain, ...profile });
  } catch (error) {
    if (!String(error?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error;
    return { upgraded: false, skipped: 'OS_IMAGE_UNAVAILABLE: this device has no OS image (@chronolog/wasm-os-nixpkgs) and the host shares none; the OS keeps its image' };
  }
}

/**
 * Bring the bound mail ledger and sudo vote of `os/<name>` to the installed wasm-os sources and to
 * `rules` (`voters`, `minQuorum`), keeping their state: a page bound before a fix gets it. Binds
 * nothing when they already match. Returns `{ upgraded: [topics] }`.
 */
export async function upgradeWasmOsServices(app, { name, mail = 'mail', sudo = 'sudo', ...rules } = {}, { callerDir = null } = {}) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const { upgradeOsServices } = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  return upgradeOsServices(app, { name, mail, sudo, ...rules });
}

/**
 * Bind an `os/<name>` topic on `app` (idempotent) and pre-install `/pkg/tendril-build`,
 * `/pkg/tendriller-sdk`, and any requested starter WASI tool packages. With `host` (a setup
 * context's), the OS names the host's shared copy of its image (`sharedOsImage`): the page stores
 * and uploads none of it.
 */
export async function ensureWasmOsTopic(app, {
  name,
  domain = 'os',
  drive = 'vfs',
  claimedAccounts = false,
  anonymousNames = 'generated',
  installBuilder = true,
  installSdk = true,
  tools = [],
  exceptions,
  callerDir = null,
  host = null,
}) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const { createOs, osTopic } = os;
  const topic = osTopic(name);
  const image = await sharedOsImage(app, os, host, { exceptions });

  if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
    // The image's /pkg commands and the job builds of its terminal programs (nano, sqlite3, bc),
    // by one root the host shares when it does.
    await createOs(app, { name, domain, drive, claimedAccounts, anonymousNames, ...(exceptions ? { exceptions } : {}), ...(image ? { image } : {}) });
  } else if (image) {
    // A log bound with an older image gets this one; its state and settings stay.
    await os.upgradeOs(app, { name, domain, image, ...(exceptions ? { exceptions } : {}) });
  } else {
    await upgradeWasmOsTopic(app, { name, domain, exceptions }, { callerDir });
  }
  if (installBuilder) {
    await installSandboxBuilder(app, {
      topic,
      domain,
      wasmBytes: new Uint8Array(readFileSync(wasmOsArtifact(wasmOsDir, 'tendril-build.wasm'))),
    });
    if (installSdk) {
      const osState = await app.query(topic, null).catch(() => null);
      if (!osState?.packages?.['tendriller-sdk']) {
        await installTendrillerSdkPackage(app, { topic, domain, baseUrl: '/_tendril/sdk' });
      }
    }
  }
  if (tools.length > 0) {
    const osState = await app.query(topic, null).catch(() => null);
    const missingTools = tools
      .map(tool => ({
        pkgName: typeof tool === 'string' ? tool : tool.name,
        description: typeof tool === 'string' ? '' : (tool.description ?? ''),
      }))
      .filter(({ pkgName }) => !osState?.packages?.[pkgName]);
    if (missingTools.length > 0) {
      const prepared = await Promise.all(missingTools.map(async ({ pkgName, description }) => {
        const wasmPath = wasmOsArtifact(wasmOsDir, `${pkgName}.wasm`);
        const bytes = new Uint8Array(readFileSync(wasmPath));
        const entry = `${pkgName}.wasm`;
        const { hash } = await putBlobDag(app.cas, bytes, 'public');
        const libZipPath = tryWasmOsArtifact(wasmOsDir, `${pkgName}.lib.zip`);
        let libRoot = null;
        if (libZipPath) {
          const libFiles = extractLibZip(new Uint8Array(readFileSync(libZipPath)));
          if (Object.keys(libFiles).length > 0) {
            libRoot = (await putTreeDag(app.cas, libFiles, 'public')).ref;
          }
        }
        const pkg = await putPackageDag(app.cas, {
          name: `@chronolog/${pkgName}`,
          version: '0.3.0',
          runtime: 'wasi-proc-v3',
          exports: { '.': entry },
          fileRefs: { [entry]: casRef(hash) },
          wasm: { entry, abi: 'wasi-proc-v3' },
          tool: { bin: { [pkgName]: entry }, ...(libRoot ? { libRoot } : {}), description },
        }, 'public');
        return { pkgName, ref: pkg.ref, description };
      }));
      const op = await app.submit({
        domain,
        operationId: `pkg.batch.${globalThis.crypto.randomUUID()}`,
        attest: true,
        updates: prepared.map(({ pkgName, ref, description }) => ({
          topic,
          command: 'installPackage',
          input: { name: pkgName, ref, ...(description ? { description } : {}) },
        })),
      });
      await op.materialized();
    }
  }
  return { topic, wasmOsDir, artifactsDir: join(wasmOsDir, 'artifacts') };
}

/** Read a pre-instrumented Asyncify continuation bundle (`<name>.continuation.{wasm,json}`). */
export function readInteractiveContinuation(artifactsDir, name, { wasmOsDir = null } = {}) {
  const locate = file => wasmOsDir ? wasmOsArtifact(wasmOsDir, file) : join(artifactsDir, file);
  const wasmPath = locate(`${name}.continuation.wasm`);
  const jsonPath = locate(`${name}.continuation.json`);
  if (!existsSync(wasmPath) || !existsSync(jsonPath)) return null;
  const manifest = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const bytes = new Uint8Array(readFileSync(wasmPath));
  return { ...manifest, bytes };
}

/**
 * Bind a `chronolog/proc-tree` topic with optional pre-compiled interactive Wasm app descriptors.
 * Returns the list of registered `{ name, kind, descriptorRef }` descriptors.
 */
export async function ensureProcTreeTopic(app, {
  topic = 'procs',
  domain = 'os',
  apps = [],
  artifactsDir = null,
  wasmOsDir = null,
  allowPublicWrite = true,
  // An app's descriptor's memory when its program declares less (or none)
  maxMemoryBytes = 4 * 1024 * 1024,
  maxFuel = 5_000_000,
  // Descriptors already stored that processes may run, such as an OS's job builds.
  extraDescriptors = [],
} = {}) {
  const [std, putApps] = await Promise.all([
    seedStandardModules(app.cas),
    (wasmOsDir || artifactsDir)
      ? Promise.all(apps.map(async ({ name, kind }) => {
          const prog = readInteractiveContinuation(artifactsDir, name, { wasmOsDir });
          if (!prog) return null;
          const progRef = await putWasmContinuationProgram(app.cas, prog, 'public');
          const descRef = await putWasiProcV3Descriptor(app.cas, {
            format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
            profile: WASI_PROC_V3_PROFILE,
            program: progRef,
            // The descriptor admits what its program declares (pi takes 8 MiB): Chronolog refuses a
            // program whose memory exceeds its descriptor's
            maxMemoryBytes: Number.isSafeInteger(prog.maxMemoryBytes) ? Math.max(prog.maxMemoryBytes, maxMemoryBytes) : maxMemoryBytes,
            maxFuel,
          });
          return { name, kind, descriptorRef: descRef };
        }))
      : [],
  ]);
  const descriptors = [...extraDescriptors];
  const registeredApps = [];
  for (const item of putApps) {
    if (!item) continue;
    descriptors.push(item.descriptorRef);
    registeredApps.push(item);
  }
  const { putProcTreeProgram } = await import(pathToFileURL(join(wasmOsDir ?? resolveWasmOsDir(), 'src', 'proc-tree.mjs')).href);
  const module = await putProcTreeProgram(app.cas);
  const existing = app.session.authority?.latest().registers.bindings?.get(topic) ?? null;
  if (!existing) {
    const config = descriptors.length > 0
      ? { allowPublicWrite, derive: { descriptors } }
      : undefined;
    const bound = await app.session.bindTopic({
      domain,
      topic,
      module,
      imports: std,
      ...(config ? { config } : {}),
    });
    if (!bound.ok) throw new Error(`PROC_TREE_BIND_FAILED:${bound.code ?? 'refused'}`);
  } else {
    const currentDescs = Array.isArray(existing.config?.derive?.descriptors) ? existing.config.derive.descriptors : [];
    const missingDescs = descriptors.filter(d => !currentDescs.includes(d));
    if (missingDescs.length > 0 || existing.module !== module) {
      const merged = [...new Set([...currentDescs, ...descriptors])];
      const bound = await app.session.bindTopic({
        domain,
        topic,
        module,
        imports: std,
        config: {
          ...(existing.config ?? {}),
          allowPublicWrite,
          derive: { ...(existing.config?.derive ?? {}), descriptors: merged },
        },
      });
      if (!bound.ok) throw new Error(`PROC_TREE_REBIND_FAILED:${bound.code ?? 'refused'}`);
    }
  }
  return registeredApps;
}

/** Bind a CAS-native `chronolog/source` Git repository topic (idempotent). */
export async function ensureSourceRepoTopic(app, { topic, domain = 'os', allowPublicPush = true }) {
  if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
    const std = await seedStandardModules(app.cas);
    const bound = await app.session.bindTopic({
      domain,
      topic,
      module: std['chronolog/source'],
      exportName: 'sourceRepo',
      imports: std,
      config: { allowPublicPush },
    });
    if (!bound.ok) throw new Error(`SOURCE_REPO_BIND_FAILED:${bound.code ?? 'refused'}`);
  }
}

/**
 * Provision a declarative `tendril.json` `"sandbox"` manifest on `app` (idempotent).
 *
 * Allows any Tendriller page to declare its shared Wasm OS (`os/<name>`), `/pkg/*` tools,
 * custom write topics, interactive Asyncify apps (`procs`), starter VFS dirs/files, and
 * CAS-native Git repos (`source/<name>`) directly in `tendril.json` without a custom `setup.mjs`.
 */
export async function provisionDeclarativeSandbox(app, spec, { callerDir = null, host = null } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const name = typeof spec.name === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(spec.name) ? spec.name : 'sandbox';
  const domain = typeof spec.domain === 'string' && spec.domain.trim() ? spec.domain.trim() : 'os';
  const drive = typeof spec.drive === 'string' && spec.drive.trim() ? spec.drive.trim() : 'vfs';
  const bindings = () => app.session.authority?.latest().registers.bindings;
  const std = await seedStandardModules(app.cas);

  // 1. Bind `vfs` drive topic if not already bound.
  if (!bindings()?.has(drive)) {
    const bound = await app.session.bindTopic({
      domain,
      topic: drive,
      module: std['chronolog/vfs'],
      imports: std,
    });
    if (!bound.ok) throw new Error(`VFS_BIND_FAILED:${drive}:${bound.code ?? 'refused'}`);
  }

  // 2. Bind any extra declared topics (`source/*`, `db`/`db/*`, `procs`).
  const declaredTopics = Array.isArray(spec.topics) ? spec.topics : [];
  for (const t of declaredTopics) {
    if (typeof t !== 'string' || !t || bindings()?.has(t)) continue;
    if (t === 'source' || t.startsWith('source/')) {
      await ensureSourceRepoTopic(app, { topic: t, domain, allowPublicPush: true });
    } else if (t === 'db' || t.startsWith('db/')) {
      const bound = await app.session.bindTopic({ domain, topic: t, module: std['chronolog/sql'], imports: std });
      if (!bound.ok) throw new Error(`SQL_BIND_FAILED:${t}:${bound.code ?? 'refused'}`);
    }
  }

  // 3. Seed starter directories and files on the VFS drive.
  const dirs = Array.isArray(spec.dirs) ? spec.dirs : ['/shared'];
  await ensureVfsDirs(app, dirs, { vfsTopic: drive, domain });
  if (Array.isArray(spec.seed) && spec.seed.length > 0) {
    await seedVfsFiles(app, spec.seed, { vfsTopic: drive, domain });
  }

  // 4. Bind `os/<name>` and install `/pkg/tendril-build`, `/pkg/tendriller-sdk`, and declared WASI tools.
  const { topic, wasmOsDir } = await ensureWasmOsTopic(app, {
    name,
    domain,
    drive,
    claimedAccounts: Boolean(spec.claimedAccounts),
    anonymousNames: spec.anonymousNames === 'allow' ? 'allow' : 'generated',
    installBuilder: spec.installBuilder !== false,
    installSdk: spec.installSdk !== false,
    tools: Array.isArray(spec.tools) ? spec.tools : [],
    ...(spec.exceptions ? { exceptions: spec.exceptions } : {}),
    callerDir,
    host,
  });

  // 5. Apply optional OS policy (`writes`, `env`, `maxFuel`) atomically if declared. Outbound HTTP is
  //    not OS policy: each request's owner approves it in their own tab (helpers/http-egress.mjs).
  const policy = {};
  if (Array.isArray(spec.writes) && spec.writes.length > 0) policy.writes = spec.writes;
  if (spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) policy.env = spec.env;
  if (Number.isSafeInteger(spec.limits?.maxFuel) && spec.limits.maxFuel > 0) policy.maxFuel = spec.limits.maxFuel;
  if (spec.egress !== undefined) throw new Error('DESKTOP_SANDBOX egress was removed: programs ask their owner per origin.');
  if (Object.keys(policy).length > 0) {
    const cur = await app.query(topic, { query: 'environment' }).catch(() => null);
    const same = JSON.stringify(cur?.policy ?? {}) === JSON.stringify(policy);
    if (!same) {
      const op = await app.submit({
        domain,
        operationId: `sandbox.policy.${name}.${globalThis.crypto.randomUUID()}`,
        attest: true,
        updates: [{
          topic,
          command: 'applyEnv',
          input: { packages: {}, remove: [], expected: {}, policy },
        }],
      });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw new Error(`SANDBOX_POLICY_FAILED:${done.rejectionCode ?? 'refused'}`);
    }
  }

  // 6. Bind `procs` (`chronolog/proc-tree`) if requested via `topics` or `apps`.
  const apps = Array.isArray(spec.apps) ? spec.apps : [];
  let registeredApps = [];
  const { jobDescriptors } = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const jobs = jobDescriptors(app.session.authority?.latest().registers.bindings?.get(topic)?.config);
  if (apps.length > 0 || jobs.length > 0 || declaredTopics.includes('procs')) {
    registeredApps = await ensureProcTreeTopic(app, {
      topic: 'procs',
      domain,
      apps,
      extraDescriptors: jobs,
      wasmOsDir,
      allowPublicWrite: spec.allowPublicWrite !== false,
      ...(Number.isSafeInteger(spec.limits?.maxMemoryBytes) ? { maxMemoryBytes: spec.limits.maxMemoryBytes } : {}),
      ...(Number.isSafeInteger(spec.limits?.maxFuel) ? { maxFuel: spec.limits.maxFuel } : {}),
    });
  }

  // 7. Let guests decide derivations when the spec says so (`derivationDeciders: { guests }`):
  // members decide by their role (`writer` holds `decide`); guests only by the page's `decider` grant
  if (spec.derivationDeciders !== undefined) await setGuestDeciders(app, spec.derivationDeciders?.guests ?? 'none');

  await app.sync();
  return { topic, drive, domain, registeredApps };
}
