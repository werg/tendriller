// Shared setup for isolated first-app harnesses (scripts/test-first-app.ts and
// scripts/test-chaos.ts): loopback-only networking, the packed host under
// Miniflare with synthetic account sessions, the agent program process and the
// synthetic owner claim. Nothing here is shipped; it consumes built public artifacts.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { packedEngineModules } from './packed-engine-modules.ts';
import { createAttestationKey } from './attestation-key.ts';
import { createWrapKeyPair } from '@chronolog/peer-session';
import { once } from 'node:events';
import { connect as connectTls } from 'node:tls';
import { createLocalDispatcher } from './local-desktop-network.ts';
export { createLocalDispatcher };
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions, unstable_splitSqlQuery } from 'wrangler';
import { FIRST_APP_WEBSOCKET_PROXY_WORKER } from './first-app-websocket-host.ts';
import { ensureLocalDesktopAssets } from './publish-runtime.ts';
import { provideHostImages } from './lib/fixture-host-images.ts';
import type { Page } from '@playwright/test';

const require = createRequire(import.meta.url);
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
const FILL_SCRIPT = join(REPOSITORY, 'scripts/fill-shared-images.ts');
// Harnesses are hermetic: the CLIs and agent programs they spawn find their workspace from their own
// directory, never a TENDRIL_WORKSPACE the developer's shell or a session hook exports.
delete process.env.TENDRIL_WORKSPACE;
const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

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
export const serviceOrigin = (port = DEFAULT_FIXTURE_PORT): string => `https://service.localhost:${port}`;
export const FIXTURE_OWNER = Object.freeze({ account: 'e2e-owner', email: 'owner@example.test', token: 'tendriller-local-e2e-session' });

export interface FixtureCertificate {
  key: string;
  cert: string;
  certPath: string;
}

export interface FixtureBrowserOptionsInput {
  certificatePin: string;
  port?: number;
  frontPort?: number;
}

export interface FixtureBrowserOptions {
  executablePath: string | undefined;
  args: string[];
}

export interface PageSettlementConfig {
  quietMs?: number;
  intervalMs?: number;
}

/** The starter kit's manifest, as far as the host reads it. */
export interface Kit {
  composition: { id: string; core: { source: string } };
}

export interface StartPackedHostOptions {
  root: string;
  engine: string;
  directory: string;
  kit?: Kit;
  port?: number;
  seed?: boolean;
  proxyScript?: string;
  oauthScopes?: string[];
  pageSettlement?: PageSettlementConfig;
  certificate?: { key: string; cert: string };
}

export interface ProvideImagesOptions {
  log?: (line: string) => void;
  copy?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface SqlPreparedStatement {
  bind(...values: unknown[]): SqlPreparedStatement;
}

export interface AccountsDatabase {
  prepare(query: string): SqlPreparedStatement;
  batch(statements: SqlPreparedStatement[]): Promise<unknown>;
}

interface R2ListPage {
  objects: Array<{ key: string }>;
  truncated: boolean;
  cursor?: string;
}

interface R2BucketHandle {
  put(key: string, body: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  list(options: { limit: number; cursor?: string }): Promise<R2ListPage>;
}

export interface PackedHostFixture {
  service: string;
  port: number;
  oauthJwk: JsonWebKey & { alg: string; kid: string };
  ownerToken: string;
  oauthToken: string | undefined;
  host: Miniflare;
  accounts: AccountsDatabase | undefined;
  restart<T = void>(whileStopped?: () => Promise<T> | T): Promise<T>;
  provideImages(options?: ProvideImagesOptions): Promise<{ source: 'copy' | 'fill' | 'held'; key: string; roots: number; ms: number }>;
  dispose(): Promise<void>;
}

/** One JSON line the agent program prints. */
export type AgentLine = Record<string, unknown> & { event?: string };

export interface StartAgentProgramOptions {
  cwd: string;
  preload: string;
  cli: string;
  env?: Record<string, string | undefined>;
  events: AgentLine[];
  maxEvents?: number;
  stderrLimit?: number;
  onLine?: (line: string) => void;
}

export interface AgentProgramHandle {
  child: ChildProcess;
  exited: Promise<unknown[]>;
  from: number;
  stderr: () => string;
  waitFor(match: (event: AgentLine) => boolean, label: string, timeoutMs?: number): Promise<AgentLine>;
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** Write the child-process preload that installs the loopback-only dispatcher. */
export async function writeLocalNetworkPreload(path: string): Promise<string> {
  await writeFile(path, `import { Agent, setGlobalDispatcher, WebSocket } from ${JSON.stringify(pathToFileURL(require.resolve('undici')).href)};
${createLocalDispatcher.toString()}
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);
// Creating a page starts the workspace's agent program so its people are heard. A fixture runs that
// program itself, when its scenario calls for one; TENDRIL_NO_AUTO_AGENT=0 keeps the product behavior.
const [, script = '', area, action] = process.argv;
if (script.endsWith('setup.mjs') || script.endsWith('setup.ts') || (area === 'page' && ['new', 'init', 'fork', 'publish'].includes(action))) process.env.TENDRIL_NO_AUTO_AGENT ??= '1';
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

export async function localCertificatePin(port = DEFAULT_FIXTURE_PORT): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTls({ host: '127.0.0.1', port,
      servername: 'service.localhost', rejectUnauthorized: false });
    const finish = (error: unknown, value?: string) => {
      clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(value!);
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
export async function fixtureCertificate(directory: string): Promise<FixtureCertificate> {
  const key = join(directory, 'fixture-key.pem'), cert = join(directory, 'fixture-cert.pem');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-subj', '/CN=service.localhost', '-addext', 'subjectAltName=DNS:service.localhost,DNS:pages.localhost,DNS:*.pages.localhost,DNS:localhost,IP:127.0.0.1',
    '-addext', 'basicConstraints=CA:FALSE', '-keyout', key, '-out', cert]);
  return { key: await readFile(key, 'utf8'), cert: await readFile(cert, 'utf8'), certPath: cert };
}

/** Chromium options that trust only this loopback fixture certificate and
 * route every *.localhost page origin to the fixture port. With `frontPort` (an HTTP/2 front,
 * scripts/harness/h2-front.ts), the browser reaches the host through that front instead; the
 * origins (and their ports) stay the host's. */
export function fixtureBrowserOptions({ certificatePin, port = DEFAULT_FIXTURE_PORT, frontPort }: FixtureBrowserOptionsInput): FixtureBrowserOptions {
  const target = frontPort ?? port;
  return { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: [`--host-resolver-rules=MAP *.localhost:443 127.0.0.1:${target}, MAP *.localhost:${port} 127.0.0.1:${target}, MAP *.localhost 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${certificatePin}`] };
}

/** Run scripts/fill-shared-images.ts against a fixture host, each line of its output to `log`; fails past `timeoutMs`. */
async function fillFixtureImages({ service, directory, log, timeoutMs, env }: {
  service: string;
  directory: string;
  log: (line: string) => void;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const preload = await writeLocalNetworkPreload(join(directory, 'images-network.mjs'));
  const { TENDRIL_SANDBOX_ROOT: _sandbox, ...childEnv } = env;
  // The package catalogue comes from its release on GitHub, which the preload refuses: into the machine's cache first
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `import { nixCatalogue } from ${JSON.stringify(pathToFileURL(join(REPOSITORY, 'scripts/lib/os-images.ts')).href)};
await (await nixCatalogue())?.store();`], { cwd: REPOSITORY, env: childEnv, timeout: timeoutMs });
  const child = spawn(process.execPath, ['--import', preload, FILL_SCRIPT, service], { cwd: REPOSITORY, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const tail: string[] = [];
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', line => {
    tail.push(line); if (tail.length > 40) tail.shift();
    log(line);
  });
  const timer = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000).unref(); }, timeoutMs);
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timer));
  if (code !== 0) throw Error(`The OS image fill exited ${code ?? signal}${signal ? ` (bound ${Math.round(timeoutMs / 1000)} s)` : ''}; its last lines:\n${tail.join('\n')}`);
}

/** The Desktop's external app bundles in a fixture host's FILES bucket (publish-runtime.ts). */
export async function seedDesktopAssets(host: Miniflare, { root, directory }: { root: string; directory: string }): Promise<unknown> {
  const files = await host.getR2Bucket('FILES', 'first-app-packed-host') as unknown as R2BucketHandle;
  return ensureLocalDesktopAssets({
    manifestPath: join(root, 'dist/kit/templates/desktop/desktop-assets.mjs'),
    sourceDir: join(root, 'docs/tutorial/templates/desktop-assets'),
    stateDir: join(directory, 'host-state'),
    upload: async ({ key, path, type }) => { await files.put(key, await readFile(path), { httpMetadata: { contentType: type } }); },
  });
}

/**
 * Start the unchanged packed engine Worker (behind the test-only WebSocket
 * forwarding Worker) with isolated persistent storage. On first start the
 * account migrations run and a synthetic owner session plus an MCP OAuth grant
 * are seeded. `restart()` disposes and reopens the same storage (same OAuth key).
 */
export async function startPackedHost({
  root,
  engine,
  directory,
  kit,
  port = DEFAULT_FIXTURE_PORT,
  seed = true,
  // Callers may supply their own proxy (the bench counts frames, chaos tracks sockets); the
  // default proxy is dependency-free and gate-inert.
  proxyScript = FIRST_APP_WEBSOCKET_PROXY_WORKER,
  // Scopes the synthetic OAuth client may hold (chaos adds applications:read/write for hosted MCP).
  oauthScopes = ['tendrils:create', 'tendrils:list'],
  // Windows `{ quietMs, intervalMs }` for page logs created on this host (TEST_PAGE_SETTLEMENT_JSON):
  // a run that checks the host settles a write passes them; others keep the default.
  pageSettlement,
  // `fixtureCertificate()` to serve instead of Miniflare's built-in one (which names only localhost).
  certificate,
}: StartPackedHostOptions): Promise<PackedHostFixture> {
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
  const oauthJwk = { ...await crypto.subtle.exportKey('jwk', oauthKey.privateKey), alg: 'RS256', kid: 'first-app-test' } as JsonWebKey & { alg: string; kid: string };
  const oauthConfiguration = { resource: SERVICE + '/mcp', clients: [{ id: 'first-app-test', name: 'First app test',
    redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'], scopes: [...oauthScopes] }] };
  // Pages pin the host attestation key; restart() and golden-copy restarts keep the same identity with the same storage.
  const attestationKeyPath = join(directory, 'host-attestation-key.json');
  let attestationKey: string;
  try {
    attestationKey = await readFile(attestationKeyPath, 'utf8');
  } catch {
    attestationKey = JSON.stringify(createAttestationKey());
    await writeFile(attestationKeyPath, attestationKey, { mode: 0o600 });
  }
  const engineModules = await packedEngineModules(join(engine, 'package'));
  const options = () => ({ ...convertV4MiniflareOptions({
    host: '127.0.0.1', port, https: true, cf: false, ...(certificate ? { httpsKey: certificate.key, httpsCert: certificate.cert } : {}),
    workers: [
      { name: 'first-app-network', modules: true, script: proxyScript,
        compatibilityDate: workerOptions.compatibilityDate, serviceBindings: { PACKED_HOST: 'first-app-packed-host' } },
      { ...workerOptions, name: 'first-app-packed-host',
        ...engineModules,
        bindings: { ...(workerOptions.bindings as Record<string, unknown>), PUBLIC_BASE: SERVICE, PAGE_BASE_DOMAIN: 'pages.localhost',
          OAUTH_SIGNING_JWK: JSON.stringify(oauthJwk), OAUTH_CONFIG_JSON: JSON.stringify(oauthConfiguration), HOST_ATTESTATION_KEY: attestationKey,
          ...(pageSettlement ? { TEST_PAGE_SETTLEMENT_JSON: JSON.stringify(pageSettlement) } : {}),
          ...(kit ? { SERVICE_SOURCE_COMMIT: kit.composition.core.source, SERVICE_COMPOSITION_ID: kit.composition.id } : {}) } },
    ],
  } as Parameters<typeof convertV4MiniflareOptions>[0]), resourcePersistencePath: join(directory, 'host-state'), resourceTmpPath: join(directory, 'host-tmp'),
  enableDevRegistry: false, logRequests: false });
  const stateDir = join(directory, 'host-state');
  const fixture: PackedHostFixture = {
    service: SERVICE,
    port,
    oauthJwk,
    ownerToken: FIXTURE_OWNER.token,
    oauthToken: undefined,
    host: new Miniflare(options()),
    accounts: undefined,
    /** Dispose and reopen the same storage (same OAuth key); `whileStopped()` runs between, its value returned. */
    async restart<T = void>(whileStopped?: () => Promise<T> | T): Promise<T> {
      await fixture.host.dispose();
      const value = await whileStopped?.() as T;
      fixture.host = new Miniflare(options()); await fixture.host.ready;
      fixture.accounts = await fixture.host.getD1Database('ACCOUNTS', 'first-app-packed-host') as unknown as AccountsDatabase;
      return value;
    },
    /**
     * Make the host hold every OS image root its release admits whole, as a deploy does before any
     * page (docs/design/SHARED_OS_IMAGE.md): from the copy a host with the same roots left
     * (scripts/lib/fixture-host-images.ts), else by running scripts/fill-shared-images.ts against
     * it and saving the result. Call it before anything but the seeding writes to the host's
     * FILES bucket (it refuses a bucket in use). `copy: false` fills from this checkout every time
     * (a cold fill to measure). Returns `{ source, key, roots, ms }`.
     */
    provideImages({ log = () => {}, copy = true, timeoutMs = 1_800_000, env = process.env }: ProvideImagesOptions = {}) {
      const buckets = workerOptions.r2Buckets as Record<string, string | { id?: string }> | undefined;
      const entry = buckets?.FILES;
      const bucket = typeof entry === 'string' ? entry : entry?.id ?? '';
      const files = async () => await fixture.host.getR2Bucket('FILES', 'first-app-packed-host') as unknown as R2BucketHandle;
      const dispatch = (url: string | URL | Request, init?: RequestInit) => fixture.host.dispatchFetch(
        url as Parameters<Miniflare['dispatchFetch']>[0],
        init ? { ...init, signal: undefined } as Parameters<Miniflare['dispatchFetch']>[1] : undefined,
      );
      return provideHostImages({
        bucket, miniflare: (require('miniflare/package.json') as { version: string }).version, stateDir, stamp: `${bucket}.desktop-assets.json`,
        roots: async () => {
          const listed = await dispatch(`${SERVICE}/_tendril/shared/roots`);
          if (!listed.ok) throw Error(`SHARED_IMAGES_UNLISTED:${listed.status}`);
          return (await listed.json() as { images: string[] }).images;
        },
        // What the host's own records say of each root
        lacking: async (roots: string[]) => {
          const { states } = await (await import('./fill-shared-images.ts')).hostImageStates(SERVICE, { fetch: dispatch as unknown as typeof globalThis.fetch }); // Miniflare's Response is its own class, not the DOM's
          return roots.filter(root => states[root] !== 'complete');
        },
        bucketKeys: async () => {
          const bucketHandle = await files();
          const keys: string[] = [];
          let cursor: string | undefined;
          let page: R2ListPage | undefined;
          do {
            page = await bucketHandle.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
            keys.push(...page.objects.map(object => object.key));
            cursor = page.cursor;
          } while (page.truncated);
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
    dispose() { return fixture.host.dispose(); },
  };
  try {
    await fixture.host.ready;
    const accounts = fixture.accounts = await fixture.host.getD1Database('ACCOUNTS', 'first-app-packed-host') as unknown as AccountsDatabase;
    // The Desktop's large app bundles (Chess, Freedoom, Excalidraw, puzzles) are served from the FILES
    // bucket under _tendril/assets, as on a deployment: put them in this host's own bucket, once
    await seedDesktopAssets(fixture.host, { root, directory });
    if (!seed) return fixture;
    await applyMigrations(accounts, engine);
    const now = Date.now(), ownerToken = FIXTURE_OWNER.token;
    const oauthGrant = crypto.randomUUID(), oauthJti = crypto.randomUUID();
    const jwtPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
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
export async function migrationStatements(engine: string): Promise<string[]> {
  const statements: string[] = [];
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
export async function applyMigrations(accounts: AccountsDatabase, engine: string): Promise<number> {
  const statements = await migrationStatements(engine);
  if (statements.length === 0) throw Error(`The packed engine has no migrations in ${join(engine, 'package/migrations')}`);
  await accounts.batch(statements.map(query => accounts.prepare(query)));
  return statements.length;
}

async function syntheticWrapPublicKey(): Promise<string> {
  const pair = await createWrapKeyPair();
  pair.privateKey.fill(0);
  return pair.publicKey;
}

/**
 * Spawn `tendril agent run` in a workspace. Its JSON stdout lines are appended
 * to `events` (bounded by `maxEvents`); `waitFor` resolves on the first event
 * since this start that matches. `stderr()` keeps the last 6,000 characters.
 */
export function startAgentProgram({
  cwd,
  preload,
  cli,
  env = {},
  events,
  maxEvents = 2_000,
  stderrLimit = 6_000,
  onLine,
}: StartAgentProgramOptions): AgentProgramHandle {
  const child = spawn(process.execPath, ['--import', preload, cli, 'agent', 'run'], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env } });
  let stderr = '';
  child.stderr.on('data', (bytes: Buffer) => { stderr = (stderr + bytes.toString()).slice(-stderrLimit); });
  // A refused signal (some container profiles deny kill) must fail the step, not crash the report.
  child.on('error', (error: NodeJS.ErrnoException) => { stderr = (stderr + `\n[harness] ${error.code ?? error.message}`).slice(-stderrLimit); });
  interface Waiter {
    match: (event: AgentLine) => boolean;
    resolve: (event: AgentLine) => void;
    timer: ReturnType<typeof setTimeout>;
  }
  const waiters = new Set<Waiter>();
  createInterface({ input: child.stdout }).on('line', line => {
    onLine?.(line);
    let value: AgentLine;
    try { value = JSON.parse(line) as AgentLine; } catch { return; }
    if (events.length < maxEvents) events.push(value);
    for (const waiter of waiters) if (waiter.match(value)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(value); }
  });
  const exited = once(child, 'exit');
  const from = events.length;
  const program: AgentProgramHandle = {
    child,
    exited,
    from,
    stderr: () => stderr,
    waitFor(match, label, timeoutMs = 60_000) {
      const seen = events.slice(program.from).find(match);
      if (seen) return Promise.resolve(seen);
      return new Promise<AgentLine>((resolve, reject) => {
        const waiter: Waiter = {
          match,
          resolve,
          timer: setTimeout(() => { waiters.delete(waiter); reject(Error(`Agent program did not report ${label}: ${stderr}`)); }, timeoutMs),
        };
        waiters.add(waiter);
        void exited.then(([code]) => {
          if (waiters.delete(waiter)) {
            clearTimeout(waiter.timer);
            reject(Error(`Agent program exited (${String(code)}) before ${label}: ${stderr}`));
          }
        });
      });
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
      const [code, signal] = await exited as [number | null, NodeJS.Signals | null];
      clearTimeout(timer);
      return { code, signal };
    },
  };
  return program;
}

/** Keep fixture pages independently enrolled for peer and reconnect checks. */
export async function chooseSeparateAccess(page: Page): Promise<void> {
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

/** Traverse the actual owner claim flow with the synthetic owner session cookie. */
export async function claimOwnerThroughPage({ pageUrl, ownerToken = FIXTURE_OWNER.token, port = DEFAULT_FIXTURE_PORT }: {
  pageUrl: string;
  ownerToken?: string;
  port?: number;
}): Promise<void> {
  const localPage = new URL(pageUrl); localPage.port = String(port);
  const initialClaim = await fetch(localPage, { redirect: 'manual' });
  await initialClaim.body?.cancel();
  if (initialClaim.status !== 302) throw Error(`Owner claim: expected 302 from the page, got ${initialClaim.status}`);
  const claim = await fetch(initialClaim.headers.get('Location')!, { redirect: 'manual',
    headers: { Cookie: `__Host-tendriller=${ownerToken}` } });
  await claim.body?.cancel();
  if (claim.status !== 303) throw Error(`Synthetic owner must traverse the actual claim flow (got ${claim.status}).`);
  const redeemUrl = new URL(claim.headers.get('Location')!); redeemUrl.port = String(port);
  const redeem = await fetch(redeemUrl, { redirect: 'manual' });
  await redeem.body?.cancel();
  if (redeem.status !== 303) throw Error(`Owner claim redeem: expected 303, got ${redeem.status}`);
}
