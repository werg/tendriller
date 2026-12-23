import { env } from 'cloudflare:workers';
// @ts-expect-error Workers have node:zlib (nodejs_compat), their types do not declare it
import { brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { hostedMcpTools } from '../src/mcp-gateway';
import { route } from '../src/router';

describe('hosted cloud MCP sandbox tools & /_tendril/sdk/* runtime bundle', () => {
  it('advertises page_tool_run and page_build (with publishBranch) in hostedMcpTools', () => {
    const toolRun = hostedMcpTools.find(t => t.name === 'page_tool_run');
    const pageBuild = hostedMcpTools.find(t => t.name === 'page_build');
    expect(toolRun).toBeDefined();
    expect(toolRun!.inputSchema.required).toEqual(['applicationId', 'topic']);
    expect(pageBuild).toBeDefined();
    expect(pageBuild!.inputSchema.required).toEqual(['applicationId']);
    expect(Object.keys(pageBuild!.inputSchema.properties)).toContain('publishBranch');
    expect(Object.keys(pageBuild!.inputSchema.properties)).toContain('sourceFiles');
    expect(Object.keys(pageBuild!.inputSchema.properties)).toContain('astPath');
    for (const name of ['page_os_exec', 'page_fs', 'page_fork_and_test', 'page_notebook', 'report_feedback']) {
      expect(hostedMcpTools.find(t => t.name === name), `hostedMcpTools advertises ${name}`).toBeDefined();
    }
  });

  it('sends the build\'s brotli copy of a module to a browser that takes it, and the module itself to one that does not', async () => {
    const origin = env.PUBLIC_BASE ?? 'https://tendriller.dev';
    const get = (accept: string, headers: Record<string, string> = {}, url = `${origin}/_tendril/sdk/kit-page-worker.mjs`) =>
      route(new Request(url, { headers: { 'Accept-Encoding': accept, ...headers } }), env);
    const plain = await get('gzip');
    expect([plain.status, plain.headers.get('Content-Encoding'), plain.headers.get('Vary')]).toEqual([200, null, 'Accept-Encoding']);
    const module = await plain.text();

    for (const url of [`${origin}/_tendril/sdk/kit-page-worker.mjs`, `https://abcdefghijkl.tendriller.site/s/${'a'.repeat(26)}/_tendril/sdk/kit-page-worker.mjs`]) {
      const small = await get('gzip, deflate, br, zstd', {}, url);
      expect([small.status, small.headers.get('Content-Encoding'), small.headers.get('Vary'), small.headers.get('Content-Type')])
        .toEqual([200, 'br', 'Accept-Encoding', 'text/javascript; charset=utf-8']);
      expect(small.headers.get('Access-Control-Allow-Origin')).toBe('*');
      const bytes = new Uint8Array(await small.arrayBuffer());
      expect(bytes.length).toBeLessThan(module.length / 2);
      expect(new TextDecoder().decode(brotliDecompressSync(bytes))).toBe(module);
      // Its own validator: a revalidation is answered, and the plain module's tag is another
      const tag = small.headers.get('ETag')!;
      expect(tag).not.toBe(plain.headers.get('ETag'));
      expect((await get('br', { 'If-None-Match': tag }, url)).status).toBe(304);
    }
    // Named with no weight is a refusal
    const refused = await get('gzip, br;q=0');
    expect(refused.headers.get('Content-Encoding')).toBeNull();
    expect(await refused.text()).toBe(module);
  });

  it('serves pre-bundled /_tendril/sdk/importmap.json, ESM entrypoints, and immutable chunks on service and page origins', async () => {
    const origin = env.PUBLIC_BASE ?? 'https://tendriller.dev';
    const imRes = await route(new Request(`${origin}/_tendril/sdk/importmap.json`), env);
    expect(imRes.status).toBe(200);
    expect(imRes.headers.get('cache-control')).toContain('public');
    const im = await imRes.json() as { imports: Record<string, string> };
    expect(im.imports['@tendriller/core/browser-owner']).toBe('/_tendril/sdk/core-browser-owner.mjs');
    expect(im.imports['@tendriller/kit/helpers/page-worker']).toBe('/_tendril/sdk/kit-page-worker.mjs');
    expect(im.imports['@tendriller/core/sandbox-build']).toBe('/_tendril/sdk/core-sandbox-build.mjs');

    const workerRes = await route(new Request(`${origin}/_tendril/sdk/kit-page-worker.mjs`), env);
    expect(workerRes.status).toBe(200);
    // An opaque-origin preview (sandbox without allow-same-origin) imports these modules with CORS
    expect(workerRes.headers.get('access-control-allow-origin')).toBe('*');
    const workerCode = await workerRes.text();
    expect(workerCode).toContain('servePageWorker');

    // Follow a code-split chunk reference and verify immutable cache headers on a page origin
    const chunkMatch = /chunks\/[A-Za-z0-9._-]+\.mjs/.exec(workerCode);
    expect(chunkMatch).not.toBeNull();
    const pageChunkRes = await route(
      new Request(`https://abcdefghijkl.tendriller.site/s/${'a'.repeat(26)}/_tendril/sdk/${chunkMatch![0]}`),
      env,
    );
    expect(pageChunkRes.status).toBe(200);
    expect(pageChunkRes.headers.get('cache-control')).toContain('immutable');
    expect(pageChunkRes.headers.get('access-control-allow-origin')).toBe('*');
    await pageChunkRes.body?.cancel();
  });

  it('serves /_tendril/home-bundle/manifest.json and bundle assets with CORS on the service origin', async () => {
    const origin = env.PUBLIC_BASE ?? 'https://tendriller.dev';
    const manifestRes = await route(new Request(`${origin}/_tendril/home-bundle/manifest.json`), env);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('access-control-allow-origin')).toBe('*');
    const manifest = await manifestRes.json() as { format: string; files: Array<{ path: string }> };
    expect(manifest.format).toBe('tendriller-home-bundle/v1');
    expect(manifest.files.some(f => f.path === 'index.html')).toBe(true);

    const htmlRes = await route(new Request(`${origin}/_tendril/home-bundle/index.html`), env);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('access-control-allow-origin')).toBe('*');
    await htmlRes.body?.cancel();

    const traversalRes = await route(new Request(`${origin}/_tendril/home-bundle/../secret`), env);
    expect(traversalRes.status).toBe(404);
  });
});
