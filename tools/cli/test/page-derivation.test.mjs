import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplicationSession, createLogGenesis, MemoryBytesStore, openApplicationDevice } from '@chronolog/peer-session';
import { ContentAddressedStore, decodeDerivationNode, parseCasRef } from '@chronolog/peer-session/kernel';
import { createSourceRepo } from '@tendriller/core/source';
import { buildPageDirectory, createPageBuildRunner, loadPageBuilder, pinnedPageBuild, preparePageBuild, runPreparedBuild } from '../lib/page-derivation.mjs';

// The pinned esbuild-wasm ships with @chronolog/pack.
const builder = await loadPageBuilder();

/** A workspace: a page with a local module, an npm package, a kit import, WASM and a lazy chunk. */
function workspace(root) {
  const page = join(root, 'pages', 'demo');
  mkdirSync(join(page, 'lib'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
  mkdirSync(join(root, 'shared', 'helpers'), { recursive: true });
  writeFileSync(join(page, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body></body></html>\n');
  writeFileSync(join(page, 'page.mjs'), "import { pad } from 'left-pad';\nimport { label } from './lib/label.mjs';\nimport wasm from './lib/tiny.wasm';\ndocument.title = pad(label, 8) + wasm;\nexport const later = () => import('./lib/lazy.mjs');\n");
  writeFileSync(join(page, 'lib', 'label.mjs'), "export const label = 'demo';\n");
  writeFileSync(join(page, 'lib', 'lazy.mjs'), "export const lazy = 42;\n");
  writeFileSync(join(page, 'lib', 'tiny.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  writeFileSync(join(page, 'worker.mjs'), "import { serve } from '@tendriller/kit/helpers/serve';\nserve();\n");
  writeFileSync(join(root, 'shared', 'helpers', 'serve.mjs'), 'export function serve() { globalThis.ready = true; }\n');
  writeFileSync(join(root, 'node_modules', 'left-pad', 'package.json'), '{"name":"left-pad","version":"1.0.0","main":"index.js"}\n');
  writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'exports.pad = (s, n) => String(s).padStart(n);\n');
  writeFileSync(join(root, 'package.json'), '{"name":"ws","private":true}\n');
  return page;
}

async function openPublicLog() {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({ privateLog: false, creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true } });
  return createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes });
}

const PAGE_FILES = ['index.html', 'page.mjs', 'worker.mjs', 'lib/label.mjs', 'lib/lazy.mjs', 'lib/tiny.wasm'];
const params = { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: { applicationId: 'a'.repeat(64), page_url: 'https://demo.example/' }, html: { params: { title: 'Demo' }, pageName: 'Demo' } };

/** Commit pages/demo of `root` on a fresh log, then run the pinned build and record its derivation. */
async function buildIn(root) {
  const page = workspace(root);
  const { readFileSync } = await import('node:fs');
  const commitFiles = new Map(PAGE_FILES.map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
  const session = await openPublicLog();
  const repo = createSourceRepo(session);
  const commit = await repo.commit({ files: Object.fromEntries(commitFiles), message: 'Demo', operationId: 'demo' });
  const build = await pinnedPageBuild({
    cas: session.cas, commitFiles, mode: 'bundle', params,
    collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') },
  });
  const { derivation, verifiable } = await repo.derivation({ ref: commit.commitSha, fn: build.fn, params: build.params, inputs: build.inputs });
  return { session, build, derivation, verifiable, commit };
}

/** Copy everything a verifier needs from `from` into a fresh store: the drv's link graph and the source tree. */
async function verifierCas(from, drvRef) {
  const to = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const copy = async hash => {
    if (to.hasSync(hash, 'public')) return;
    const node = await from.get(hash, 'public');
    for (const link of node.links) await copy(link);
    await to.put(node.bytes, node.links, 'public');
  };
  await copy(parseCasRef(drvRef));
  const drv = decodeDerivationNode((await from.get(parseCasRef(drvRef), 'public')).bytes);
  const walk = async hash => {
    await copy(hash);
    const { readBlobDag } = await import('@chronolog/peer-session/kernel');
    const tree = JSON.parse(new TextDecoder().decode(await readBlobDag(from, hash, 'public')));
    for (const [, mode, , ref] of tree.entries) mode === '40000' ? await walk(ref.hash) : await copy(ref.hash);
  };
  await walk(parseCasRef(drv.inputs.find(i => i.name === 'source').ref));
  return { cas: to, drv };
}

test('a page build from the same commit is byte-identical in another folder and re-derives from CAS alone', async () => {
  const a = mkdtempSync(join(tmpdir(), 'tendril-build-a-')), b = mkdtempSync(join(tmpdir(), 'other-place-'));
  const sessions = [];
  try {
    const first = await buildIn(a); sessions.push(first.session);
    const second = await buildIn(join(b, 'nested', 'workspace')); sessions.push(second.session);
    assert.equal(first.verifiable, true);
    assert.equal(first.build.treeRoot, second.build.treeRoot, 'identical treeRoot');
    assert.equal(first.derivation, second.derivation, 'identical drvRef');
    const files = [...first.build.files.keys()];
    for (const expected of ['index.html', 'page.mjs', 'worker.mjs', 'configuration.json', 'tendriller-boot.json']) assert.ok(files.includes(expected), expected);
    assert.ok(files.some(path => /^assets\/tiny-.*\.wasm$/u.test(path)), 'the WASM asset is emitted');
    assert.ok(files.some(path => path.startsWith('chunks/')), 'the lazy import is a chunk');
    assert.match(new TextDecoder().decode(first.build.files.get('index.html')), /modulepreload.*<title>Demo<\/title>/su);

    const { cas, drv } = await verifierCas(first.session.cas, first.derivation);
    assert.equal(drv.verifiable, true);
    assert.equal(drv.profile, 'wasi-cas-v1');
    const inputs = Object.fromEntries(drv.inputs.map(input => [input.name, input.ref]));
    const rederived = await createPageBuildRunner({ esbuild: builder.esbuild })(drv, inputs, cas, 'public');
    assert.equal(rederived, first.build.treeRoot, 'a verifier holding only CAS derives the published tree');

    // The session's own evaluator runs the same runner.
    const evaluated = await first.session.evaluateDerivation(first.derivation, { skipMirror: true, skipMemo: true, wasiRunners: { [first.build.fn]: createPageBuildRunner({ esbuild: builder.esbuild }) } });
    assert.equal(evaluated.outputRef, first.build.treeRoot);
  } finally {
    for (const session of sessions) await session.close();
    rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true });
  }
});

test('a page with no build step is a pinned copy of its committed files', async () => {
  const session = await openPublicLog();
  try {
    const repo = createSourceRepo(session);
    const commitFiles = new Map([['index.html', new TextEncoder().encode('<p>static</p>\n')], ['style.css', new TextEncoder().encode('p{}\n')]]);
    const commit = await repo.commit({ files: Object.fromEntries(commitFiles), message: 'Static', operationId: 'static' });
    const build = await pinnedPageBuild({ cas: session.cas, commitFiles, mode: 'copy', params: { root: 'page' } });
    assert.deepEqual([...build.files.keys()], ['index.html', 'style.css']);
    const { derivation } = await repo.derivation({ ref: commit.commitSha, fn: build.fn, params: build.params, inputs: build.inputs });
    const { cas, drv } = await verifierCas(session.cas, derivation);
    const inputs = Object.fromEntries(drv.inputs.map(input => [input.name, input.ref]));
    assert.equal(await createPageBuildRunner({ esbuild: builder.esbuild })(drv, inputs, cas, 'public'), build.treeRoot);
  } finally { await session.close(); }
});

test('a page build that reads an uncommitted page file is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-build-u-'));
  const session = await openPublicLog();
  try {
    const page = workspace(root);
    const { readFileSync } = await import('node:fs');
    const commitFiles = new Map(PAGE_FILES.filter(p => p !== 'lib/label.mjs').map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
    await assert.rejects(pinnedPageBuild({ cas: session.cas, commitFiles, mode: 'bundle', params,
      collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') } }),
    error => error.code === 'page_build_uncommitted');
  } finally { await session.close(); rmSync(root, { recursive: true, force: true }); }
});


test('tendril page build (native esbuild) writes the bytes the pinned esbuild-wasm derives', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-build-n-'));
  try {
    const page = workspace(root);
    // The workspace installs the pinned esbuild version natively, as `npm ci` does.
    symlinkSync(dirname(createRequire(import.meta.url).resolve('esbuild/package.json')), join(root, 'node_modules', 'esbuild'));
    const pageFiles = new Map(PAGE_FILES.map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
    const collect = { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') };
    const prepared = await preparePageBuild({ pageFiles, mode: 'bundle', params, collect });
    const pinned = await runPreparedBuild(prepared);
    const fast = await runPreparedBuild(prepared, { engine: 'fast', workspaceRoot: root });
    assert.deepEqual([...fast.keys()], [...pinned.keys()]);
    for (const [path, bytes] of pinned) assert.equal(Buffer.compare(Buffer.from(fast.get(path)), Buffer.from(bytes)), 0, path);
    const out = join(root, 'dist');
    await buildPageDirectory({ workspaceRoot: root, pageDir: page, output: out, params, sharedDir: join(root, 'shared') });
    for (const [path, bytes] of pinned) assert.equal(Buffer.compare(readFileSync(join(out, path)), Buffer.from(bytes)), 0, `dist/${path}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('declared standalone modules and copied files (the call template\'s facets) are part of the pinned build and re-derive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-build-m-'));
  const session = await openPublicLog();
  try {
    const page = workspace(root);
    mkdirSync(join(page, 'facets'));
    writeFileSync(join(page, 'facets', 'stage.mjs'), "import { label } from '../lib/label.mjs';\nexport default () => label;\n");
    writeFileSync(join(page, 'facets.json'), '{"facets":["stage"]}\n');
    const paths = [...PAGE_FILES, 'facets/stage.mjs', 'facets.json'];
    const commitFiles = new Map(paths.map(path => [path, new Uint8Array(readFileSync(join(page, path)))]));
    const repo = createSourceRepo(session);
    const commit = await repo.commit({ files: Object.fromEntries(commitFiles), message: 'Facets', operationId: 'facets' });
    const build = await pinnedPageBuild({ cas: session.cas, commitFiles, mode: 'bundle', params: { ...params, modules: ['facets/stage.mjs'], copy: ['facets.json'] },
      collect: { workspaceRoot: root, pageDir: page, rootDir: page, entry: 'page.mjs', workerEntry: 'worker.mjs', sharedDir: join(root, 'shared') } });
    assert.match(new TextDecoder().decode(build.files.get('facets/stage.mjs')), /demo/);
    assert.equal(new TextDecoder().decode(build.files.get('facets.json')), '{"facets":["stage"]}\n');
    const { derivation } = await repo.derivation({ ref: commit.commitSha, fn: build.fn, params: build.params, inputs: build.inputs });
    const { cas, drv } = await verifierCas(session.cas, derivation);
    const inputs = Object.fromEntries(drv.inputs.map(input => [input.name, input.ref]));
    assert.equal(await createPageBuildRunner({ esbuild: builder.esbuild })(drv, inputs, cas, 'public'), build.treeRoot);
  } finally { await session.close(); rmSync(root, { recursive: true, force: true }); }
});
