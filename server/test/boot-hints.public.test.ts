// The entry document announces what a first visit certainly fetches first (the build's boot
// hints, boot-hints.ts) as Link headers, and passes the page Worker to the runtime; .wasm files
// are always served as application/wasm with immutable caching (compileStreaming needs it).
import { describe, expect, it } from 'vitest';
import { BOOT_HINTS_PATH, bootLinks, parseBootHints } from '../src/boot-hints';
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
      if (url.includes('_publications/')) expect(response.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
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
    // No Worker: no WASM is compiled from the document.
    expect(parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', modules: ['page.mjs'], wasm: ['x.wasm'], configuration: 'page.mjs' }), files, 'index.html'))
      .toEqual({ document: 'index.html', modules: ['page.mjs'], wasm: [], workerModules: [] });
    const hints = parseBootHints(JSON.stringify({ format: 'tendriller-boot/v1', configuration: 'configuration.json', modules: ['page.mjs'], worker: 'page.mjs', wasm: ['x.wasm'] }), files, 'index.html')!;
    expect(bootLinks(hints, '/_publications/2/')).toEqual([
      '</_publications/2/configuration.json>; rel=preload; as=fetch; crossorigin',
      '</_publications/2/page.mjs>; rel=preload; as=script; crossorigin',
      '</_publications/2/x.wasm>; rel=preload; as=fetch; crossorigin',
    ]);
  });

  it('preloads the Worker\'s first module wave (into the HTTP cache its own fetches hit), never twice, only JavaScript files', () => {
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
      '</_publications/3/worker.mjs>; rel=preload; as=script; crossorigin',
      '</_publications/3/chunks/a.mjs>; rel=preload; as=script; crossorigin',
    ]);
    // Hints stored before workerModules existed still produce their links.
    const { workerModules: _, ...stored } = hints;
    expect(bootLinks(stored as typeof hints, '/_publications/3/')).toHaveLength(2);
  });
});
