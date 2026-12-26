// Desktop live preview requests: in-guest handlers, static files and path traversal.
import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchPreviewRequest } from '../../docs/tutorial/templates/desktop/live-preview.ts';
import { fake } from './helpers/fake.ts';

interface PreviewRunOptions {
  readonly env?: Readonly<Record<string, string>> | null;
}

interface PreviewRequestPayload {
  method: string;
  url: string;
  body: string;
}

test('dispatchPreviewRequest routes /api/* to dynamic WASI handlers, serves static files, and rejects path traversal', async () => {
  const files = new Map<string, string>([
    ['/shared/app/index.html', '<h1>Hi</h1>'],
    ['/shared/app/data.json', '{"v":1}'],
  ]);
  const fakeOs = {
    async run(_cmd: string, opts?: PreviewRunOptions) {
      const req = JSON.parse(opts?.env?.cl_preview_req ?? '') as PreviewRequestPayload;
      if (req.url === '/api/boom') return { ok: false, stderr: 'ReferenceError: boom' };
      return {
        ok: true,
        stdout: JSON.stringify({ status: 201, headers: { 'x-echo': req.method }, body: { ok: true, url: req.url, body: req.body } }) + '\n',
      };
    },
    file: (path: string) => ({
      async readText() { return files.get(path) ?? null; },
    }),
  };

  // Dynamic JS handler
  const dyn = await dispatchPreviewRequest(
    fake(fakeOs),
    { method: 'POST', url: '/api/items?a=1', headers: {}, body: '{"name":"x"}' },
    { appDir: '/shared/app', handlerPath: '/shared/app/api.mjs' },
  );
  assert.equal(dyn.status, 201);
  assert.equal(dyn.mode, 'dynamic');
  assert.equal(dyn.headers['x-echo'], 'POST');
  assert.deepEqual(JSON.parse(dyn.body), { ok: true, url: '/api/items?a=1', body: '{"name":"x"}' });

  // Dynamic Python handler auto-detected from .py extension
  const py = await dispatchPreviewRequest(
    fake(fakeOs),
    { method: 'GET', url: '/api/ping', headers: {}, body: '' },
    { appDir: '/shared/app', handlerPath: '/shared/app/api.py' },
  );
  assert.equal(py.status, 201);

  // Dynamic handler failure -> 500 JSON error
  const fail = await dispatchPreviewRequest(
    fake(fakeOs),
    { method: 'GET', url: '/api/boom', headers: {}, body: '' },
    { appDir: '/shared/app', handlerPath: '/shared/app/api.mjs' },
  );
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
