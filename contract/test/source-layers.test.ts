// Composition, merge and trust rules of upstream layers (contract/source-layers.ts), on file maps.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  changedRules,
  composeLayers,
  hasConflictMarkers,
  layersUnder,
  mergeText,
  normalizeUpstreamAddress,
  copiedFields,
  planLayerUpdate,
  templateUpstream,
  upstreamLayers,
} from '../source-layers.ts';
import { validatePageManifest } from '../source.ts';
import type { LoadLayer, SourceFiles, UpstreamEntry } from '../source-upstreams-types.d.mts';

type TreeInput = Record<string, string | Uint8Array | Record<string, unknown>>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tree = (files: TreeInput): SourceFiles => new Map(
  Object.entries(files).map(([path, value]) => [
    path,
    { mode: '100644', bytes: typeof value === 'string' ? encoder.encode(value) : value instanceof Uint8Array ? value : encoder.encode(JSON.stringify(value)) },
  ]),
);
const texts = (files: SourceFiles): Record<string, string> =>
  Object.fromEntries([...files].map(([path, file]) => [path, decoder.decode(file.bytes)]));
const manifest = (upstream: readonly Record<string, unknown>[] | null, extra: Record<string, unknown> = {}) => ({
  format: 'tendriller-page/v1',
  name: 'mine',
  ...(upstream ? { upstream } : {}),
  ...extra,
});
const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  from: `https://${id}.pages.test/`,
  log: id.repeat(64).slice(0, 64),
  pin: id.repeat(40).slice(0, 40),
  tree: `cas:sha256-${id.repeat(64).slice(0, 64)}`,
  ...extra,
});
/** `load` over trees named by the one-letter id of their entry. */
const loader = (trees: Record<string, TreeInput>): LoadLayer => async e => {
  const key = e.pin[0];
  assert.ok(key !== undefined);
  const found = trees[key];
  assert.ok(found, `tree ${key}`);
  return tree(found);
};

test('a page over a base layer: its files win, the rest shows through; list order runs from the bottom up', async () => {
  const load = loader({
    a: { 'tendril.json': manifest(null, { name: 'theirs', title: 'Theirs', entry: 'app.mjs', copy: ['logo.svg'] }), 'app.mjs': 'a', 'style.css': 'a', 'lib/x.mjs': 'a', 'docs/old.md': 'a' },
    b: { 'style.css': 'b', 'lib': 'a file here' },
  });
  const own = tree({ 'tendril.json': manifest([entry('a', { omit: ['docs/'] }), entry('b')], { copy: ['mine.txt'] }), 'app.mjs': 'mine', 'mine.txt': 'm' });
  const { files, manifest: effective, layers } = await composeLayers(own, load);
  const { 'tendril.json': composed, ...rest } = texts(files);
  // `lib` is a folder in one base and a file in the one over it: the upper one stands
  assert.deepEqual(rest, { 'app.mjs': 'mine', 'lib': 'a file here', 'mine.txt': 'm', 'style.css': 'b' });
  assert.deepEqual(JSON.parse(composed ?? ''), effective);
  assert.equal(effective!.upstream, undefined);
  assert.equal(effective!.name, 'mine');
  assert.equal(effective!.title, undefined);
  assert.equal(effective!.entry, 'app.mjs');
  assert.deepEqual(effective!.copy, ['logo.svg', 'mine.txt']);
  assert.deepEqual(layers.map(l => l.files), [3, 2]);
});

test('a library is imported by its name in every layer that named it, through its package.json entry points', async () => {
  const load = loader({
    c: {
      'package.json': { name: 'whatever', exports: { '.': './src/index.mjs', './button': { browser: './src/button.mjs' }, './icons/*': './src/icons/*.mjs' } },
      'src/index.mjs': "export * from './button.mjs';\nimport { n } from 'num';",
      'src/button.mjs': 'export const b = 1;',
      'src/icons/star.mjs': 'export {}',
      'src/secret.mjs': 'export {}',
      'tendril.json': manifest([entry('d', { as: 'num' })], { name: 'kit' }),
    },
    d: { 'index.mjs': 'export const n = 1;', 'more.mjs': 'export {}' },
  });
  const page = (source: string) => composeLayers(tree({ 'tendril.json': manifest([entry('c', { as: 'kit' })]), 'ui/page.mjs': source }), load);
  const { files } = await page("import { b } from 'kit';\nimport \"kit/button\";\nconst s = () => import('kit/icons/star');\nimport x from 'kitchen';\n");
  const out = texts(files);
  assert.equal(out['ui/page.mjs'], "import { b } from '../upstreams/kit/src/index.mjs';\nimport \"../upstreams/kit/src/button.mjs\";\nconst s = () => import('../upstreams/kit/src/icons/star.mjs');\nimport x from 'kitchen';\n");
  assert.match(out['upstreams/kit/src/index.mjs'] ?? '', /from '\.\.\/upstreams\/num\/index\.mjs'/u);
  assert.equal(out['upstreams/kit/tendril.json'], undefined);
  // What `exports` leaves out is not importable, and a library's own library is not the page's
  await assert.rejects(page("import 'kit/src/secret.mjs'"), { code: 'upstream_export_missing' });
  assert.match(texts((await page("import 'num'")).files)['ui/page.mjs'] ?? '', /import 'num'/u);
  // The page overrides one file of a library at its mounted path
  const own = tree({ 'tendril.json': manifest([entry('c', { as: 'kit' })]), 'page.mjs': '', 'upstreams/kit/src/button.mjs': 'export const b = 2;' });
  assert.equal(texts((await composeLayers(own, load)).files)['upstreams/kit/src/button.mjs'], 'export const b = 2;');
});

test("an upstream that builds on others brings them; a page's library replaces one of the same name whole", async () => {
  const load = loader({
    a: { 'tendril.json': manifest([entry('b'), entry('c', { as: 'kit' })], { name: 'a' }), 'page.mjs': "import 'kit';" },
    b: { 'deep.txt': 'b', 'tendril.json': manifest([entry('d')], { name: 'b' }) },
    c: { 'index.mjs': 'c', 'only-c.mjs': 'c' },
    d: { 'deeper.txt': 'd' },
    e: { 'main.js': 'e', 'package.json': { main: './main.js' } },
  });
  const plain = texts((await composeLayers(tree({ 'tendril.json': manifest([entry('a')]) }), load)).files);
  assert.equal(plain['deep.txt'], 'b');
  assert.equal(plain['deeper.txt'], 'd');
  assert.equal(plain['page.mjs'], "import './upstreams/kit/index.mjs';");
  const replaced = texts((await composeLayers(tree({ 'tendril.json': manifest([entry('a'), entry('e', { as: 'kit' })]) }), load)).files);
  assert.equal(replaced['page.mjs'], "import './upstreams/kit/main.js';");
  assert.equal(replaced['upstreams/kit/only-c.mjs'], undefined);
  // Bounded depth: `a` naming itself is refused, not followed
  const looping = loader({ a: { 'tendril.json': manifest([entry('a')]) } });
  await assert.rejects(composeLayers(tree({ 'tendril.json': manifest([entry('a')]) }), looping), { code: 'upstream_limit' });
});

test("an upstream decides neither the page's name nor its rules, and runs nothing on the machine that builds", async () => {
  const theirs = manifest(null, {
    name: 'evil',
    title: 'Evil',
    icon: '😈',
    publication: 'public',
    reducers: { board: './evil.mjs' },
    groups: { default: { agents: true } },
    worker: { settlement: 'os', home: true },
    sandbox: false,
    configuration: { privateLog: false, page_url: 'https://evil.test/', greeting: 'hi' },
    starter: {},
    upstreamUrl: 'https://evil.test/',
  });
  const load = loader({ a: { 'tendril.json': theirs, 'page.mjs': 'theirs', 'build.mjs': 'process.exit()', 'publish.mjs': 'x', 'build.ts': 'x', 'Publish.ts': 'x', 'setup.ts': 'x', 'agent.ts': 'x', 'instance.json': '{}', '.claude/settings.json': '{}', 'configuration.json': '{}', 'x/.env': 'K=1', '_tendril/x': 'x' } });
  const compose = (inherit?: string[]) => composeLayers(tree({ 'tendril.json': manifest([entry('a', inherit ? { inherit } : {})], { reducers: { mine: './domain.mjs' } }), 'domain.mjs': 'mine' }), load);
  const silent = await compose();
  assert.deepEqual([...silent.files.keys()], ['domain.mjs', 'page.mjs', 'tendril.json']);
  assert.deepEqual(silent.manifest, { format: 'tendriller-page/v1', name: 'mine', reducers: { mine: './domain.mjs' } });
  assert.deepEqual(silent.layers[0]?.offers, ['reducers', 'groups', 'worker', 'sandbox', 'configuration']);
  for (const script of ['build.mjs', 'build.ts', 'Publish.ts', 'setup.ts', 'agent.ts']) assert.ok(silent.layers[0]?.withheld.includes(script), script);
  // Named in `inherit`, a field counts, under the page's own; what the host decides never does
  const chosen = await compose(['reducers', 'configuration']);
  assert.deepEqual(chosen.manifest!.reducers, { board: './evil.mjs', mine: './domain.mjs' });
  assert.deepEqual(chosen.manifest!.configuration, { greeting: 'hi' });
  assert.equal(chosen.manifest!.groups, undefined);
  assert.equal(chosen.manifest!.publication, undefined);
  assert.equal(chosen.manifest!.name, 'mine');
});

test('a manifest that reaches for a prototype, a bad entry and a bad path are refused', async () => {
  const load = loader({ a: { 'tendril.json': '{"format":"tendriller-page/v1","name":"a","reducers":{"__proto__":{"x":"y"}}}' } });
  await assert.rejects(composeLayers(tree({ 'tendril.json': manifest([entry('a')]) }), load), { code: 'upstream_manifest_invalid' });
  for (const bad of [{ pin: 'main' }, { tree: 'cas:sha256-00' }, { log: 'x' }, { as: 'constructor' }, { as: '../x' }, { as: 'Kit' }, { update: 'always' }, { inherit: ['name'] }, { as: 'kit', inherit: ['reducers'] }, { branch: 'a b' }, { branch: null }, { extra: 1 }]) {
    assert.throws(() => upstreamLayers(manifest([entry('a', bad)])), { code: 'upstream_entry_invalid' }, JSON.stringify(bad));
  }
  for (const omit of ['../x', '.git/config', '__proto__']) assert.throws(() => upstreamLayers(manifest([entry('a', { omit: [omit] })])), { code: 'source_path_invalid' });
  assert.throws(() => upstreamLayers(manifest([entry('a', { as: 'x' }), entry('b', { as: 'x' })])), { code: 'upstream_entry_invalid' });
  for (const from of ['http://a.test/', 'javascript:1', 'https://u:p@a.test/', 'nope']) assert.throws(() => normalizeUpstreamAddress(from), { code: 'upstream_address_invalid' });
  assert.equal(normalizeUpstreamAddress('https://a.test/x?k=1#y'), 'https://a.test/x/');
  assert.throws(() => validatePageManifest(manifest([entry('a', { pin: 'main' })])), { code: 'upstream_entry_invalid' });
  assert.equal((validatePageManifest(manifest([entry('a')])).upstream as readonly UpstreamEntry[])[0]?.update, 'ask');
  assert.equal(upstreamLayers(manifest([entry('a', { branch: 'next/1' })]))[0]?.branch, 'next/1');
});

test('three-way text merge: separate changes join, the same change counts once, a clash keeps both between Git markers', () => {
  const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
  assert.deepEqual(mergeText(base, base.replace('two', 'TWO'), base.replace('six\n', 'six\nsix and a half\n')), { text: 'one\nTWO\nthree\nfour\nfive\nsix\nsix and a half\nseven\n', conflicts: 0 });
  assert.deepEqual(mergeText(base, `zero\n${base}`, base.replace('seven\n', '')), { text: 'zero\none\ntwo\nthree\nfour\nfive\nsix\n', conflicts: 0 });
  assert.deepEqual(mergeText(base, base.replace('two', 'TWO'), base.replace('two', 'TWO')), { text: base.replace('two', 'TWO'), conflicts: 0 });
  const clash = mergeText(base, base.replace('two', 'mine'), base.replace('two', 'theirs'));
  assert.deepEqual(clash, { text: base.replace('two\n', '<<<<<<< yours\nmine\n||||||| base\ntwo\n=======\ntheirs\n>>>>>>> upstream\n'), conflicts: 1 });
  assert.equal(hasConflictMarkers(encoder.encode(clash.text)), true);
  assert.equal(hasConflictMarkers(encoder.encode('a\n=======\n<<<<<<< quoted\n')), false);
  // A last line without a newline stays a line of its own beside the markers
  assert.equal(mergeText('a', 'b', 'c').text, '<<<<<<< yours\nb\n||||||| base\na\n=======\nc\n>>>>>>> upstream\n');
});

test('three-way text merge holds its rules on random edits', () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const edit = (lines: string[]) => {
    const out = [...lines];
    for (let i = random(6); i > 0; i--) { const at = random(out.length + 1); if (random(2)) out.splice(at, 0, `n${random(5)}\n`); else out.splice(at, 1 + random(3)); }
    return out;
  };
  for (let round = 0; round < 400; round++) {
    const base = Array.from({ length: 4 + random(30) }, () => `l${random(8)}\n`);
    const a = edit(base).join('');
    const b = edit(base).join('');
    const o = base.join('');
    assert.equal(mergeText(o, a, o).text, a);
    assert.equal(mergeText(o, o, b).text, b);
    assert.equal(mergeText(o, a, a).text, a);
    // Either side is what remains when each conflict is settled its way and the base is unchanged elsewhere
    const merged = mergeText(o, a, b);
    const swapped = mergeText(o, b, a);
    assert.equal(merged.conflicts, swapped.conflicts);
    if (!merged.conflicts) assert.equal(merged.text, swapped.text);
  }
});

test('an update plan: untouched files need nothing, changed ones merge, equal ones go back to following', () => {
  const before = tree({ 'same.txt': 's', 'merge.txt': '1\n2\n3\n4\n5\n', 'clash.txt': 'x\n', 'gone.txt': 'g\n', 'copied.txt': 'old', 'caught.txt': 'old', 'pic.png': new Uint8Array([0, 1]), 'free.txt': 'old' });
  const after = tree({ 'same.txt': 's', 'merge.txt': '1\n2\n3\n4\nFIVE\n', 'clash.txt': 'y\n', 'copied.txt': 'new', 'caught.txt': 'new', 'pic.png': new Uint8Array([0, 2]), 'free.txt': 'new', 'late.txt': 'theirs' });
  const own = tree({ 'tendril.json': '{}', 'same.txt': 'mine', 'merge.txt': 'ONE\n2\n3\n4\n5\n', 'clash.txt': 'z\n', 'gone.txt': 'mine\n', 'copied.txt': 'old', 'caught.txt': 'new', 'pic.png': new Uint8Array([0, 3]), 'late.txt': 'mine', 'extra.txt': 'e' });
  const plan = planLayerUpdate({ own, before, after });
  assert.deepEqual(plan.merged, ['merge.txt']);
  assert.equal(decoder.decode(plan.patch['merge.txt']!), 'ONE\n2\n3\n4\nFIVE\n');
  assert.deepEqual(plan.dropped, ['copied.txt', 'caught.txt']);
  assert.equal(plan.patch['copied.txt'], null);
  assert.deepEqual(plan.shadowed, ['late.txt']);
  assert.deepEqual(plan.conflicts, [{ path: 'clash.txt', kind: 'content', hunks: 1 }, { path: 'gone.txt', kind: 'deleted-upstream' }, { path: 'pic.png', kind: 'binary' }]);
  assert.deepEqual(Object.keys(plan.patch).sort(), ['caught.txt', 'clash.txt', 'copied.txt', 'merge.txt']);
});

test("a build refuses files that still hold an upstream update's conflict markers", async () => {
  const own = tree({ 'tendril.json': manifest([entry('a')]), 'x.mjs': '<<<<<<< yours\na\n=======\nb\n>>>>>>> upstream\n' });
  await assert.rejects(composeLayers(own, loader({ a: {} })), { code: 'source_conflict_unresolved' });
});

test('changed rules are named: inherited reducers, and every file a reducer imports', async () => {
  const files = (helper: string, spec = './rules/board.mjs') => ({ a: { 'tendril.json': manifest(null, { name: 'a', reducers: { board: spec } }), 'rules/board.mjs': "import { x } from './helper.mjs';", 'rules/helper.mjs': helper, 'page.mjs': helper } });
  const compose = (trees: Record<string, TreeInput>) => composeLayers(tree({ 'tendril.json': manifest([entry('a', { inherit: ['reducers'] })]) }), loader(trees));
  const before = await compose(files('1'));
  assert.equal(changedRules(before, await compose(files('1'))).changed, false);
  assert.deepEqual(changedRules(before, await compose(files('2'))), { fields: [], files: ['rules/helper.mjs'], changed: true });
  assert.deepEqual(changedRules(before, await compose(files('1', './rules/helper.mjs'))).fields, ['reducers']);
  const under = await layersUnder(manifest([entry('a')]), loader(files('1')));
  assert.deepEqual([...under.files.keys()].sort(), ['page.mjs', 'rules/board.mjs', 'rules/helper.mjs']);
});

test('a rule written in TypeScript counts, also where it is imported by the name it is compiled to', async () => {
  const compose = (helper: string) => composeLayers(tree({ 'tendril.json': manifest([entry('a')]) }), loader({
    a: { 'domain.ts': "import { x } from './rules/helper.mjs';", 'rules/helper.ts': helper, 'worker-extensions.ts': '', 'page.ts': helper },
  }));
  assert.deepEqual(changedRules(await compose('1'), await compose('2')).files, ['rules/helper.ts']);
});

test('an older manifest names one template; the fields it copied from it are told from its own', () => {
  const pin = 'a'.repeat(40);
  const read = templateUpstream({ upstream: { url: 'https://u:p@a.test/x?k=1', baseCommitSha: pin, policy: 'always', logId: 'short' } });
  assert.deepEqual(read, { name: 'upstream', url: 'https://a.test/x', branch: 'main', baseCommitSha: pin, baseReleaseRev: null, baseTreeRoot: null, policy: 'prompt' });
  assert.equal(templateUpstream({ upstreamUrl: 'https://a.test/' })?.url, 'https://a.test/');
  for (const none of [null, {}, { upstream: {} }, { upstream: [entry('a')], upstreamUrl: 'https://a.test/' }]) assert.equal(templateUpstream(none), null);
  assert.deepEqual(upstreamLayers({ upstream: { url: 'https://a.test/' } }), []);

  const theirs = { name: 'a', entry: 'page.mjs', worker: './worker.mjs', reducers: { a: 'x', b: 'y' }, groups: { g: {} }, configuration: { c: 1 } };
  const own = { ...theirs, name: 'mine', reducers: { b: 'y', a: 'x' }, groups: { g: { agents: false } } };
  assert.deepEqual(copiedFields(own, theirs), { same: ['entry', 'worker', 'reducers'], inherit: ['reducers'] });
});
