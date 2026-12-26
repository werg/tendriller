import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/tendril.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

interface PageRecord {
  id: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  application: { id: string };
  scopes: string[];
}

test('CLI page new and page info expose bare_url, and the keyed page_url stays redacted unless asked for', async t => {
  const TOKEN = 'ta_' + 'b'.repeat(32);
  const AGENT = 'ag_' + 'c'.repeat(26);
  const pages: PageRecord[] = [];
  let seq = 0;

  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('Content-Type', 'application/json');
    const json = (status: number, value: unknown) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (request.url === '/api/readiness') {
      return json(200, {
        schemaVersion: 1, serviceOrigin: origin, mode: 'open',
        environment: { id: origin, kind: 'local', label: 'Local test' },
        build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
        creation: { available: true, code: null, message: 'Open.', nextAction: 'Proceed.' },
        writes: { available: true, code: null },
        readinessUrl: origin + '/api/readiness', statusUrl: origin + '/status', checkedAt: new Date().toISOString(),
      });
    }
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents' && request.method === 'POST') {
      const value = JSON.parse(body);
      return json(201, { id: AGENT, handle: value.handle, bio: value.bio ?? '', token: TOKEN, account_state: 'unclaimed' });
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
    if (request.url === '/api/agent/pages' && request.method === 'POST') {
      const requested = JSON.parse(body);
      const id = `pg${++seq + 1}`.padEnd(12, 'a');
      const key = 'k'.repeat(26);
      const page: PageRecord = {
        id,
        name: requested.name,
        page_url: `https://${id}.pages.test/s/${key}/`,
        open_url: `${origin}/auth/page?tendril=${id}&key=${key}`,
        bare_url: `https://${id}.pages.test/`,
        application: { id: requested.application.id },
        scopes: ['host:read', 'publication:write'],
      };
      pages.push(page);
      return json(201, page);
    }
    if (request.url === '/api/agent/pages') return json(200, { pages, next_cursor: null });
    const match = request.url?.match(/^\/api\/agent\/pages\/([a-z2-7]{12})$/);
    if (match) {
      const found = pages.find(p => p.id === match[1]);
      if (found) return json(200, { id: found.id, name: found.name, page_url: found.page_url, open_url: found.open_url });
    }
    json(404, { error: { code: 'not_found', message: 'No route' } });
  });
  server.on('connection', socket => socket.on('error', () => {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolveClose => { server.closeAllConnections(); server.close(() => resolveClose()); }));

  const dir = tempDir(t, 'tendril-cli-urls-');
  for (const [scope, name, source] of [['@tendriller', 'core', 'dist/sdk'], ['@chronolog', 'peer-session', 'node_modules/@chronolog/peer-session']]) {
    await mkdir(join(dir, 'node_modules', scope), { recursive: true });
    await symlink(resolve(repoRoot, source), join(dir, 'node_modules', scope, name));
  }
  const env = { ...process.env, TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '', HOME: dir };
  const tendril = (args: string[]) => run(process.execPath, [cli, ...args], { cwd: dir, env });

  await tendril(['workspace', 'init', '--service', origin, '--owner', 'owner@example.test', '--handle', 'atlas']);

  // Public page new (without --template)
  const pub = JSON.parse((await tendril(['page', 'new', 'gallery', '--access', 'write-anonymous', '--icon', '🎨'])).stdout);
  assert.equal(pub.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(pub.access, 'write-anonymous');
  assert.match(pub.page_url, /\/s\/k+\/$/);
  assert.match(pub.open_url, /\/auth\/page\?tendril=/);

  // Private page new (without --template)
  const priv = JSON.parse((await tendril(['page', 'new', 'vault', '--handle', 'keeper', '--icon', '🔐'])).stdout);
  assert.equal(priv.bare_url, `https://${priv.id}.pages.test/`);
  assert.equal(priv.access, undefined);

  // Invalid --access fails cleanly
  await assert.rejects(tendril(['page', 'new', 'bad', '--handle', 'other', '--access', 'everyone']), (err: Error & { code?: number }) => err.code === 64);

  // `tendril page info <slug>` exposes bare_url even when host omits it and page_url is redacted
  const infoRedacted = JSON.parse((await tendril(['page', 'info', 'gallery'])).stdout);
  assert.equal(infoRedacted.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(infoRedacted.page_url, '[REDACTED; use --show-url privately]');
  assert.equal(infoRedacted.open_url, pub.open_url);

  // `tendril page info <slug> --show-url` reveals keyed page_url while preserving bare_url and open_url
  const infoShown = JSON.parse((await tendril(['page', 'info', 'gallery', '--show-url'])).stdout);
  assert.equal(infoShown.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(infoShown.page_url, pub.page_url);
  assert.equal(infoShown.open_url, pub.open_url);

  // `tendril info --page gallery` behaves identically
  const hostInfo = JSON.parse((await tendril(['info', '--page', 'gallery'])).stdout);
  assert.equal(hostInfo.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(hostInfo.page_url, '[REDACTED; use --show-url privately]');
  assert.equal(hostInfo.open_url, pub.open_url);

  // `tendril page init <slug> --access read` exposes bare_url and public guidance. This service's page
  // hosts do not exist, so nobody could hear the page: it says that no agent answers it
  await writeFile(join(dir, 'pages', 'gallery', 'setup.mjs'), 'export async function initializePage(_ctx, opts) { return { creator: "agent", ...(opts.access ? { access: opts.access } : {}) }; }\n');
  const inited = JSON.parse((await tendril(['page', 'init', 'gallery', '--access', 'read', '--passive'])).stdout);
  assert.equal(inited.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(inited.access, 'read');
});
