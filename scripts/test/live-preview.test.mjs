// SPDX-License-Identifier: MIT
// Full-stack Live Preview inside Desktop UI: asset inlining, fetch bridge injection,
// dynamic in-guest JS/Python API routing, static VFS fallback, and path-traversal rejection.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPreviewDocument, dispatchPreviewRequest } from '../../docs/tutorial/templates/desktop/live-preview.mjs';
import { fake } from './helpers/fake.mjs';

test('buildPreviewDocument inlines relative VFS scripts/styles and injects the fetch bridge', () => {
  const html = '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>';
  const doc = buildPreviewDocument(html, {
    assets: {
      'style.css': 'body { color: #123; }',
      'page.mjs': 'fetch("/api/health").then(r => r.json());',
    },
    apiPrefix: '/api',
    bridgeId: 'test-bridge',
  });
  assert.match(doc, /<style data-vfs-href="\.\/style\.css">body \{ color: #123; \}<\/style>/u);
  assert.match(doc, /<script type="module" data-vfs-src="\.\/page\.mjs">fetch\("\/api\/health"\)/u);
  assert.match(doc, /chronolog-live-preview\/v1/u);
  assert.match(doc, /test-bridge/u);
});

test('dispatchPreviewRequest routes /api/* to dynamic WASI handlers, serves static files, and rejects path traversal', async () => {
  const calls = [];
  const files = new Map([
    ['/shared/app/index.html', '<h1>Hi</h1>'],
    ['/shared/app/data.json', '{"v":1}'],
  ]);
  const fakeOs = {
    async run(cmd, opts) {
      calls.push({ cmd, env: opts?.env });
      const req = JSON.parse(opts.env.cl_preview_req);
      if (req.url === '/api/boom') return { ok: false, stderr: 'ReferenceError: boom' };
      return {
        ok: true,
        stdout: JSON.stringify({ status: 201, headers: { 'x-echo': req.method }, body: { ok: true, url: req.url, body: req.body } }) + '\n',
      };
    },
    file: path => ({
      async readText() { return files.get(path) ?? null; },
    }),
  };

  // Dynamic JS handler
  const dyn = await dispatchPreviewRequest(fake(fakeOs), { method: 'POST', url: '/api/items?a=1', headers: {}, body: '{"name":"x"}' }, {
    appDir: '/shared/app',
    handlerPath: '/shared/app/api.mjs',
  });
  assert.equal(dyn.status, 201);
  assert.equal(dyn.mode, 'dynamic');
  assert.equal(dyn.headers['x-echo'], 'POST');
  assert.deepEqual(JSON.parse(dyn.body), { ok: true, url: '/api/items?a=1', body: '{"name":"x"}' });
  assert.match(calls[0].cmd, /^js -e /u);

  // Dynamic Python handler auto-detected from .py extension
  const py = await dispatchPreviewRequest(fake(fakeOs), { method: 'GET', url: '/api/ping', headers: {}, body: '' }, {
    appDir: '/shared/app',
    handlerPath: '/shared/app/api.py',
  });
  assert.equal(py.status, 201);
  assert.match(calls[1].cmd, /^python3 -c /u);

  // Dynamic handler failure -> 500 JSON error
  const fail = await dispatchPreviewRequest(fake(fakeOs), { method: 'GET', url: '/api/boom', headers: {}, body: '' }, {
    appDir: '/shared/app',
    handlerPath: '/shared/app/api.mjs',
  });
  assert.equal(fail.status, 500);
  assert.equal(fail.mode, 'error');
  assert.match(fail.body, /PREVIEW_HANDLER_FAILED/u);

  // Static VFS file serving
  const stat = await dispatchPreviewRequest(fake(fakeOs), { method: 'GET', url: '/data.json' }, { appDir: '/shared/app' });
  assert.equal(stat.status, 200);
  assert.equal(stat.mode, 'static');
  assert.equal(stat.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(stat.body, '{"v":1}');

  // Missing static file -> 404
  const missing = await dispatchPreviewRequest(fake(fakeOs), { method: 'GET', url: '/nope.js' }, { appDir: '/shared/app' });
  assert.equal(missing.status, 404);

  // Path traversal rejected with 400
  const traversal = await dispatchPreviewRequest(fake(fakeOs), { method: 'GET', url: '/../etc/passwd' }, { appDir: '/shared/app' });
  assert.equal(traversal.status, 400);
});

test('buildPreviewDocument surfaces missing relative VFS scripts and installs runtime error trap instead of hanging on Loading…', () => {
  const html = '<!doctype html><html><body><div id="app">Loading…</div><script type="module" src="./page.mjs"></script></body></html>';
  const doc = buildPreviewDocument(html, { assets: {}, bridgeId: 'missing-test' });
  assert.match(doc, /data-vfs-missing="\.\/page\.mjs"/u);
  assert.match(doc, /Preview script not found in VFS: \.\/page\.mjs/u);
  assert.match(doc, /__tendrilPreviewError/u);
  assert.doesNotMatch(doc, /<script type="module" src="\.\/page\.mjs"><\/script>/u);
});
