// `tendril host`: run a whole Tendriller service on this machine, with no Cloudflare account. It runs
// the release's own Worker on a pinned, checksum-verified workerd, keeps every page and account in one
// directory, and moves that directory to a new release without losing anything (docs/SELF_HOSTING.md).
//
//   host.json       what to run: addresses, release, plain settings
//   secrets.json    the attestation key, password hash and provider secrets (this user only)
//   data/           every page, account and file. This is the directory to back up.
//   releases/       verified releases, by source commit      workerd/   the pinned runtime, by version
//   backups/        a copy of data/ from before each upgrade  status.json  what is running now
import { spawn } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { constants, existsSync, unwatchFile, watchFile } from 'node:fs';
import { chmod, cp, link, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { unpackTarGz } from '@tendriller/core/archive';
import { createReleaseDownloader, extractVerifiedTarGz } from '@tendriller/core/release-verify';
import type { Flags } from './args.ts';

const failure = (code: string, message: string, exit = 1) => Object.assign(new Error(message), { code, exit });
const COMMIT = /^[a-f0-9]{40}$/u;
const RELEASES = 'https://github.com/werg/tendriller/releases/download/source-';

/** What `host.json` holds. */
export interface HostConfig {
  format: string;
  publicBase: string;
  pageDomain: string;
  port: number;
  release: string;
  variables: Record<string, string>;
}

/** The names and values in `secrets.json`. */
export type Secrets = Record<string, string>;

/** An installed release's `release.json`. */
export interface Release {
  commit: string;
  version: string;
  compositionId?: string;
  storageRevision: number;
  manifestSha256: string;
}

export interface UpgradeFailure {
  release: string;
  reason: string;
  backup?: string | null;
}

/** What `status.json` holds. */
export interface Status {
  release?: string;
  running?: boolean;
  at?: string;
  problem?: string;
  upgradeFailed?: UpgradeFailure;
  /** What runs now, and why host.json or secrets.json as they are cannot be used instead. */
  publicBase?: string;
  pageDomain?: string;
  port?: number;
  configError?: string;
}

/** A release's sealed manifest, as far as installing reads it. */
interface Manifest {
  source_commit?: string;
  version: string;
  composition?: { id?: string };
  artifacts?: { role: string; file: string; sha256: string; size: number }[];
}

interface Provenance {
  source?: string;
  dirty?: boolean;
  files?: Record<string, string>;
  storageSchemaRevision: number;
}

export interface Readiness {
  status: number | undefined;
  body: {
    error?: string | { code?: string; message?: string };
    mode?: string;
    build?: { sourceCommit?: string };
    creation?: { available?: boolean };
  };
}

/**
 * The runtime. Its SQLite, R2 and assets support is marked experimental and may change between
 * versions, so one exact version is pinned and qualified with this CLI (scripts/test-self-host.mjs).
 */
export const WORKERD = Object.freeze({
  version: '1.20261217.1',
  packages: Object.freeze({
    'linux-x64': ['workerd-linux-64', 'sha512-6ireDdUoF4mykvpddXSOxGRAnsYAAtEHTNhKgM5fJOinZalq27RsMBib6pkKtEIhhsrECpRr3kO/T/fe/hOEWA=='] as const,
    'linux-arm64': ['workerd-linux-arm64', 'sha512-TmJ1AnmaTfeU+I1dMbUMuKN6fzD+y2eAcDDqVC4jntuuEwuNjMjqDIJDsqEuJ/HgbgKqvNO8/e9mWR/+RmkSMQ=='] as const,
    'darwin-x64': ['workerd-darwin-64', 'sha512-k1IwYOb1yEq/a8fxjs/Gm/VZj+4Qu15JPRN+XOcBOIgWCXQOaIcBdKtp6NMg2juIRKes0cgTwOd/MDVh+ArVhA=='] as const,
    'darwin-arm64': ['workerd-darwin-arm64', 'sha512-J1i6nu3XecojgFjm1/CPP7/FapGyEjBd5gnexK2S0XepQdrUZ634WtoVhdYFGlIpM5BnbXtxuuu+5hI9TQNeiA=='] as const,
    'win32-x64': ['workerd-windows-64', 'sha512-743Lrj03iVREPzW/pR6Ogj5DFvs3CjM+SQtz/IiU6J3u9CyW00W5WfChXUB+0dFnybK+cT+T3c9L2s/rISUh6w=='] as const,
  }),
});

/** The names this machine's storage is kept under. They never change: a new name would start a host empty. */
const STORAGE = Object.freeze({
  service: 'tendriller',
  database: Object.freeze({ database_name: 'tendriller-accounts', database_id: '00000000-0000-4000-8000-000000000001' }),
  bucket: 'tendriller-files',
});

export const defaultHostDirectory = (env: Record<string, string | undefined> = process.env): string =>
  resolve(env.TENDRIL_HOST_DIR || join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'tendriller', 'host'));

const paths = (directory: string) => ({
  directory,
  config: join(directory, 'host.json'),
  secrets: join(directory, 'secrets.json'),
  data: join(directory, 'data'),
  status: join(directory, 'status.json'),
  lock: join(directory, 'host.lock'),
  wrangler: join(directory, 'wrangler.json'),
  release: (commit: string) => join(directory, 'releases', commit),
});

/** One of this command's JSON files, or `missing` when it was never written. */
const readJson = async (path: string, missing?: unknown): Promise<unknown> => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (thrown) {
    const error = thrown as NodeJS.ErrnoException;
    if (error.code === 'ENOENT' && missing !== undefined) return missing;
    throw error;
  }
};

/** Replaced whole, for this user only: a crash leaves the old file or the new one. */
async function writeJson(path: string, value: unknown): Promise<void> {
  const next = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  await writeFile(next, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
  await rename(next, path);
}

async function hostConfig(directory: string): Promise<HostConfig> {
  const config = (await readJson(paths(directory).config, null)) as HostConfig | null;
  if (!config) throw failure('host_not_initialized', `There is no host in ${directory}. Start with: tendril host init --origin https://SERVICE --pages PAGES_DOMAIN`);
  return checkedConfig(config, paths(directory).config);
}

function checkedConfig(value: unknown, path: string): HostConfig {
  const config = value as HostConfig | null;
  if (config?.format !== 'tendriller-host/v1') throw failure('host_config_unknown', `${path} was written by another version of tendril.`);
  const wrong = !URL.canParse(config.publicBase) ? 'publicBase'
    : typeof config.pageDomain !== 'string' || !config.pageDomain ? 'pageDomain'
      : !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ? 'port'
        : !COMMIT.test(config.release) ? 'release'
          : !config.variables || typeof config.variables !== 'object' || Array.isArray(config.variables) ? 'variables' : null;
  if (wrong) throw failure('host_config_invalid', `${path} has no usable ${wrong}.`);
  return config;
}

/** The pinned workerd for this machine, downloaded once and checked against the hash in this file. */
export async function ensureWorkerd(
  directory: string,
  { platform = `${process.platform}-${process.arch}`, fetcher = globalThis.fetch, signal }: {
    platform?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const [name, integrity] = (WORKERD.packages as Record<string, readonly [string, string] | undefined>)[platform] ?? [];
  if (!name) throw failure('host_platform', `workerd has no build for ${platform}. It runs on ${Object.keys(WORKERD.packages).join(', ')}.`);
  const file = platform.startsWith('win32') ? 'workerd.exe' : 'workerd';
  const target = join(directory, 'workerd', WORKERD.version, file);
  if (existsSync(target)) return target;
  const url = `https://registry.npmjs.org/@cloudflare/${name}/-/${name}-${WORKERD.version}.tgz`;
  const response = await fetcher(url, { signal });
  if (!response.ok) throw failure('host_workerd_download', `Could not download workerd from ${url} (HTTP ${response.status}).`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (actual !== integrity) throw failure('host_workerd_checksum', `${url} is ${actual}, but this tendril expects ${integrity}. Nothing was installed.`);
  const executable = unpackTarGz(archive, { maxTotalBytes: 512 * 1024 * 1024 }).get(`package/bin/${file}`);
  if (!executable?.length) throw failure('host_workerd_invalid', `${url} holds no ${file}.`);
  // Private: the standalone binary keeps its own cache beside the dev host's, and refuses one others can write
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const next = `${target}.${process.pid}`;
  await writeFile(next, executable, { mode: 0o755, flush: true });
  await chmod(next, 0o755);
  await rename(next, target);
  return target;
}

/** The release a running service was built from. */
async function latestRelease(service: string, { fetcher, signal }: { fetcher: typeof fetch; signal?: AbortSignal }): Promise<string> {
  const url = new URL('/.well-known/tendriller.json', service);
  const response = await fetcher(url, { signal });
  const manifest = response.ok
    ? ((await response.json()) as { firstApp?: { release?: { manifest?: unknown } } } | null)?.firstApp?.release?.manifest
    : null;
  const commit = typeof manifest === 'string' && manifest.startsWith(RELEASES) ? (manifest.slice(RELEASES.length).split('/')[0] ?? '') : '';
  if (!COMMIT.test(commit)) throw failure('host_release_unknown', `${url} names no release. Pass --release with a full source commit.`);
  return commit;
}

/**
 * Download one release and check it: its manifest names the sealed deployment by SHA-256, and the
 * engine's own record names every engine file.
 */
export async function installRelease(
  directory: string,
  commit: string,
  { artifacts, fetcher = globalThis.fetch, signal }: {
    artifacts?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<Release> {
  if (!COMMIT.test(commit ?? '')) throw failure('host_release_invalid', 'A release is a full 40-character source commit.', 64);
  const at = paths(directory);
  const target = at.release(commit);
  if (existsSync(join(target, 'release.json'))) return (await readJson(join(target, 'release.json'))) as Release;
  const base = RELEASES + commit;
  const local = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
    const file = String(input).slice(base.length + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(file)) return new Response(null, { status: 404 });
    try { return new Response(await readFile(join(resolve(artifacts as string), file))); }
    catch (thrown) {
      const error = thrown as NodeJS.ErrnoException;
      if (error.code === 'ENOENT') return new Response(null, { status: 404 });
      throw error;
    }
  };
  const downloader = createReleaseDownloader(base, { fetcher: artifacts ? local : fetcher, signal });
  const manifestBytes = (await downloader.download('manifest.json', undefined, undefined, true)) as Uint8Array;
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString('utf8')) as Manifest;
  const deployment = manifest.artifacts?.find(item => item.role === 'deployment');
  if (manifest.source_commit !== commit || !deployment) throw failure('host_release_invalid', `Release ${commit} has no sealed deployment.`);
  const archive = (await downloader.download(deployment.file, deployment.sha256, deployment.size, true)) as Uint8Array;
  const staged = `${target}.${process.pid}.new`;
  await rm(staged, { recursive: true, force: true });
  try {
    extractVerifiedTarGz(archive, staged, { expectedSha256: deployment.sha256, maxTotalBytes: 1024 * 1024 * 1024 });
    const engine = join(staged, 'dist', 'engine');
    const proof = (await readJson(join(engine, 'provenance.json'), {})) as Provenance;
    if (proof.source !== commit || proof.dirty !== false) throw failure('host_release_invalid', `The engine in release ${commit} was not built from it.`);
    for (const [file, expected] of Object.entries(proof.files ?? {}))
      if (createHash('sha256').update(await readFile(join(engine, file))).digest('hex') !== expected) throw failure('host_release_invalid', `The engine file ${file} failed verification.`);
    if (!proof.files?.['self-host.json'] || !existsSync(join(engine, 'self-host.json')))
      throw failure('host_release_too_old', `Release ${commit} predates self-hosting on this machine. Choose a newer one.`);
    // Pages keep the runtime they were published with, so a new release carries the earlier ones along
    await carryRuntimes(directory, staged);
    const release: Release = {
      commit,
      version: manifest.version,
      compositionId: manifest.composition?.id,
      storageRevision: proof.storageSchemaRevision,
      manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    };
    await writeJson(join(staged, 'release.json'), release);
    await rename(staged, target);
    return release;
  } catch (error) { await rm(staged, { recursive: true, force: true }); throw error; }
}

async function carryRuntimes(directory: string, staged: string): Promise<void> {
  const runtimes = (root: string) => join(root, 'server', 'public', '_tendril', 'runtime');
  const share = async (from: string, to: string): Promise<void> => {
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const source = join(from, entry.name);
      const target = join(to, entry.name);
      if (entry.isDirectory()) { await mkdir(target, { recursive: true }); await share(source, target); }
      else await link(source, target).catch(() => cp(source, target));
    }
  };
  for (const release of await readdir(join(directory, 'releases')).catch(() => [] as string[])) {
    if (!COMMIT.test(release)) continue;
    for (const id of await readdir(runtimes(join(directory, 'releases', release))).catch(() => [] as string[])) {
      if (!/^[a-f0-9]{64}$/u.test(id) || existsSync(join(runtimes(staged), id))) continue;
      await mkdir(join(runtimes(staged), id), { recursive: true });
      await share(join(runtimes(join(directory, 'releases', release)), id), join(runtimes(staged), id));
    }
  }
}

/** `pbkdf2_sha256$…`, as server/src/accounts/local-auth.ts verifies it. */
export function passwordHash(password: unknown, salt = randomBytes(16)): string {
  if (typeof password !== 'string' || password.length < 12) throw failure('host_password_short', 'Choose a password of at least 12 characters.', 64);
  return `pbkdf2_sha256$100000$${salt.toString('base64url')}$${pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('base64url')}`;
}

function publicAddresses(origin: string | undefined, pages: string | undefined): { publicBase: string; pageDomain: string } {
  let url: URL;
  try { url = new URL(origin as string); } catch { throw failure('host_origin_invalid', '--origin is the service address people open, such as https://app.example.org.', 64); }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username) throw failure('host_origin_invalid', '--origin must be an https:// address with no path.', 64);
  const domain = String(pages ?? '').toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(domain)) throw failure('host_pages_invalid', '--pages is the domain pages live under, such as pages.example.org.', 64);
  if (url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    throw failure('host_pages_invalid', `Pages run other people's code, so the service cannot share their domain: ${url.hostname} is inside ${domain}.`, 64);
  return { publicBase: url.origin, pageDomain: domain };
}

export async function initHost(
  directory: string,
  { origin, pages, port = 8787, release, artifacts, email, password, service = 'https://tendriller.dev', fetcher = globalThis.fetch, signal }: {
    origin?: string;
    pages?: string;
    port?: number;
    release?: string;
    artifacts?: string;
    email?: string;
    password?: string;
    service?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
) {
  const at = paths(directory);
  if (existsSync(at.config)) throw failure('host_exists', `${directory} already holds a host. Change it with tendril host set, or upgrade it with tendril host upgrade.`);
  const addresses = publicAddresses(origin, pages);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw failure('host_port_invalid', '--port must be a port number.', 64);
  if (Boolean(email) !== Boolean(password)) throw failure('host_owner_incomplete', 'Give the owner both an email address and a password.', 64);
  const passwordSettings = email ? { LOCAL_PASSWORD_HASH: passwordHash(password) } : {};
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const commit = release ?? await latestRelease(service, { fetcher, signal });
  const installed = await installRelease(directory, commit, { artifacts, fetcher, signal });
  await ensureWorkerd(directory, { fetcher, signal });
  const { mldsa65PublicKeyFromSeedSync } = await import('@chronolog/peer-session/signing');
  const seed = randomBytes(32);
  // Every page pins this key when it is created: losing it locks new devices out of them
  await writeJson(at.secrets, {
    HOST_ATTESTATION_KEY: JSON.stringify({ publicKey: Buffer.from(mldsa65PublicKeyFromSeedSync(seed)).toString('hex'), privateKey: seed.toString('hex') }),
    OAUTH_CONFIG_KEY: randomBytes(32).toString('base64'),
    ...passwordSettings,
  });
  await writeJson(at.config, { format: 'tendriller-host/v1', ...addresses, port, release: commit, variables: email ? { LOCAL_OWNER_EMAIL: email } : {} });
  await writeFile(join(directory, 'Caddyfile'), caddyfile({ ...addresses, port }));
  return {
    directory,
    ...addresses,
    port,
    release: installed.commit,
    version: installed.version,
    caddyfile: join(directory, 'Caddyfile'),
    signIn: email ? `password for ${email}` : 'none yet: run tendril host set, or give it GitHub or Google sign-in secrets',
    next: `tendril host run --dir ${directory}`,
  };
}

/**
 * The reverse proxy. It ends TLS, compresses, and replaces any CF-Connecting-IP a client sends with
 * the address it really connected from: the service trusts that header for its rate limits.
 */
export function caddyfile({ publicBase, pageDomain, port }: { publicBase: string; pageDomain: string; port: number }): string {
  const upstream = `127.0.0.1:${port}`;
  return `# Written by \`tendril host init\`. Run it with: caddy run --config Caddyfile
{
	on_demand_tls {
		# Certificates only for the service, existing pages and active custom domains
		ask http://${upstream}/_tendril/self-host/certificate
	}
}

(tendriller) {
	encode zstd gzip
	reverse_proxy ${upstream} {
		header_up CF-Connecting-IP {client_ip}
		# Live connections survive a reload of this file
		stream_close_delay 5m
	}
}

${new URL(publicBase).host} {
	import tendriller
}

# Every page has its own hostname under ${pageDomain}, and gets its certificate on its first visit.
# With many pages, use one wildcard certificate instead: it needs a Caddy build with your DNS provider's plugin.
*.${pageDomain}, https:// {
	tls {
		on_demand
	}
	import tendriller
}
`;
}

/** The settings and secrets an operator may set: names the Worker reads, never the ones this command owns. */
const OWNED = new Set(['PUBLIC_BASE', 'PAGE_BASE_DOMAIN', 'SERVICE_SOURCE_COMMIT', 'SERVICE_ENVIRONMENT', 'HOST_ATTESTATION_KEY']);

/** `value` of `''` removes the setting. */
export async function setHost(directory: string, name: string, value: string, { secret = false } = {}) {
  const at = paths(directory);
  const config = await hostConfig(directory);
  if (!/^[A-Z][A-Z0-9_]{1,63}$/u.test(name) || OWNED.has(name)) throw failure('host_setting_invalid', `${name} is not a setting you can change here.`, 64);
  const secrets = (await readJson(at.secrets)) as Secrets;
  if (name === 'LOCAL_PASSWORD') { secrets.LOCAL_PASSWORD_HASH = passwordHash(value); await writeJson(at.secrets, secrets); return { set: 'LOCAL_PASSWORD_HASH', secret: true }; }
  const [target, other] = secret ? [secrets, config.variables] : [config.variables, secrets];
  if (value === '') delete target[name]; else target[name] = value;
  delete other[name];
  await writeJson(at.secrets, secrets);
  await writeJson(at.config, config);
  return { [value === '' ? 'removed' : 'set']: name, secret };
}

/** What workerd runs: the release's own needs, and this machine's fixed storage names. */
export async function workerdConfig(directory: string, config: HostConfig, secrets: Secrets) {
  const release = paths(directory).release(config.release);
  const { compositionId } = (await readJson(join(release, 'release.json'))) as Release;
  return releaseConfig(release, {
    ...config.variables,
    ...secrets,
    PUBLIC_BASE: config.publicBase,
    PAGE_BASE_DOMAIN: config.pageDomain,
    SERVICE_ENVIRONMENT: 'self-hosted',
    SERVICE_SOURCE_COMMIT: config.release,
    ...(compositionId ? { SERVICE_COMPOSITION_ID: compositionId } : {}),
  });
}

/** The same for an unpacked release anywhere (scripts/dev-host.mjs). */
export async function releaseConfig(
  release: string,
  vars: Record<string, string>,
): Promise<{ name: string; main: string; vars: Record<string, string>; [key: string]: unknown }> {
  const engine = join(release, 'dist', 'engine');
  const { main, config: needs } = (await readJson(join(engine, 'self-host.json'))) as {
    main: string;
    config: { assets?: Record<string, unknown> } & Record<string, unknown>;
  };
  return {
    name: STORAGE.service,
    main: join(engine, main),
    no_bundle: true,
    ...needs,
    assets: { ...needs.assets, directory: join(release, 'server', 'public') },
    d1_databases: [{ binding: 'ACCOUNTS', ...STORAGE.database }],
    r2_buckets: [{ binding: 'FILES', bucket_name: STORAGE.bucket }],
    vars,
  };
}

/**
 * Start workerd on a configuration file. `ended` is null while it runs, and says why it stopped afterwards.
 */
export function serveWorkerd(
  binary: string,
  { config, data, port, cwd, log }: {
    config: string;
    data: string;
    port: number;
    cwd: string;
    log: (line: string) => void;
  },
) {
  const child = spawn(binary, ['serve', '--experimental', '--data-dir', data, '-s', `http=127.0.0.1:${port}`, config], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', line => { if (line.trim()) log(line); });
  const exited = new Promise<string>(done => {
    child.once('error', error => done(error.message));
    child.once('exit', (code, name) => done(name ?? `exit code ${code}`));
  });
  const running: { pid: number | undefined; exited: Promise<string>; ended: string | null; stop(): Promise<void> } = {
    pid: child.pid,
    exited,
    ended: null,
    async stop() {
      if (running.ended !== null) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      await exited;
      clearTimeout(timer);
    },
  };
  exited.then(reason => { running.ended = reason; });
  return running;
}

/** Ask the host itself, as the proxy does. */
export function readiness(config: { port: number; publicBase: string }, timeoutMs = 5000): Promise<Readiness> {
  return new Promise((done, reject) => {
    const asked = request({
      host: '127.0.0.1',
      port: config.port,
      path: '/api/readiness',
      timeout: timeoutMs,
      agent: false,
      headers: { host: new URL(config.publicBase).host, 'cf-connecting-ip': '127.0.0.1' },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        try { done({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch (error) { reject(error); }
      });
    });
    asked.on('timeout', () => asked.destroy(new Error('timed out')));
    asked.on('error', reject);
    asked.end();
  });
}

const KEPT_BACKUPS = 3;

async function directorySize(path: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return bytes;
}

/** Copy the data directory while nothing writes to it. A file system that can share blocks takes no extra space. */
export async function backupHost(directory: string, label: string, { now = new Date() } = {}): Promise<string | null> {
  const at = paths(directory);
  if (!existsSync(at.data)) return null;
  const bytes = await directorySize(at.data);
  const disk = await statfs(directory);
  if (disk.bavail * disk.bsize < bytes * 1.1)
    throw failure('host_backup_space', `A backup needs ${Math.ceil(bytes / 1048576)} MiB, and the disk has ${Math.floor(disk.bavail * disk.bsize / 1048576)} MiB free. Nothing was changed.`);
  const name = `${now.toISOString().replaceAll(/[:.]/gu, '-')}-${label}`;
  const target = join(directory, 'backups', name);
  await mkdir(join(directory, 'backups'), { recursive: true, mode: 0o700 });
  // A copy that was cut short is as big as the data, and nothing else would ever remove it
  for (const entry of await readdir(join(directory, 'backups')))
    if (/^\d{4}-\d\d-\d\dT[\d-]+Z-before-[a-f0-9]{12}\.partial$/u.test(entry)) await rm(join(directory, 'backups', entry), { recursive: true, force: true });
  try {
    await cp(at.data, `${target}.partial`, { recursive: true, mode: constants.COPYFILE_FICLONE });
    await rename(`${target}.partial`, target);
  } catch (error) { await rm(`${target}.partial`, { recursive: true, force: true }); throw error; }
  // Only copies this function made for an upgrade are ever removed, oldest first
  const own = (await readdir(join(directory, 'backups'))).filter(entry => /^\d{4}-\d\d-\d\dT[\d-]+Z-before-[a-f0-9]{12}$/u.test(entry)).sort();
  for (const old of own.slice(0, -KEPT_BACKUPS)) await rm(join(directory, 'backups', old), { recursive: true });
  return target;
}

const isBusy = (error: unknown): boolean => ((error as { errcode?: number }).errcode ?? 0) % 256 === 5; // SQLITE_BUSY

/** Hold the host's lock, or null while another process does. The system frees it however its holder ends. */
async function holdLock(at: ReturnType<typeof paths>): Promise<DatabaseSync | null> {
  const { DatabaseSync: Sqlite } = await import('node:sqlite');
  const held = new Sqlite(`${at.lock}.sqlite`);
  try { held.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE'); return held; } // a `supervisor` check holds it for a moment
  catch (error) { held.close(); if (isBusy(error)) return null; throw error; }
}

/** The process that runs this host now, or null. */
async function supervisor(at: ReturnType<typeof paths>): Promise<number | null> {
  if (!existsSync(`${at.lock}.sqlite`)) return null;
  const held = await holdLock(at);
  if (held) { held.close(); return null; }
  return Number(await readFile(at.lock, 'utf8').catch(() => '')) || null;
}

/**
 * Make this process the one that runs the host. Its id in `host.lock` is for people and for
 * `upgrade`: it is no lock, because in a container each run may have the same id.
 */
async function lockHost(at: ReturnType<typeof paths>): Promise<() => Promise<void>> {
  const held = await holdLock(at);
  if (!held) throw failure('host_running', `This host already runs as process ${await readFile(at.lock, 'utf8').catch(() => '(starting)')}.`);
  try { await writeFile(at.lock, String(process.pid), { mode: 0o600 }); }
  catch (error) { held.close(); throw error; }
  return async () => { await rm(at.lock, { force: true }); held.close(); };
}

/**
 * Run the host until `signal` aborts. It restarts workerd when it exits, and moves to a new release
 * or setting when host.json or secrets.json changes. An upgrade stops the old release, copies the
 * data, starts the new one, and goes back to the old release if the new one does not become ready.
 */
export async function runHost(
  directory: string,
  { signal, log = line => console.log(line), readyTimeoutMs = 120_000, retryMs = 1000 }: {
    signal?: AbortSignal;
    log?: (line: string) => void;
    readyTimeoutMs?: number;
    retryMs?: number;
  } = {},
): Promise<void> {
  const at = paths(directory);
  await hostConfig(directory);
  await mkdir(at.data, { recursive: true, mode: 0o700 });
  const unlock = await lockHost(at);
  let child: ReturnType<typeof serveWorkerd> | null = null;
  let events = 0;
  let wake = () => {};
  /** Something happened: workerd stopped, a file changed, or the host is asked to stop. */
  const notify = () => { events++; wake(); };
  /** Wait for the next event after `since`, at most `ms`. One that already happened is not missed. */
  const pause = (ms: number, since = events): Promise<void> => new Promise(done => {
    if (events !== since) return done();
    const timer = setTimeout(done, ms);
    wake = () => { clearTimeout(timer); done(); };
  });
  interface Selection { text: string; config: HostConfig; secrets: Secrets }
  /** What host.json and secrets.json ask for, if a host can run on it. */
  const read = async (): Promise<Selection> => {
    const [configText, secretsText] = await Promise.all([readFile(at.config, 'utf8'), readFile(at.secrets, 'utf8')]);
    // The parser's own message quotes the file, and this one is logged
    const parsed = (text: string, path: string): unknown => { try { return JSON.parse(text); } catch { throw failure('host_config_invalid', `${path} is not valid JSON.`); } };
    const config = checkedConfig(parsed(configText, at.config), at.config);
    const secrets = parsed(secretsText, at.secrets);
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) throw failure('host_config_invalid', `${at.secrets} is not an object of names and values.`);
    if (!existsSync(join(at.release(config.release), 'release.json'))) throw failure('host_config_invalid', `${at.config} selects release ${config.release}, which is not installed. Use tendril host upgrade.`);
    return { text: `${configText}\n${secretsText}`, config, secrets: secrets as Secrets };
  };
  let good: Selection | null = null;
  let configError: string | undefined;
  /** What to run: the files as they are, or as they last were when a host could run on them. */
  const wanted = async (): Promise<Selection> => {
    let problem: string | undefined;
    try { good = await read(); }
    catch (error) {
      if (!good) throw error;
      problem = (error as Error).message;
    }
    if (problem !== configError) {
      configError = problem;
      // Recorded first, so that `host status` already has it when the line is read
      await status({ ...((await readJson(at.status, {})) as Status), configError });
      log(problem ? `The host keeps its last good settings: ${problem}` : 'host.json and secrets.json can be used again');
    }
    return good;
  };
  signal?.addEventListener('abort', notify, { once: true });
  for (const file of [at.config, at.secrets]) watchFile(file, { interval: 1000 }, notify);
  const status = (value: object) => writeJson(at.status, { ...value, supervisor: process.pid, at: new Date().toISOString() });

  const start = async (config: HostConfig, secrets: Secrets) => {
    await writeJson(at.wrangler, await workerdConfig(directory, config, secrets));
    const running = serveWorkerd(await ensureWorkerd(directory, { signal }), { config: at.wrangler, data: at.data, port: config.port, cwd: directory, log });
    running.exited.then(notify);
    return running;
  };
  /** Null once it answers for this release; otherwise why it never did. */
  const untilReady = async (config: HostConfig, running: ReturnType<typeof serveWorkerd>): Promise<string | null> => {
    let last = 'no answer';
    for (const deadline = Date.now() + readyTimeoutMs; Date.now() < deadline && !signal?.aborted; await new Promise(done => setTimeout(done, 200))) {
      if (running.ended !== null) return `workerd stopped (${running.ended})`;
      try {
        const { status: code, body } = await readiness(config);
        if (code === 200 && body.build?.sourceCommit === config.release) return null;
        const reason = (typeof body.error === 'object' ? body.error?.code : undefined) ?? body.error ?? body.mode ?? '';
        // Waiting longer cannot help: the migration failed and was rolled back (server/src/self-host.ts)
        if (reason === 'storage_upgrade_failed') return 'its accounts database could not be upgraded; the log says why';
        last = `HTTP ${code} ${reason}`.trim();
      } catch (error) { last = (error as Error).message; }
    }
    return last;
  };

  try {
    let delay = retryMs;
    while (!signal?.aborted) {
      const { text: selected, config, secrets } = await wanted();
      const previous = (await readJson(at.status, {})) as Status;
      const upgrading = Boolean(previous.release && previous.release !== config.release);
      let backup: string | null = null;
      if (upgrading) {
        log(`Upgrading from ${(previous.release as string).slice(0, 12)} to ${config.release.slice(0, 12)}`);
        try { backup = await backupHost(directory, `before-${config.release.slice(0, 12)}`); }
        catch (error) {
          await writeJson(at.config, { ...config, release: previous.release });
          const reason = (error as Error).message;
          await status({ ...previous, upgradeFailed: { release: config.release, reason } });
          log(`Not upgraded: ${reason}`);
          continue;
        }
        if (backup) log(`Copied the data to ${backup}`);
      }
      const running = child = await start(config, secrets);
      const problem = await untilReady(config, running);
      if (signal?.aborted) break;
      if (problem) {
        await child?.stop();
        log(`The host did not become ready: ${problem}`);
        if (upgrading) {
          // The old release still works: migrations are additive, and a failed one changed nothing
          await writeJson(at.config, { ...config, release: previous.release });
          await status({ ...previous, upgradeFailed: { release: config.release, reason: problem, backup } });
          log(`Went back to ${(previous.release as string).slice(0, 12)}. The data copy is in ${backup}`);
          continue;
        }
        await status({ ...previous, running: false, problem });
        await pause(delay);
        delay = Math.min(delay * 2, 60_000);
        continue;
      }
      delay = retryMs;
      const keepFailure = previous.upgradeFailed && previous.release === config.release ? { upgradeFailed: previous.upgradeFailed } : {};
      await status({ running: true, release: config.release, publicBase: config.publicBase, pageDomain: config.pageDomain, port: config.port, workerd: WORKERD.version, workerdProcess: running.pid, ...keepFailure, ...(configError ? { configError } : {}) });
      log(`Ready: ${config.publicBase} on 127.0.0.1:${config.port}, release ${config.release.slice(0, 12)}`);
      for (let since = events; !signal?.aborted && running.ended === null && (await wanted()).text === selected; since = events) await pause(3_600_000, since);
      if (running.ended !== null && !signal?.aborted) { log(`workerd stopped (${running.ended}); starting it again`); await pause(delay); }
      await child?.stop();
    }
  } finally {
    for (const file of [at.config, at.secrets]) unwatchFile(file, notify);
    signal?.removeEventListener('abort', notify);
    await child?.stop();
    await status({ ...((await readJson(at.status, {})) as Status), running: false, workerdProcess: null }).catch(() => {});
    await unlock();
  }
}

/** Install a release and select it. A running host moves to it at once; otherwise its next start does. */
export async function upgradeHost(
  directory: string,
  { release, artifacts, service = 'https://tendriller.dev', fetcher = globalThis.fetch, signal, waitMs = 300_000 }: {
    release?: string;
    artifacts?: string;
    service?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    waitMs?: number;
  } = {},
) {
  const at = paths(directory);
  const config = await hostConfig(directory);
  const commit = release ?? await latestRelease(service, { fetcher, signal });
  const from = config.release;
  if (commit === from) return { upgraded: false, release: commit, current: true };
  const target = await installRelease(directory, commit, { artifacts, fetcher, signal });
  const current = (await readJson(join(at.release(from), 'release.json'))) as Release;
  if (target.storageRevision < current.storageRevision)
    throw failure('host_downgrade', `Release ${commit} supports page storage revision ${target.storageRevision}, and this host is at ${current.storageRevision}. Select a newer release.`);
  await ensureWorkerd(directory, { fetcher, signal });
  const requested = new Date().toISOString();
  await writeJson(at.config, { ...await hostConfig(directory), release: commit });
  if (!await supervisor(at)) return { upgraded: false, selected: commit, from, next: 'The host is stopped. It upgrades when it next runs.' };
  for (const deadline = Date.now() + waitMs; Date.now() < deadline; await new Promise(done => setTimeout(done, 250))) {
    signal?.throwIfAborted();
    const status = (await readJson(at.status, {})) as Status;
    if (!(status.at !== undefined && status.at > requested)) continue;
    if (status.upgradeFailed?.release === commit)
      throw failure('host_upgrade_failed', `Release ${commit} did not start (${status.upgradeFailed.reason}), so the host went back to ${from}.${status.upgradeFailed.backup ? ` A copy of the data is in ${status.upgradeFailed.backup}.` : ''}`);
    if (status.running && status.release === commit) return { upgraded: true, release: commit, from, version: target.version };
  }
  throw failure('host_upgrade_pending', `The host has not reported release ${commit} yet. Check tendril host status and its log.`);
}

export async function hostStatus(directory: string) {
  const at = paths(directory);
  const status = (await readJson(at.status, {})) as Status;
  const running = Boolean(await supervisor(at));
  // A running host goes on with its last good settings, whatever host.json holds now
  const config = running && status.configError && status.publicBase && status.pageDomain && status.port && status.release
    ? { publicBase: status.publicBase, pageDomain: status.pageDomain, port: status.port, release: status.release }
    : await hostConfig(directory);
  const answer = running
    ? await readiness(config).catch((error: Error): Readiness => ({ status: 0, body: { error: error.message } }))
    : null;
  return {
    directory,
    running,
    ready: answer?.status === 200,
    publicBase: config.publicBase,
    pageDomain: config.pageDomain,
    port: config.port,
    release: config.release,
    ...(answer ? { creation: answer.body.creation?.available === true, ...(answer.status !== 200 ? { problem: answer.body.error ?? answer.body.mode } : {}) } : {}),
    ...(status.upgradeFailed ? { upgradeFailed: status.upgradeFailed } : {}),
    ...(status.problem ? { problem: status.problem } : {}),
    ...(running && status.configError ? { configError: status.configError } : {}),
    data: at.data,
    backups: await readdir(join(directory, 'backups')).catch(() => [] as string[]),
  };
}

const secretFromInput = async (): Promise<string> => {
  if (process.stdin.isTTY) throw failure('host_value_missing', 'Send the value on standard input, so it stays out of your shell history: tendril host set NAME < file', 64);
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  return text.replace(/\r?\n$/u, '');
};

/** `tendril host <action>`: the command line for everything above. */
export async function hostCommand(args: string[], flags: Flags, { signal }: { signal?: AbortSignal } = {}) {
  const [action, name] = args;
  const directory = flags.dir ? resolve(flags.dir) : defaultHostDirectory();
  const source = { release: flags.release, artifacts: flags.artifacts, ...(flags.server ? { service: flags.server } : {}), signal };
  if (action === 'init') return initHost(directory, {
    origin: flags.origin,
    pages: flags.pages,
    ...(flags.port ? { port: Number(flags.port) } : {}),
    ...source,
    ...(flags.email ? { email: flags.email, password: await secretFromInput() } : {}),
  });
  if (action === 'run') { await runHost(directory, { signal }); return { stopped: true, directory }; }
  if (action === 'status') return hostStatus(directory);
  if (action === 'upgrade') return upgradeHost(directory, source);
  if (action === 'set' && name) return setHost(directory, name, flags.value ?? await secretFromInput(), { secret: flags.value === undefined });
  if (action === 'caddyfile') return { caddyfile: caddyfile(await hostConfig(directory)) };
  throw failure('invalid_arguments', 'Use: tendril host init|run|status|upgrade|set NAME|caddyfile', 64);
}
