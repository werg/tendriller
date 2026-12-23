// The entry document announces what a first visit certainly fetches first (the build's boot
// hints, boot-hints.ts) as Link headers, and passes the page Worker to the runtime; .wasm files
// are always served as application/wasm with immutable caching (compileStreaming needs it).
import { describe, expect, it } from 'vitest';
import { BOOT_HINTS_PATH, bootLinks, parseBootHints, runtimeBoot } from '../src/boot-hints';
import { bindingsBuiltins, type BindingLike } from '../src/log-builtins';
import { createVersion, storeContent } from '../src/files';
import { servedFileType } from '../src/mime';
import { create, inDO, req, type Handle } from './helpers';

async function publish(h: Handle, files: Array<[string, string, string]>) {
  await inDO(h.id, async t => {
    const map = new Map();
    for (const [path, type, text] of files) {
      const stored = await storeContent(t, new TextEncoder().encode(text).buffer as ArrayBuffer, type);
      map.set(path, { path, type, ...stored });
    }
    await createVersion(t, map, null, null, { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
  });
}

const wasmBytes = String.fromCharCode(0, 97, 115, 109, 1, 0, 0, 0);
const starter = (hints: unknown): Array<[string, string, string]> => [
  ['index.html', 'text/html; charset=utf-8', '<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module" src="./page.mjs"></script></body></html>'],
  ['other.html', 'text/html; charset=utf-8', '<!doctype html><html><head></head><body>other</body></html>'],
  ['configuration.json', 'application/json', '{"applicationId":"x"}'],
  ['page.mjs', 'text/javascript', 'import "./chunks/a b.mjs";'],
  ['chunks/a b.mjs', 'text/javascript', 'self.a = 1;'],
  ['worker.mjs', 'text/javascript', 'self.w = 1;'],
  // Signed with a generic type: still served as application/wasm.
  ['assets/engine.wasm', 'application/octet-stream', wasmBytes],
  ['assets/style.css', 'text/css', 'body{}'],
  [BOOT_HINTS_PATH, 'application/json', JSON.stringify(hints)],
];
const config = (html: string) => JSON.parse(/window\.__TENDRIL__=(.*?);<\/script>/.exec(html)![1]);

describe('boot hints', () => {
  it('the entry document carries Link preloads for configuration, the page module graph and the Worker WASM', async () => {
    const h = await create();
    await publish(h, starter({
      format: 'tendriller-boot/v1', document: 'index.html', configuration: 'configuration.json',
      // Unknown, mistyped and duplicated paths are dropped.
      modules: ['page.mjs', 'chunks/a b.mjs', 'missing.mjs', 'assets/style.css', 'page.mjs'],
      worker: 'worker.mjs', wasm: ['assets/engine.wasm', 'page.mjs'],
    }));
    const response = await req(h.page_url);
    expect(response.status).toBe(200);
    const html = await response.text();
    const pinned = new URL(h.page_url).pathname + '_publications/1/';
    const links = response.headers.get('Link')!.split(', ');
    expect(links[0]).toMatch(/^<\/_tendril\/runtime\/[0-9a-f]{64}\/tendril\.js>; rel=preload; as=script$/);
    expect(links.slice(1)).toEqual([
      `<${pinned}assets/style.css>; rel=preload; as=style`,
      `<${pinned}configuration.json>; rel=preload; as=fetch; crossorigin`,
      `<${pinned}page.mjs>; rel=preload; as=script; crossorigin`,
      `<${pinned}chunks/a%20b.mjs>; rel=preload; as=script; crossorigin`,
      `<${pinned}assets/engine.wasm>; rel=preload; as=fetch; crossorigin`,
    ]);
    // The runtime starts this Worker and compiles this WASM from the document.
    expect(config(html).boot).toEqual({ worker: 'worker.mjs', wasm: ['assets/engine.wasm'] });

    // Another document of the same publication gets none of the entry's hints.
    const other = await req(h.page_url + 'other.html');
    expect(other.headers.get('Link')!.split(', ').filter(link => !/tendril\.js|\.css/.test(link))).toEqual([]);
    expect(config(await other.text()).boot).toBeUndefined();

    // Firefox gets `rel=modulepreload` for module scripts so Gecko consumes them without
    // double-fetching or logging unused `rel=preload; as=script` warnings.
    const ff = await req(h.page_url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0' } });
    expect(ff.status).toBe(200);
    const ffLinks = ff.headers.get('Link')!.split(', ');
    expect(ffLinks.slice(1)).toEqual([
      `<${pinned}assets/style.css>; rel=preload; as=style`,
      `<${pinned}configuration.json>; rel=preload; as=fetch; crossorigin`,
      `<${pinned}page.mjs>; rel=modulepreload`,
      `<${pinned}chunks/a%20b.mjs>; rel=modulepreload`,
      `<${pinned}assets/engine.wasm>; rel=preload; as=fetch; crossorigin`,
    ]);
  });

  it('a page whose programs use SQL hands SQLite-CAS to the Worker from the document; another does not fetch it', async () => {
    const h = await create();
    await publish(h, starter({ format: 'tendriller-boot/v1', worker: 'worker.mjs' }));
    const wasm = async () => {
      const response = await req(h.page_url);
      const preloaded = [...response.headers.get('Link')!.matchAll(/<\/_tendril\/runtime\/[0-9a-f]{64}\/wasm\/([a-z-]+)\.wasm>/g)].map(match => match[1]);
      const planned = config(await response.text()).boot.wasm.map((path: string) => path.split('/').pop());
      return { preloaded, planned };
    };
    expect(await wasm()).toEqual({ preloaded: ['quickjs-ng'], planned: ['quickjs-ng.wasm'] });
    // What the log's boot scan records once a program imports SQL
    await inDO(h.id, t => t.db.set('log_builtins', { key: 'notes=x', builtins: ['chronolog:sqlite'] }));
    expect(await wasm()).toEqual({ preloaded: ['quickjs-ng', 'sqlite-cas'], planned: ['quickjs-ng.wasm', 'sqlite-cas.wasm'] });
  });

  it('a publication without boot hints keeps the runtime preload only', async () => {
    const h = await create();
    await publish(h, starter({ format: 'something-else', worker: 'worker.mjs' }));
    const response = await req(h.page_url);
    const links = response.headers.get('Link')!.split(', ');
    expect(links.filter(link => !/tendril\.js|\.css/.test(link))).toEqual([]);
    expect(config(await response.text()).boot).toBeUndefined();
  });

  it('serves a published .wasm file as application/wasm with immutable caching, pinned or not', async () => {
    const h = await create();
    await publish(h, starter({ format: 'tendriller-boot/v1', worker: 'worker.mjs', wasm: ['assets/engine.wasm'] }));
    for (const url of [h.page_url + '_publications/1/assets/engine.wasm', h.page_url + 'assets/engine.wasm']) {
      const response = await req(url);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/wasm');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
      if (url.includes('_publications/')) expect(response.headers.get('Cache-Control')).toBe('private, max-age=300');
    }
  });
});

describe('boot hint parsing and WASM type (unit)', () => {
  it('servedFileType forces application/wasm for .wasm paths only', () => {
    expect(servedFileType('assets/q.wasm', 'application/octet-stream')).toBe('application/wasm');
    expect(servedFileType('A.WASM', 'text/plain')).toBe('application/wasm');
    expect(servedFileType('page.mjs', 'text/plain')).toBe('text/plain');
    expect(servedFileType('wasm.js', 'text/javascript')).toBe('text/javascript');
  });

  it('parseBootHints keeps only the entry document and existing, fitting files', () => {
    const files = new Map([
      ['index.html', { path: 'index.html', type: 'text/html', size: 1 }],
      ['page.mjs', { path: 'page.mjs', type: 'text/javascript', size: 1 }],
      ['configuration.json', { path: 'configuration.json', type: 'application/json', size: 1 }],
      ['x.wasm', { path: 'x.wasm', type: 'application/wasm', size: 1 }],
    ]);
    expect(parseBootHints('{', files, 'index.html')).toBeNull();
    expect(parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', document: 'other.html', modules: ['page.mjs'] }), files, 'index.html')).toBeNull();
    const portable = {format:'tendriller-boot/v1', protocol:'tendriller-page-build/v3-wasm',
      entry:'page.mjs', files:['page.mjs','x.wasm','configuration.json']};
    expect(parseBootHints(JSON.stringify(portable), files, 'index.html')).toEqual({
      document:'index.html', configuration:'configuration.json', modules:['page.mjs'], wasm:[], builtins:{}, workerModules:[],
    });
    expect(parseBootHints(JSON.stringify({...portable, entry:'x.wasm'}), files, 'index.html')?.modules).toEqual([]);
    // No Worker: no WASM is compiled from the document.
    expect(parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', modules: ['page.mjs'], wasm: ['x.wasm'], configuration: 'page.mjs' }), files, 'index.html'))
      .toEqual({ document: 'index.html', modules: ['page.mjs'], wasm: [], builtins: {}, workerModules: [] });
    const hints = parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', configuration: 'configuration.json', modules: ['page.mjs'], worker: 'page.mjs', wasm: ['x.wasm'] }), files, 'index.html')!;
    expect(bootLinks(hints, '/_publications/2/')).toEqual([
      '</_publications/2/configuration.json>; rel=preload; as=fetch; crossorigin',
      '</_publications/2/page.mjs>; rel=preload; as=script; crossorigin',
      '</_publications/2/x.wasm>; rel=preload; as=fetch; crossorigin',
    ]);
  });

  it('does not emit rel=prefetch for Worker chunks (avoids Chromium no-cors/CORS double-download)', () => {
    const files = new Map([
      ['index.html', { path: 'index.html', type: 'text/html', size: 1 }],
      ['page.mjs', { path: 'page.mjs', type: 'text/javascript', size: 1 }],
      ['worker.mjs', { path: 'worker.mjs', type: 'text/javascript', size: 1 }],
      ['chunks/a.mjs', { path: 'chunks/a.mjs', type: 'text/javascript', size: 1 }],
      ['x.wasm', { path: 'x.wasm', type: 'application/wasm', size: 1 }],
    ]);
    const hints = parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', modules: ['page.mjs'], worker: 'worker.mjs', wasm: ['x.wasm'],
      workerModules: ['worker.mjs', 'chunks/a.mjs', 'page.mjs', 'x.wasm', 'missing.mjs'] }), files, 'index.html')!;
    expect(hints.workerModules).toEqual(['worker.mjs', 'chunks/a.mjs', 'page.mjs']);
    expect(bootLinks(hints, '/_publications/3/')).toEqual([
      '</_publications/3/page.mjs>; rel=preload; as=script; crossorigin',
      '</_publications/3/x.wasm>; rel=preload; as=fetch; crossorigin',
    ]);
  });

  it('leaves lazy builtin WASM to the Worker even if the build also lists it as startup WASM', () => {
    const files = new Map([
      ['index.html', { path: 'index.html', type: 'text/html', size: 1 }],
      ['worker.mjs', { path: 'worker.mjs', type: 'text/javascript', size: 1 }],
      ['quickjs.wasm', { path: 'quickjs.wasm', type: 'application/wasm', size: 1 }],
      ['assets/sqlite-cas-1a2b.wasm', { path: 'assets/sqlite-cas-1a2b.wasm', type: 'application/octet-stream', size: 1 }],
      ['page.mjs', { path: 'page.mjs', type: 'text/javascript', size: 1 }],
    ]);
    const hints = parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', worker: 'worker.mjs', wasm: ['quickjs.wasm', 'assets/sqlite-cas-1a2b.wasm'],
      // Unknown builtins, missing files and non-WASM files are dropped
      builtins: { 'chronolog:sqlite': 'assets/sqlite-cas-1a2b.wasm', 'chronolog:machine': 'quickjs.wasm', other: 'page.mjs' } }), files, 'index.html')!;
    expect(hints.builtins).toEqual({ 'chronolog:sqlite': 'assets/sqlite-cas-1a2b.wasm' });
    // The document preloads QuickJS for Worker startup. The Worker can fetch SQLite on demand.
    expect(bootLinks(hints, '/_publications/4/')).toEqual(['</_publications/4/quickjs.wasm>; rel=preload; as=fetch; crossorigin']);
    expect(runtimeBoot(hints)).toEqual({ worker: 'worker.mjs', wasm: ['quickjs.wasm'] });
    // No Worker: no builtin either
    expect(parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', modules: ['page.mjs'], builtins: { 'chronolog:sqlite': 'assets/sqlite-cas-1a2b.wasm' } }), files, 'index.html')!.builtins).toEqual({});
  });
});

describe('the builtins a page\'s programs use (log-builtins.ts)', () => {
  const ref = (source: string) => {
    let h = 0;
    for (const c of source) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return `cas:sha256-${h.toString(16).padStart(64, '0')}`;
  };
  const modules = new Map<string, string>();
  const put = (source: string) => { const r = ref(source); modules.set(r.slice('cas:sha256-'.length), source); return r; };
  const reads: string[] = [];
  const read = async (hash: string) => { reads.push(hash); const s = modules.get(hash); return s === undefined ? null : new TextEncoder().encode(s); };
  const binding = (topic: string, module: string, imports: Record<string, string> = {}, config?: unknown): BindingLike =>
    ({ topic, module, imports, config, programHash: module.slice(-8) });

  it('finds SQL through the module graph: a direct import, a standard SQL module, a helper module or a dynamic import', async () => {
    const sqlStd = put('export const sql = 1;');
    const direct = put("import { open } from 'chronolog:sqlite';\nexport function reduce() {}");
    const viaStd = put("import { sql } from 'chronolog/sql';\nexport const reduce = () => sql;");
    const helper = put("import 'chronolog/sqlite-helpers';");
    const viaHelper = put("import { x } from './helper.mjs';\nexport const reduce = () => x;");
    const dynamic = put("export async function reduce() { await import('chronolog:sqlite'); }");
    const plain = put("import { crdt } from 'chronolog/crdt';\nexport const reduce = () => crdt;");
    const crdt = put('export const crdt = 1;');
    for (const b of [binding('a', direct), binding('a', viaStd, { 'chronolog/sql': sqlStd }), binding('a', viaHelper, { './helper.mjs': helper }), binding('a', dynamic)]) {
      expect(await bindingsBuiltins([b], read)).toEqual(['chronolog:sqlite']);
    }
    expect(await bindingsBuiltins([binding('notes', plain, { 'chronolog/crdt': crdt })], read)).toEqual([]);
  });

  it('counts derivations as the machine (and SQL), and never control topics or the source topic', async () => {
    const plain = put('export const reduce = () => 0;');
    expect(await bindingsBuiltins([binding('build', plain, {}, { derive: { descriptors: {} } })], read)).toEqual(['chronolog:machine', 'chronolog:sqlite']);
    const sql = put("import 'chronolog:sqlite';");
    reads.length = 0;
    expect(await bindingsBuiltins([binding('$admission', sql), binding('source', sql), binding('notes', plain)], read)).toEqual([]);
    expect(reads).toEqual([plain.slice('cas:sha256-'.length)]);
  });

  it('ends on a module the host does not hold, an import cycle or a module that is too large', async () => {
    const a = put("import './b.mjs';"), b = put("import './a.mjs';");
    expect(await bindingsBuiltins([binding('x', a, { './a.mjs': a, './b.mjs': b })], read)).toEqual([]);
    expect(await bindingsBuiltins([binding('x', `cas:sha256-${'f'.repeat(64)}`)], read)).toEqual([]);
    const big = `import 'chronolog:sqlite';${' '.repeat(1024 * 1024)}`;
    expect(await bindingsBuiltins([binding('x', put(big))], read)).toEqual([]);
  });
});
