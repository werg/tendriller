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
import { prepareSandboxBuilder, prepareTendrillerSdkPackage, STANDARD_SANDBOX_SPEC, STANDARD_SANDBOX_TOOLS } from '@tendriller/core/sandbox-build';
export { STANDARD_SANDBOX_SPEC, STANDARD_SANDBOX_TOOLS };
import { setGuestDeciders } from '@tendriller/core/log-admission';
import {
  casRef,
  parseCasRef,
  putPackageDag,
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { sharedOsImage } from './shared-os-image.mjs';
import { extractLibZip, putAllUnlessHostHolds, putAppProgram, putToolLib, putToolWasm, putUnlessHostHolds, withImageJob } from './kit-content.mjs';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = (name, run) => {
  const tracer = globalThis[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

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
  const companions = name.includes('.continuation.')
    ? ['wasm-os-apps', 'wasm-os-tools']
    : ['wasm-os-tools', 'wasm-os-apps'];
  const explicit = process.env.TENDRIL_SANDBOX_WASM_DIR;
  const path = [
    ...(explicit ? [resolve(explicit, name)] : []),
    join(wasmOsDir, 'artifacts', name),
    ...companions.map(companion => join(dirname(wasmOsDir), companion, 'artifacts', name)),
  ].find(existsSync);
  if (!path) throw new Error(`Missing ${name}. Install @chronolog/${companions[0]} or set TENDRIL_SANDBOX_WASM_DIR.`);
  return path;
}

/** Load an ESM module from the resolved `@chronolog/wasm-os` package. */
export async function importWasmOs(file = 'os.mjs', options = {}) {
  const dir = resolveWasmOsDir(options);
  return import(pathToFileURL(join(dir, 'src', file)).href);
}

/** Ensure a list of directories exist on the `vfs` topic (idempotent). */
export async function ensureVfsDirs(app, dirs = ['/shared'], { vfsTopic = 'vfs', domain = null } = {}) {
  const resolvedDomain = resolveSandboxDomain(app, domain, vfsTopic);
  const stats = await Promise.all(
    dirs.map(path => app.query(vfsTopic, { query: 'stat', arguments: { path } }).catch(() => null)),
  );
  const missing = dirs.filter((_, i) => !stats[i]);
  if (missing.length === 0) return;
  if (missing.length > 1 && typeof app.submit === 'function') {
    const op = await app.submit({
      domain: resolvedDomain,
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
export async function seedVfsFiles(app, files, { vfsTopic = 'vfs', domain = null } = {}) {
  const resolvedDomain = resolveSandboxDomain(app, domain, vfsTopic);
  const stats = await Promise.all(
    files.map(({ path }) => app.query(vfsTopic, { query: 'stat', arguments: { path } }).catch(() => null)),
  );
  const missing = files.filter((_, i) => !stats[i]);
  if (missing.length === 0) return;
  if (missing.length > 1 && typeof app.submit === 'function') {
    const op = await app.submit({
      domain: resolvedDomain,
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

/**
 * Store a WASI tool's package (`/pkg/<pkgName>`): its module and its `.lib.zip` tree are the kit's
 * content, stored in the page only when its host does not share them (kit-content.mjs); the
 * package node always is. Returns the package ref.
 */
async function putToolPackage(app, tool) {
  return (await putToolPackages(app, [tool]))[0];
}

/**
 * `putToolPackage` for several tools: the host is asked about all their modules and `.lib.zip`
 * trees in one request (`putAllUnlessHostHolds`). Returns the package refs, in order.
 */
async function putToolPackages(app, tools) {
  const read = tools.map(({ pkgName, wasmPath, libZipPath = null, description = '', builder = false }) => {
    const libZip = libZipPath && existsSync(libZipPath) ? new Uint8Array(readFileSync(libZipPath)) : null;
    return { pkgName, description, builder, bytes: new Uint8Array(readFileSync(wasmPath)),
      libZip: libZip && Object.keys(extractLibZip(libZip)).length > 0 ? libZip : null };
  });
  const hashes = await putAllUnlessHostHolds(app, read.flatMap(({ bytes, libZip }) =>
    [cas => putToolWasm(cas, bytes), ...(libZip ? [cas => putToolLib(cas, libZip)] : [])]));
  let at = 0;
  const parts = read.map(tool => ({ ...tool, hash: hashes[at++], libRoot: tool.libZip ? casRef(hashes[at++]) : null }));
  const refs = [];
  for (const { pkgName, description, hash, libRoot, builder } of parts) {
    if (builder) {
      refs.push(await prepareSandboxBuilder(app.cas, { pkgName, wasmHash: hash }));
      continue;
    }
    const entry = `${pkgName}.wasm`;
    refs.push((await putPackageDag(app.cas, {
      name: `@chronolog/${pkgName}`,
      version: '0.3.0',
      runtime: 'wasi-proc-v3',
      exports: { '.': entry },
      fileRefs: { [entry]: casRef(hash) },
      wasm: { entry, abi: 'wasi-proc-v3' },
      tool: { bin: { [pkgName]: entry }, ...(libRoot ? { libRoot } : {}), description },
    }, 'public')).ref);
  }
  return refs;
}

/** Install a single WASI tool binary (`.wasm`) and optional `.lib.zip` as a hot `/pkg/<pkgName>` package on an `os/<name>` topic. */
export async function installWasiToolPackage(app, { topic, domain = null, pkgName, wasmPath, libZipPath = null, description = '' }) {
  const resolvedDomain = resolveSandboxDomain(app, domain, 'vfs', topic);
  const state = await app.query(topic, null).catch(() => null);
  if (state?.packages?.[pkgName]) return false;
  const ref = await putToolPackage(app, { pkgName, wasmPath, libZipPath, description });
  const op = await app.submit({
    domain: resolvedDomain,
    content: [parseCasRef(ref)],
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref, ...(description ? { description } : {}) } }],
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
function resolveSandboxDomain(app, explicitDomain, drive = 'vfs', osTopicName = null) {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) return explicitDomain.trim();
  const s = app?.session ?? app;
  const fromTopic =
    (osTopicName && (app?.domainOfTopic?.(osTopicName) || s?.domainOfTopic?.(osTopicName)))
    || app?.domainOfTopic?.(drive)
    || s?.domainOfTopic?.(drive);
  if (typeof fromTopic === 'string' && fromTopic) return fromTopic;
  const domains = app?.genesis?.domains ?? s?.domains ?? s?.genesis?.domains;
  if (Array.isArray(domains)) {
    const byDrive = domains.find(d => Array.isArray(d?.topics) && d.topics.includes(drive));
    if (byDrive?.domain) return byDrive.domain;
    const osDomain = domains.find(d => d?.domain === 'os');
    if (osDomain) return 'os';
    const def = domains.find(d => d?.isDefaultDomain);
    if (def?.domain) return def.domain;
  }
  return 'app';
}

/**
 * @param {any} app
 * @param {{ name?: any, domain?: any, drive?: string, exceptions?: any }} [options]
 * @param {{ callerDir?: any, host?: any }} [options2]
 */
export async function upgradeWasmOsTopic(app, { name, domain = null, drive = 'vfs', exceptions } = {}, { callerDir = null, host = null } = {}) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const osTopicName = os.osTopic(name);
  if (!app.session.authority?.latest().registers.bindings?.has(osTopicName)) return { upgraded: false };
  const resolvedDomain = resolveSandboxDomain(app, domain, drive, osTopicName);
  const profile = exceptions ? { exceptions } : {};
  let image = null;
  try {
    // An upgrade never waits for a host still receiving its image: the next start picks it up
    image = await sharedOsImage(app, os, host, { ...profile, waitMs: 0, log: () => {} });
  } catch (error) {
    if (/^(?:OS_IMAGE_UNAVAILABLE|PREINSTALLED_IMAGE_MISSING)/u.test(String(error?.message))) return { upgraded: false, skipped: error.message };
    throw error;
  }
  let result;
  if (image !== null) {
    result = await os.upgradeOs(app, { name, domain: resolvedDomain, image, ...profile });
  } else {
    try {
      result = await os.upgradeOs(app, { name, domain: resolvedDomain, ...profile });
    } catch (error) {
      if (!String(error?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error;
      return { upgraded: false, skipped: 'OS_IMAGE_UNAVAILABLE: this device has no OS image (@chronolog/wasm-os-nixpkgs) and the host shares none; the OS keeps its image' };
    }
  }
  // Ensure prefix-bound `proc-tree/` (stored under authority topic `proc-tree`) grants every job
  // descriptor currently configured on `os/<name>` so interactive programs (`python3`, `nano`,
  // `sqlite3`, etc.) never fail with `proc:no_descriptor` after an OS image upgrade.
  const bindings = app.session.authority?.latest().registers.bindings;
  const osBinding = bindings?.get(osTopicName);
  const procs = osBinding?.config?.procs ?? 'procs';
  const procTarget = typeof procs === 'string' && procs.endsWith('/') ? procs.slice(0, -1) : procs;
  const tree = typeof procTarget === 'string' ? bindings?.get(procTarget) : null;
  if (tree && osBinding?.config?.jobs && typeof osBinding.config.jobs === 'object') {
    const granted = Array.isArray(tree.config?.derive?.descriptors) ? tree.config.derive.descriptors : [];
    const jobDescs = [...new Set(Object.values(osBinding.config.jobs)
      .map(entry => (typeof entry === 'string' ? entry : entry?.descriptor))
      .filter(ref => typeof ref === 'string' && ref.startsWith('cas:sha256-')))];
    const missing = jobDescs.filter(ref => !granted.includes(ref));
    if (missing.length > 0) {
      const done = await app.session.bindTopic({
        domain: tree.domain ?? resolvedDomain,
        topic: procTarget,
        module: tree.module,
        exportName: tree.exportName ?? 'default',
        imports: tree.imports,
        builtins: tree.builtins ?? {},
        initialState: tree.initialState ?? null,
        config: { ...tree.config, derive: { ...(tree.config?.derive ?? {}), descriptors: [...granted, ...missing] } },
      });
      if (!done.ok) throw new Error(`OS_UPGRADE_REFUSED:${procTarget}:${done.code ?? 'refused'}`);
      await app.sync?.();
      result = { ...result, upgraded: true, procTreeDescriptorsAdded: missing.length };
    }
  }
  return result;
}

/**
 * Bring the bound mail ledger and sudo vote of `os/<name>` to the installed wasm-os sources and to
 * `rules` (`voters`, `minQuorum`), keeping their state: a page bound before a fix gets it. Binds
 * nothing when they already match. Returns `{ upgraded: [topics] }`.
 * @param {any} app
 * @param {{ name?: any, mail?: string, sudo?: string, [key: string]: any }} [options]
 * @param {{ callerDir?: any }} [options2]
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
export async function ensureWasmOsTopic(app, options) {
  const { commit, ...result } = await prepareWasmOsTopic(app, options);
  await commit();
  return result;
}

// Prepare public package nodes independently of the OS binding. The caller
// checks the installed names again after binding, including a concurrent create.
async function preparePackages(app, wasmOsDir, { installBuilder, installSdk, sdkReleaseChannel, tools, allowMinimalShell = false }, packages = {}) {
  const builder = installBuilder && !packages['tendril-build'];
  const sdk = installBuilder && installSdk && !packages['tendriller-sdk'];
  const missing = [];
  if (builder) {
    const builderPath = allowMinimalShell ? tryWasmOsArtifact(wasmOsDir, 'tendril-build.wasm') : wasmOsArtifact(wasmOsDir, 'tendril-build.wasm');
    if (builderPath) missing.push({ pkgName: 'tendril-build', builder: true, wasmPath: builderPath });
  }
  const seen = new Set(missing.map(t => t.pkgName));
  if (sdk) seen.add('tendriller-sdk');
  for (const tool of tools) {
    const pkgName = typeof tool === 'string' ? tool : tool.name;
    const replace = typeof tool === 'object' && tool?.replace === true;
    if ((!replace && packages[pkgName]) || seen.has(pkgName)) continue;
    seen.add(pkgName);
    const wasmPath = allowMinimalShell ? tryWasmOsArtifact(wasmOsDir, `${pkgName}.wasm`) : wasmOsArtifact(wasmOsDir, `${pkgName}.wasm`);
    if (!wasmPath) continue;
    missing.push({ pkgName, description: tool.description, replace,
      wasmPath, libZipPath: tryWasmOsArtifact(wasmOsDir, `${pkgName}.lib.zip`) });
  }
  const refs = await putToolPackages(app, missing);
  const sdkPackage = sdk ? await prepareTendrillerSdkPackage(app.cas, { releaseChannel: sdkReleaseChannel }) : null;
  const inputs = missing.map(({ pkgName, description, replace }, i) => ({ name: pkgName, ref: refs[i], ...(description ? { description } : {}), ...(replace ? { replace: true } : {}) }));
  if (sdkPackage) inputs.splice(builder ? 1 : 0, 0, { name: 'tendriller-sdk', ref: sdkPackage.ref });
  return inputs;
}

/**
 * @param {any} app
 * @param {{ name?: any, procs?: any, domain?: string, drive?: string, claimedAccounts?: boolean, anonymousNames?: string, installBuilder?: boolean, installSdk?: boolean, sdkReleaseChannel?: any, tools?: any[], exceptions?: any, callerDir?: any, host?: any, allowMinimalShell?: boolean, alsoBind?: any, policy?: Record<string, any> }} options
 * @param {{ preparedPackages?: any, preparedImage?: any }} [options2]
 */
async function prepareWasmOsTopic(app, {
  name, procs,
  domain = 'os',
  drive = 'vfs',
  claimedAccounts = false,
  anonymousNames = 'generated',
  installBuilder = true,
  installSdk = true,
  sdkReleaseChannel = null,
  tools = [],
  exceptions,
  callerDir = null,
  host = null,
  allowMinimalShell = false,
  // Topics to bind with a new OS, in its fact, given its binding's config (`createOs`)
  alsoBind = null,
  policy = {},
}, { preparedPackages, preparedImage } = {}) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const { createOs, osTopic } = os;
  const topic = osTopic(name);
  let image = preparedImage;
  if (image === undefined) {
    try {
      image = await sharedOsImage(app, os, host, { exceptions, ...(allowMinimalShell ? { upload: false, waitMs: 0, log: () => {} } : {}) });
    } catch (error) {
      if (!allowMinimalShell || !/^(?:OS_IMAGE_UNAVAILABLE|PREINSTALLED_IMAGE_MISSING)/u.test(String(error?.message))) throw error;
      image = null;
    }
  }

  if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
    // The image's /pkg commands and the job builds of its terminal programs (nano, sqlite3, bc),
    // by one root the host shares when it does. On optional standard sandboxes (`allowMinimalShell`),
    // if the host does not yet hold the shared image, bind the lightweight shell instead of uploading
    // ~150 MiB of Nixpkgs directly into the page log during `tendril page new`.
    if (allowMinimalShell && !image) {
      const shellWasmBytes = new Uint8Array(readFileSync(join(wasmOsDir, 'artifacts', 'chronolog-shell.wasm')));
      await createOs(app, { name, domain, drive, procs, claimedAccounts, anonymousNames, packages: {}, shellWasmBytes, ...(alsoBind ? { alsoBind } : {}) });
    } else {
      try {
        await createOs(app, { name, domain, drive, procs, claimedAccounts, anonymousNames, ...(exceptions ? { exceptions } : {}), ...(image ? { image } : {}),
          ...(alsoBind ? { alsoBind } : {}) });
      } catch (error) {
        if (!allowMinimalShell || !String(error?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error;
        const shellWasmBytes = new Uint8Array(readFileSync(join(wasmOsDir, 'artifacts', 'chronolog-shell.wasm')));
        await createOs(app, { name, domain, drive, procs, claimedAccounts, anonymousNames, packages: {}, shellWasmBytes, ...(alsoBind ? { alsoBind } : {}) });
      }
    }
  } else if (image) {
    // A log bound with an older image gets this one; its state and settings stay.
    await os.upgradeOs(app, { name, domain, image, ...(exceptions ? { exceptions } : {}) });
  } else if (!allowMinimalShell) {
    await upgradeWasmOsTopic(app, { name, domain, exceptions }, { callerDir });
  }
  // The tools' and the builder's modules are the kit's content (kit-content.mjs): a host that
  // shares them holds them for the page, and this device sends only their package nodes
  const updates = [];
  if (installBuilder || tools.length) {
    const { packages = {} } = await app.query(topic, null);
    const inputs = preparedPackages ?? await preparePackages(app, wasmOsDir, { installBuilder, installSdk, sdkReleaseChannel, tools }, packages);
    for (const input of inputs) {
      const { replace, ...tool } = input;
      const installInput = withImageJob(tool, app.session.authority?.latest().registers.bindings?.get(topic)?.config);
      const existing = packages[installInput.name];
      const existingRef = typeof existing === 'string' ? existing : existing?.ref;
      const lostJob = existingRef === installInput.ref && installInput.job !== undefined && existing?.job === undefined;
      if (!existing || lostJob || (replace && existingRef !== installInput.ref)) {
        updates.push({ topic, command: 'installPackage', input: installInput });
      }
    }
  }
  const installing = updates.length > 0;
  if (Object.keys(policy).length > 0) {
    const cur = await app.query(topic, { query: 'environment' });
    if (JSON.stringify(cur?.policy ?? {}) !== JSON.stringify(policy)) {
      updates.push({ topic, command: 'applyEnv', input: { packages: {}, remove: [], expected: {}, policy } });
    }
  }
  // The caller can finish binding the process tree before registering its
  // apps in this same fact. Private arguments never become declarations by default.
  async function commit(extra = {}) {
    const commands = [...updates, ...(extra.updates ?? [])];
    if (!commands.length) return;
    const packages = updates.filter(u => u.command === 'installPackage').map(u => parseCasRef(u.input.ref));
    const content = [...new Set([...packages, ...(extra.content ?? [])])];
    const op = await app.submit({ domain, ...(content.length ? { content } : {}), operationId: `sandbox.setup.${name}.${globalThis.crypto.randomUUID()}`, attest: true, updates: commands });
    const done = await traceSpan('sandbox:setup-materialized', () => op.materialized());
    if (done.outcome !== 'accepted') {
      const code = installing ? 'SANDBOX_PACKAGES_FAILED' : updates.length ? 'SANDBOX_POLICY_FAILED'
        : commands.some(u => u.topic === drive) ? 'SANDBOX_SEED_FAILED' : 'SANDBOX_APPS_FAILED';
      throw new Error(`${code}:${done.rejectionCode ?? 'refused'}`);
    }
  }
  return { topic, wasmOsDir, artifactsDir: join(wasmOsDir, 'artifacts'), commit };
}

/** Read a pre-instrumented Asyncify continuation bundle (`<name>.continuation.{wasm,json}`). */
export function readInteractiveContinuation(artifactsDir, name, { wasmOsDir = null, allowMinimalShell = false } = {}) {
  const locate = file => wasmOsDir
    ? (allowMinimalShell ? tryWasmOsArtifact(wasmOsDir, file) : wasmOsArtifact(wasmOsDir, file))
    : join(artifactsDir, file);
  const wasmPath = locate(`${name}.continuation.wasm`);
  const jsonPath = locate(`${name}.continuation.json`);
  if (!wasmPath || !jsonPath || !existsSync(wasmPath) || !existsSync(jsonPath)) return null;
  const manifest = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const bytes = new Uint8Array(readFileSync(wasmPath));
  return { ...manifest, bytes };
}

/**
 * Store a process tree's program and its interactive apps' programs and descriptors (the parts of
 * `ensureProcTreeTopic` that need no binding). Returns `{ std, module, registeredApps }`.
 */
export async function prepareProcTree(app, { apps = [], artifactsDir = null, wasmOsDir = null, allowMinimalShell = false, maxMemoryBytes = 4 * 1024 * 1024, maxFuel = 5_000_000 } = {}) {
  const std = await seedStandardModules(app.cas);
  const putApps = [];
  if (wasmOsDir || artifactsDir) {
    for (const { name, kind } of apps) {
      const prog = readInteractiveContinuation(artifactsDir, name, { wasmOsDir, allowMinimalShell });
      if (!prog) continue;
      const progRef = casRef(await putUnlessHostHolds(app, cas => putAppProgram(cas, prog)));
      const descRef = await putWasiProcV3Descriptor(app.cas, {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
        profile: WASI_PROC_V3_PROFILE,
        program: progRef,
        // The descriptor admits what its program declares (pi takes 8 MiB): Chronolog refuses a
        // program whose memory exceeds its descriptor's
        maxMemoryBytes: Number.isSafeInteger(prog.maxMemoryBytes) ? Math.max(prog.maxMemoryBytes, maxMemoryBytes) : maxMemoryBytes,
        maxFuel,
      });
      putApps.push({ name, kind, descriptorRef: descRef });
    }
  }
  const { putProcTreeProgram } = await import(pathToFileURL(join(wasmOsDir ?? resolveWasmOsDir(), 'src', 'proc-tree.mjs')).href);
  return { std, module: await putProcTreeProgram(app.cas), registeredApps: putApps.filter(Boolean) };
}

/** A process tree's `bindTopic` parameters: it may run `descriptors`. */
function procTreeBinding({ topic, domain, module, std, descriptors, allowPublicWrite }) {
  return { domain, topic, module, imports: std, ...(descriptors.length > 0 ? { config: { allowPublicWrite, ...(topic === 'proc-tree' ? {instanceCommands:['spawn','applyFrom']} : {}), derive: { descriptors } } } : {}) };
}

/**
 * Bind a `chronolog/proc-tree` topic with optional pre-compiled interactive Wasm app descriptors.
 * Returns the list of registered `{ name, kind, descriptorRef }` descriptors.
 */
export async function ensureProcTreeTopic(app, {
  topic = 'procs',
  domain = null,
  apps = [],
  artifactsDir = null,
  wasmOsDir = null,
  allowMinimalShell = false,
  allowPublicWrite = true,
  // An app's descriptor's memory when its program declares less (or none)
  maxMemoryBytes = 4 * 1024 * 1024,
  maxFuel = 5_000_000,
  // Descriptors already stored that processes may run, such as an OS's job builds.
  extraDescriptors = [],
  // What `prepareProcTree` stored for these apps already
  prepared = null,
} = {}) {
  const resolvedDomain = resolveSandboxDomain(app, domain, 'vfs', topic);
  const { std, module, registeredApps } = prepared ?? await prepareProcTree(app, { apps, artifactsDir, wasmOsDir, allowMinimalShell, maxMemoryBytes, maxFuel });
  const descriptors = [...extraDescriptors, ...registeredApps.map(item => item.descriptorRef)];
  const existing = app.session.authority?.latest().registers.bindings?.get(topic) ?? null;
  if (!existing) {
    const bound = await app.session.bindTopic(procTreeBinding({ topic, domain: resolvedDomain, module, std, descriptors, allowPublicWrite }));
    if (!bound.ok) throw new Error(`PROC_TREE_BIND_FAILED:${bound.code ?? 'refused'}`);
  } else {
    const currentDescs = Array.isArray(existing.config?.derive?.descriptors) ? existing.config.derive.descriptors : [];
    const missingDescs = descriptors.filter(d => !currentDescs.includes(d));
    if (missingDescs.length > 0 || existing.module !== module) {
      const merged = [...new Set([...currentDescs, ...descriptors])];
      const bound = await app.session.bindTopic({
        domain: resolvedDomain,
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
export async function ensureSourceRepoTopic(app, { topic, domain = null, allowPublicPush = true }) {
  const resolvedDomain = resolveSandboxDomain(app, domain, 'vfs', topic);
  if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
    const std = await seedStandardModules(app.cas);
    const bound = await app.session.bindTopic({
      domain: resolvedDomain,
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
export async function provisionDeclarativeSandbox(app, spec, { callerDir = null, host = null, sync = true, initialBindings = [], alsoBindOnCreate = null, setupUpdates = null } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const name = typeof spec.name === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(spec.name) ? spec.name : 'sandbox';
  const drive = typeof spec.drive === 'string' && spec.drive.trim() ? spec.drive.trim() : 'vfs';
  const domain = resolveSandboxDomain(app, spec.domain, drive, `os/${name}`);
  const bindings = () => app.session.authority?.latest().registers.bindings;
  const std = await traceSpan('sandbox:std-modules', () => seedStandardModules(app.cas));

  // 1. Bind the `vfs` drive topic and the extra declared topics (`source/*`, `db`/`db/*`) not
  // bound yet, together: one authority fact for all of them
  const binds = initialBindings.map(params => ({ code: 'PAGE_BIND_FAILED', params }));
  const pageDrive = initialBindings.some(binding => binding.topic === drive);
  if (!pageDrive && !bindings()?.has(drive)) binds.push({ code: 'VFS_BIND_FAILED', params: { domain, topic: drive, module: std['chronolog/vfs'], imports: std } });
  const declaredTopics = Array.isArray(spec.topics) ? spec.topics : [];
  for (const t of declaredTopics) {
    if (typeof t !== 'string' || !t || t === drive || bindings()?.has(t) || binds.some(b => b.params.topic === t)) continue;
    if (t === 'source' || t.startsWith('source/')) {
      binds.push({ code: 'SOURCE_REPO_BIND_FAILED', params: { domain, topic: t, module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: { allowPublicPush: true } } });
    } else if (t === 'db' || t.startsWith('db/')) {
      binds.push({ code: 'SQL_BIND_FAILED', params: { domain, topic: t, module: std['chronolog/sql'], imports: std } });
    }
  }
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const { jobDescriptors, osTopic } = os;
  const dirs = Array.isArray(spec.dirs) ? spec.dirs : ['/shared'];
  const files = Array.isArray(spec.seed) ? spec.seed : [];
  const batchSeed = dirs.length && files.length && typeof app.submit === 'function';
  // A page-supplied drive can join the OS fact when no seed operation
  // reads it before binding. Preserve its configured policy and imports.
  const pending = () => binds.filter(b => !bindings()?.has(b.params.topic));
  const bindRemaining = async () => {
    const missing = pending();
    if (!missing.length) return;
    const results = await traceSpan('sandbox:bind-topics', () => app.session.bindTopics(missing.map(b => b.params)));
    for (const [i, bound] of results.entries()) {
      if (!bound.ok) throw new Error(`${missing[i].code}:${missing[i].params.topic}:${bound.code ?? 'refused'}`);
    }
  };
  const defer = binds.length > 0 && (bindings()?.has(drive) || (pageDrive && batchSeed)) && !bindings()?.has(osTopic(name));
  if (!defer) await bindRemaining();

  // 3. Seed starter directories and files on the VFS drive.
  const seedUpdates = () => traceSpan('sandbox:seed-files', async () => {
    // Preserve user files on retries. A failed stat cannot establish that a path is missing.
    const entries = [
      ...dirs.map(path => ({ command: 'mkdir', arguments: { path } })),
      ...files.map(({ path, text, mediaType = 'text/plain' }) => ({ command: 'writeFile', arguments: { path, text, mediaType } })),
    ];
    const stats = await Promise.all(entries.map(({ arguments: { path } }) => app.query(drive, { query: 'stat', arguments: { path } })));
    return entries.flatMap((input, i) => stats[i] ? [] : [{ topic: drive, command: input.command, input }]);
  });
  if (!batchSeed) {
    await traceSpan('sandbox:dirs', () => ensureVfsDirs(app, dirs, { vfsTopic: drive, domain }));
    if (files.length) await traceSpan('sandbox:seed-files', () => seedVfsFiles(app, files, { vfsTopic: drive, domain }));
  }

  // Apply optional OS policy (`writes`, `env`, `maxFuel`) atomically if declared. Outbound HTTP is
  //    not OS policy: each request's owner approves it in their own tab (helpers/http-egress.mjs).
  const policy = {};
  if (Array.isArray(spec.writes) && spec.writes.length > 0) policy.writes = spec.writes;
  if (spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) policy.env = spec.env;
  if (Number.isSafeInteger(spec.limits?.maxFuel) && spec.limits.maxFuel > 0) policy.maxFuel = spec.limits.maxFuel;
  if (spec.egress !== undefined) throw new Error('DESKTOP_SANDBOX egress was removed: programs ask their owner per origin.');

  // 4. Bind `os/<name>` and install `/pkg/tendril-build`, `/pkg/tendriller-sdk`, and declared WASI tools.
  //    The process tree (`procs`, `chronolog/proc-tree`, when requested via `topics` or `apps` or
  //    the OS has job builds) may run the OS's job builds and the apps' programs. Its programs and
  //    descriptors are stored first, so a new OS binds it in its own fact (`alsoBind`), given the
  //    OS's config; step 6 binds or updates it otherwise.
  const apps = Array.isArray(spec.apps) ? spec.apps : [];
  const treeFamily = declaredTopics.includes('proc-tree');
  const procOptions = {
    topic: treeFamily ? 'proc-tree' : 'procs',
    domain,
    apps,
    wasmOsDir,
    allowMinimalShell: Boolean(spec.allowMinimalShell),
    allowPublicWrite: spec.allowPublicWrite !== false,
    ...(Number.isSafeInteger(spec.limits?.maxMemoryBytes) ? { maxMemoryBytes: spec.limits.maxMemoryBytes } : {}),
    ...(Number.isSafeInteger(spec.limits?.maxFuel) ? { maxFuel: spec.limits.maxFuel } : {}),
  };
  const wantsProcs = jobs => apps.length > 0 || jobs.length > 0 || treeFamily || declaredTopics.includes('procs');
  const procDomain = app.session.domainOfTopic?.(procOptions.topic);
  const packageOptions = {
    installBuilder: spec.installBuilder !== false,
    installSdk: spec.installSdk !== false,
    sdkReleaseChannel: spec.sdkReleaseChannel ?? null,
    tools: Array.isArray(spec.tools) ? spec.tools : [],
    allowMinimalShell: Boolean(spec.allowMinimalShell),
  };
  const allowMinimalShell = packageOptions.allowMinimalShell;
  const creating = !bindings()?.has(osTopic(name));
  // Keep `app.cas` writes serialized across proc-tree/image/package prep so optimistic CAS retention never contends.
  const prepared = creating && !bindings()?.has(procOptions.topic) && (procDomain === domain || (procDomain === undefined && wantsProcs([])))
    ? await traceSpan('sandbox:proc-tree-prepare', () => prepareProcTree(app, procOptions)) : null;
  const preparedImage = await sharedOsImage(app, os, host, { exceptions: spec.exceptions, ...(allowMinimalShell ? { upload: false, waitMs: 0, log: () => {} } : {}) })
    .catch(error => {
      if (allowMinimalShell && /^(?:OS_IMAGE_UNAVAILABLE|PREINSTALLED_IMAGE_MISSING)/u.test(String(error?.message))) return null;
      throw error;
    });
  const preparedPackages = creating && (packageOptions.installBuilder || packageOptions.tools.length)
    ? await traceSpan('sandbox:packages', () => preparePackages(app, wasmOsDir, packageOptions)) : undefined;
  const procBindings = config => {
    const jobs = jobDescriptors(config);
    return prepared && wantsProcs(jobs)
      ? [procTreeBinding({ ...procOptions, ...prepared, descriptors: [...jobs, ...prepared.registeredApps.map(item => item.descriptorRef)] })]
      : [];
  };
  const alsoBind = defer || prepared || alsoBindOnCreate ? async config => [
    ...(defer ? pending().map(b => b.params) : []),
    ...procBindings(config),
    ...(alsoBindOnCreate ? await alsoBindOnCreate(config) : []),
  ] : null;
  const { topic, commit } = await traceSpan('sandbox:os-topic', () => prepareWasmOsTopic(app, {
    name,
    domain,
    drive,
    ...(treeFamily ? { procs: 'proc-tree/' } : {}),
    policy,
    claimedAccounts: Boolean(spec.claimedAccounts),
    anonymousNames: spec.anonymousNames === 'allow' ? 'allow' : 'generated',
    ...packageOptions,
    ...(spec.exceptions ? { exceptions: spec.exceptions } : {}),
    callerDir,
    host,
    allowMinimalShell,
    ...(alsoBind ? { alsoBind } : {}),
  }, { preparedImage, preparedPackages }));

  // Another device may have created the OS during image preparation.
  if (defer) await bindRemaining();

  // 6. Bind `procs` (`chronolog/proc-tree`) if requested via `topics` or `apps`: nothing to submit
  //    when the OS bound it (an OS package without `alsoBind` did not)
  let registeredApps = [];
  const jobs = jobDescriptors(app.session.authority?.latest().registers.bindings?.get(topic)?.config);
  if (wantsProcs(jobs)) {
    registeredApps = await traceSpan('sandbox:proc-tree', () => ensureProcTreeTopic(app, { ...procOptions, extraDescriptors: jobs, ...(prepared ? { prepared } : {}) }));
  }

  // Check paths after binding, immediately before submitting. Files,
  // package policy and registrations either all apply or all stay absent.
  const extra = setupUpdates?.(registeredApps);
  const seed = batchSeed ? await seedUpdates() : [];
  await commit({ updates: [...seed, ...(extra?.updates ?? [])], content: extra?.content });

  // 7. Let guests decide derivations when the spec says so (`derivationDeciders: { guests }`):
  // members decide by their role (`writer` holds `decide`); guests only by the page's `decider` grant
  if (spec.derivationDeciders !== undefined) await setGuestDeciders(app, spec.derivationDeciders?.guests ?? 'none');

  if (sync) await traceSpan('sandbox:sync', () => app.sync());
  return { topic, drive, domain, registeredApps };
}
