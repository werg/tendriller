// CLI & manifest tests for E2EE local webapp tunnels (`tools/cli/lib/tunnel.mjs` + `hub-tools.mjs` + `helpers/tunnel.mjs`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverRepoTools } from '../lib/hub-tools.mjs';
import { previewOriginForTunnel } from '@tendriller/core/tunnel';

test('previewOriginForTunnel derives isolated preview-* origins across prod subdomains, localhost, and explicit overrides', () => {
  assert.equal(
    previewOriginForTunnel('dev', { locationLike: { protocol: 'https:', hostname: 'myhub.tendriller.site', port: '' } }),
    'https://preview-dev.tendriller.site',
  );
  assert.equal(
    previewOriginForTunnel('vite_app', { locationLike: { protocol: 'http:', hostname: 'localhost', port: '8787' } }),
    'http://preview-viteapp.localhost:8787',
  );
  assert.equal(
    previewOriginForTunnel('dev', { locationLike: { protocol: 'http:', hostname: 'abc123.localhost', port: '8787' } }),
    'http://preview-dev.localhost:8787',
  );
  assert.equal(
    previewOriginForTunnel('dev', { previewOrigin: 'https://preview.custom.example/' }),
    'https://preview.custom.example',
  );
});

test('discoverRepoTools validates declarative tunnel definitions and rejects non-loopback hosts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tendril-tool-tunnel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validDir = join(dir, '.tendriller/tools/web-preview');
  await mkdir(validDir, { recursive: true });
  await writeFile(join(validDir, 'tool.json'), JSON.stringify({
    id: 'web-preview',
    title: 'Web Preview',
    kind: 'preview',
    tunnel: { port: 5173, host: '127.0.0.1', path: '/app', cmd: 'npm run dev', allowReaders: true },
  }));

  const tools = await discoverRepoTools(dir);
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0].tunnel, {
    port: 5173,
    host: '127.0.0.1',
    path: '/app',
    cmd: 'npm run dev',
    allowReaders: true,
  });

  // Non-loopback host must fail closed at discovery time!
  await writeFile(join(validDir, 'tool.json'), JSON.stringify({
    id: 'web-preview',
    title: 'Bad Tunnel',
    kind: 'preview',
    tunnel: { port: 80, host: '0.0.0.0' },
  }));
  await assert.rejects(() => discoverRepoTools(dir), { code: 'TUNNEL_TARGET_NOT_LOOPBACK' });
});
