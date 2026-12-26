// Compare the pinned page compilers on the same public Notes page and Worker.
// Run after npm run build. No service, signing key or published page is needed.
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { quantile } from './stats.ts';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { loadPageBuilder, preparePageBuild, putOutputTree, runPreparedBuild } from '../../tools/cli/lib/page-derivation.ts';
import { buildRuntimeBundle, buildRuntimePage, RUNTIME_PAGE_PROTOCOL } from '../../tools/cli/lib/runtime-bundle.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

interface BuildBenchmarkResult {
  samplesMs: number[];
  treeRoot?: string;
  outputBytes?: number;
  medianMs?: number | null;
}

const { values } = parseArgs({ options: { runs: { type: 'string', default: '5' } } });
const runs = Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) throw Error('--runs must be a positive integer');
const repo = resolve(import.meta.dirname, '../..');
const root = ownedTempDir('tendril-sdk-bench-');
const pageDir = join(root, 'pages/notes');
const sharedDir = join(root, 'shared');
const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
const size = (files: Map<string, Uint8Array>): number => [...files.values()].reduce((total, bytes) => total + bytes.byteLength, 0);
const params = {
  entry: 'page.mjs',
  workerEntry: 'worker.mjs',
  configuration: { applicationId: 'a'.repeat(64), page_url: 'https://notes.example/' },
  html: { pageName: 'Notes' },
};

try {
  await mkdir(join(root, 'node_modules/@tendriller'), { recursive: true });
  await Promise.all([
    cp(join(repo, 'docs/tutorial/templates/notes'), pageDir, { recursive: true }),
    cp(join(repo, 'dist/kit'), sharedDir, { recursive: true }),
    cp(join(repo, 'dist/sdk'), join(root, 'node_modules/@tendriller/core'), { recursive: true }),
    ...['@chronolog', '@jitl', 'esbuild'].map((name) =>
      symlink(join(repo, 'node_modules', name), join(root, 'node_modules', name), 'junction'),
    ),
  ]);
  const paths = ['index.html', 'page.mjs', 'worker.mjs', 'domain.mjs', 'evidence.mjs'];
  const pageFiles = new Map<string, Buffer>(
    await Promise.all(paths.map(async (path): Promise<[string, Buffer]> => [path, await readFile(join(pageDir, path))])),
  );
  const files = new Map([...pageFiles].map(([path, bytes]) => ['page/' + path, bytes]));
  await loadPageBuilder();
  const start = performance.now();
  const prepared = await preparePageBuild({
    pageFiles,
    mode: 'bundle',
    params,
    collect: { workspaceRoot: root, pageDir, rootDir: pageDir, sharedDir, entry: params.entry, workerEntry: params.workerEntry },
  });
  const collectMs = performance.now() - start;
  const sdkStart = performance.now();
  const runtime = await buildRuntimeBundle({ cas, workspaceRoot: root, sharedDir });
  const sdkMs = performance.now() - sdkStart;
  console.error('Collected v2 inputs and built the shared SDK.');
  const builds: Record<'v2' | 'sdk', () => Promise<Map<string, Uint8Array>>> = {
    v2: () => runPreparedBuild(prepared),
    sdk: () => buildRuntimePage({ runtime, files, params: { ...params, protocol: RUNTIME_PAGE_PROTOCOL, root: 'page' } }),
  };
  const results: Record<'v2' | 'sdk', BuildBenchmarkResult> = {
    v2: { samplesMs: [] },
    sdk: { samplesMs: [] },
  };
  for (let round = 0; round <= runs; round++) {
    for (const name of (round % 2 ? ['sdk', 'v2'] : ['v2', 'sdk']) as Array<'v2' | 'sdk'>) {
      const result = results[name];
      const before = performance.now();
      const out = await builds[name]();
      const elapsed = performance.now() - before;
      for (const file of ['page.mjs', 'worker.mjs', 'index.html']) assert.ok(out.get(file)?.length, name + '/' + file);
      const tree = await putOutputTree(cas, out);
      result.treeRoot ??= tree;
      assert.equal(tree, result.treeRoot, name + ' changed output across identical builds');
      result.outputBytes = size(out);
      if (round) result.samplesMs.push(elapsed);
      console.error(name, round ? 'run ' + round : 'warmup', elapsed.toFixed(1) + ' ms');
    }
  }
  for (const result of Object.values(results)) result.medianMs = quantile(result.samplesMs, 0.5);
  console.log(JSON.stringify({ node: process.version, collectMs, sdkMs, sdkBytes: size(runtime.files), sdkTree: runtime.treeRoot, results }, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
