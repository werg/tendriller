// Joining split chunks (scripts/lib/group-chunks.ts) changes which files are fetched and nothing
// a module can tell: one instance each, the same order, lazy stays lazy, cycles keep working.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { parse } from 'acorn';
import { groupChunks } from '../lib/group-chunks.ts';
import { tempDir } from './helpers/temp-dir.ts';

interface ModuleStatement {
  source?: { value: string };
}

interface ParsedProgram {
  body: ModuleStatement[];
}

interface RealmResult {
  before: string[];
  after: string[];
  value: unknown;
}

const run = promisify(execFile);
const log = (name: string): string => `(globalThis.ran ??= []).push('${name}');`;
/** `worker` and `page` are what two kinds of page open; `extra` is another public module. */
const SOURCES: Record<string, string> = {
  'base.js': `${log('base')} export class Thing {} export const registry = new Set();`,
  'even.js': `import { odd } from './odd.js'; ${log('even')} export function even(n) { return n === 0 || odd(n - 1); }`,
  'odd.js': `import { even } from './even.js'; ${log('odd')} export function odd(n) { return n !== 0 && even(n - 1); }`,
  'shared.js': `import { Thing, registry } from './base.js'; ${log('shared')} export const made = new Thing(); registry.add('shared');`,
  'page-only.js': `import { registry } from './base.js'; ${log('page-only')} registry.add('page'); export const seen = () => [...registry];`,
  'later.js': `import { Thing } from './base.js'; ${log('later')} export const late = new Thing();`,
  'unused-by-worker.js': `${log('unused-by-worker')} export const other = 'other';`,
  'a.js': `export * from './shared.js'; export { Thing } from './base.js'; export { even } from './even.js';`,
  'b.js': `import { registry, Thing } from './base.js'; import { made } from './shared.js'; import { even } from './even.js'; export { registry, Thing, made, even };`,
  'worker.js': `import * as a from './a.js'; export { a }; export * from './b.js'; export const load = () => import('./later.js');`,
  'page.js': `export * from './b.js'; export * from './page-only.js'; export * from './unused-by-worker.js'; import * as ns from './unused-by-worker.js'; export { ns }; export const load = () => import('./later.js');`,
  'extra.js': `export * from './base.js'; export * from './shared.js'; export * from './page-only.js'; export * from './unused-by-worker.js'; export const load = () => import('./even.js');`,
};
const ENTRIES = ['a', 'b', 'worker', 'page', 'extra'];

/** The files a load of `file` fetches. */
async function fetched(directory: string, file: string, seen = new Set<string>()): Promise<Set<string>> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const tree = parse(await readFile(join(directory, file), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as ParsedProgram;
  for (const node of tree.body) {
    if (node.source) await fetched(directory, posix.join(posix.dirname(file), node.source.value), seen);
  }
  return seen;
}

/** What a fresh realm sees when it imports `file` and then runs `body` with the module. */
async function realm(directory: string, file: string, body: string): Promise<RealmResult> {
  const script = `const m = await import(${JSON.stringify(pathToFileURL(join(directory, file)).href)});
    const before = [...globalThis.ran]; const value = await (async () => { ${body} })();
    console.log(JSON.stringify({ before, after: globalThis.ran, value }));`;
  return JSON.parse((await run(process.execPath, ['--input-type=module', '-e', script])).stdout) as RealmResult;
}

async function fixture(t: TestContext) {
  const root = tempDir(t, 'group-chunks-');
  const source = join(root, 'source');
  await mkdir(source);
  for (const [name, text] of Object.entries(SOURCES)) await writeFile(join(source, name), text);
  const emit = async (name: string) => {
    const out = join(root, name);
    const result = await build({
      absWorkingDir: root, entryPoints: ENTRIES.map(entry => join(source, `${entry}.js`)), outdir: out, bundle: true, format: 'esm',
      splitting: true, minify: true, chunkNames: 'chunks/[name]-[hash]', outExtension: { '.js': '.mjs' }, metafile: true,
    });
    await writeFile(join(out, 'package.json'), '{"type":"module"}');
    const entries = ENTRIES.map(entry => `${entry}.mjs`);
    const chunks = Object.keys(result.metafile.outputs).map(path => posix.relative(name, path)).filter(path => !entries.includes(path));
    return { out, entries, chunks };
  };
  return { plain: await emit('plain'), joined: await emit('joined') };
}

test('joined chunks behave as the split build does, with fewer files', async t => {
  const { plain, joined } = await fixture(t);
  await groupChunks({ directory: joined.out, entries: joined.entries, chunks: joined.chunks, roots: [['worker.mjs'], ['page.mjs']], minimum: 4096 });

  for (const root of ['worker.mjs', 'page.mjs']) {
    assert.ok((await fetched(joined.out, root)).size < (await fetched(plain.out, root)).size, `${root} fetches fewer files`);
  }
  const probes: Record<string, string> = {
    // One class and one registry, however the module was reached. (Sorted: which of two modules
    // that do not import each other runs first is not something esbuild's splitting keeps either.)
    'worker.mjs': `const later = await m.load(); return [m.made instanceof m.Thing, later.late instanceof m.a.Thing, m.a.made === m.made, [...m.registry].sort(), m.even(8), m.even(7)];`,
    'page.mjs': `const later = await m.load(); return [m.made instanceof m.Thing, later.late instanceof m.Thing, m.seen().sort(), m.other, m.ns.other, Object.keys(m.ns)];`,
    'extra.mjs': `const later = await m.load(); return [m.made instanceof m.Thing, later.even(4), m.seen().sort(), m.other];`,
  };
  for (const [file, body] of Object.entries(probes)) {
    const [before, after] = await Promise.all([realm(plain.out, file, body), realm(joined.out, file, body)]);
    assert.deepEqual(after.value, before.value, file);
    // Every module still runs after what it imports, once, and the lazy one only when asked for.
    assert.equal(new Set(after.after).size, after.after.length, `${file} runs nothing twice`);
    assert.ok(!after.before.includes('later'), `${file} leaves the lazy module for later`);
    for (const [first, then] of [['base', 'shared'], ['base', 'page-only']]) {
      if (after.after.includes(then)) assert.ok(after.after.indexOf(first) < after.after.indexOf(then), `${file}: ${first} before ${then}`);
    }
  }
  // What only one kind of page opens does not run in the other.
  const worker = await realm(joined.out, 'worker.mjs', 'return null;');
  assert.deepEqual([...worker.before].sort(), ['base', 'even', 'odd', 'shared']);
});

test('a public module is not made to download more than the budget for joining', async t => {
  const { joined } = await fixture(t);
  const size = async (file: string): Promise<number> => {
    let bytes = 0;
    for (const one of await fetched(joined.out, file)) bytes += (await readFile(join(joined.out, one))).length;
    return bytes;
  };
  const before = new Map<string, number>();
  for (const entry of joined.entries) before.set(entry, await size(entry));
  await groupChunks({ directory: joined.out, entries: joined.entries, chunks: joined.chunks, roots: [['worker.mjs'], ['page.mjs']], minimum: 0, share: 0 });
  for (const entry of joined.entries) {
    // With no budget, only the shorter names and joined statements differ: no module is added.
    assert.ok(await size(entry) <= (before.get(entry) ?? 0) + 64, `${entry}: ${before.get(entry)} → ${await size(entry)}`);
  }
  assert.ok((await readdir(join(joined.out, 'chunks'))).length > 0);
});

test('what only a lazy import needs does not keep files apart, and it stays lazy', async t => {
  const root = tempDir(t, 'group-chunks-lazy-');
  const sources: Record<string, string> = {
    'x.js': `${log('x')} export const x = 'x';`,
    'y.js': `${log('y')} export const y = 'y';`,
    'z.js': `import { x } from './x.js'; ${log('z')} export const z = x + 'z';`,
    'worker.js': `export * from './x.js'; export * from './y.js'; export const load = () => import('./z.js');`,
    'page.js': `export * from './x.js'; export * from './y.js';`,
  };
  for (const [name, text] of Object.entries(sources)) await writeFile(join(root, name), text);
  const out = join(root, 'out');
  const result = await build({
    absWorkingDir: root, entryPoints: ['worker.js', 'page.js'], outdir: out, bundle: true, format: 'esm',
    splitting: true, chunkNames: 'chunks/[name]-[hash]', outExtension: { '.js': '.mjs' }, metafile: true,
  });
  await writeFile(join(out, 'package.json'), '{"type":"module"}');
  const entries = ['worker.mjs', 'page.mjs'];
  const chunks = Object.keys(result.metafile.outputs).map(path => posix.relative('out', path)).filter(path => !entries.includes(path));
  assert.equal((await fetched(out, 'page.mjs')).size, 3, 'split apart: the page fetches x and y each');
  await groupChunks({ directory: out, entries, chunks, roots: [['worker.mjs'], ['page.mjs']], minimum: 0, share: 0 });
  assert.equal((await fetched(out, 'page.mjs')).size, 2, 'joined: the page fetches one file for both');
  const seen = await realm(out, 'worker.mjs', `const later = await m.load(); return later.z;`);
  assert.deepEqual([seen.before.toSorted(), seen.value, seen.after.filter(name => name === 'z').length], [['x', 'y'], 'xz', 1]);
});

test('what is imported ahead of need does not download what only the pages next to it need', async t => {
  const root = tempDir(t, 'group-chunks-lazy-root-');
  const sources: Record<string, string> = {
    'x.js': `${log('x')} export const x = 'x';`,
    'y.js': `${log('y')} export const y = 'y';`,
    'warm.js': `import { x } from './x.js'; ${log('warm')} export const warm = x + 'warm';`,
    'page.js': `export * from './x.js'; export * from './y.js'; export const load = () => import('./warm.js');`,
    'other.js': `export * from './x.js'; export * from './y.js';`,
  };
  for (const [name, text] of Object.entries(sources)) await writeFile(join(root, name), text);
  const out = join(root, 'out');
  const result = await build({
    absWorkingDir: root, entryPoints: ['page.js', 'other.js'], outdir: out, bundle: true, format: 'esm',
    splitting: true, chunkNames: 'chunks/[name]-[hash]', outExtension: { '.js': '.mjs' }, metafile: true,
  });
  await writeFile(join(out, 'package.json'), '{"type":"module"}');
  const entries = ['page.mjs', 'other.mjs'];
  const chunks = Object.keys(result.metafile.outputs).map(path => posix.relative('out', path)).filter(path => !entries.includes(path));
  const warm = chunks.filter(path => path.startsWith('chunks/warm-'));
  assert.equal(warm.length, 1);
  const { groupPaths } = await groupChunks({ directory: out, entries, chunks, roots: [['page.mjs']], lazyRoots: [warm], aheadRoots: warm, minimum: 0, share: 0 });
  const file = groupPaths.get(warm[0] ?? '') ?? (await readdir(join(out, 'chunks'))).map(name => 'chunks/' + name).find(name => name.startsWith('chunks/warm-'));
  assert.ok(file);
  const loaded = [];
  for (const one of await fetched(out, file)) loaded.push(await readFile(join(out, one), 'utf8'));
  assert.ok(loaded.some(text => text.includes('"x"')), 'it downloads what it imports');
  assert.ok(!loaded.some(text => text.includes('"y"')), 'and not what only the page imports');
});

test('root-level chunks moved under chunks/ rewrite relative imports from their destination path', async t => {
  const root = tempDir(t, 'group-chunks-root-');
  const source = join(root, 'source');
  await mkdir(source);
  for (const [name, text] of Object.entries(SOURCES)) await writeFile(join(source, name), text);
  const out = join(root, 'out');
  const result = await build({
    absWorkingDir: root, entryPoints: ENTRIES.map(entry => join(source, `${entry}.js`)), outdir: out, bundle: true, format: 'esm',
    splitting: true, minify: true, chunkNames: 'chunk-[name]-[hash]', outExtension: { '.js': '.mjs' }, metafile: true,
  });
  await mkdir(join(out, 'chunks'), { recursive: true });
  await writeFile(join(out, 'package.json'), '{"type":"module"}');
  const entries = ENTRIES.map(entry => `${entry}.mjs`);
  const chunks = Object.keys(result.metafile.outputs).map(path => posix.relative('out', path)).filter(path => !entries.includes(path));
  await groupChunks({ directory: out, entries, chunks, roots: [['worker.mjs'], ['page.mjs']], minimum: 4096 });
  for (const entry of ['worker.mjs', 'page.mjs', 'extra.mjs']) {
    const res = await realm(out, entry, 'const later = await m.load(); return Boolean(later);');
    assert.equal(res.value, true, `${entry} loads static and lazy chunks without 404s`);
  }
});
