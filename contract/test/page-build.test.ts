import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildPageFiles } from '../page-build.ts';

const compiler = new WebAssembly.Module(await readFile(fileURLToPath(import.meta.resolve('@chronolog/wasm-os-tools/tendril-build.wasm'))));
const encoder = new TextEncoder();
const page = (over: Record<string, string | undefined> = {}): Map<string, Uint8Array> => new Map(Object.entries({
  'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'demo', entry: 'page.tsx', html: 'index.html' }),
  'index.html': '<!doctype html><html><head><title>{{title}}</title></head><body><div id="root"></div><script type="module" src="./page.mjs"></script></body></html>',
  'greet.ts': 'export const greet = (who: string): string => `Hi, ${who}!`;\n',
  'page.tsx': "import { openBrowserOwner } from '@tendriller/core/browser-owner';\nimport { greet } from './greet.ts';\ndocument.title = greet(typeof openBrowserOwner);\n",
  ...over,
}).flatMap(([path, text]) => text === undefined ? [] : [[path, encoder.encode(text)] as const]));
const problemsOf = async (over: Record<string, string | undefined>) => {
  const { ok, problems, built } = await buildPageFiles(compiler, page(over));
  assert.deepEqual({ ok, built }, { ok: false, built: null });
  return problems.map(({ path, line, code }) => ({ path, ...(line === undefined ? {} : { line }), code }));
};

test('a page is built from its files alone, the same each time', async () => {
  const first = await buildPageFiles(compiler, page()), again = await buildPageFiles(compiler, page());
  assert.deepEqual(first.problems, []);
  assert.ok(first.built);
  assert.match(first.built.treeRoot ?? '', /^cas:sha256-[0-9a-f]{64}$/u);
  assert.equal(again.built?.treeRoot, first.built.treeRoot);
  const { entries } = first.built;
  assert.ok(entries);
  assert.ok(entries.some(({ path }) => path === 'index.html'));
  const script = new TextDecoder().decode(entries.find(({ path }) => path === 'greet.mjs')?.bytes);
  assert.match(script, /Hi, /u);
});

test('what is wrong with a page is said by file and line', async () => {
  assert.deepEqual(await problemsOf({ 'greet.ts': 'export const a = 1;\nexport const greet = (;\n' }), [{ path: 'greet.ts', line: 2, code: 'syntax_error' }]);
  assert.deepEqual(await problemsOf({ 'tendril.json': undefined }), [{ path: 'tendril.json', code: 'manifest_missing' }]);
  assert.deepEqual(await problemsOf({ 'tendril.json': '{' }), [{ path: 'tendril.json', code: 'manifest_invalid' }]);
});

test('an import that no page has is refused before anybody opens the page', async () => {
  for (const [source, said] of [['left-pad', /no page has/u], ['./gone.mjs', /not one of the page's files/u]] as const) {
    const { ok, problems } = await buildPageFiles(compiler, page({ 'greet.ts': `import pad from '${source}';\nexport const greet = (who: string): string => pad(who);\n` }));
    assert.equal(ok, false);
    assert.ok(problems.some(({ code, message }) => (code === 'import_missing' || code === 'build_failed') && (said.test(message) || message.includes(source))), JSON.stringify(problems));
  }
  const missing = await buildPageFiles(compiler, page({ 'greet.ts': "import { mountDevices, syncState } from '@tendriller/kit';\nexport const greet = (who: string): string => `${mountDevices}${syncState}${who}`;\n" }));
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0]?.message ?? '', /greet\.mjs imports mountDevices from '@tendriller\/kit'/u);
});

test('a release says what the page is in its configuration and document', async () => {
  const files = page({ 'index.html': '<!doctype html><html><head><title>{{title}}</title></head><body>{{place}}<script type="module" src="./page.mjs"></script></body></html>' });
  const { problems, built } = await buildPageFiles(compiler, files, { configuration: { pageId: 'p1', color: 'green' }, pageName: 'Corner shop', params: { place: 'Rome' } });
  assert.deepEqual(problems, []);
  const text = (path: string) => new TextDecoder().decode(built?.entries?.find(entry => entry.path === path)?.bytes);
  assert.deepEqual(JSON.parse(text('configuration.json')), { color: 'green', pageId: 'p1' });
  assert.match(text('index.html'), /<title>Corner shop<\/title>.*Rome/u);
  assert.equal(built?.files?.find(({ path }) => path === 'index.html')?.size, built?.entries?.find(({ path }) => path === 'index.html')?.bytes.byteLength);
});

test("a page's domain is checked whichever language it is written in", async () => {
  for (const name of ['domain.ts', 'domain.mjs']) {
    const problems = await problemsOf({ [name]: 'export const definition = { at: Date.now() };\n' });
    assert.ok(problems.some(({ path, line }) => path === name && line === 1), JSON.stringify(problems));
  }
});
