// Shared setup for isolated first-app harnesses (scripts/test-first-app.mjs and
// scripts/test-chaos.mjs): loopback-only networking, the packed host under
// Miniflare with synthetic account sessions, the agent program process and the
// synthetic owner claim. Nothing here is shipped; it consumes built public artifacts.
import { execFile, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { packedEngineModules } from './packed-engine-modules.mjs';
import { createAttestationKey } from './attestation-key.mjs';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { once } from 'node:events';
import { connect as connectTls } from 'node:tls';
import { createLocalDispatcher } from './local-desktop-network.mjs';
export { createLocalDispatcher };
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions, unstable_splitSqlQuery } from 'wrangler';
import { FIRST_APP_WEBSOCKET_PROXY_WORKER } from './first-app-websocket-host.mjs';
import { ensureLocalDesktopAssets } from './publish-runtime.mjs';
import { provideHostImages } from './lib/fixture-host-images.mjs';

const require = createRequire(import.meta.url);
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
const FILL_SCRIPT = join(REPOSITORY, 'scripts/fill-shared-images.mjs');
// Harnesses are hermetic: the CLIs and agent programs they spawn find their workspace from their own
// directory, never a TENDRIL_WORKSPACE the developer's shell or a session hook exports.
delete process.env.TENDRIL_WORKSPACE;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export const DEFAULT_FIXTURE_PORT = 8790;
/**
 * The windows of page logs on the first-app runs' host (`startPackedHost({ pageSettlement })`). A
 * write is final once the host's window behind it closes, so the runs that check the host settles a
 * write wait a few windows (`FIRST_APP_SETTLE_WAIT_MS`), not the default five minutes. The window
 * still outlasts the run's deliberately late writes (an earlier-dated note or SQL change submitted
 * after later ones, an offline save): a write that reaches the host after its window closed is
 * refused as late.
 */
export const FIRST_APP_PAGE_SETTLEMENT = Object.freeze({ quietMs: 30_000, intervalMs: 1_000 });
export const FIRST_APP_SETTLE_WAIT_MS = 3 * FIRST_APP_PAGE_SETTLEMENT.quietMs;
export const serviceOrigin = (port = DEFAULT_FIXTURE_PORT) => `https://service.localhost:${port}`;
export const FIXTURE_OWNER = Object.freeze({ account: 'e2e-owner', email: 'owner@example.test', token: 'tendriller-local-e2e-session' });

/** Write the child-process preload that installs the loopback-only dispatcher. */
export async function writeLocalNetworkPreload(path) {
  await writeFile(path, `import { Agent, setGlobalDispatcher, WebSocket } from ${JSON.stringify(pathToFileURL(require.resolve('undici')).href)};
${createLocalDispatcher.toString()}
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);
// Creating a page starts the workspace's agent program so its people are heard. A fixture runs that
// program itself, when its scenario calls for one; TENDRIL_NO_AUTO_AGENT=0 keeps the product behavior.
const [, script = '', area, action] = process.argv;
if (script.endsWith('setup.mjs') || (area === 'page' && ['new', 'init', 'fork', 'publish'].includes(action))) process.env.TENDRIL_NO_AUTO_AGENT ??= '1';
const sockets = new Set();
globalThis.WebSocket = class extends WebSocket {
  constructor(url, protocols = []) {
    super(url, { protocols, dispatcher }); sockets.add(this);
    this.addEventListener('close', () => sockets.delete(this), {once:true});
  }
};
export async function closeLocalTransport() {
  // Never turn a leaked OPEN application socket into a successful owner close.
  if ([...sockets].some(socket => socket.readyState < 2)) throw Error('Native owner left an open fixture WebSocket');
  await Promise.all([...sockets].map(socket => new Promise((resolve, reject) => {
    const close = () => { clearTimeout(timer); socket.removeEventListener('close', close); resolve(); };
    const timer = setTimeout(() => {
      socket.removeEventListener('close', close);
      const url = new URL(socket.url), lane = url.searchParams.get('lane');
      reject(Error('Native WebSocket close handshake did not finish: ' + url.pathname +
        (['reliable','live'].includes(lane) ? ' lane=' + lane : '') + ' readyState=' + socket.readyState));
    }, 3000);
    socket.addEventListener('close', close, {once:true}); if (socket.readyState === 3) close();
  })));
  // This pool belongs to the loopback/TLS fixture, not to the public bootstrap.
  // Graceful close drains outstanding requests; it does not destroy live work.
  await dispatcher.close();
}
`);
  return path;
}

export async function localCertificatePin(port = DEFAULT_FIXTURE_PORT) {
  return new Promise((resolve, reject) => {
    const socket = connectTls({ host: '127.0.0.1', port,
      servername: 'service.localhost', rejectUnauthorized: false });
    const finish = (error, value) => {
      clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => finish(Error('Local fixture certificate was unavailable')), 5_000);
    socket.once('error', error => finish(error));
    socket.once('secureConnect', () => {
      try {
        const certificate = new X509Certificate(socket.getPeerCertificate().raw);
        finish(null, createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('base64'));
      } catch (error) { finish(error); }
    });
  });
}

/**
 * A self-signed certificate (2 days, in `directory`) naming the fixture's service and page origins, for a client that
 * verifies TLS as usual and trusts this one certificate as an extra root (NODE_EXTRA_CA_CERTS): the release's tendril
 * executable, which runs no preload. Node matches no wildcard over a single label such as *.localhost, so the
 * service name is listed itself. Pass it to `startPackedHost({ certificate })`.
 */
export async function fixtureCertificate(directory) {
  const key = join(directory, 'fixture-key.pem'), cert = join(directory, 'fixture-cert.pem');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-subj', '/CN=service.localhost', '-addext', 'subjectAltName=DNS:service.localhost,DNS:pages.localhost,DNS:*.pages.localhost,DNS:localhost,IP:127.0.0.1',
    '-addext', 'basicConstraints=CA:FALSE', '-keyout', key, '-out', cert]);
  return { key: await readFile(key, 'utf8'), cert: await readFile(cert, 'utf8'), certPath: cert };
}

/** Chromium options that trust only this loopback fixture certificate and
 * route every *.localhost page origin to the fixture port. With `frontPort` (an HTTP/2 front,
 * scripts/harness/h2-front.mjs), the browser reaches the host through that front instead; the
 * origins (and their ports) stay the host's. */
export function fixtureBrowserOptions(/** @type {{ certificatePin: string, port?: number, frontPort?: number }} */ { certificatePin, port = DEFAULT_FIXTURE_PORT, frontPort }) {
  const target = frontPort ?? port;
  return { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: [`--host-resolver-rules=MAP *.localhost:443 127.0.0.1:${target}, MAP *.localhost:${port} 127.0.0.1:${target}, MAP *.localhost 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${certificatePin}`] };
}

/** Run scripts/fill-shared-images.mjs against a fixture host, each line of its output to `log`; fails past `timeoutMs`. */
async function fillFixtureImages({ service, directory, log, timeoutMs, env }) {
  const preload = await writeLocalNetworkPreload(join(directory, 'images-network.mjs'));
  const { TENDRIL_SANDBOX_ROOT: _sandbox, ...childEnv } = env;
  // The package catalogue comes from its release on GitHub, which the preload refuses: into the machine's cache first
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `import { nixCatalogue } from ${JSON.stringify(pathToFileURL(join(REPOSITORY, 'scripts/lib/os-images.mjs')).href)};
await (await nixCatalogue())?.store();`], { cwd: REPOSITORY, env: childEnv, timeout: timeoutMs });
  const child = spawn(process.execPath, ['--import', preload, FILL_SCRIPT, service], { cwd: REPOSITORY, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const tail = [];
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => {
    tail.push(line); if (tail.length > 40) tail.shift();
    log(line);
  });
  const timer = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000).unref(); }, timeoutMs);
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timer));
  if (code !== 0) throw Error(`The OS image fill exited ${code ?? signal}${signal ? ` (bound ${Math.round(timeoutMs / 1000)} s)` : ''}; its last lines:\n${tail.join('\n')}`);
}

/** The Desktop's external app bundles in a fixture host's FILES bucket (publish-runtime.mjs). */
export async function seedDesktopAssets(host, { root, directory }) {
  const files = await host.getR2Bucket('FILES', 'first-app-packed-host');
  return ensureLocalDesktopAssets({
    manifestPath: join(root, 'dist/kit/templates/desktop/desktop-assets.mjs'),
    sourceDir: join(root, 'docs/tutorial/templates/desktop-assets'),
    stateDir: join(directory, 'host-state'),
    upload: async ({ key, path, type }) => { await files.put(key, await readFile(path), { httpMetadata: { contentType: type } }); },
  });
}

/** The starter kit's manifest, as far as the host reads it. @typedef {{ composition: { id: string, core: { source: string } } }} Kit */
/**
 * Start the unchanged packed engine Worker (behind the test-only WebSocket
 * forwarding Worker) with isolated persistent storage. On first start the
 * account migrations run and a synthetic owner session plus an MCP OAuth grant
 * are seeded. `restart()` disposes and reopens the same storage (same OAuth key).
 */
export async function startPackedHost(/** @type {{ root: string, engine: string, directory: string, kit?: Kit, port?: number, seed?: boolean, proxyScript?: string, oauthScopes?: string[], pageSettlement?: { quietMs?: number, intervalMs?: number }, certificate?: { key: string, cert: string } }} */ { root, engine, directory, kit, port = DEFAULT_FIXTURE_PORT, seed = true,
  // Callers may supply their own proxy (the bench counts frames, chaos tracks sockets); the
  // default proxy is dependency-free and gate-inert.
  proxyScript = FIRST_APP_WEBSOCKET_PROXY_WORKER,
  // Scopes the synthetic OAuth client may hold (chaos adds applications:read/write for hosted MCP).
  oauthScopes = ['tendrils:create', 'tendrils:list'],
  // Windows `{ quietMs, intervalMs }` for page logs created on this host (TEST_PAGE_SETTLEMENT_JSON):
  // a run that checks the host settles a write passes them; others keep the default.
  pageSettlement,
  // `fixtureCertificate()` to serve instead of Miniflare's built-in one (which names only localhost).
  certificate }) {
  const SERVICE = serviceOrigin(port);
  // Use the public runtime API directly: address-printing in the dev CLI needs
  // network-interface inspection that restricted execution hosts may disallow.
  const { workerOptions: sourceOptions } = unstable_getMiniflareWorkerOptions(join(root, 'server/wrangler.jsonc'));
  // The engine archive is already one bundled module; source-loader rules do
  // not apply to it (and are intentionally unsupported by the v5 converter).
  const { modulesRules: _sourceRules, ...workerOptions } = sourceOptions;
  // These credentials exist only in the isolated synthetic host. Exercise the
  // actual OAuth verifier, scope checks and MCP setup route without a provider.
  const oauthKey = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const oauthJwk = { ...await crypto.subtle.exportKey('jwk', oauthKey.privateKey), alg: 'RS256', kid: 'first-app-test' };
  const oauthConfiguration = { resource: SERVICE + '/mcp', clients: [{ id: 'first-app-test', name: 'First app test',
    redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'], scopes: [...oauthScopes] }] };
  // Pages pin the host attestation key; restart() and golden-copy restarts keep the same identity with the same storage.
  const attestationKeyPath = join(directory, 'host-attestation-key.json');
  let attestationKey;
  try {
    attestationKey = await readFile(attestationKeyPath, 'utf8');
  } catch {
    attestationKey = JSON.stringify(createAttestationKey());
    await writeFile(attestationKeyPath, attestationKey, { mode: 0o600 });
  }
  const engineModules = await packedEngineModules(join(engine, 'package'));
  const options = () => ({ ...convertV4MiniflareOptions(/** @type {Parameters<typeof convertV4MiniflareOptions>[0]} */ ({
    host: '127.0.0.1', port, https: true, cf: false, ...(certificate ? { httpsKey: certificate.key, httpsCert: certificate.cert } : {}),
    workers: [
      { name: 'first-app-network', modules: true, script: proxyScript,
        compatibilityDate: workerOptions.compatibilityDate, serviceBindings: { PACKED_HOST: 'first-app-packed-host' } },
      { ...workerOptions, name: 'first-app-packed-host',
        ...engineModules,
        bindings: { .../** @type {object} */ (workerOptions.bindings), PUBLIC_BASE: SERVICE, PAGE_BASE_DOMAIN: 'pages.localhost',
          OAUTH_SIGNING_JWK: JSON.stringify(oauthJwk), OAUTH_CONFIG_JSON: JSON.stringify(oauthConfiguration), HOST_ATTESTATION_KEY: attestationKey,
          ...(pageSettlement ? { TEST_PAGE_SETTLEMENT_JSON: JSON.stringify(pageSettlement) } : {}),
          ...(kit ? { SERVICE_SOURCE_COMMIT: kit.composition.core.source, SERVICE_COMPOSITION_ID: kit.composition.id } : {}) } },
    ],
  })), resourcePersistencePath: join(directory, 'host-state'), resourceTmpPath: join(directory, 'host-tmp'),
  enableDevRegistry: false, logRequests: false });
  const stateDir = join(directory, 'host-state');
  const fixture = { service: SERVICE, port, oauthJwk, ownerToken: FIXTURE_OWNER.token, oauthToken: undefined,
    host: new Miniflare(options()), accounts: undefined,
    /** Dispose and reopen the same storage (same OAuth key); `whileStopped()` runs between, its value returned. */
    async restart(whileStopped) {
      await fixture.host.dispose();
      const value = await whileStopped?.();
      fixture.host = new Miniflare(options()); await fixture.host.ready;
      fixture.accounts = await fixture.host.getD1Database('ACCOUNTS', 'first-app-packed-host');
      return value;
    },
    /**
     * Make the host hold every OS image root its release admits whole, as a deploy does before any
     * page (docs/design/SHARED_OS_IMAGE.md): from the copy a host with the same roots left
     * (scripts/lib/fixture-host-images.mjs), else by running scripts/fill-shared-images.mjs against
     * it and saving the result. Call it before anything but the seeding writes to the host's
     * FILES bucket (it refuses a bucket in use). `copy: false` fills from this checkout every time
     * (a cold fill to measure). Returns `{ source, key, roots, ms }`.
     */
    provideImages({ log = /** @type {(line: string) => void} */ (() => {}), copy = true, timeoutMs = 1_800_000, env = process.env } = {}) {
      const buckets = /** @type {Record<string, string | { id?: string }> | undefined} */ (workerOptions.r2Buckets);
      const bucket = /** @type {{ id?: string }} */ (buckets?.FILES)?.id ?? buckets?.FILES;
      const files = () => fixture.host.getR2Bucket('FILES', 'first-app-packed-host');
      const dispatch = (url, init) => fixture.host.dispatchFetch(url, init && { ...init, signal: undefined });
      return provideHostImages({
        bucket, miniflare: require('miniflare/package.json').version, stateDir, stamp: `${bucket}.desktop-assets.json`,
        roots: async () => {
          const listed = await dispatch(`${SERVICE}/_tendril/shared/roots`);
          if (!listed.ok) throw Error(`SHARED_IMAGES_UNLISTED:${listed.status}`);
          return /** @type {{ images: string[] }} */ (await listed.json()).images;
        },
        // What the host's own records say of each root
        lacking: async roots => {
          const { states } = await (await import('./fill-shared-images.mjs')).hostImageStates(SERVICE, { fetch: /** @type {any} */ (dispatch) }); // Miniflare's Response is its own class, not the DOM's
          return roots.filter(root => states[root] !== 'complete');
        },
        bucketKeys: async () => {
          const bucket = await files(), keys = [];
          for (let cursor, page; !page || page.truncated; cursor = page.cursor) {
            page = await bucket.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
            keys.push(...page.objects.map(object => object.key));
          }
          return keys;
        },
        // The copy carries the assets stamp with the assets: seeding again sends only what changed since
        restart: async whileStopped => {
          const value = await fixture.restart(whileStopped);
          await seedDesktopAssets(fixture.host, { root, directory });
          return value;
        },
      }, { log, copy, fill: () => fillFixtureImages({ service: SERVICE, directory, log, timeoutMs, env }) });
    },
    dispose() { return fixture.host.dispose(); } };
  try {
    await fixture.host.ready;
    const accounts = fixture.accounts = await fixture.host.getD1Database('ACCOUNTS', 'first-app-packed-host');
    // The Desktop's large app bundles (Chess, Freedoom, Excalidraw, puzzles) are served from the FILES
    // bucket under _tendril/assets, as on a deployment: put them in this host's own bucket, once
    await seedDesktopAssets(fixture.host, { root, directory });
    if (!seed) return fixture;
    await applyMigrations(accounts, engine);
    const now = Date.now(), ownerToken = FIXTURE_OWNER.token;
    const oauthGrant = crypto.randomUUID(), oauthJti = crypto.randomUUID();
    const jwtPart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signingInput = jwtPart({ alg: 'RS256', typ: 'JWT', kid: oauthJwk.kid }) + '.' + jwtPart({
      iss: SERVICE, aud: SERVICE + '/mcp', sub: 'e2e-owner', client_id: 'first-app-test', sid: oauthGrant,
      jti: oauthJti, scope: 'tendrils:create tendrils:list', exp: Math.floor((now + 86_400_000) / 1000) });
    const oauthToken = fixture.oauthToken = signingInput + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',
      oauthKey.privateKey, new TextEncoder().encode(signingInput))).toString('base64url');
    await accounts.batch([
      accounts.prepare("UPDATE service_state SET mode = 'open' WHERE id = 1"),
      // `TENDRILLER_FIXTURE_PLAN` (e.g. `team`): the owner's plan in this local host only, for scale and
      // chaos runs whose relay leases (charged to the page owner) would otherwise bind on Free.
      accounts.prepare('INSERT INTO accounts (id, created_at, email, plan) VALUES (?, ?, ?, ?)').bind('e2e-owner', now, 'owner@example.test', process.env.TENDRILLER_FIXTURE_PLAN || 'free'),
      accounts.prepare('INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind('github', 'e2e-subject', 'e2e-owner', 'e2e-owner', 'owner@example.test', now),
      accounts.prepare('INSERT INTO identity_emails (provider, subject, email) VALUES (?, ?, ?)').bind('github', 'e2e-subject', 'owner@example.test'),
      accounts.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind(sha256(ownerToken), 'e2e-owner', now, now + 86_400_000),
      // Each grant carries an ML-KEM-768 wrap public key for opt-in hosted participants;
      // this synthetic grant never connects one, so a fresh valid key suffices.
      accounts.prepare('INSERT INTO integration_oauth_grants(id,account_id,client_id,resource,scope,wrap_public_key,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)')
        .bind(oauthGrant, 'e2e-owner', 'first-app-test', SERVICE + '/mcp', 'tendrils:create tendrils:list', await syntheticWrapPublicKey(), now, now + 86_400_000),
      accounts.prepare('INSERT INTO integration_oauth_access(hash,grant_id,jti,scope,created_at,expires_at) VALUES(?,?,?,?,?,?)')
        .bind(sha256(oauthToken), oauthGrant, oauthJti, 'tendrils:create tendrils:list', now, now + 86_400_000),
    ]);
    return fixture;
  } catch (error) {
    // A host that did not start still listens for its workers, which keeps the process that asked for it from ending
    await fixture.host.dispose().catch(() => {});
    throw error;
  }
}

/** The packed engine's account migrations (`package/migrations/NNNN_name.sql`), statement by statement, in order. */
export async function migrationStatements(engine) {
  const statements = [];
  for (const migration of (await readdir(join(engine, 'package/migrations')))
    .filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort())
    statements.push(...unstable_splitSqlQuery(await readFile(join(engine, 'package/migrations', migration), 'utf8')));
  return statements;
}

/**
 * Apply the engine's migrations to a fresh ACCOUNTS database as one batch: one transaction and one
 * call through Miniflare's binding proxy. The schema is the same as statement by statement (some
 * 300 of them), which took 4-5 s against 0.5 s.
 */
export async function applyMigrations(accounts, engine) {
  const statements = await migrationStatements(engine);
  if (statements.length === 0) throw Error(`The packed engine has no migrations in ${join(engine, 'package/migrations')}`);
  await accounts.batch(statements.map(query => accounts.prepare(query)));
  return statements.length;
}

async function syntheticWrapPublicKey() {
  const pair = await createWrapKeyPair();
  pair.privateKey.fill(0);
  return pair.publicKey;
}

/** One JSON line the agent program prints. @typedef {Record<string, unknown> & { event?: string }} AgentLine */
/**
 * Spawn `tendril agent run` in a workspace. Its JSON stdout lines are appended
 * to `events` (bounded by `maxEvents`); `waitFor` resolves on the first event
 * since this start that matches. `stderr()` keeps the last 6,000 characters.
 */
export function startAgentProgram(/** @type {{ cwd: string, preload: string, cli: string, env?: Record<string, string | undefined>, events: AgentLine[], maxEvents?: number, stderrLimit?: number, onLine?: (line: string) => void }} */ { cwd, preload, cli, env = {}, events, maxEvents = 2_000, stderrLimit = 6_000, onLine }) {
  const child = spawn(process.execPath, ['--import', preload, cli, 'agent', 'run'], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env } });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-stderrLimit); });
  // A refused signal (some container profiles deny kill) must fail the step, not crash the report.
  child.on('error', error => { stderr = (stderr + `\n[harness] ${/** @type {NodeJS.ErrnoException} */ (error).code ?? error.message}`).slice(-stderrLimit); });
  const waiters = new Set();
  createInterface({ input: child.stdout }).on('line', line => {
    onLine?.(line);
    let value; try { value = JSON.parse(line); } catch { return; }
    if (events.length < maxEvents) events.push(value);
    for (const waiter of waiters) if (waiter.match(value)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(value); }
  });
  const exited = once(child, 'exit');
  const program = { child, exited, stderr: () => stderr,
    waitFor(match, label, timeoutMs = 60_000) {
      const seen = events.slice(program.from).find(match);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve, timer: setTimeout(() => { waiters.delete(waiter); reject(Error(`Agent program did not report ${label}: ${stderr}`)); }, timeoutMs) };
        waiters.add(waiter);
        exited.then(([code]) => { if (waiters.delete(waiter)) { clearTimeout(waiter.timer); reject(Error(`Agent program exited (${code}) before ${label}: ${stderr}`)); } });
      });
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
      const [code, signal] = await exited; clearTimeout(timer);
      return { code, signal };
    } };
  program.from = events.length;
  return program;
}

/** Keep fixture pages independently enrolled for peer and reconnect checks. */
export async function chooseSeparateAccess(page) {
  if (new URL(page.url()).pathname !== '/dashboard/access') return;
  // An account still setting up (another tab's provisioning in flight) is offered "Skip for now"
  // in place of the separate option: either way the page opens without a Personal Home
  const separate = page.getByRole('button', { name: 'Manage each page separately', exact: true });
  const skip = page.locator('a.access-skip');
  const more = page.locator('details.access-more:not([open]) > summary');
  // The page may still be loading: whichever comes first, the choice itself or the section that holds it
  await separate.or(skip).or(more).first().waitFor({ timeout: 30_000 });
  if (await more.count()) await more.click();
  await separate.or(skip).first().waitFor({ timeout: 30_000 });
  if (await skip.count()) return skip.click();
  await separate.click();
}

/**
 * Answer the first-connect name notice ("Your name on this page" -> Keep) when shown, so the
 * fixed bottom bar does not intercept clicks on list rows below it.
 */
export async function dismissNameNotice(page, { timeout = 3_000 } = {}) {
  const notice = page.getByRole('region', { name: 'Your name on this page' });
  const shown = timeout > 0
    ? await notice.waitFor({ state: 'visible', timeout }).then(() => true, () => false)
    : await notice.isVisible().catch(() => false);
  if (!shown) return false;
  await notice.getByRole('button', { name: 'Keep', exact: true }).click();
  await notice.waitFor({ state: 'detached', timeout: 30_000 });
  return true;
}

/** Traverse the actual owner claim flow with the synthetic owner session cookie. */
export async function claimOwnerThroughPage({ pageUrl, ownerToken = FIXTURE_OWNER.token, port = DEFAULT_FIXTURE_PORT }) {
  const localPage = new URL(pageUrl); localPage.port = String(port);
  const initialClaim = await fetch(localPage, { redirect: 'manual' });
  await initialClaim.body?.cancel();
  if (initialClaim.status !== 302) throw Error(`Owner claim: expected 302 from the page, got ${initialClaim.status}`);
  const claim = await fetch(initialClaim.headers.get('Location'), { redirect: 'manual',
    headers: { Cookie: `__Host-tendriller=${ownerToken}` } });
  await claim.body?.cancel();
  if (claim.status !== 303) throw Error(`Synthetic owner must traverse the actual claim flow (got ${claim.status}).`);
  const redeemUrl = new URL(claim.headers.get('Location')); redeemUrl.port = String(port);
  const redeem = await fetch(redeemUrl, { redirect: 'manual' });
  await redeem.body?.cancel();
  if (redeem.status !== 303) throw Error(`Owner claim redeem: expected 303, got ${redeem.status}`);
}
