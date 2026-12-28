import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from '../lib/esbuild.ts';
import type { TendrilConfig } from '../../runtime/src/types.ts';

type PublishedConfig = Extract<TendrilConfig, { documentPath: string }>;

function makeConfig(overrides: Partial<PublishedConfig> = {}): PublishedConfig {
  return {
    id: 'page-1',
    base: 'https://page-1.pages.example/',
    version: 1,
    documentPath: 'index.html',
    application: { id: 'notes' } as TendrilConfig['application'],
    features: {} as TendrilConfig['features'],
    publication: {
      id: 'pub-1',
      base: 'https://page-1.pages.example/_publications/pub-1/',
      entry: 'index.html',
      assets: [],
      runtime: {
        id: 'a'.repeat(64),
        version: '0.3.0',
        base: `https://page-1.pages.example/_tendril/runtime/${'a'.repeat(64)}/`,
        features: {} as TendrilConfig['features'],
      },
    },
    ...overrides,
  };
}

async function bundleRuntimeModule<T>(entry: string): Promise<T> {
  const built = await build({
    entryPoints: [new URL(entry, import.meta.url).pathname],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  });
  const code = built.outputFiles[0]!.text;
  return await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`) as T;
}

test('runtimeBase and runtimeAsset prefer sharedRuntimeBase over publication runtime base', async () => {
  const { runtimeAsset, runtimeBase } = await bundleRuntimeModule<{
    runtimeBase(config: TendrilConfig): string;
    runtimeAsset(config: TendrilConfig, path: string): string;
  }>('../../runtime/src/assets.ts');
  const prevLocation = (globalThis as { location?: Location }).location;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://page-1.pages.example/' },
  });
  try {
    const shared = `https://static.pages.example/_tendril/runtime/${'a'.repeat(64)}/`;
    const cfg = makeConfig({ sharedRuntimeBase: shared });
    assert.equal(runtimeBase(cfg), shared);
    assert.equal(runtimeAsset(cfg, 'utility.mjs'), `${shared}utility.mjs`);

    const local = makeConfig();
    assert.equal(runtimeBase(local), local.publication.runtime.base);
    assert.equal(runtimeAsset(local, 'utility.mjs'), `${local.publication.runtime.base}utility.mjs`);
  } finally {
    if (prevLocation === undefined) delete (globalThis as { location?: Location }).location;
    else Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
  }
});

test('importRuntimeAsset falls back from sharedRuntimeBase to publication runtime base', async t => {
  const { importRuntimeAsset } = await bundleRuntimeModule<{
    importRuntimeAsset<T>(config: TendrilConfig, path: string): Promise<T>;
  }>('../../runtime/src/assets.ts');
  const prevLocation = (globalThis as { location?: Location }).location;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://page-1.pages.example/' },
  });
  // The page's own copy, where this process can import it from; the shared one it cannot reach
  const own = await mkdtemp(join(tmpdir(), 'runtime-own-copy-'));
  t.after(() => rm(own, { recursive: true, force: true }));
  await writeFile(join(own, 'voice.mjs'), 'export const copy = "the page’s own";');
  try {
    const cfg = makeConfig({ sharedRuntimeBase: `https://static.pages.example/_tendril/runtime/${'a'.repeat(64)}/` });
    cfg.publication.runtime.base = pathToFileURL(own).href + '/';
    assert.equal((await importRuntimeAsset<{ copy: string }>(cfg, 'voice.mjs')).copy, 'the page’s own');
    await assert.rejects(() => importRuntimeAsset(cfg, 'missing.mjs'));
  } finally {
    if (prevLocation === undefined) delete (globalThis as { location?: Location }).location;
    else Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
  }
});

test('tendril.assetUrl stays on the page origin, where a worker can be started from it', async () => {
  const { pageRuntimeAsset } = await bundleRuntimeModule<{
    pageRuntimeAsset(config: TendrilConfig, path: string): string;
  }>('../../runtime/src/assets.ts');
  const prevLocation = (globalThis as { location?: Location }).location;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://page-1.pages.example/' },
  });
  try {
    const cfg = makeConfig({ sharedRuntimeBase: `https://static.pages.example/_tendril/runtime/${'a'.repeat(64)}/` });
    assert.equal(pageRuntimeAsset(cfg, 'voice-worker.js'), `https://page-1.pages.example/_tendril/runtime/${'a'.repeat(64)}/voice-worker.js`);
    assert.throws(() => pageRuntimeAsset(cfg, '../voice-worker.js'), TypeError);
  } finally {
    if (prevLocation === undefined) delete (globalThis as { location?: Location }).location;
    else Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
  }
});

test('prestartPageWorker preserves absolute cross-origin WASM URLs and fetches them with CORS mode', async () => {
  const { prestartPageWorker } = await bundleRuntimeModule<{
    prestartPageWorker(config: TendrilConfig, scope?: typeof globalThis): { discard(): void } | null;
  }>('../../runtime/src/prestart.ts');
  const prevLocation = (globalThis as { location?: Location }).location;
  const prevFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const posted: unknown[] = [];

  class FakeWorker {
    url: string;
    options: WorkerOptions | undefined;
    constructor(url: string | URL, options?: WorkerOptions) {
      this.url = String(url);
      this.options = options;
    }
    addEventListener() {}
    removeEventListener() {}
    postMessage(data: unknown) { posted.push(data); }
    terminate() {}
  }

  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'https://page-1.pages.example/', origin: 'https://page-1.pages.example' },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response('failed', { status: 404 });
  }) as typeof fetch;

  try {
    const crossWasm = `https://static.pages.example/_tendril/runtime/${'a'.repeat(64)}/wasm/quickjs-ng.wasm`;
    const cfg = makeConfig({
      boot: {
        worker: 'worker.mjs',
        wasm: [crossWasm, '/_tendril/local.wasm'],
      },
    });
    const handle = prestartPageWorker(cfg, { Worker: FakeWorker } as unknown as typeof globalThis);
    assert.ok(handle);
    await new Promise(resolve => setTimeout(resolve, 10));
    handle.discard();

    const plan = posted[0] as { type: string; urls: string[] };
    assert.equal(plan.type, 'wasm-plan');
    assert.deepEqual(plan.urls, [crossWasm, 'https://page-1.pages.example/_tendril/local.wasm']);

    const crossFetch = calls.find(c => c.url === crossWasm);
    const localFetch = calls.find(c => c.url === 'https://page-1.pages.example/_tendril/local.wasm');
    assert.equal(crossFetch?.init?.mode, 'cors');
    assert.equal(crossFetch?.init?.credentials, 'same-origin');
    assert.equal(localFetch?.init?.mode, 'no-cors');
    assert.equal(localFetch?.init?.credentials, 'include');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLocation === undefined) delete (globalThis as { location?: Location }).location;
    else Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
  }
});
