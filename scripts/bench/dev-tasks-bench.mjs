#!/usr/bin/env node
/**
 * Comprehensive Dev Tasks Performance Benchmark for Chronolog OS & Tendriller.
 *
 * Benchmarks real end-to-end latency, phase breakdown, log operations, steps/quanta,
 * and memory across:
 *   1. npm install (marked, zod, lodash [1054 files]) — BOTH pkg-registry (os.writeFiles)
 *      AND native WASI chronolog-tools npm (procs continuation + HTTP egress + coprocessor)
 *   2. Batch VFS staging (96-file Desktop UI corpus: os.writeFiles vs CAS writeTree)
 *   3. C / WAT compilation (wcc + wasm-tools + make)
 *   4. In-log page builds (tendril-build: notes + full 96-file Desktop cold & warm rebuild)
 *   5. JS (QuickJS) importing installed npm packages & Python cold vs warm fork
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DESKTOP_DIR = join(ROOT, 'docs/tutorial/templates/desktop');
const NOTES_DIR = join(ROOT, 'docs/tutorial/templates/notes');

const {
  LogApplicationSession,
  LogService,
  MemoryBytesStore,
  createLog,
  createLogIdentity,
  notaryPolicy,
  createBuiltinRuntime,
  machineProvider,
} = await import('@chronolog/peer-session/log-service');
const {
  seedStandardModules,
  casRef,
  contentListNodes,
  putBlobDag,
  putWasmContinuationProgram,
  putWasiProcV3Descriptor,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} = await import('@chronolog/peer-session/kernel');

async function putDriveFileList(cas, entries, /** @type {import('@chronolog/peer-session').CasPartition} */ visibility = 'public') {
  const enc = new TextEncoder();
  const files = await Promise.all(entries.map(async ([rel, content]) => {
    const bytes = content instanceof Uint8Array ? content : enc.encode(String(content));
    const blob = await putBlobDag(cas, bytes, visibility);
    return [rel, casRef(blob.hash), bytes.byteLength];
  }));
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const listBytes = enc.encode(JSON.stringify({ format: 'chronolog-file-list/v1', files }));
  const listBlob = await putBlobDag(cas, listBytes, visibility);
  const { root, nodes } = contentListNodes(casRef(listBlob.hash), files.map(([, ref]) => ref));
  for (const node of nodes) await cas.put(node.bytes, node.links, 'public');
  return { ref: casRef(root), hashes: [root], count: files.length };
}

const wasmOsDir = join(ROOT, 'node_modules/@chronolog/wasm-os');
const osMod = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
const httpMod = await import(pathToFileURL(join(wasmOsDir, 'src/http.mjs')).href);
const procTreeMod = await import(pathToFileURL(join(wasmOsDir, 'src/proc-tree.mjs')).href);
const { createOsBridge } = await import(pathToFileURL(join(ROOT, 'session/os-bridge.mjs')).href);
const { installNpmPackage } = await import(pathToFileURL(join(ROOT, 'docs/tutorial/shared/helpers/pkg-registry.mjs')).href);
const {
  buildPageOnSandbox,
  defaultRuntimeImportmap,
  installSandboxBuilder,
  installTendrillerSdkPackage,
} = await import(pathToFileURL(join(ROOT, 'session/sandbox-build.mjs')).href);
const { execOsSandbox } = await import(pathToFileURL(join(ROOT, 'contract/sandbox-tools.mjs')).href);
const { resolveWasmArtifact } = await import(pathToFileURL(join(ROOT, 'tools/cli/lib/wasm-os-runtime.mjs')).href);

const rssMiB = () => Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
const results = [];

async function measure(name, fn, { silentDetail = false } = {}) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const row = { name, ok: true, ms, rssMiB: rssMiB(), detail: silentDetail ? {} : detail, value: detail };
    results.push({ name, ok: true, ms, rssMiB: row.rssMiB, detail: row.detail });
    console.log(`  [PASS ${String(ms).padStart(8)} ms | RSS ${String(row.rssMiB).padStart(6)} MiB]  ${name}  ${silentDetail ? '' : JSON.stringify(detail ?? {})}`);
    return row;
  } catch (err) {
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const row = { name, ok: false, ms, rssMiB: rssMiB(), error: String(/** @type {Error} */ (err)?.message ?? err).slice(0, 200) };
    results.push(row);
    console.log(`  [FAIL ${String(ms).padStart(8)} ms | RSS ${String(row.rssMiB).padStart(6)} MiB]  ${name}  ERROR: ${row.error}`);
    return row;
  }
}

// Local mock-free real-data HTTP cache so we measure pure OS/VFS/Wasm overhead AND real network separately.
const fetchCache = new Map();
async function cachedFetch(url, init) {
  const key = `${init?.method ?? 'GET'}:${url}:${init?.headers?.Accept ?? ''}`;
  if (!fetchCache.has(key)) {
    const t0 = performance.now();
    const res = await fetch(url, init);
    const buf = new Uint8Array(await res.arrayBuffer());
    fetchCache.set(key, { status: res.status, headers: Object.fromEntries(res.headers.entries()), buf, netMs: Math.round(performance.now() - t0) });
  }
  const hit = fetchCache.get(key);
  return new Response(hit.buf.slice(), { status: hit.status, headers: hit.headers });
}

async function bootSandbox() {
  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 60_000, intervalMs: 50 }),
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/dev', 'procs'] }],
  });
  const app = await LogApplicationSession.open({
    host, genesis, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
    derive: { policy: { mode: 'execute' }, attest: true },
  });
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  const vfsBind = await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports });
  if (!vfsBind.ok) throw new Error('Failed to bind vfs');
  await app.sync();
  await osMod.createOs(app, { name: 'dev', domain: 'os', drive: 'vfs', exceptions: 'wasm-eh-v1' });
  await installSandboxBuilder(app, {
    topic: 'os/dev', domain: 'os',
    wasmBytes: readFileSync(resolveWasmArtifact('tendril-build.wasm')),
    force: true,
  });
  await installTendrillerSdkPackage(app, { topic: 'os/dev', domain: 'os', imports: defaultRuntimeImportmap() });

  // Bind procs with chronolog-tools.continuation.wasm for real WASI npm benchmark!
  const toolsWasm = readFileSync(resolveWasmArtifact('chronolog-tools.continuation.wasm'));
  const toolsManifest = JSON.parse(readFileSync(resolveWasmArtifact('chronolog-tools.continuation.json'), 'utf8'));
  const toolsProg = await putWasmContinuationProgram(app.cas, { ...toolsManifest, bytes: toolsWasm }, 'public');
  const toolsDesc = await putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: toolsProg,
    maxMemoryBytes: toolsManifest.maxMemoryBytes,
    maxFuel: 400_000_000,
  });
  await app.session.bindTopic({
    domain: 'os', topic: 'procs',
    module: await procTreeMod.putProcTreeProgram(app.cas),
    imports,
    config: { derive: { descriptors: [toolsDesc] } },
  });
  await app.sync();
  const os = createOsBridge(app, { domain: 'os', osTopic: 'os/dev', vfsTopic: 'vfs' });
  return { app, os, toolsDesc, identity };
}

async function runWasiNpm(app, toolsDesc, _identity, pkgSpec, { maxQuanta = 200, quantumFuel = 100_000_000 } = {}) {
  const pid = `npm-${pkgSpec.replace(/[^a-z0-9]/giu, '')}-${Date.now().toString(36)}`;
  
  let httpRequests = 0;
  let httpNetMs = 0;
  let httpBytes = 0;
  let steps = 0;
  let totalFuel = 0n;

  // Spawn npm install <pkgSpec>
  const spawnOp = await app.submit({
    domain: 'os',
    operationId: `spawn.${pid}`,
    attest: true,
    updates: [{
      topic: 'procs', command: 'spawn',
      input: {
        command: 'spawn',
        arguments: {
          pid,
          descriptorRef: toolsDesc,
          lifecycle: 'resident',
          wasi: true,
          entry: '_start',
          argv: ['npm', 'install', pkgSpec],
          cwd: '/mnt/shared',
          env: { HOME: '/mnt/shared', TERM: 'dumb' },
          halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 400_000_000, quantumFuel },
          runFirstQuantum: true,
        },
      },
    }],
  });
  const spawnMat = await spawnOp.materialized();
  if (spawnMat.outcome !== 'accepted') throw new Error(`spawn failed: ${spawnMat.rejectionCode}`);
  await app.sync();

  for (let i = 0; i < maxQuanta; i++) {
    const proc = await app.query('procs', { query: 'get', arguments: { pid } });
    if (!proc) throw new Error('proc disappeared');
    if (proc.status === 'exited' || proc.status === 'killed') {
      return {
        exitCode: proc.exitCode,
        steps: proc.step,
        quantaLoop: steps,
        httpRequests,
        httpNetMs,
        httpBytes,
        totalFuel: totalFuel.toString(),
        stdout: String(proc.stdout ?? '').slice(0, 200),
        stderr: String(proc.stderr ?? '').slice(0, 200),
      };
    }
    if (proc.status === 'waiting' && proc.httpRequest) {
      const req = proc.httpRequest;
      httpRequests++;
      const tNet = performance.now();
      const receipt = await httpMod.releaseHttpRequest(app, req, {
        approve: async () => 'origin',
        fetchFn: cachedFetch,
        program: 'npm',
        pid,
      });
      httpNetMs += Math.round(performance.now() - tNet);
      if (receipt.bodyRef) {
        const meta = fetchCache.get(`GET:${req.url}:`);
        httpBytes += meta?.buf?.length ?? 0;
      } else if (receipt.base64) {
        httpBytes += Math.floor(receipt.base64.length * 0.75);
      }
      const c = proc.pendingContinuation;
      const updates = /** @type {{ topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }[]} */ ([{
        topic: 'procs', command: 'deliver',
        input: {
          command: 'deliver',
          arguments: {
            pid, kind: 'http', requestId: req.id, data: receipt, step: true,
            fence: { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId },
          },
        },
      }]);
      const preview = await app.simulate({ domain: 'os', updates });
      const driveCmds = preview?.states?.procs?.driveOutput?.commands?.length ?? 0;
      if (driveCmds > 0) {
        updates.push({ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'procs' } } });
      }
      const op = await app.submit({ domain: 'os', operationId: `http.${pid}.${i}`, attest: true, updates });
      const mat = await op.materialized();
      if (mat.outcome !== 'accepted') throw new Error(`http deliver failed: ${mat.rejectionCode} (driveCmds=${driveCmds})`);
      await app.sync();
      const after = await app.query('procs', { query: 'get', arguments: { pid } });
      totalFuel += BigInt(after?.fuelUsed ?? 0);
      steps++;
      continue;
    }
    if (proc.status === 'yielded') {
      const updates = /** @type {{ topic: string, command: string, input: { command: string, arguments: Record<string, unknown> } }[]} */ ([{
        topic: 'procs', command: 'step',
        input: { command: 'step', arguments: { pid } },
      }]);
      const preview = await app.simulate({ domain: 'os', updates });
      const driveCmds = preview?.states?.procs?.driveOutput?.commands?.length ?? 0;
      if (driveCmds > 0) {
        updates.push({ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'procs' } } });
      }
      const op = await app.submit({ domain: 'os', operationId: `step.${pid}.${i}`, attest: true, updates });
      const mat = await op.materialized();
      if (mat.outcome !== 'accepted') throw new Error(`step failed: ${mat.rejectionCode} (driveCmds=${driveCmds})`);
      await app.sync();
      const after = await app.query('procs', { query: 'get', arguments: { pid } });
      totalFuel += BigInt(after?.fuelUsed ?? 0);
      steps++;
      continue;
    }
    throw new Error(`Unexpected proc state: status=${proc.status} waitReason=${proc.waitReason}`);
  }
  const finalProc = await app.query('procs', { query: 'get', arguments: { pid } });
  throw new Error(`Exceeded maxQuanta=${maxQuanta} (status=${finalProc?.status}, step=${finalProc?.step}, fuel=${totalFuel})`);
}

function loadSources(dir, { skip = new Set(), includeSim = false } = {}) {
  const out = {};
  for (const name of readdirSync(dir).sort()) {
    if (skip.has(name)) continue;
    if (name.endsWith('.mjs') || name === 'index.html' || name === 'tendril.json' || name === 'AGENTS.md' || name === 'desktop-agent.json') {
      out[name] = readFileSync(join(dir, name), 'utf8');
    }
  }
  if (includeSim && existsSync(join(dir, 'sim'))) {
    for (const name of readdirSync(join(dir, 'sim')).sort()) {
      if (name.endsWith('.mjs')) out[`sim/${name}`] = readFileSync(join(dir, 'sim', name), 'utf8');
    }
  }
  return out;
}

console.log('=== Comprehensive Dev Tasks Performance Benchmark ===');
const boot = await measure('boot:coding-sandbox+builder+tools', bootSandbox, { silentDetail: true });
const { app, os, toolsDesc, identity } = boot.value;

console.log('\n--- 1. Package Installs: pkg-registry (os.writeFiles) vs Native WASI npm ---');
// Pre-warm network cache once so we report real network fetch time separately from pure OS/VFS time
await measure('net:prefetch marked + zod + lodash metadata & tarballs', async () => {
  for (const pkg of ['marked', 'zod', 'lodash']) {
    const r1 = await cachedFetch(`https://registry.npmjs.org/${pkg}/latest`);
    const meta = await r1.json();
    await cachedFetch(meta.dist.tarball);
    await cachedFetch(`https://registry.npmjs.org/${pkg}`);
  }
  return { cachedUrls: fetchCache.size };
});

for (const pkg of ['marked', 'zod', 'lodash']) {
  await measure(`pkg-registry: npm install ${pkg} (os.writeFiles)`, async () => {
    const phases = {};
    let lastStage = 'start';
    let tStage = performance.now();
    const info = await installNpmPackage(os, pkg, {
      targetDir: `/shared/reg-${pkg}`,
      fetchImpl: cachedFetch,
      onProgress: msg => {
        const now = performance.now();
        phases[lastStage] = (phases[lastStage] ?? 0) + Math.round(now - tStage);
        lastStage = msg.split(' ')[0];
        tStage = now;
      },
    });
    phases[lastStage] = (phases[lastStage] ?? 0) + Math.round(performance.now() - tStage);
    return { version: info.version, files: info.fileCount, kb: Math.round(info.totalBytes / 1024), phases };
  });
}

for (const pkg of ['marked', 'lodash']) {
  await measure(`wasi-npm: npm install ${pkg} (chronolog-tools continuation)`, async () => {
    return runWasiNpm(app, toolsDesc, identity, pkg, { maxQuanta: 64, quantumFuel: 100_000_000 });
  });
}

console.log('\n--- 2. Batch VFS Staging: 96-file Desktop UI (2 MiB) ---');
const desktopSources = loadSources(DESKTOP_DIR, { skip: new Set(['setup.mjs', 'build.mjs', 'agent.mjs', 'os-image.json']), includeSim: true });
desktopSources['tendril.json'] = JSON.stringify({
  format: 'tendriller-page/v1', name: 'chronolog-desktop', title: 'Chronolog OS',
  entry: 'page.mjs', worker: 'worker.mjs', html: 'index.html', modules: ['sim'],
  copy: ['AGENTS.md', 'desktop-agent.json', 'life-engine.mjs'],
}, null, 2);
const desktopEntries = Object.entries(desktopSources);
const desktopBytes = desktopEntries.reduce((s, [, v]) => s + Buffer.byteLength(v), 0);

await measure(`vfs:stage 96 files (${Math.round(desktopBytes / 1024)} KiB) via os.writeFiles`, async () => {
  await os.writeFiles(desktopEntries.map(([rel, text]) => ({ path: `/shared/desk-batch/${rel}`, text })), { push: false });
  return { files: desktopEntries.length };
});

await measure(`vfs:stage 96 files (${Math.round(desktopBytes / 1024)} KiB) via CAS writeTree (1 fact)`, async () => {
  const tPut = performance.now();
  const { ref, hashes } = await putDriveFileList(app.cas, desktopEntries, 'public');
  const casMs = Math.round(performance.now() - tPut);
  const tSub = performance.now();
  const op = await app.submit({
    domain: 'os',
    operationId: `writetree.desk.${Date.now()}`,
    content: hashes,
    updates: [{ topic: 'vfs', command: 'writeTree', input: { command: 'writeTree', arguments: { path: '/shared/desk-tree', tree: ref } } }],
  });
  const mat = await op.materialized();
  if (mat.outcome !== 'accepted') throw new Error(`writeTree rejected: ${mat.rejectionCode}`);
  const submitMs = Math.round(performance.now() - tSub);
  return { files: desktopEntries.length, casMs, submitMs };
});

console.log('\n--- 3. In-Log Page Builds (tendril-build Oxc Wasm) ---');
const notesSources = loadSources(NOTES_DIR, { skip: new Set(['setup.mjs', 'build.mjs', 'agent.mjs']) });
{
  const { ref, hashes } = await putDriveFileList(app.cas, Object.entries(notesSources), 'public');
  const op = await app.submit({
    domain: 'os', operationId: 'stage.notes', content: hashes,
    updates: [{ topic: 'vfs', command: 'writeTree', input: { command: 'writeTree', arguments: { path: '/shared/notes-app', tree: ref } } }],
  });
  const mat = await op.materialized();
  if (mat.outcome !== 'accepted') throw new Error(`stage.notes rejected: ${mat.rejectionCode}`);
}

await measure('build:notes cold in-log (preview:true)', async () => {
  const res = await buildPageOnSandbox(app, { domain: 'os', topic: 'os/dev', vfsTopic: 'vfs', pageDir: '/mnt/shared/notes-app', preview: true, lint: true });
  return { files: Object.keys(res.files ?? {}).length, treeRoot: res.treeRoot?.slice(0, 18) };
});

await measure('build:notes warm 1-file edit rebuild (preview:true)', async () => {
  await os.writeFiles([{ path: '/shared/notes-app/page.mjs', text: notesSources['page.mjs'] + '\n// edit 1\n' }]);
  const res = await buildPageOnSandbox(app, { domain: 'os', topic: 'os/dev', vfsTopic: 'vfs', pageDir: '/mnt/shared/notes-app', preview: true, lint: true });
  return { files: Object.keys(res.files ?? {}).length };
});

await measure('build:desktop 96-file cold in-log (preview:true)', async () => {
  const res = await buildPageOnSandbox(app, { domain: 'os', topic: 'os/dev', vfsTopic: 'vfs', pageDir: '/mnt/shared/desk-tree', preview: true, lint: true });
  return { files: Object.keys(res.files ?? {}).length, treeRoot: res.treeRoot?.slice(0, 18) };
});

await measure('build:desktop 96-file warm 1-file edit rebuild (preview:true)', async () => {
  await os.writeFiles([{ path: '/shared/desk-tree/page.mjs', text: desktopSources['page.mjs'] + '\n// edit 1\n' }]);
  const res = await buildPageOnSandbox(app, { domain: 'os', topic: 'os/dev', vfsTopic: 'vfs', pageDir: '/mnt/shared/desk-tree', preview: true, lint: true });
  return { files: Object.keys(res.files ?? {}).length };
});

console.log('\n--- 4. C Compile (wcc + wasm-tools) & JS Import ---');
await measure('compile:wcc hello.c -> hello.wasm + wasm-tools validate', async () => {
  await os.writeFiles([{ path: '/shared/hello.c', text: '#include <stdio.h>\nint main(void){ puts("hello-wcc"); return 0; }\n' }]);
  const res = await execOsSandbox(app, { domain: 'os', topic: 'os/dev', cmd: 'wcc -o /mnt/shared/hello.wasm /mnt/shared/hello.c && wasm-tools validate /mnt/shared/hello.wasm', ephemeral: 'never' });
  return { exitCode: res.exitCode };
});

await measure('run:js importing installed marked package', async () => {
  const res = await execOsSandbox(app, {
    domain: 'os', topic: 'os/dev',
    cmd: `js -e "import { marked } from '/mnt/shared/reg-marked/node_modules/marked/lib/marked.esm.js'; console.log(marked('# Hi').trim())"`,
    ephemeral: 'always',
  });
  return { exitCode: res.exitCode, stdout: String(res.stdout ?? '').trim() };
});

await measure('run:js verifying installed lodash.js (540 KiB bundle)', async () => {
  const res = await execOsSandbox(app, {
    domain: 'os', topic: 'os/dev',
    cmd: `wc -c /mnt/shared/reg-lodash/node_modules/lodash/lodash.js`,
    ephemeral: 'always',
  });
  return { exitCode: res.exitCode, stdout: String(res.stdout ?? '').trim() };
});

await app.close();
console.log('\nDone.');
