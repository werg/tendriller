// Chronolog OS on this machine for `tendril os env` and the local MCP server's `page_env`
// (contract/page-env.mjs): packages resolve here, from the nixpkgs catalogue, PyPI and npm, or from a
// local program or project. What the page's host already holds is named, never sent.
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveWasiPackageSpec } from './nix-wasi.mjs';
import { importWasmOsModule } from './wasm-os-runtime.mjs';

/** @import { EnvManifest, PageEnvKit } from '../../../contract/sandbox-tools-types.mjs' */
/** @import { LogApplicationSession } from '@chronolog/peer-session' */
/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */

/** Most bytes of packages one message to the page's owner carries. */
const BATCH_BYTES = 32 * 1024 * 1024;

/** @returns {Promise<typeof import('@chronolog/wasm-os/env')>} */
const osEnv = () => importWasmOsModule('env.mjs');
/** @returns {Promise<typeof import('@chronolog/wasm-os/converge')>} */
const osConverge = () => importWasmOsModule('converge.mjs');
/** @returns {Promise<typeof import('@chronolog/wasm-os/nix-catalogue-node')>} */
const osCatalogue = () => importWasmOsModule('nix-catalogue-node.mjs');
/** @returns {Promise<typeof import('@chronolog/wasm-os/nix-catalogue')>} */
const osCatalogueList = () => importWasmOsModule('nix-catalogue.mjs');
/** @returns {Promise<typeof import('@chronolog/wasm-os/root-run')>} */
const osRootRun = () => importWasmOsModule('root-run.mjs');
/** @returns {Promise<typeof import('../../../node_modules/@chronolog/wasm-os/types/env-edit.mjs')>} */
const osEdit = () => importWasmOsModule('env-edit.mjs');
/** @returns {Promise<typeof import('../../../node_modules/@chronolog/wasm-os/types/python-libs.mjs')>} */
const osPython = () => importWasmOsModule('python-libs.mjs');

/** What a page can be asked to install without naming the page: the catalogue and the built-in tools. @param {string} query */
export async function searchPagePackages(query) {
  return (await osEdit()).searchPackages(query);
}

/** An error of the OS's own tools, in the words of this command. @param {unknown} error @returns {never} */
function restated(error) {
  const { message, cause, code } = /** @type {Error & { code?: string }} */ (error);
  const newer = /^RUNTIME_TOO_OLD:(.+?): needs /u.exec(message)?.[1];
  if (newer) throw Object.assign(new Error(`${newer.replaceAll(',', ', ')} needs a newer page version. Look for another package with: tendril os env search <word>`, { cause: error }), { code: 'RUNTIME_TOO_OLD' });
  if (message === 'fetch failed') {
    throw Object.assign(new Error(`The package index did not answer from this machine (${/** @type {Error | undefined} */ (cause)?.message ?? 'no network'}). Packages from PyPI and npm are fetched here; nixpkgs:<name> needs no network.`, { cause: error }), { code: 'network_unavailable' });
  }
  throw Object.assign(new Error(message.replaceAll('chronolog env ', 'tendril os env '), { cause: error }), { code: code ?? /^([A-Z][A-Z_]+)(?=:|$)/u.exec(message)?.[1] ?? 'env_unresolved' });
}

/**
 * A manifest whose PyPI and npm packages all have a version: those written without one get the newest, and a
 * PyPI package brings what it requires, as `add` does.
 * @param {EnvManifest} manifest @returns {Promise<EnvManifest>}
 */
async function withVersions(manifest) {
  const entries = Object.entries(manifest.packages ?? {});
  const npm = entries.filter(([, spec]) => /^npm:@?[^@]+$/u.test(spec));
  const pypi = entries.filter(([, spec]) => spec.startsWith('pypi:') && !/^pypi:[^=<>~!]+==[^=]/u.test(spec));
  if (!npm.length && !pypi.length) return manifest;
  const [{ addPackages }, { pythonPackages }, { joinRequiredBy }] = await Promise.all([osEdit(), osPython(), osConverge()]);
  const open = new Set(pypi.map(([name]) => name));
  const packages = Object.fromEntries(entries.filter(([name]) => !open.has(name)));
  for (const [name, spec] of npm) packages[name] = Object.values((await addPackages(null, [spec])).added)[0];
  const python = Object.fromEntries(Object.entries(packages).filter(([, spec]) => /^(?:pypi|python-lib):/u.test(spec)));
  if (!pypi.length) return { ...manifest, packages };
  const { added, requiredBy: why } = await addPackages({ format: 'chronolog-env/v1', runtime: 'wasm-os', packages: { ...pythonPackages, ...python } }, pypi.map(([, spec]) => spec));
  const records = Object.entries(why).map(([name, by]) => /** @type {const} */ ([name, Object.hasOwn(packages, name) ? joinRequiredBy(manifest.requiredBy?.[name], by) : by]));
  return { ...manifest, packages: { ...packages, ...added },
    requiredBy: { ...manifest.requiredBy, ...Object.fromEntries(records.flatMap(([name, by]) => by ? [[name, by]] : [])) } };
}

/** Whether `spec` names a program to build or read here, rather than a package. @param {string} spec */
async function isLocalProgram(spec) {
  if (/^(?:nixpkgs[:#]|pypi:|npm:|starter:|oci:)/u.test(spec)) return false;
  if (/^(?:\.{0,2}\/|\.{1,2}$|~\/)|\.wasm$/u.test(spec)) return true;
  if (/^(?:github|gitlab|sourcehut|git\+[a-z]+|path|flake|tarball):|#/u.test(spec)) return true;
  return !spec.includes(':') && Boolean((await stat(resolve(spec)).catch(() => null))?.isDirectory()) && spec.includes('/');
}

/**
 * @param {Pick<LogApplicationSession, 'query' | 'submit' | 'sync'> & { extensions?: { call(name: string, args: unknown[]): Promise<unknown> } | null }} session
 * @param {{ app?: { cas: ContentAddressedStore } | null, cargo?: boolean, convert?: boolean, signal?: AbortSignal }} [options]
 *   `app`: the page opened in this process (`--url`), whose store takes packages directly; otherwise its owner
 *   does. `convert`: a nixpkgs package outside the catalogue may be converted with this machine's Nix (minutes).
 * @returns {Promise<PageEnvKit>}
 */
export async function localPageEnvKit(session, { app = null, cargo = false, convert = false, signal } = {}) {
  const [{ diffEnv, copyDags, joinRequiredBy, planRemoval, removalNote, removalRefusal }, { unavailable }, { loadNixCatalogue, provideNixPackages }, { ContentAddressedStore, MemoryBytesStore, parseCasRef }] = await Promise.all([
    osConverge(), osCatalogueList(), osCatalogue(), import('@chronolog/peer-session/kernel')]);
  const source = await loadNixCatalogue();
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const lockOptions = { cas, hostRoots: [source.catalogue.root], nixCatalogue: source, convertNix: convert };
  const inCatalogue = new Set(source.catalogue.packages.flatMap(pkg => pkg.commands.map(command => command.ref)));

  /** Send what this machine resolved. @param {readonly string[]} refs */
  const provide = async refs => {
    const absent = [];
    for (const ref of refs) if (inCatalogue.has(ref) && await cas.getRaw(parseCasRef(ref), 'public') === null) absent.push(ref);
    if (absent.length) await provideNixPackages(cas, source, absent);
    const held = [];
    for (const ref of refs) if (await cas.getRaw(parseCasRef(ref), 'public') !== null) held.push(ref);
    if (!held.length) return;
    signal?.throwIfAborted();
    if (app) { await copyDags(app.cas, held, cas); return; }
    if (!session.extensions) throw Object.assign(new Error('This connection cannot send packages. Name the page with --page or --url.'), { code: 'content_unsupported' });
    // `log.bind` without topics stores public package nodes and changes no binding
    /** @type {{ hash: string, bytes: Uint8Array }[]} */
    let nodes = [];
    let size = 0;
    const send = async () => {
      if (nodes.length) await session.extensions?.call('log.bind', [{ packages: [{ specifier: '@sandbox/' + nodes[0].hash, ref: 'cas:sha256-' + nodes[0].hash, nodes }], topics: {} }]);
      nodes = []; size = 0;
    };
    // Children before parents, so that what a message leaves behind is always whole
    for (const hash of [...await cas.reachable(held.map(ref => parseCasRef(ref)))].reverse()) {
      const bytes = await cas.getRaw(hash, 'public');
      if (!bytes) throw Object.assign(new Error(`A package is incomplete here: ${hash}`), { code: 'package_incomplete' });
      if (size + bytes.byteLength > BATCH_BYTES) await send();
      nodes.push({ hash, bytes });
      size += bytes.byteLength;
      signal?.throwIfAborted();
    }
    await send();
  };

  return {
    diffEnv, joinRequiredBy, planRemoval, removalNote, removalRefusal, unavailable,
    provide,
    catalogue: async () => source.catalogue,
    search: searchPagePackages,
    async program(spec, name) {
      if (!await isLocalProgram(spec)) return null;
      const built = await resolveWasiPackageSpec(spec, { useCargo: cargo, ...(name ? { name } : {}), signal });
      return { name: name ?? built.name, bytes: built.bytes };
    },
    async lockSpecs(specs, installed) {
      const [{ addPackages }, { lockEnv }, { pythonPackages }] = await Promise.all([osEdit(), osEnv(), osPython()]);
      // Python libraries the image or the page already has are not installed again as requirements
      const own = (installed.policy?.env?.CHRONOLOG_PYTHON_LIBDIRS ?? '').split(':').map(path => path.split('/')[2] ?? '')
        .filter(name => Object.hasOwn(installed.packages ?? {}, name)).map(name => [name, `pypi:${name}==0`]);
      const { added, requiredBy } = await addPackages({ format: 'chronolog-env/v1', runtime: 'wasm-os', packages: { ...pythonPackages, ...Object.fromEntries(own) } }, specs).catch(restated);
      return { ...await lockEnv({ format: 'chronolog-env/v1', runtime: 'wasm-os', packages: added, requiredBy }, lockOptions).catch(restated), requiredBy };
    },
    lockManifest: async manifest => (await osEnv()).lockEnv(await withVersions(manifest).catch(restated), lockOptions).catch(restated),
    async runApproved({ id, name, domain }) {
      const { requestedPackages, runApproved } = await osRootRun();
      const first = await runApproved(session, { id, name, domain, sudo: 'sudo' });
      if (first.code !== 'CONTENT_UNAVAILABLE') return first;
      const request = /** @type {{ argv: string[] } | null} */ (await session.query('sudo', { query: 'get', arguments: { id } }));
      return runApproved(session, { id, name, domain, sudo: 'sudo', provide: () => provide(requestedPackages(request?.argv ?? [])) });
    },
  };
}
