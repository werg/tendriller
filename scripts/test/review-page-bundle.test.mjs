import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../lib/esbuild.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { publicCorePlugin } from './helpers/public-core-plugin.mjs';
import { noContinuationCompiler } from '../../tools/cli/lib/no-compiler.mjs';
import { installReviewFixtureSources } from '../review/fixture.mjs';

// The signed page and its Worker must bundle for the browser from the enumerated public fixture sources, with
// every named import present in the current public contract. This checks composition, not browser behavior.
const root = resolve(import.meta.dirname, '../..');
test('the review page and Worker bundle from copied fixture sources using only current public imports', async t => {
  const project = mkdtempSync(join(tmpdir(), 'review-bundle-')); t.after(() => rmSync(project, { recursive: true, force: true }));
  installReviewFixtureSources(root, project);
  const result = await build({ absWorkingDir: project, entryPoints: { page: 'review-page.mjs', worker: 'review-worker.mjs' }, bundle: true, write: false,
    splitting: true, outdir: join(project, 'page'), format: 'esm', platform: 'browser', target: 'es2022', outExtension: { '.js': '.mjs' }, loader: { '.wasm': 'file' }, logLevel: 'silent', nodePaths: [join(root, 'node_modules')],
    plugins: [publicCorePlugin, noContinuationCompiler] });
  const text = result.outputFiles.filter(file => file.path.endsWith('.mjs')).map(file => file.text).join('\n');
  assert.match(text, /completeItem/);
  assert.doesNotMatch(text, /handle\.json|publisher\.json|assistant-key|REVIEW_ACCESS_TOKEN|review-local/, 'no private handle, signer or setup credential enters the public graph');
  assert(result.outputFiles.some(file => file.path.endsWith('page.mjs')) && result.outputFiles.some(file => file.path.endsWith('worker.mjs')));
});
