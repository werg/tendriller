// The entry document announces what a first visit certainly fetches first (the build's boot
// hints, boot-hints.ts) as Link headers, and passes the page Worker to the runtime; .wasm files
// are always served as application/wasm with immutable caching (compileStreaming needs it).
import { describe, expect, it } from 'vitest';
import { BOOT_HINTS_PATH } from '../src/boot-hints';
import { bindingsBuiltins, type BindingLike } from '../src/log-builtins';
import { createVersion, storeContent } from '../src/files';
import { env } from 'cloudflare:workers';
import { connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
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
  ['page.mjs', 'text/javascript', 'import "./chunks/a b.ts";'],
  ['chunks/a b.mjs', 'text/javascript', 'self.a = 1;'],
  ['worker.mjs', 'text/javascript', 'self.w = 1;'],
  // Signed with a generic type: still served as application/wasm.
  ['assets/engine.wasm', 'application/octet-stream', wasmBytes],
  ['assets/style.css', 'text/css', 'body{}'],
  [BOOT_HINTS_PATH, 'application/json', JSON.stringify(hints)],
];
const config = (html: string) => JSON.parse(/window\.__TENDRIL__=(.*?);<\/script>/.exec(html)![1]!);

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
    const staticOrigin = links[0]?.match(/^<(https:\/\/static\.[^>]+)>; rel=preconnect; crossorigin$/)?.[1] ?? null;
    if (staticOrigin) {
      expect(links[1]).toMatch(new RegExp(`^<${staticOrigin.replaceAll('.', '\\.')}/_tendril/runtime/[0-9a-f]{64}/tendril\\.js>; rel=preload; as=script; crossorigin="anonymous"$`));
      expect(links.slice(2)).toEqual([
        `<${pinned}assets/style.css>; rel=preload; as=style`,
        `<${pinned}configuration.json>; rel=preload; as=fetch`,
        `<${pinned}page.mjs>; rel=preload; as=script; crossorigin`,
        `<${pinned}chunks/a%20b.mjs>; rel=preload; as=script; crossorigin`,
        `<${pinned}assets/engine.wasm>; rel=preload; as=fetch`,
      ]);
    } else {
      expect(links[0]).toMatch(/^<\/_tendril\/runtime\/[0-9a-f]{64}\/tendril\.js>; rel=preload; as=script$/);
      expect(links.slice(1)).toEqual([
        `<${pinned}assets/style.css>; rel=preload; as=style`,
        `<${pinned}configuration.json>; rel=preload; as=fetch`,
        `<${pinned}page.mjs>; rel=preload; as=script; crossorigin`,
        `<${pinned}chunks/a%20b.mjs>; rel=preload; as=script; crossorigin`,
        `<${pinned}assets/engine.wasm>; rel=preload; as=fetch`,
      ]);
    }
    // The runtime starts this Worker and compiles this WASM from the document.
    expect(config(html).boot).toEqual({ worker: 'worker.mjs', wasm: ['assets/engine.wasm'] });

    // Another document of the same publication gets none of the entry's hints.
    const other = await req(h.page_url + 'other.html');
    expect(other.headers.get('Link')!.split(', ').filter(link => !/tendril\.js|\.css|rel=preconnect/.test(link))).toEqual([]);
    expect(config(await other.text()).boot).toBeUndefined();

    // Firefox gets the same: `modulepreload` in a header would make it refuse the page's import map
    const firefox = await req(h.page_url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0' } });
    expect(firefox.headers.get('Link')).toBe(response.headers.get('Link'));
  });

  it('a page whose programs use SQL hands SQLite-CAS to the Worker from the document; another does not fetch it', async () => {
    const h = await create();
    await publish(h, starter({ format: 'tendriller-boot/v1', worker: 'worker.mjs' }));
    const wasm = async () => {
      const response = await req(h.page_url);
      const preloaded = [...response.headers.get('Link')!.matchAll(/<(?:https:\/\/[^/]+)?\/_tendril\/runtime\/[0-9a-f]{64}\/wasm\/([a-z-]+)\.wasm>/g)].map(match => match[1]);
      const planned = config(await response.text()).boot.wasm.map((path: string) => path.split('/').pop());
      return { preloaded, planned };
    };
    expect(await wasm()).toEqual({ preloaded: ['quickjs-ng'], planned: ['quickjs-ng.wasm'] });
    // What the log's boot scan records once a program imports SQL: planned for prestart after
    // DOMContentLoaded, not in head Link preload (keeps tendril.js / kit-private-shell uncontested).
    await inDO(h.id, t => t.db.set('log_builtins', { key: 'notes=x', builtins: ['chronolog:sqlite'] }));
    expect(await wasm()).toEqual({ preloaded: ['quickjs-ng'], planned: ['quickjs-ng.wasm', 'sqlite-cas.wasm'] });
  });

  it('a visitor\'s document asks for the public page\'s log ahead of the Worker; nobody else\'s does', async () => {
    const h = await create();
    await publish(h, starter({ format: 'tendriller-boot/v1', worker: 'worker.mjs' }));
    const bare = `${new URL(h.page_url).origin}/`;
    const asks = async (url: string, init: Parameters<typeof req>[1] = {}) => config(await (await req(url, init)).text()).firstLogRead;
    const opens = async (open: boolean) => {
      await env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = ?, private_log = ? WHERE id = ?').bind(+open, +!open, h.id).run();
      await inDO(h.id, t => { t.db.set('open_readers', open); });
    };
    await opens(true);
    expect(await asks(bare, { anonymous: true })).toBeUndefined();
    const asked: string[] = [];
    const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => { asked.push(`${init?.method} ${String(input)}`); return req(String(input), init); } });
    const { logId } = await createLog(host, { creator: createLogIdentity(), creatorAccountId: h.account! });
    await opens(true);
    const first = await asks(bare, { anonymous: true });
    // Worded as the visitor's own client words it, so that the Worker finds its answer
    await host.boot({ logId, pictures: true, cursors: {} }).catch(() => {});
    expect(asked.at(-1)).toBe(`GET ${h.page_url}${first}`);
    // The owner's device joins the log and asks as itself
    expect(await asks(h.page_url)).toBeUndefined();
    // Nobody reads a private page's log without joining
    await opens(false);
    expect(await (await req(h.page_url, { anonymous: true })).text()).not.toContain('firstLogRead');
  });

  it('a private page\'s document names all the shared files that its shell and its Worker import', async () => {
    const h = await create();
    const files = starter({ format: 'tendriller-boot/v1', modules: ['shell.mjs'], worker: 'worker.mjs' });
    await publish(h, [...files, ['shell.mjs', 'text/javascript', 'import "/_tendril/sdk/kit-private-shell.mjs";']]);
    const html = await (await req(h.page_url)).text();
    const { shared } = config(html).boot as { shared: { base: string; shell: string[]; worker: string[]; app: string[] } };
    expect(shared.shell[0]).toBe('kit-private-shell.mjs');
    expect(shared.worker).toContain('kit-page-worker.mjs');
    const preloads = [...html.matchAll(/<link rel="preload" as="script" crossorigin href="([^"]+)">/g)].map(match => match[1]);
    expect(preloads).toEqual(shared.shell.map(file => shared.base + file));
    // Each is there, under the address its importers give it
    for (const file of [...shared.shell, ...shared.worker, ...shared.app]) {
      const response = await req(new URL(shared.base + file, h.page_url).href);
      expect([file, response.status]).toEqual([file, 200]);
      await response.body?.cancel();
    }

    // A page that is built otherwise has its own files, which its hints name
    const own = await create();
    await publish(own, files.map(file => file[0] === BOOT_HINTS_PATH ? [file[0], file[1], JSON.stringify({ format: 'tendriller-boot/v1', modules: ['page.mjs'], worker: 'worker.mjs' })] : file));
    expect(config(await (await req(own.page_url)).text()).boot.shared).toBeUndefined();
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
  const binding = (topic: string, module: string, imports: Record<string, string> = {}, config?: unknown, builtins?: Record<string, string>): BindingLike =>
    ({ topic, module, imports, config, builtins, programHash: module.slice(-8) });

  it('finds SQL through the module graph, declared builtins, or derivations', async () => {
    const sqlStd = put('export const sql = 1;');
    const direct = put("import { open } from 'chronolog:sqlite';\nexport function reduce() {}");
    const viaStd = put("import { sql } from 'chronolog/sql';\nexport const reduce = () => sql;");
    const helper = put("import 'chronolog/sqlite-helpers';");
    const viaHelper = put("import { x } from './helper.mjs';\nexport const reduce = () => x;");
    const dynamic = put("export async function reduce() { await import('chronolog:sqlite'); }");
    const plain = put("import { crdt } from 'chronolog/crdt';\nexport const reduce = () => crdt;");
    const crdt = put('export const crdt = 1;');
    for (const b of [
      binding('a', direct),
      binding('a', viaStd, { 'chronolog/sql': sqlStd }),
      binding('a', viaHelper, { './helper.mjs': helper }),
      binding('a', dynamic),
      binding('a', `cas:sha256-${'e'.repeat(64)}`, {}, undefined, { 'chronolog:sqlite': `cas:sha256-${'a'.repeat(64)}` }),
    ]) {
      expect(await bindingsBuiltins([b], read)).toEqual(['chronolog:sqlite']);
    }
    expect(await bindingsBuiltins([binding('notes', plain, { 'chronolog/crdt': crdt })], read)).toEqual([]);
  });

  it('ends on a module the host does not hold, an import cycle or a module that is too large', async () => {
    const a = put("import './b.mjs';"), b = put("import './a.mjs';");
    expect(await bindingsBuiltins([binding('x', a, { './a.mjs': a, './b.mjs': b })], read)).toEqual([]);
    expect(await bindingsBuiltins([binding('x', `cas:sha256-${'f'.repeat(64)}`)], read)).toEqual([]);
    const big = `import 'chronolog:sqlite';${' '.repeat(1024 * 1024)}`;
    expect(await bindingsBuiltins([binding('x', put(big))], read)).toEqual([]);
  });
});
