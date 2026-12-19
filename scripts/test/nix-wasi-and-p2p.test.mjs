import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaffoldNixWasiPackage, validateWasmBinary, sanitizeToolName } from '../../tools/cli/lib/nix-wasi.mjs';
import { branchExtensions, preparePublication } from '../../session/publication.mjs';

test('scaffoldNixWasiPackage creates a complete Nix + Rust wasm32-wasip1 starter and validateWasmBinary enforces magic bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tendril-nix-wasi-'));
  try {
    const res = await scaffoldNixWasiPackage(dir, { name: 'Hello Tool!' });
    assert.equal(res.name, 'hello-tool');
    assert.deepEqual(res.files.sort(), ['Cargo.toml', 'README.md', 'flake.nix', 'src/main.rs']);
    const flake = await readFile(join(dir, 'flake.nix'), 'utf8');
    assert.match(flake, /wasm32-wasip1/u);
    assert.match(flake, /hello-tool\.wasm/u);
    const mainRs = await readFile(join(dir, 'src/main.rs'), 'utf8');
    assert.match(mainRs, /hello-tool 0\.1\.0/u);

    const goodWasm = join(dir, 'ok.wasm');
    await writeFile(goodWasm, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    const checked = await validateWasmBinary(goodWasm);
    assert.equal(checked.size, 8);
    assert.match(checked.sha256, /^[0-9a-f]{64}$/u);

    const badWasm = join(dir, 'bad.wasm');
    await writeFile(badWasm, 'not wasm');
    await assert.rejects(() => validateWasmBinary(badWasm), /WASM_INVALID_BINARY|Not a valid WebAssembly binary/u);
    assert.equal(sanitizeToolName('  ___  '), '___');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('branchExtensions branches.publish enforces admin bind, verifies expectedTreeRoot, and publishes preview/main releases', async () => {
  const published = [];
  const uploaded = [];
  const request = async (path, init = {}) => {
    if (path === '/log/assets') {
      const files = init.body?.files ?? [];
      uploaded.push(...files.map(f => f.hash));
      return { uploaded: files.length, have: [] };
    }
    throw new Error(`Unexpected path: ${path}`);
  };
  let isAdmin = false;
  const fakeApp = {
    logId: 'a'.repeat(64),
    can: cap => isAdmin && cap === 'bind',
    publishRelease: async rel => { published.push(rel); return { ok: true }; },
    session: { authority: { latest: () => ({ registers: { releases: new Map(), branchPolicies: new Map(), routes: new Map() } }) } },
  };
  const ext = branchExtensions(fakeApp, { request });
  const files = [
    { path: 'index.html', text: '<!doctype html><h1>Rebuilt Desktop</h1>' },
    { path: 'page.mjs', text: 'console.log("ok");' },
  ];

  // Non-admin refused
  await assert.rejects(
    () => ext.methods['branches.publish']({ branch: 'preview', files }),
    /Only a page administrator/u,
  );

  // Admin stages preview branch
  isAdmin = true;
  const staged = await ext.methods['branches.publish']({ branch: 'preview', files });
  assert.equal(staged.branch, 'preview');
  assert.equal(staged.fileCount, 2);
  assert.equal(staged.previewPath, '~preview/');
  assert.equal(published.length, 1);
  assert.equal(published[0].branch, 'preview');
  assert.equal(published[0].treeRoot, staged.treeRoot);

  // Mismatched expectedTreeRoot refused before upload/release
  await assert.rejects(
    () => ext.methods['branches.publish']({ branch: 'main', files, expectedTreeRoot: 'cas:sha256-' + '0'.repeat(64) }),
    /does not match reviewed/u,
  );
  assert.equal(published.length, 1);

  // Exact reviewed expectedTreeRoot succeeds on main
  const expected = (await preparePublication(files.map(f => ({ path: f.path, bytes: new TextEncoder().encode(f.text) })))).treeRoot;
  assert.equal(expected, staged.treeRoot);
  const live = await ext.methods['branches.publish']({ branch: 'main', files, expectedTreeRoot: staged.treeRoot });
  assert.equal(live.branch, 'main');
  assert.equal(live.previewPath, './');
  assert.equal(published.length, 2);
  assert.equal(published[1].branch, 'main');
  assert.equal(published[1].treeRoot, staged.treeRoot);
});
