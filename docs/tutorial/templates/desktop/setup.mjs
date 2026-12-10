import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installSandboxBuilder, installTendrillerSdkPackage } from '@tendriller/core/sandbox-build';
import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { openNativePage } from '@tendriller/kit/native-page';
import {
  casRef,
  putBlobDag,
  putPackageDag,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { definition, imports, topics } from './domain.mjs';

const require = createRequire(import.meta.url);

function resolveWasmOsDir() {
  const candidates = [
    join(import.meta.dirname, 'wasm-os'),
    join(import.meta.dirname, '../commons/wasm-os'),
    join(import.meta.dirname, '../../templates/commons/wasm-os'),
    process.env.TENDRIL_SANDBOX_ROOT ? join(process.env.TENDRIL_SANDBOX_ROOT, 'packages/wasm-os') : null,
  ].filter(Boolean);
  for (const pkg of ['@tendriller/kit/package.json', '@chronolog/wasm-os/package.json']) {
    try {
      const p = dirname(require.resolve(pkg));
      candidates.push(pkg.includes('kit') ? join(p, 'templates/commons/wasm-os') : p);
    } catch {}
  }
  candidates.push(resolve(import.meta.dirname, '../../../../../chronolog-os/packages/wasm-os'));
  for (const dir of candidates) {
    if (existsSync(join(dir, 'artifacts/chronolog-shell.wasm')) && existsSync(join(dir, 'src/os.mjs'))) {
      return dir;
    }
  }
  throw new Error('Could not locate chronolog-os/packages/wasm-os artifacts.');
}

function readInteractiveBundle(artifactsDir, name) {
  const wasmPath = join(artifactsDir, `${name}.continuation.wasm`);
  const jsonPath = join(artifactsDir, `${name}.continuation.json`);
  if (!existsSync(wasmPath) || !existsSync(jsonPath)) return null;
  const manifest = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const bytes = new Uint8Array(readFileSync(wasmPath));
  return { ...manifest, bytes };
}

async function installWasiToolPkg(app, { topic, pkgName, wasmPath, description }) {
  if (!existsSync(wasmPath)) return;
  const state = await app.query(topic, null).catch(() => null);
  if (state?.packages?.[pkgName]) return;
  const bytes = new Uint8Array(readFileSync(wasmPath));
  const entry = `${pkgName}.wasm`;
  const { hash } = await putBlobDag(app.cas, bytes, 'public');
  const pkg = await putPackageDag(app.cas, {
    name: `@chronolog/${pkgName}`,
    version: '0.2.0',
    runtime: 'wasi-proc-v3',
    exports: { '.': entry },
    fileRefs: { [entry]: casRef(hash) },
    wasm: { entry, abi: 'wasi-proc-v3' },
    tool: { bin: { [pkgName]: entry }, description },
  }, 'public');
  const op = await app.submit({
    domain: 'os',
    operationId: `pkg.${pkgName}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'installPackage', input: { name: pkgName, ref: pkg.ref } }],
  });
  await op.materialized();
}

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpDesktop(context);
  return { ...prepared, ...data };
}

async function setUpDesktop(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    const wasmOsDir = resolveWasmOsDir();
    const artifactsDir = join(wasmOsDir, 'artifacts');
    const { createOs, osTopic } = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);

    // 1. Seed starter workspace directories and files on `/mnt` (`vfs`)
    for (const dir of ['/shared', '/shared/app', '/shared/assets']) {
      if (!(await app.query('vfs', { query: 'stat', arguments: { path: dir } }).catch(() => null))) {
        await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: dir } })).materialized().catch(() => {});
      }
    }
    const starterIndex = '<!doctype html><html><body style="margin:0;padding:12px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif"><div id="app">Loading…</div><script type="module" src="./page.mjs"></script></body></html>';
    const starterPage = [
      ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
      'const label: string = "Hello from Desktop Oxc Wasm!";',
      'const el = document.getElementById("app") ?? document.body;',
      'el.innerHTML = `<h2 style="margin:0;font-family:sans-serif;color:#0f172a">${label} (liveView=${typeof createLiveView})</h2><p style="margin:6px 0 0;color:#475569;font-size:13px">Version 1 · editable live by humans and agents.</p>`;',
    ].join('\n');
    const starterManifest = JSON.stringify({ entry: 'page.tsx', html: 'index.html' }, null, 2);
    const starterCsv = [
      'region,product,revenue,units',
      'NA,Wasm Edge,4200,35',
      'EU,Wasm Edge,3600,30',
      'APAC,Sync Log,5100,51',
      'NA,Sync Log,2900,29',
      'EU,CAS Vault,4700,19',
      'APAC,CAS Vault,3100,14',
    ].join('\n') + '\n';
    const starterNotes = '# Chronolog Workspace Notes\nEdit collaboratively in tui-edit or Agent Studio.\n';
    for (const [path, text, mediaType] of [
      ['/shared/app/index.html', starterIndex, 'text/html'],
      ['/shared/app/page.tsx', starterPage, 'text/plain'],
      ['/shared/app/tendril.json', starterManifest, 'application/json'],
      ['/shared/sales.csv', starterCsv, 'text/csv'],
      ['/shared/notes.txt', starterNotes, 'text/plain'],
    ]) {
      const existing = await app.query('vfs', { query: 'stat', arguments: { path } }).catch(() => null);
      if (!existing) {
        await (await app.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path, text, mediaType } })).materialized();
      }
    }

    // 2. Bind `os/desktop` (`@chronolog/wasm-os`) + core `/pkg/*` Wasm tools
    const topic = osTopic('desktop');
    if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
      await createOs(app, { name: 'desktop', domain: 'os', drive: 'vfs', claimedAccounts: false });
    }
    const tendrilBuildPath = join(artifactsDir, 'tendril-build.wasm');
    if (existsSync(tendrilBuildPath)) {
      await installSandboxBuilder(app, {
        topic,
        domain: 'os',
        wasmBytes: new Uint8Array(readFileSync(tendrilBuildPath)),
      });
      const osState = await app.query(topic, null).catch(() => null);
      if (!osState?.packages?.['tendriller-sdk']) {
        await installTendrillerSdkPackage(app, { topic, domain: 'os', baseUrl: '/_tendril/sdk' });
      }
    }
    for (const [pkgName, description] of [
      ['jq', 'jaq JSON processor (wasm32-wasip1)'],
      ['sqlite3', 'SQLite 3 CLI over /mnt VFS (wasm32-wasip1)'],
      ['rg', 'ripgrep fast recursive search (wasm32-wasip1)'],
      ['fd', 'fd fast file finder (wasm32-wasip1)'],
    ]) {
      await installWasiToolPkg(app, { topic, pkgName, wasmPath: join(artifactsDir, `${pkgName}.wasm`), description });
    }

    // 3. Bind `procs` (`chronolog/proc-tree`) with all 5 pre-compiled interactive Wasm apps
    const std = await seedStandardModules(app.cas);
    const descriptors = [];
    const registeredApps = [];
    for (const [name, kind] of [
      ['tui-repl', 'tui'],
      ['tui-edit', 'tui'],
      ['canvas-paint', 'canvas'],
      ['data-explorer', 'view'],
      ['life-sim', 'canvas'],
    ]) {
      const prog = readInteractiveBundle(artifactsDir, name);
      if (!prog) continue;
      const progRef = await putWasmContinuationProgram(app.cas, prog, 'public');
      const descRef = await putWasiProcV3Descriptor(app.cas, {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
        profile: WASI_PROC_V3_PROFILE,
        program: progRef,
        maxMemoryBytes: 4 * 1024 * 1024,
        maxFuel: 5_000_000,
      });
      descriptors.push(descRef);
      registeredApps.push({ name, kind, descriptorRef: descRef });
    }
    if (descriptors.length > 0 && !app.session.authority?.latest().registers.bindings?.has('procs')) {
      const boundProcs = await app.session.bindTopic({
        domain: 'os',
        topic: 'procs',
        module: std['chronolog/proc-tree'],
        imports: std,
        config: { allowPublicWrite: true, derive: { descriptors } },
      });
      if (!boundProcs.ok) throw new Error(`DESKTOP_PROCS_BIND_FAILED:${boundProcs.code ?? 'refused'}`);
    }
    for (const reg of registeredApps) {
      await (await app.write('wm', 'registerApp', { command: 'registerApp', arguments: reg })).materialized();
    }
    await app.sync();
  } finally {
    await owner.close();
  }
}
