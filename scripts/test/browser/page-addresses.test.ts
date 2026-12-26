// The service worker of a page's address, in Chromium against a local host: it is the host's own,
// whatever file a page asks for as one, and an address shows the page it belongs to now.
// Run (after npm run build:artifacts): node --test scripts/test/browser/page-addresses.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import type { Browser } from '@playwright/test';
import { bytesToHex, generateMlKemKeyPair } from '@chronolog/peer-session';
import { connectLogService, createLog, createLogIdentity, LogApplicationSession, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { setGlobalDispatcher } from 'undici';
import { publicAccessAssertions } from '../../../session/log-forks.ts';
import { createLocalDispatcher, fixtureBrowserOptions, localCertificatePin, startPackedHost } from '../../first-app-fixture.ts';
import { freePort } from '../../lib/free-port.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

interface PageFixture {
  id: string;
  account: string;
  token: string;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PORT = await freePort();
const NAME = 'garden-club';
const ADDRESS = `https://${NAME}.pages.localhost:${PORT}/`;
setGlobalDispatcher(createLocalDispatcher());

let directory: string;
let host: Awaited<ReturnType<typeof startPackedHost>>;
const db = (sql: string, ...values: unknown[]) => {
  if (!host.accounts) throw Error('host accounts database not initialized');
  return host.accounts.batch([host.accounts.prepare(sql).bind(...values)]);
};

async function makePage(
  name: string,
  files: Record<string, [type: string, text: string]>,
  { open = false }: { open?: boolean } = {},
): Promise<PageFixture> {
  const account = randomUUID();
  const token = randomUUID();
  const now = Date.now();
  const email = `${name}@example.test`;
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
  await db("INSERT INTO accounts(id,created_at,email,plan,access_mode) VALUES(?,?,?,'pro','separate')", account, now, email);
  await db("INSERT INTO identities(provider,subject,account_id,login,email,created_at) VALUES('github',?,?,?,?,?)", account, account, name, email, now);
  await db("INSERT INTO identity_emails(provider,subject,email) VALUES('github',?,?)", account, email);
  await db('INSERT INTO sessions(hash,account_id,created_at,expires_at) VALUES(?,?,?,?)', sha256(token), account, now, now + 86_400_000);
  const post = async (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<unknown> => {
    const res = await fetch(host.service + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal(res.status, 201, await res.clone().text());
    return res.json();
  };
  const publicKey = Buffer.from(createLogIdentity().publicKeyHex, 'hex').toString('base64url');
  const agent = (await post('/api/agents', { owner: email, handle: name, publicKey, wrapKey: bytesToHex(generateMlKemKeyPair().publicKey) })) as { token: string };
  const page = (await post('/api/agent/pages', { name }, { Authorization: `Bearer ${agent.token}` })) as { id: string; page_url: string };
  // The owner's first sign-in claims it
  const key = new URL(page.page_url).pathname.split('/')[2];
  const origin = new URL(page.page_url).origin;
  const claim = await fetch(`${host.service}/auth/page?tendril=${page.id}&key=${key}`, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${token}` } });
  assert.equal(claim.status, 303, await claim.text());
  const Cookie = (await fetch(claim.headers.get('Location') as string, { redirect: 'manual' })).headers.get('Set-Cookie')?.split(';')[0] ?? '';
  const asOwner = (input: string | URL | Request, init: RequestInit = {}) =>
    fetch(input, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Cookie, Origin: origin } });
  const base = `${page.page_url}_tendril/log`;
  const owner = createLogIdentity();
  const service = connectLogService(base, { fetch: asOwner });
  const genesis = await createLog(service, { creator: owner, creatorAccountId: account, ...(open ? { initialAuthority: publicAccessAssertions({ openRead: true }) } : {}) });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  const entries = Object.entries(files).map(([path, [type, text]]) => ({ path, type, text, hash: sha256(text), size: Buffer.byteLength(text) }));
  const stored = await asOwner(`${base}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assets: entries.map(({ hash, type, text }) => ({ hash, type, bytes: Buffer.from(text).toString('base64') })) }),
  });
  assert.equal(stored.status, 200, await stored.text());
  await app.publishRelease({
    branch: 'main',
    treeRoot: `cas:sha256-${entries[0].hash}`,
    entry: 'index.html',
    files: Object.fromEntries(entries.map(({ path, hash, size, type }) => [path, { hash, size, type }])),
  });
  await app.close();
  return { id: page.id, account, token };
}

/** Bind the address to `page`, as its owner's choice does, and wait until the host routes it there. */
async function bind(page: PageFixture): Promise<void> {
  await db('DELETE FROM page_subdomains');
  await db('INSERT INTO page_subdomains(subdomain,account_id,tendril_id,created_at,updated_at) VALUES(?,?,?,1,1)', NAME, page.account, page.id);
  for (const until = Date.now() + 45_000; ; await new Promise<void>(resolve => setTimeout(resolve, 1_000))) {
    const res = await fetch(ADDRESS, { redirect: 'manual' });
    const body = await res.text();
    if (body.includes(`"id":"${page.id}"`) || res.headers.get('Location')?.includes(page.id)) return;
    assert.ok(Date.now() < until, `the address stayed with its former page: ${res.status} ${res.headers.get('Location')} ${body.slice(0, 200)}`);
  }
}

const device = createLogIdentity().publicKeyHex;
const WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate' || new URL(event.request.url).pathname !== '/') return;
  event.respondWith((async () => {
    const answer = await fetch('/_tendril/log/attest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: '${device}' }) });
    return new Response('<!doctype html><title>First page</title><p>From the worker: ' + answer.status, { headers: { 'Content-Type': 'text/html' } });
  })());
});`;
// Neither page starts the host's worker by itself, so that what is seen is the address's
const html = (title: string): [string, string] => [
  'text/html',
  `<!doctype html><html><head><script>window.__TENDRIL_NO_SW__ = true</script><title>${title}</title></head><body><p>${title}</p></body></html>`,
];

let first: PageFixture;
let second: PageFixture;
let browser: Browser;

test.before(async () => {
  directory = ownedTempDir('taddresses-');
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
  const engine = join(directory, 'engine');
  await mkdir(engine, { recursive: true });
  await promisify(execFile)('tar', ['-xzf', join(root, 'dist', `tendriller-engine-${version}.tgz`), '-C', engine]);
  host = await startPackedHost({ root, engine, directory, port: PORT });
  first = await makePage('first', { 'index.html': html('First page'), 'own.js': ['text/javascript', WORKER], 'own.mjs': ['text/javascript', WORKER] }, { open: true });
  second = await makePage('second', { 'index.html': html('Second page') });
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await browser?.close().catch(() => {});
  await host?.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'taddresses-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test("a page's own file does not become its address's service worker", { timeout: 300_000 }, async () => {
  await bind(first);
  const context = await browser.newContext();
  const tab = await context.newPage();
  // The second page's owner
  await context.addCookies([{ name: '__Host-tendriller', value: second.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const text = () => tab.locator('p').first().innerText();
  /** Register `url`, already in the browser's cache as a file; the address's workers then. */
  const register = (url: string, options: RegistrationOptions = {}) =>
    tab.evaluate(async ([script, settings]) => {
      const file = await fetch(script);
      await file.text();
      const outcome = await navigator.serviceWorker.register(script, settings).then(() => 'registered', (error: unknown) => (error instanceof Error ? error.name : String(error)));
      return [file.status, outcome, (await navigator.serviceWorker.getRegistrations()).length];
    }, [url, options] as const);
  await tab.goto(ADDRESS);
  assert.equal(await text(), 'First page');
  const attempts: Array<[string, RegistrationOptions?]> = [
    ['/own.js'],
    ['/own.js', { updateViaCache: 'all' }],
    ['/own.mjs', { type: 'module' }],
    ['/_publications/1/own.js'],
    ['/_publications/1/own.js', { updateViaCache: 'all' }],
  ];
  for (const [url, options] of attempts) {
    assert.deepEqual(await register(url, options), [200, 'TypeError', 0], `${url} ${JSON.stringify(options)}`);
  }
  assert.deepEqual(await register('/_tendril/sw.js'), [200, 'registered', 1]);
  await tab.evaluate(async () => {
    for (const each of await navigator.serviceWorker.getRegistrations()) await each.unregister();
  });

  await bind(second);
  const asked: string[] = [];
  context.on('request', request => asked.push(new URL(request.url()).pathname));
  await tab.goto(ADDRESS);
  assert.equal(await text(), 'Second page');
  assert.ok(!asked.some(path => path.endsWith('/attest')), 'nothing asked for a sign-in of a device');
  await context.close();
});
