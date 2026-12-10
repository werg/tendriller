import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';
import { LIVE_DIR } from './live.mjs';

const COMMONS_MACHINE = 'commons';

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  await setUpMachine(context);
  return { ...prepared, ...data };
}

/**
 * The commons machine, set up once with the page: a Linux image booted headless (no framebuffer in
 * its checkpoint) and `vm/commons` bound from it in the drive's domain, its users taken only with
 * a home (`claimedAccounts`). Nothing runs it afterwards: each command's submitter runs it in
 * their own tab (`derive: 'submitters'`). The image is built here from chronolog-os
 * (`TENDRIL_SANDBOX_ROOT`, `../chronolog-os` or `~/chronolog-os`).
 */
async function setUpMachine(context) {
  const osRoot = [process.env.TENDRIL_SANDBOX_ROOT, resolve(process.cwd(), '../chronolog-os'), resolve(homedir(), 'chronolog-os')]
    .filter(Boolean).find(d => existsSync(join(d, 'packages/vm/src/machines.mjs')));
  if (!osRoot) throw Object.assign(Error('The commons builds its Linux image from chronolog-os: set TENDRIL_SANDBOX_ROOT to a chronolog-os checkout.'), { code: 'commons_needs_chronolog_os' });
  const load = path => import(pathToFileURL(join(osRoot, path)).href);
  const [{ createMachine, machineTopic }, { TendrilMachine }] = await Promise.all([load('packages/vm/src/machines.mjs'), load('packages/sandbox/src/machine.mjs')]);
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    await installLiveMachine(app, load, osRoot);
    if (app.session.authority?.latest().registers.bindings?.has(machineTopic(COMMONS_MACHINE))) return;
    // /shared exists from the start, so everyone can cd there
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: '/shared' } }).catch(() => null))) {
      await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/shared' } })).materialized();
    }
    const image = new TendrilMachine({ id: 'commons-image', app, vfsTopic: 'vfs', display: false });
    let checkpointRoot;
    try {
      await image.start({ captureGolden: true });
      ({ checkpointRoot } = await image.checkpoint({ label: 'commons-image' }));
    } finally {
      await image.close().catch(() => {});
    }
    await createMachine(app, { name: COMMONS_MACHINE, checkpointRoot, domain: 'os', drive: 'vfs', claimedAccounts: true });
    await app.sync();
  } finally {
    await owner.close();
  }
}

const CHUNK_BYTES = 192 * 1024;

/**
 * The live machine's code and emulator, on the drive under /system/live (administrators' files):
 * each tab loads them from there to run the commons image itself (`live.mjs`). Bundled here with
 * this install's esbuild from chronolog-os's sources.
 */
async function installLiveMachine(app, load, osRoot) {
  const require = createRequire(import.meta.url);
  const esbuild = await import('esbuild');
  const nodeModules = dirname(dirname(require.resolve('esbuild/package.json')));
  const { bundleLiveMachine } = await load('packages/sandbox/src/browser/bundle.mjs');
  const { js, wasm } = await bundleLiveMachine({ esbuild: esbuild.default ?? esbuild, nodePaths: [nodeModules, join(osRoot, 'node_modules')] });
  const write = async (command, args) => {
    const op = await app.write('vfs', command, { command, arguments: args });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw Object.assign(Error(`${command} ${args.path}: ${done.rejectionCode}`), { code: 'commons_live_install_failed' });
  };
  for (const dir of ['/system', LIVE_DIR]) {
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: dir } }).catch(() => null))) await write('mkdir', { path: dir });
  }
  for (const [name, bytes] of [['machine.js', new TextEncoder().encode(js)], ['reactor.wasm', wasm]]) {
    const path = `${LIVE_DIR}/${name}`;
    for (let offset = 0; offset < bytes.byteLength || offset === 0; offset += CHUNK_BYTES) {
      const base64 = Buffer.from(bytes.subarray(offset, offset + CHUNK_BYTES)).toString('base64');
      await write(offset === 0 ? 'writeFile' : 'append', { path, base64, ...(offset === 0 ? { mode: 0o644 } : {}) });
      if (bytes.byteLength === 0) break;
    }
  }
}
