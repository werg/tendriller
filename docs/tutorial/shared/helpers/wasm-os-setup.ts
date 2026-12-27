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
import {
  prepareSandboxBuilder,
  prepareTendrillerSdkPackage,
  STANDARD_SANDBOX_SPEC,
  STANDARD_SANDBOX_TOOLS,
  type SdkPackageOptions,
} from '@tendriller/core/sandbox-build';
export { STANDARD_SANDBOX_SPEC, STANDARD_SANDBOX_TOOLS };
import { setGuestDeciders } from '@tendriller/core/log-admission';
import type { BindTopicParams, LogApplicationSession, LogTopicUpdate } from '@chronolog/peer-session';
import {
  casRef,
  parseCasRef,
  putPackageDag,
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  type ContentAddressedStore,
} from '@chronolog/peer-session/kernel';
import { standardProgramStanding } from '@chronolog/peer-session/log-service';
import type { Tracer } from '@tendriller/core/contract';
import type * as WasmOs from '@chronolog/wasm-os';
import { readContinuationFile } from '@chronolog/wasm-os/continuation-file';
import type { OsConfig, OsPackage, OsPolicy, OsState, OsSubmission } from '@chronolog/wasm-os/shapes';
import { sharedOsImage, type SharedImageHost } from './shared-os-image.ts';
import {
  extractLibZip,
  putAllUnlessHostHolds,
  putAppPackage,
  putAppProgram,
  putToolLib,
  putToolWasm,
  putUnlessHostHolds,
  withImageJob,
} from './kit-content.ts';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = <T>(name: string, run: () => T): T => {
  const tracer = (globalThis as unknown as Record<symbol, Tracer | undefined>)[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

type Os = typeof WasmOs;

/** What of a topic's binding config setup reads. */
export type BindingConfig = OsConfig & {
  derive?: { descriptors?: string[]; [key: string]: unknown };
  [key: string]: unknown;
};

export interface DomainDeclaration {
  domain: string;
  topics?: readonly string[];
  isDefaultDomain?: boolean;
}

/** Where a log, or an application over one, says which domain a topic is in. */
export interface DomainSource {
  domainOfTopic?: (topic: string) => string | null | undefined;
  domains?: readonly DomainDeclaration[];
  genesis?: { domains?: readonly DomainDeclaration[] };
  session?: DomainSource;
}

/** An interactive app a process tree may run. */
export interface ProcApp {
  name: string;
  kind: string;
  /** The most fuel one step of it may use, where it needs more than the others. */
  maxFuel?: number;
}

export interface RegisteredApp {
  name: string;
  kind: string;
  descriptorRef: string;
}

/** A WASI tool to install: its name, or the name with a description; `replace` installs it over another version. */
export type ToolRequest = string | { name: string; description?: string; replace?: boolean };

export interface ToolPackage {
  pkgName: string;
  wasmPath: string;
  libZipPath?: string | null;
  description?: string;
  builder?: boolean;
  replace?: boolean;
}

export interface PackageInput {
  name: string;
  ref: string;
  description?: string;
  replace?: boolean;
}

export interface SeedFile {
  path: string;
  text: string;
  mediaType?: string;
}

export interface PackageOptions {
  installBuilder: boolean;
  installSdk: boolean;
  sdkReleaseChannel?: SdkPackageOptions['releaseChannel'] | null;
  tools: readonly ToolRequest[];
  allowMinimalShell?: boolean;
}

/** What a setup adds to the write that registers its packages. */
export interface SetupWrite {
  updates?: LogTopicUpdate[];
  content?: string[];
}

export interface PrepareProcTreeOptions {
  apps?: readonly ProcApp[];
  artifactsDir?: string | null;
  wasmOsDir?: string | null;
  allowMinimalShell?: boolean;
  /** An app's descriptor's memory when its program declares less (or none). */
  maxMemoryBytes?: number;
  maxFuel?: number;
}

export interface PreparedProcTree {
  std: Record<string, string>;
  module: string;
  registeredApps: RegisteredApp[];
}

export interface ProcTreeOptions extends PrepareProcTreeOptions {
  topic?: string;
  domain?: string | null;
  allowPublicWrite?: boolean;
  /** Descriptors already stored that processes may run, such as an OS's job builds. */
  extraDescriptors?: readonly string[];
  /** What `prepareProcTree` stored for these apps already. */
  prepared?: PreparedProcTree | null;
  /** Whether a standard program is an older one of this build's. */
  superseded?: (specifier: string, ref: string) => boolean;
}

/** The `"sandbox"` manifest of a `tendril.json`. */
export interface SandboxSpec {
  name?: string;
  drive?: string;
  domain?: string;
  topics?: readonly string[];
  dirs?: readonly string[];
  seed?: readonly SeedFile[];
  writes?: readonly string[];
  env?: Readonly<Record<string, string>>;
  limits?: { readonly maxFuel?: number; readonly maxMemoryBytes?: number };
  /** Removed; a manifest that still has it is refused. */
  egress?: unknown;
  apps?: readonly ProcApp[];
  tools?: readonly ToolRequest[];
  allowMinimalShell?: boolean;
  allowPublicWrite?: boolean;
  installBuilder?: boolean;
  installSdk?: boolean;
  sdkReleaseChannel?: PackageOptions['sdkReleaseChannel'];
  claimedAccounts?: boolean;
  anonymousNames?: string;
  /** The topic whose passed votes run a command as root (`sudo` in the terminal). */
  sudo?: string;
  derivationDeciders?: { readonly guests?: string };
}

export interface PrepareWasmOsTopicOptions {
  name?: string;
  procs?: string;
  domain?: string;
  drive?: string;
  claimedAccounts?: boolean;
  anonymousNames?: string;
  installBuilder?: boolean;
  installSdk?: boolean;
  sdkReleaseChannel?: PackageOptions['sdkReleaseChannel'];
  tools?: readonly ToolRequest[];
  sudo?: string | null;
  callerDir?: string | null;
  host?: SharedImageHost | null;
  allowMinimalShell?: boolean;
  /** Topics to bind with a new OS, in its fact, given its binding's config (`createOs`). */
  alsoBind?: ((config: OsConfig) => BindTopicParams[] | Promise<BindTopicParams[]>) | null;
  policy?: OsPolicy;
}

function tryWasmOsArtifact(wasmOsDir: string, name: string): string | null {
  try { return wasmOsArtifact(wasmOsDir, name); } catch { return null; }
}

const require = createRequire(import.meta.url);

/** Resolve a module inside `@chronolog/wasm-os` across `dist/*.js` (0.16+) and `src/*.mjs` (0.15). */
function wasmOsModulePath(dir: string, file: string): string | null {
  const stem = file.replace(/\.(?:m?js|ts)$/u, '');
  for (const rel of [`dist/${stem}.js`, `dist/${stem}.mjs`, `src/${stem}.mjs`, `src/${stem}.js`]) {
    const full = join(dir, rel);
    if (existsSync(full)) return full;
  }
  return null;
}

/**
 * Locate the `@chronolog/wasm-os` package root (containing `dist/os.js` or `src/os.mjs` and `artifacts/`).
 * Prefers explicit `TENDRIL_SANDBOX_ROOT`, then installed `@chronolog/wasm-os`, then bundled
 * `@tendriller/kit` / template fallback, then sibling `../chronolog-os/packages/wasm-os`.
 */
export function resolveWasmOsDir({ callerDir = null }: { callerDir?: string | null } = {}): string {
  const candidates: string[] = [];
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
    if (existsSync(join(dir, 'artifacts/chronolog-shell.wasm')) && wasmOsModulePath(dir, 'os') !== null) {
      return dir;
    }
  }
  throw Object.assign(
    new Error('Could not locate @chronolog/wasm-os runtime and artifacts. Install @chronolog/wasm-os or set TENDRIL_SANDBOX_ROOT.'),
    { code: 'wasm_os_not_found' },
  );
}

/** Resolve an installed companion artifact or the same file bundled with the kit. */
function wasmOsArtifact(wasmOsDir: string, name: string): string {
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

/**
 * Load an ESM module from the resolved `@chronolog/wasm-os` package.
 */
export async function importWasmOs(file = 'os.mjs', options: { callerDir?: string | null } = {}) {
  const dir = resolveWasmOsDir(options);
  const full = wasmOsModulePath(dir, file);
  if (!full) throw new Error(`Missing @chronolog/wasm-os module ${file} in ${dir}`);
  return import(pathToFileURL(full).href);
}

/**
 * Ensure a list of directories exist on the `vfs` topic (idempotent).
 */
export async function ensureVfsDirs(
  app: LogApplicationSession,
  dirs: readonly string[] = ['/shared'],
  { vfsTopic = 'vfs', domain = null }: { vfsTopic?: string; domain?: string | null } = {},
): Promise<void> {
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
    } as OsSubmission);
    await op.materialized().catch(() => {});
    return;
  }
  for (const path of missing) {
    await (await app.write(vfsTopic, 'mkdir', { command: 'mkdir', arguments: { path } })).materialized().catch(() => {});
  }
}

/**
 * Seed starter files on `vfs` without overwriting existing files.
 */
export async function seedVfsFiles(
  app: LogApplicationSession,
  files: readonly SeedFile[],
  { vfsTopic = 'vfs', domain = null }: { vfsTopic?: string; domain?: string | null } = {},
): Promise<void> {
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
    } as OsSubmission);
    await op.materialized();
    return;
  }
  for (const { path, text, mediaType = 'text/plain' } of missing) {
    await (await app.write(vfsTopic, 'writeFile', { command: 'writeFile', arguments: { path, text, mediaType } })).materialized();
  }
}

/**
 * Store a WASI tool's package (`/pkg/<pkgName>`): its module and its `.lib.zip` tree are the kit's
 * content, stored in the page only when its host does not share them (kit-content.ts); the
 * package node always is. Returns the package ref.
 */
async function putToolPackage(app: LogApplicationSession, tool: ToolPackage): Promise<string> {
  const ref = (await putToolPackages(app, [tool]))[0];
  if (!ref) throw new Error(`Missing package ref for ${tool.pkgName}`);
  return ref;
}

/**
 * `putToolPackage` for several tools: the host is asked about all their modules and `.lib.zip`
 * trees in one request (`putAllUnlessHostHolds`). Returns the package refs, in order.
 */
async function putToolPackages(app: LogApplicationSession, tools: readonly ToolPackage[]): Promise<string[]> {
  const read = tools.map(({ pkgName, wasmPath, libZipPath = null, description = '', builder = false }) => {
    const libZip = libZipPath && existsSync(libZipPath) ? new Uint8Array(readFileSync(libZipPath)) : null;
    return {
      pkgName, description, builder, bytes: new Uint8Array(readFileSync(wasmPath)),
      libZip: libZip && Object.keys(extractLibZip(libZip)).length > 0 ? libZip : null,
    };
  });
  const hashes = await putAllUnlessHostHolds(
    app,
    read.flatMap(({ bytes, libZip }): Array<(cas: ContentAddressedStore) => Promise<string | null>> => [
      cas => putToolWasm(cas, bytes),
      ...(libZip ? [(cas: ContentAddressedStore) => putToolLib(cas, libZip)] : []),
    ]),
  );
  let at = 0;
  // A module and a tree the store just put have their hashes
  const parts = read.map(tool => ({
    ...tool,
    hash: hashes[at++]!,
    libRoot: tool.libZip ? casRef(hashes[at++]!) : null,
  }));
  const refs: string[] = [];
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

/**
 * Install a single WASI tool binary (`.wasm`) and optional `.lib.zip` as a hot `/pkg/<pkgName>` package on an `os/<name>` topic.
 */
export async function installWasiToolPackage(
  app: LogApplicationSession,
  {
    topic,
    domain = null,
    pkgName,
    wasmPath,
    libZipPath = null,
    description = '',
  }: {
    topic: string;
    domain?: string | null;
    pkgName: string;
    wasmPath: string;
    libZipPath?: string | null;
    description?: string;
  },
): Promise<boolean> {
  const resolvedDomain = resolveSandboxDomain(app, domain, 'vfs', topic);
  const state = (await app.query(topic, null).catch(() => null)) as Partial<OsState> | null;
  if (state?.packages?.[pkgName]) return false;
  const ref = await putToolPackage(app, { pkgName, wasmPath, libZipPath, description });
  const op = await app.submit({
    domain: resolvedDomain,
    content: [parseCasRef(ref)],
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref, ...(description ? { description } : {}) } }],
  } as OsSubmission);
  await op.materialized();
  return true;
}

function resolveSandboxDomain(
  app: LogApplicationSession,
  explicitDomain: string | null | undefined,
  drive = 'vfs',
  osTopicName: string | null = null,
): string {
  if (typeof explicitDomain === 'string' && explicitDomain.trim()) return explicitDomain.trim();
  const source = app as unknown as DomainSource;
  const s = source?.session ?? source;
  const fromTopic =
    (osTopicName && (source?.domainOfTopic?.(osTopicName) || s?.domainOfTopic?.(osTopicName)))
    || source?.domainOfTopic?.(drive)
    || s?.domainOfTopic?.(drive);
  if (typeof fromTopic === 'string' && fromTopic) return fromTopic;
  const domains = source?.genesis?.domains ?? s?.domains ?? s?.genesis?.domains;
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
 * Bring a bound `os/<name>` to the image this checkout ships (`upgradeOs` of `@chronolog/wasm-os`):
 * the OS reducer, descriptors, job builds and program limits, in one binding that keeps the OS's
 * state, its settings and the job builds running processes use. Needs the log's bind right (an
 * owner or administrator device). Returns `{ upgraded: false }` when the OS is not bound or is
 * already current, and submits nothing then.
 *
 * With `host` (a page context's), the OS names the host's shared image root (`sharedOsImage`, as
 * setup does), so a device without the image package upgrades too. When neither the host nor this
 * device has the image, nothing changes: `{ upgraded: false, skipped }` says why, and the OS keeps
 * its image.
 *
 * With `sudo`, an OS bound before root votes ran anything names that topic too.
 */
export async function upgradeWasmOsTopic(
  app: LogApplicationSession,
  { name, domain = null, drive = 'vfs', sudo }: { name?: string; domain?: string | null; drive?: string; sudo?: string } = {},
  { callerDir = null, host = null }: { callerDir?: string | null; host?: SharedImageHost | null } = {},
): Promise<{ upgraded: boolean; skipped?: string; procTreeDescriptorsAdded?: number }> {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = (await import(pathToFileURL(wasmOsModulePath(wasmOsDir, 'os')!).href)) as Os;
  const osTopicName = os.osTopic(name);
  if (!app.session.authority?.latest().registers.bindings?.has(osTopicName)) return { upgraded: false };
  const resolvedDomain = resolveSandboxDomain(app, domain, drive, osTopicName);
  let image: string | null = null;
  try {
    // An upgrade never waits for a host still receiving its image: the next start picks it up
    image = await sharedOsImage(app, os, host, { waitMs: 0, log: () => {} });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^(?:OS_IMAGE_UNAVAILABLE|PREINSTALLED_IMAGE_MISSING)/u.test(message)) return { upgraded: false, skipped: message };
    throw error;
  }
  let result: { upgraded: boolean; skipped?: string; procTreeDescriptorsAdded?: number };
  if (image !== null) {
    result = await os.upgradeOs(app, { name: name!, domain: resolvedDomain, image }); // osTopic refused any other
  } else {
    try {
      result = await os.upgradeOs(app, { name: name!, domain: resolvedDomain }); // osTopic refused any other
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith('PREINSTALLED_IMAGE_MISSING')) throw error;
      return { upgraded: false, skipped: 'OS_IMAGE_UNAVAILABLE: this device has no OS image (@chronolog/wasm-os-nixpkgs) and the host shares none; the OS keeps its image' };
    }
  }
  const before = app.session.authority?.latest().registers.bindings;
  const boundOs = before?.get(osTopicName);
  const boundOsConfig = boundOs?.config as OsConfig | undefined;
  if (sudo && boundOs && before?.has(sudo) && boundOsConfig?.sudo !== sudo) {
    const done = await app.session.bindTopic({
      domain: boundOs.domain ?? resolvedDomain, topic: osTopicName, module: boundOs.module,
      exportName: boundOs.exportName ?? 'default', imports: boundOs.imports, builtins: boundOs.builtins ?? {},
      initialState: boundOs.initialState ?? null, config: { ...boundOsConfig, sudo },
    });
    if (done.ok === false) throw new Error(`OS_UPGRADE_REFUSED:${osTopicName}:${done.code ?? 'refused'}`);
    await app.sync?.();
    result = { ...result, upgraded: true };
  }
  // Ensure prefix-bound `proc-tree/*` grants every job descriptor currently configured on
  // `os/<name>` so interactive programs (`python3`, `nano`, `sqlite3`, etc.) never fail with
  // `proc:no_descriptor` after an OS image upgrade.
  const bindings = app.session.authority?.latest().registers.bindings;
  const osBinding = bindings?.get(osTopicName);
  const osConfig = osBinding?.config as BindingConfig | undefined;
  const procs = osConfig?.procs ?? 'procs';
  const procTarget = typeof procs === 'string' && procs.endsWith('/') ? procs + '*' : procs;
  const tree = typeof procTarget === 'string' ? bindings?.get(procTarget) : null;
  if (tree && osConfig?.jobs && typeof osConfig.jobs === 'object') {
    const treeConfig = tree.config as BindingConfig | undefined;
    const granted = Array.isArray(treeConfig?.derive?.descriptors) ? treeConfig.derive.descriptors : [];
    const jobDescs = [...new Set(Object.values(osConfig.jobs)
      .map(entry => (typeof entry === 'string' ? entry : entry?.descriptor))
      .filter((ref): ref is string => typeof ref === 'string' && ref.startsWith('cas:sha256-')))];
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
        config: { ...treeConfig, derive: { ...(treeConfig?.derive ?? {}), descriptors: [...granted, ...missing] } },
      });
      if (done.ok === false) throw new Error(`OS_UPGRADE_REFUSED:${procTarget}:${done.code ?? 'refused'}`);
      await app.sync?.();
      result = { ...result, upgraded: true, procTreeDescriptorsAdded: missing.length };
    }
  }
  return result;
}

/**
 * Bring the bound mail ledger and sudo vote of `os/<name>` to the installed wasm-os sources,
 * keeping their state and rules: a page bound before a fix gets it. Use `setSudoRules` to change
 * `voters` or `minQuorum`. Binds nothing when they already match. Returns `{ upgraded: [topics] }`.
 */
export async function upgradeWasmOsServices(
  app: LogApplicationSession,
  { name, mail = 'mail', sudo = 'sudo' }: Parameters<Os['upgradeOsServices']>[1] = {},
  { callerDir = null }: { callerDir?: string | null } = {},
) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const { upgradeOsServices } = (await import(pathToFileURL(wasmOsModulePath(wasmOsDir, 'os')!).href)) as Os;
  return upgradeOsServices(app, { name, mail, sudo });
}

/**
 * Bind an `os/<name>` topic on `app` (idempotent) and pre-install `/pkg/tendril-build`,
 * `/pkg/tendriller-sdk`, and any requested starter WASI tool packages. With `host` (a setup
 * context's), the OS names the host's shared copy of its image (`sharedOsImage`): the page stores
 * and uploads none of it.
 */
export async function ensureWasmOsTopic(app: LogApplicationSession, options: PrepareWasmOsTopicOptions) {
  const { commit, ...result } = await prepareWasmOsTopic(app, options);
  await commit();
  return result;
}

// Prepare public package nodes independently of the OS binding. The caller
// checks the installed names again after binding, including a concurrent create.
async function preparePackages(
  app: LogApplicationSession,
  wasmOsDir: string,
  { installBuilder, installSdk, sdkReleaseChannel, tools, allowMinimalShell = false }: PackageOptions,
  packages: Partial<OsState['packages']> = {},
): Promise<PackageInput[]> {
  const builder = installBuilder && !packages['tendril-build'];
  const sdk = installBuilder && installSdk && !packages['tendriller-sdk'];
  const missing: ToolPackage[] = [];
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
    missing.push({
      pkgName, description: typeof tool === 'string' ? undefined : tool.description, replace,
      wasmPath, libZipPath: tryWasmOsArtifact(wasmOsDir, `${pkgName}.lib.zip`),
    });
  }
  const refs = await putToolPackages(app, missing);
  const sdkPackage = sdk ? await prepareTendrillerSdkPackage(app.cas, { releaseChannel: sdkReleaseChannel }) : null;
  const inputs: PackageInput[] = missing.map(({ pkgName, description, replace }, i) => {
    const ref = refs[i];
    if (!ref) throw new Error(`Missing package ref for ${pkgName}`);
    return { name: pkgName, ref, ...(description ? { description } : {}), ...(replace ? { replace: true } : {}) };
  });
  if (sdkPackage) inputs.splice(builder ? 1 : 0, 0, { name: 'tendriller-sdk', ref: sdkPackage.ref });
  return inputs;
}

async function prepareWasmOsTopic(
  app: LogApplicationSession,
  {
    name, procs,
    domain = 'os',
    drive = 'vfs',
    claimedAccounts = false,
    anonymousNames = 'generated',
    installBuilder = true,
    installSdk = true,
    sdkReleaseChannel = null,
    tools = [],
    sudo = null,
    callerDir = null,
    host = null,
    allowMinimalShell = false,
    alsoBind = null,
    policy = {},
  }: PrepareWasmOsTopicOptions,
  { preparedPackages, preparedImage }: { preparedPackages?: PackageInput[]; preparedImage?: string | null } = {},
) {
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = (await import(pathToFileURL(wasmOsModulePath(wasmOsDir, 'os')!).href)) as Os;
  const { createOs, osTopic } = os;
  const topic = osTopic(name);
  let image: string | null | undefined = preparedImage;
  if (image === undefined) {
    try {
      image = await sharedOsImage(app, os, host, { ...(allowMinimalShell ? { upload: false, waitMs: 0, log: () => {} } : {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!allowMinimalShell || !/^(?:OS_IMAGE_UNAVAILABLE|PREINSTALLED_IMAGE_MISSING)/u.test(message)) throw error;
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
      await createOs(app, { name: name!, domain, drive, procs, claimedAccounts, anonymousNames, sudoTopic: sudo, packages: {}, shellWasmBytes, ...(alsoBind ? { alsoBind } : {}) });
    } else {
      try {
        await createOs(app, {
          name: name!, domain, drive, procs, claimedAccounts, anonymousNames, sudoTopic: sudo, ...(image ? { image } : {}),
          ...(alsoBind ? { alsoBind } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!allowMinimalShell || !message.startsWith('PREINSTALLED_IMAGE_MISSING')) throw error;
        const shellWasmBytes = new Uint8Array(readFileSync(join(wasmOsDir, 'artifacts', 'chronolog-shell.wasm')));
        await createOs(app, { name: name!, domain, drive, procs, claimedAccounts, anonymousNames, sudoTopic: sudo, packages: {}, shellWasmBytes, ...(alsoBind ? { alsoBind } : {}) });
      }
    }
  } else if (image) {
    // A log bound with an older image gets this one; its state and settings stay.
    await os.upgradeOs(app, { name: name!, domain, image });
  } else if (!allowMinimalShell) {
    await upgradeWasmOsTopic(app, { name, domain, ...(sudo ? { sudo } : {}) }, { callerDir });
  }
  // The tools' and the builder's modules are the kit's content (kit-content.ts): a host that
  // shares them holds them for the page, and this device sends only their package nodes
  const updates: LogTopicUpdate[] = [];
  if (installBuilder || tools.length) {
    const { packages = {} } = (await app.query(topic, null)) as Partial<OsState>;
    const inputs = preparedPackages ?? await preparePackages(app, wasmOsDir, { installBuilder, installSdk, sdkReleaseChannel, tools }, packages);
    for (const input of inputs) {
      const { replace, ...tool } = input;
      const installInput = withImageJob(tool, app.session.authority?.latest().registers.bindings?.get(topic)?.config as OsConfig | undefined);
      const existing: OsPackage | string | undefined = packages[installInput.name];
      const existingRef = typeof existing === 'string' ? existing : existing?.ref;
      const existingJob = typeof existing === 'string' ? undefined : existing?.job;
      const lostJob = existingRef === installInput.ref && installInput.job !== undefined && existingJob === undefined;
      if (!existing || lostJob || (replace && existingRef !== installInput.ref)) {
        updates.push({ topic, command: 'installPackage', input: installInput });
      }
    }
  }
  const installing = updates.length > 0;
  if (Object.keys(policy).length > 0) {
    const cur = (await app.query(topic, { query: 'environment' })) as { policy?: unknown } | null;
    if (JSON.stringify(cur?.policy ?? {}) !== JSON.stringify(policy)) {
      updates.push({ topic, command: 'applyEnv', input: { packages: {}, remove: [], expected: {}, policy } });
    }
  }
  // The caller can finish binding the process tree before registering its
  // apps in this same fact. Private arguments never become declarations by default.
  async function commit(extra: SetupWrite = {}): Promise<void> {
    const commands = [...updates, ...(extra.updates ?? [])];
    if (!commands.length) return;
    const packages = updates.filter(u => u.command === 'installPackage').map(u => parseCasRef((u.input as PackageInput).ref));
    const content = [...new Set([...packages, ...(extra.content ?? [])])];
    const op = await app.submit({
      domain, ...(content.length ? { content } : {}), operationId: `sandbox.setup.${name}.${globalThis.crypto.randomUUID()}`, attest: true, updates: commands,
    } as OsSubmission);
    const done = await traceSpan('sandbox:setup-materialized', () => op.materialized());
    if (done.outcome !== 'accepted') {
      const code = installing ? 'SANDBOX_PACKAGES_FAILED' : updates.length ? 'SANDBOX_POLICY_FAILED'
        : commands.some(u => u.topic === drive) ? 'SANDBOX_SEED_FAILED' : 'SANDBOX_APPS_FAILED';
      throw new Error(`${code}:${done.rejectionCode ?? 'refused'}`);
    }
  }
  return { topic, wasmOsDir, artifactsDir: join(wasmOsDir, 'artifacts'), commit };
}

/**
 * Read a pre-instrumented Asyncify continuation bundle (`<name>.continuation.{wasm,json}`).
 */
export function readInteractiveContinuation(
  artifactsDir: string | null,
  name: string,
  { wasmOsDir = null, allowMinimalShell = false }: { wasmOsDir?: string | null; allowMinimalShell?: boolean } = {},
) {
  const locate = (file: string): string | null => wasmOsDir
    ? (allowMinimalShell ? tryWasmOsArtifact(wasmOsDir, file) : wasmOsArtifact(wasmOsDir, file))
    : join(artifactsDir!, file); // one of the two directories is given
  const wasmPath = locate(`${name}.continuation.wasm`);
  const jsonPath = locate(`${name}.continuation.json`);
  if (!wasmPath || !jsonPath || !existsSync(wasmPath) || !existsSync(jsonPath)) return null;
  return readContinuationFile(JSON.parse(readFileSync(jsonPath, 'utf8')), new Uint8Array(readFileSync(wasmPath)), name);
}

/** Where the files are that a program reads at `/pkg/<name>` (`putAppPackage`), or null when it has none. */
function interactivePackage(artifactsDir: string | null, name: string, { wasmOsDir = null }: { wasmOsDir?: string | null } = {}): string | null {
  const locate = (file: string) => (wasmOsDir ? tryWasmOsArtifact(wasmOsDir, file) : join(artifactsDir!, file)); // one of the two is given
  return [locate(`${name}.lib.zip`), locate(`${name}.lib.json`)].find(path => path !== null && existsSync(path)) ?? null;
}

/**
 * Store a process tree's program and its interactive apps' programs and descriptors (the parts of
 * `ensureProcTreeTopic` that need no binding). Returns `{ std, module, registeredApps }`.
 */
export async function prepareProcTree(
  app: LogApplicationSession,
  {
    apps = [],
    artifactsDir = null,
    wasmOsDir = null,
    allowMinimalShell = false,
    maxMemoryBytes = 4 * 1024 * 1024,
    maxFuel = 5_000_000,
  }: PrepareProcTreeOptions = {},
): Promise<PreparedProcTree> {
  const std = await seedStandardModules(app.cas);
  const putApps: RegisteredApp[] = [];
  if (wasmOsDir || artifactsDir) {
    for (const { name, kind, maxFuel: appFuel = maxFuel } of apps) {
      const prog = readInteractiveContinuation(artifactsDir, name, { wasmOsDir, allowMinimalShell });
      if (!prog) continue;
      const packageFile = interactivePackage(artifactsDir, name, { wasmOsDir });
      const packageHash = packageFile && await putAppPackage(app, packageFile);
      if (packageFile && !packageHash) {
        console.warn(`${name} is not installed: this page's host does not have its files.`);
        continue;
      }
      const progRef = casRef((await putUnlessHostHolds(app, cas => putAppProgram(cas, prog)))!); // a program the store just put
      const descRef = await putWasiProcV3Descriptor(app.cas, {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
        profile: WASI_PROC_V3_PROFILE,
        program: progRef,
        // The descriptor admits what its program declares (pi takes 8 MiB): Chronolog refuses a
        // program whose memory exceeds its descriptor's
        maxMemoryBytes: Number.isSafeInteger(prog.maxMemoryBytes) ? Math.max(prog.maxMemoryBytes, maxMemoryBytes) : maxMemoryBytes,
        maxFuel: appFuel,
        ...(packageHash ? { packages: { [name]: casRef(packageHash) } } : {}),
      });
      putApps.push({ name, kind, descriptorRef: descRef });
    }
  }
  const procTreePath = wasmOsModulePath(wasmOsDir ?? resolveWasmOsDir(), 'proc-tree');
  if (!procTreePath) throw new Error('Missing @chronolog/wasm-os module proc-tree');
  const { putProcTreeProgram } = await import(pathToFileURL(procTreePath).href);
  return { std, module: await putProcTreeProgram(app.cas), registeredApps: putApps.filter(Boolean) };
}

const COMMAND_SENDERS = Object.freeze(['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*']);
const RUN_CLOCK = Object.freeze({ clockBehindMs: 86_400_000 });
const PROC_TREE = 'chronolog/proc-tree';

/** A process tree's `bindTopic` parameters: it may run `descriptors`. */
function procTreeBinding({
  topic,
  domain,
  module,
  std,
  descriptors,
  allowPublicWrite,
}: {
  topic: string;
  domain: string;
  module: string;
  std: Record<string, string>;
  descriptors: string[];
  allowPublicWrite: boolean;
}): BindTopicParams {
  return {
    domain, topic, module, imports: std,
    config: {
      takesFrom: COMMAND_SENDERS,
      ...RUN_CLOCK,
      ...(descriptors.length > 0 ? { allowPublicWrite, ...(topic === 'proc-tree/*' ? { instanceCommands: ['spawn', 'start', 'applyFrom'] } : {}), derive: { descriptors } } : {}),
    },
  };
}

/**
 * Bind a `chronolog/proc-tree` topic with optional pre-compiled interactive Wasm app descriptors.
 * Returns the list of registered `{ name, kind, descriptorRef }` descriptors.
 */
export async function ensureProcTreeTopic(
  app: LogApplicationSession,
  {
    topic = 'procs',
    domain = null,
    apps = [],
    artifactsDir = null,
    wasmOsDir = null,
    allowMinimalShell = false,
    allowPublicWrite = true,
    maxMemoryBytes = 4 * 1024 * 1024,
    maxFuel = 5_000_000,
    extraDescriptors = [],
    prepared = null,
    superseded = () => false,
  }: ProcTreeOptions = {},
): Promise<RegisteredApp[]> {
  const resolvedDomain = resolveSandboxDomain(app, domain, 'vfs', topic);
  const { std, module, registeredApps } = prepared ?? await prepareProcTree(app, { apps, artifactsDir, wasmOsDir, allowMinimalShell, maxMemoryBytes, maxFuel });
  const descriptors = [...extraDescriptors, ...registeredApps.map(item => item.descriptorRef)];
  const existing = app.session.authority?.latest().registers.bindings?.get(topic) ?? null;
  if (!existing) {
    const bound = await app.session.bindTopic(procTreeBinding({ topic, domain: resolvedDomain, module, std, descriptors, allowPublicWrite }));
    if (bound.ok === false) throw new Error(`PROC_TREE_BIND_FAILED:${bound.code ?? 'refused'}`);
  } else {
    const config = existing.config as BindingConfig | undefined;
    const currentDescs = Array.isArray(config?.derive?.descriptors) ? config.derive.descriptors : [];
    const missingDescs = descriptors.filter(d => !currentDescs.includes(d));
    // The process tree itself is Chronolog's, imported by the OS's module. A page bound to an older one
    // gets this build's, and keeps its state. One this build does not know is a newer build's: a device
    // with an older page open leaves both programs, and only adds the descriptors it needs.
    const tree = existing.imports?.[PROC_TREE];
    const isOlder = tree !== undefined && tree !== std[PROC_TREE]
      && (typeof superseded === 'function' ? superseded(PROC_TREE, tree) : await standardProgramStanding({ cas: app.cas, session: app.session }, PROC_TREE, tree) === 'older');
    const newer = tree !== undefined && tree !== std[PROC_TREE] && !isOlder;
    if (missingDescs.length > 0 || (!newer && (existing.module !== module || tree !== std[PROC_TREE]))) {
      const merged = [...new Set([...currentDescs, ...descriptors])];
      const bound = await app.session.bindTopic({
        domain: resolvedDomain,
        topic,
        module: newer ? existing.module : module,
        imports: newer ? existing.imports : std,
        config: {
          ...(config ?? {}),
          takesFrom: COMMAND_SENDERS,
          ...RUN_CLOCK,
          allowPublicWrite,
          ...(topic === 'proc-tree/*' ? { instanceCommands: ['spawn', 'start', 'applyFrom'] } : {}),
          derive: { ...(config?.derive ?? {}), descriptors: merged },
        },
      });
      if (bound.ok === false) throw new Error(`PROC_TREE_REBIND_FAILED:${bound.code ?? 'refused'}`);
    }
  }
  return registeredApps;
}

/**
 * Bind a CAS-native `chronolog/source` Git repository topic (idempotent).
 */
export async function ensureSourceRepoTopic(
  app: LogApplicationSession,
  { topic, domain = null, allowPublicPush = true }: { topic: string; domain?: string | null; allowPublicPush?: boolean },
): Promise<void> {
  const resolvedDomain = resolveSandboxDomain(app, domain, 'vfs', topic);
  if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
    const std = await seedStandardModules(app.cas);
    const sourceMod = std['chronolog/source'];
    if (!sourceMod) throw new Error('SOURCE_REPO_MODULE_MISSING');
    const bound = await app.session.bindTopic({
      domain: resolvedDomain,
      topic,
      module: sourceMod,
      exportName: 'sourceRepo',
      imports: std,
      config: { allowPublicPush, takesFrom: COMMAND_SENDERS, ...RUN_CLOCK },
    });
    if (bound.ok === false) throw new Error(`SOURCE_REPO_BIND_FAILED:${bound.code ?? 'refused'}`);
  }
}

export interface ProvisionDeclarativeSandboxOptions {
  callerDir?: string | null;
  /** A setup context's host, which shares OS images. */
  host?: SharedImageHost | null;
  sync?: boolean;
  /** Topics to bind with the drive. */
  initialBindings?: readonly BindTopicParams[];
  /** More topics to bind in a new OS's fact. */
  alsoBindOnCreate?: ((config: OsConfig) => BindTopicParams[] | Promise<BindTopicParams[]>) | null;
  /** What joins the write that registers the packages. */
  setupUpdates?: ((apps: RegisteredApp[]) => SetupWrite | null | undefined) | null;
}

/**
 * Provision a declarative `tendril.json` `"sandbox"` manifest on `app` (idempotent).
 *
 * Allows any Tendriller page to declare its shared Wasm OS (`os/<name>`), `/pkg/*` tools,
 * custom write topics, interactive Asyncify apps (`procs`), starter VFS dirs/files, and
 * CAS-native Git repos (`source/<name>`) directly in `tendril.json` without a custom `setup.mjs`.
 */
export async function provisionDeclarativeSandbox(
  app: LogApplicationSession,
  spec: SandboxSpec | null | undefined,
  {
    callerDir = null,
    host = null,
    sync = true,
    initialBindings = [],
    alsoBindOnCreate = null,
    setupUpdates = null,
  }: ProvisionDeclarativeSandboxOptions = {},
): Promise<{ topic: string; drive: string; domain: string; registeredApps: RegisteredApp[] } | null> {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const name = typeof spec.name === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(spec.name) ? spec.name : 'sandbox';
  const drive = typeof spec.drive === 'string' && spec.drive.trim() ? spec.drive.trim() : 'vfs';
  const domain = resolveSandboxDomain(app, spec.domain, drive, `os/${name}`);
  const bindings = () => app.session.authority?.latest().registers.bindings;
  const std = await traceSpan('sandbox:std-modules', () => seedStandardModules(app.cas));

  // 1. Bind the `vfs` drive topic and the extra declared topics (`source/*`, `db`/`db/*`) not
  // bound yet, together: one authority fact for all of them
  const binds: Array<{ code: string; params: BindTopicParams }> = initialBindings.map(params => ({ code: 'PAGE_BIND_FAILED', params }));
  const pageDrive = initialBindings.some(binding => binding.topic === drive);
  if (!pageDrive && !bindings()?.has(drive) && std['chronolog/vfs']) binds.push({ code: 'VFS_BIND_FAILED', params: { domain, topic: drive, module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } } });
  const declaredTopics = Array.isArray(spec.topics) ? spec.topics : [];
  for (const t of declaredTopics) {
    if (typeof t !== 'string' || !t || t === drive || bindings()?.has(t) || binds.some(b => b.params.topic === t)) continue;
    if ((t === 'source' || t.startsWith('source/')) && std['chronolog/source']) {
      binds.push({ code: 'SOURCE_REPO_BIND_FAILED', params: { domain, topic: t, module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: { allowPublicPush: true, takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } } });
    } else if ((t === 'db' || t.startsWith('db/')) && std['chronolog/sql']) {
      binds.push({ code: 'SQL_BIND_FAILED', params: { domain, topic: t, module: std['chronolog/sql'], imports: std, config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } } });
    }
  }
  const wasmOsDir = resolveWasmOsDir({ callerDir });
  const os = (await import(pathToFileURL(wasmOsModulePath(wasmOsDir, 'os')!).href)) as Os;
  const { jobDescriptors, osTopic } = os;
  const dirs = Array.isArray(spec.dirs) ? spec.dirs : ['/shared'];
  const files = Array.isArray(spec.seed) ? spec.seed : [];
  const batchSeed = dirs.length + files.length > 0 && typeof app.submit === 'function';
  // The drive can join the OS fact when no seed operation reads it before binding (the seed goes in
  // with the packages) and the OS can tell the drive's domain: a page-supplied one, or the standard
  // one where the log was created with a place for it. Preserve a page's configured policy and imports.
  const topicKey = (t: string | readonly string[]): string => (typeof t === 'string' ? t : (t[0] ?? ''));
  const pending = () => binds.filter(b => !bindings()?.has(topicKey(b.params.topic)));
  const bindRemaining = async (): Promise<void> => {
    const missing = pending();
    if (!missing.length) return;
    const results = await traceSpan('sandbox:bind-topics', () => app.session.bindTopics(missing.map(b => b.params)));
    for (const [i, bound] of results.entries()) {
      const entry = missing[i];
      if (bound.ok === false && entry) throw new Error(`${entry.code}:${entry.params.topic}:${bound.code ?? 'refused'}`);
    }
  };
  const drivePlaced = pageDrive || app.session.domainOfTopic?.(drive) === domain;
  const defer = binds.length > 0 && (bindings()?.has(drive) || (batchSeed && drivePlaced)) && !bindings()?.has(osTopic(name));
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
  //    not OS policy: each request's owner approves it in their own tab (the Desktop's egress-approval.mjs).
  const policy: { maxFuel?: number; writes?: readonly string[]; env?: Readonly<Record<string, string>> } = {};
  if (Array.isArray(spec.writes) && spec.writes.length > 0) policy.writes = spec.writes;
  if (spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) policy.env = spec.env;
  const maxFuelLimit = spec.limits?.maxFuel;
  if (typeof maxFuelLimit === 'number' && Number.isSafeInteger(maxFuelLimit) && maxFuelLimit > 0) policy.maxFuel = maxFuelLimit;
  if (spec.egress !== undefined) throw new Error('DESKTOP_SANDBOX egress was removed: programs ask their owner per origin.');

  // 4. Bind `os/<name>` and install `/pkg/tendril-build`, `/pkg/tendriller-sdk`, and declared WASI tools.
  //    The process tree (`procs`, `chronolog/proc-tree`, when requested via `topics` or `apps` or
  //    the OS has job builds) may run the OS's job builds and the apps' programs. Its programs and
  //    descriptors are stored first, so a new OS binds it in its own fact (`alsoBind`), given the
  //    OS's config; step 6 binds or updates it otherwise.
  const apps = Array.isArray(spec.apps) ? spec.apps : [];
  const treeFamily = declaredTopics.includes('proc-tree') || declaredTopics.includes('proc-tree/*');
  const procOptions = {
    topic: treeFamily ? 'proc-tree/*' : 'procs',
    domain,
    apps,
    wasmOsDir,
    allowMinimalShell: Boolean(spec.allowMinimalShell),
    allowPublicWrite: spec.allowPublicWrite !== false,
    ...(Number.isSafeInteger(spec.limits?.maxMemoryBytes) ? { maxMemoryBytes: spec.limits?.maxMemoryBytes } : {}),
    ...(Number.isSafeInteger(spec.limits?.maxFuel) ? { maxFuel: spec.limits?.maxFuel } : {}),
  };
  const wantsProcs = (jobs: readonly string[]): boolean => apps.length > 0 || jobs.length > 0 || treeFamily || declaredTopics.includes('procs');
  const procDomain = app.session.domainOfTopic?.(procOptions.topic);
  const packageOptions: PackageOptions = {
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
  const preparedImage = await sharedOsImage(app, os, host, { ...(allowMinimalShell ? { upload: false, waitMs: 0, log: () => {} } : {}) })
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      if (allowMinimalShell && /^(?:OS_IMAGE_UNAVAILABLE|PREINSTALLED_IMAGE_MISSING)/u.test(message)) return null;
      throw error;
    });
  const preparedPackages = creating && (packageOptions.installBuilder || packageOptions.tools.length)
    ? await traceSpan('sandbox:packages', () => preparePackages(app, wasmOsDir, packageOptions)) : undefined;
  const procBindings = (config: OsConfig): BindTopicParams[] => {
    const jobs = jobDescriptors(config);
    return prepared && wantsProcs(jobs)
      ? [procTreeBinding({ ...procOptions, ...prepared, descriptors: [...jobs, ...prepared.registeredApps.map(item => item.descriptorRef)] })]
      : [];
  };
  const alsoBind: ((config: OsConfig) => Promise<BindTopicParams[]>) | null = defer || prepared || alsoBindOnCreate ? async (config: OsConfig) => [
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
    sudo: spec.sudo ?? null,
    callerDir,
    host,
    allowMinimalShell,
    ...(alsoBind ? { alsoBind } : {}),
  }, { preparedImage, preparedPackages }));

  // Another device may have created the OS during image preparation.
  if (defer) await bindRemaining();

  // 6. Bind `procs` (`chronolog/proc-tree`) if requested via `topics` or `apps`: nothing to submit
  //    when the OS bound it (an OS package without `alsoBind` did not)
  let registeredApps: RegisteredApp[] = [];
  const jobs = jobDescriptors(app.session.authority?.latest().registers.bindings?.get(topic)?.config as OsConfig | undefined);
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
  if (spec.derivationDeciders !== undefined) {
    await setGuestDeciders(app, (spec.derivationDeciders?.guests ?? 'none') as Parameters<typeof setGuestDeciders>[1]); // refused by the log otherwise
  }

  if (sync) await traceSpan('sandbox:sync', () => app.sync());
  return { topic, drive, domain, registeredApps };
}
