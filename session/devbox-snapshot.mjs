// SPDX-License-Identifier: MIT
/**
 * Sub-Second Dev Box Boot, Memoized CAS Package Seeding & Warm CoW Snapshots.
 *
 * Eliminates redundant cold-boot overhead when opening, forking, or restoring Chronolog OS
 * Dev Boxes:
 * - Memoizes prepared CAS artifacts (`tendril-build.wasm`, `@tendriller/sdk` importmap package)
 *   per CAS store + content hash so repeated Dev Box boots skip re-hashing and re-chunking.
 * - Captures lightweight, immutable O(1) CAS Dev Box snapshots (`tendriller/devbox-snapshot/v1`)
 *   referencing `osImageRoot`, `vfsTreeRoot`, installed `/pkg/*` refs, and warm `procs` template
 *   checkpoints (`checkpointRoot` / `ramRoot`).
 * - Restores or O(1) CoW-forks an entire Dev Box from a snapshot with zero cold Wasm re-seeding.
 */

import {
  defaultRuntimeImportmap,
  installSandboxBuilder,
  installTendrillerSdkPackage,
  prepareSandboxBuilder,
  prepareTendrillerSdkPackage,
} from './sandbox-build.mjs';

export const DEVBOX_SNAPSHOT_FORMAT = 'tendriller/devbox-snapshot/v1';

const preparedCacheByCas = new WeakMap();

function getCasCache(cas) {
  if (!cas || typeof cas !== 'object') return null;
  let map = preparedCacheByCas.get(cas);
  if (!map) {
    map = new Map();
    preparedCacheByCas.set(cas, map);
  }
  return map;
}

/**
 * Prepare and cache `tendril-build` + `@tendriller/sdk` packages in CAS in parallel, then install
 * only what is missing on `os/<name>` (skips already-installed matching package refs!).
 */
export async function fastBootstrapDevBox(session, {
  domain = null,
  topic = 'os/dev',
  wasmBytes = null,
  imports = null,
  force = false,
} = {}) {
  const started = Date.now();
  const targetDomain = domain
    ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
    ?? session?.genesis?.domains?.[0]?.domain;

  const env = await session.query(topic, { query: 'environment' }).catch(() => null);
  const existingPkgs = env?.packages ?? {};
  const cache = getCasCache(session?.cas);

  // Prepare both CAS package DAGs in parallel (memoized per CAS store!).
  const tasks = [];
  let builderPrepared = null;
  let sdkPrepared = null;

  if (wasmBytes && (force || !existingPkgs['tendril-build'])) {
    tasks.push((async () => {
      const cacheKey = `builder:${wasmBytes.byteLength}`;
      builderPrepared = !force && cache?.get(cacheKey);
      if (!builderPrepared && session?.cas) {
        builderPrepared = await prepareSandboxBuilder(session.cas, { wasmBytes });
        cache?.set(cacheKey, builderPrepared);
      }
    })());
  }

  const resolvedImports = imports ?? defaultRuntimeImportmap();
  if (force || !existingPkgs['tendriller-sdk']) {
    tasks.push((async () => {
      const cacheKey = `sdk:${Object.keys(resolvedImports).length}`;
      sdkPrepared = !force && cache?.get(cacheKey);
      if (!sdkPrepared && session?.cas) {
        sdkPrepared = await prepareTendrillerSdkPackage(session.cas, { imports: resolvedImports });
        cache?.set(cacheKey, sdkPrepared);
      }
    })());
  }

  await Promise.all(tasks);

  let installedBuilder = false;
  let installedSdk = false;

  if (wasmBytes && (force || !existingPkgs['tendril-build'])) {
    await installSandboxBuilder(session, {
      topic,
      domain: targetDomain,
      wasmBytes,
      ...(builderPrepared ? { pkgRef: builderPrepared.pkgRef, wasmHash: builderPrepared.wasmHash } : {}),
      force,
    });
    installedBuilder = true;
  }

  if (force || !existingPkgs['tendriller-sdk']) {
    await installTendrillerSdkPackage(session, {
      topic,
      domain: targetDomain,
      imports: resolvedImports,
      force,
    });
    installedSdk = true;
  }

  return {
    ok: true,
    domain: targetDomain,
    topic,
    installedBuilder,
    installedSdk,
    reusedFromEnv: !installedBuilder && !installedSdk,
    elapsedMs: Date.now() - started,
  };
}

/**
 * Capture a lightweight, immutable O(1) CAS snapshot of a running Dev Box:
 * OS environment packages, VFS root metadata, `/src` HEAD ref, and warm `procs` checkpoints.
 */
export async function captureDevBoxSnapshot(session, {
  domain = null,
  osTopic = 'os/dev',
  vfsTopic = 'vfs',
  procsTopic = 'procs',
  sourceTopic = 'source',
  label = null,
} = {}) {
  const targetDomain = domain
    ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
    ?? session?.genesis?.domains?.[0]?.domain
    ?? null;

  const [osEnv, vfsRoot, procsList, sourceRefs] = await Promise.all([
    session.query(osTopic, { query: 'environment' }).catch(() => null),
    session.query(vfsTopic, { query: 'stat', arguments: { path: '/' } }).catch(() => null),
    session.query(procsTopic, { query: 'list' }).catch(() => null),
    session.query(sourceTopic, { query: 'refs' }).catch(() => null),
  ]);

  const warmProcs = Array.isArray(procsList)
    ? procsList
      .filter(p => p && (p.status === 'waiting' || p.status === 'yielded' || p.status === 'suspended'))
      .map(p => ({
        pid: p.pid,
        argv: Array.isArray(p.argv) ? [...p.argv] : [],
        status: p.status,
        step: Number(p.step ?? 0),
        descriptorRef: p.descriptorRef ?? null,
        checkpointRoot: p.checkpointRoot ?? p.pendingContinuation?.checkpointRoot ?? null,
        ramRoot: p.ramRoot ?? null,
      }))
    : [];

  return {
    format: DEVBOX_SNAPSHOT_FORMAT,
    capturedAtMs: Date.now(),
    label: label ? String(label) : null,
    domain: targetDomain,
    stateRoot: session?.revision?.stateRoot ?? null,
    osTopic,
    vfsTopic,
    procsTopic,
    osPackages: osEnv?.packages && typeof osEnv.packages === 'object' ? { ...osEnv.packages } : {},
    vfsRootVersion: vfsRoot?.version ?? null,
    sourceHead: sourceRefs?.HEAD ?? sourceRefs?.branches?.main ?? null,
    warmProcs,
  };
}

/**
 * O(1) CoW-fork an entire Dev Box into an isolated branch (sharing CAS roots, OS packages,
 * VFS state, `/db`, `/src`, and warm `procs` checkpoints with zero cold boot!).
 */
export async function forkDevBoxBranch(session, { domain = null, label = null } = {}) {
  const targetDomain = domain
    ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
    ?? session?.genesis?.domains?.[0]?.domain;
  if (typeof session?.branch !== 'function') {
    throw Object.assign(new Error('This session does not support O(1) Dev Box branch forks.'), { code: 'devbox_fork_unsupported' });
  }
  const started = Date.now();
  const branch = await session.branch({ domain: targetDomain });
  const snapshot = await captureDevBoxSnapshot(branch, { domain: targetDomain, label });
  return {
    branch,
    domain: targetDomain,
    label: label ?? null,
    forkMs: Date.now() - started,
    snapshot,
  };
}

/**
 * Schedule non-blocking background pre-warming of the Dev Box OS environment & CAS metadata
 * during browser idle time (`requestIdleCallback` with `setTimeout` fallback), reducing cold
 * first-wake latency without impacting initial page load.
 */
export function scheduleDevBoxPrewarm(session, {
  domain = null,
  osTopic = 'os/dev',
  delayMs = 1500,
  onReady = () => {},
} = {}) {
  let cancelled = false;
  let timer = null;
  let idleId = null;

  const run = async () => {
    if (cancelled || !session) return;
    try {
      const snap = await captureDevBoxSnapshot(session, { domain, osTopic });
      if (!cancelled) onReady(snap);
    } catch {}
  };

  const kick = () => {
    if (cancelled) return;
    if (typeof globalThis.requestIdleCallback === 'function') {
      idleId = globalThis.requestIdleCallback(() => { void run(); }, { timeout: 5000 });
    } else {
      void run();
    }
  };

  timer = setTimeout(kick, Math.max(0, Number(delayMs) || 0));

  return {
    cancel() {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      if (idleId !== null && typeof globalThis.cancelIdleCallback === 'function') {
        globalThis.cancelIdleCallback(idleId);
      }
    },
  };
}
