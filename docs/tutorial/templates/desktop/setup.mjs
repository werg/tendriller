import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installSandboxBuilder, installTendrillerSdkPackage } from '@tendriller/core/sandbox-build';
import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { openNativePage } from '@tendriller/kit/native-page';
import {
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { definition, imports, topics } from './domain.mjs';

const OS_NAME = 'desktop';
const require = createRequire(import.meta.url);

function resolveWasmOsDir() {
  const candidates = [
    resolve(import.meta.dirname, 'wasm-os'),
    resolve(import.meta.dirname, '../../templates/commons/wasm-os'),
    resolve(import.meta.dirname, '../commons/wasm-os'),
    resolve(import.meta.dirname, '../../node_modules/@tendriller/kit/templates/commons/wasm-os'),
    process.env.TENDRIL_SANDBOX_ROOT ? resolve(process.env.TENDRIL_SANDBOX_ROOT, 'packages/wasm-os') : null,
  ].filter(Boolean);
  try {
    candidates.push(dirname(require.resolve('@chronolog/wasm-os/package.json')));
  } catch {}
  for (const dir of candidates) {
    if (existsSync(join(dir, 'src/os.mjs'))) return dir;
  }
  throw Object.assign(new Error('Could not locate @chronolog/wasm-os runtime for Desktop setup.'), { code: 'desktop_wasm_os_missing' });
}

function readInteractiveBundle(artifactsDir, name) {
  const wasmPath = resolve(artifactsDir, `${name}.continuation.wasm`);
  const jsonPath = resolve(artifactsDir, `${name}.continuation.json`);
  if (!existsSync(wasmPath) || !existsSync(jsonPath)) return null;
  const manifest = JSON.parse(readFileSync(jsonPath, 'utf8'));
  return { ...manifest, bytes: new Uint8Array(readFileSync(wasmPath)) };
}

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpDesktop(context);
  return { ...prepared, ...data };
}

async function setUpDesktop(context) {
  const wasmOsDir = resolveWasmOsDir();
  const artifactsDir = join(wasmOsDir, 'artifacts');
  const { createOs, osTopic } = await import(pathToFileURL(join(wasmOsDir, 'src/os.mjs')).href);
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    // Seed /shared & starter workspace files
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: '/shared' } }).catch(() => null))) {
      await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/shared' } })).materialized();
    }
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: '/shared/README.md' } }).catch(() => null))) {
      await (await app.write('vfs', 'writeFile', {
        command: 'writeFile',
        arguments: {
          path: '/shared/README.md',
          text: '# Chronolog Desktop\n\nWelcome! Try opening a Shell, Interactive TUI, or Multiplayer Canvas window.\nEvery shared window can be O(1) CoW forked into its own live process!\n',
          mediaType: 'text/markdown',
        },
      })).materialized();
    }

    // 1. Bind svelte Wasm OS (`os/desktop`) + pre-install `/pkg/tendril-build` & `/pkg/tendriller-sdk`
    const topic = osTopic(OS_NAME);
    if (!app.session.authority?.latest().registers.bindings?.has(topic)) {
      await createOs(app, { name: OS_NAME, domain: 'os', drive: 'vfs' });
    }
    const builderPath = resolve(artifactsDir, 'tendril-build.wasm');
    if (existsSync(builderPath)) {
      await installSandboxBuilder(app, {
        topic,
        domain: 'os',
        wasmBytes: new Uint8Array(readFileSync(builderPath)),
      });
      const st = await app.query(topic, null).catch(() => null);
      if (!st?.packages?.['tendriller-sdk']) {
        await installTendrillerSdkPackage(app, { topic, domain: 'os', baseUrl: '/_tendril/sdk' });
      }
    }

    // 2. Bind `procs` (`chronolog/proc-tree`) with pre-compiled interactive Wasm apps (`tui-repl`, `canvas-paint`)
    const std = await seedStandardModules(app.cas);
    const descriptors = [];
    const registeredApps = [];
    for (const [name, kind] of [['tui-repl', 'tui'], ['canvas-paint', 'canvas']]) {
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
