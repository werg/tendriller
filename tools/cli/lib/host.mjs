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
import { constants, existsSync, watchFile, unwatchFile } from 'node:fs';
import { chmod, cp, link, mkdir, open, readFile, readdir, rename, rm, statfs, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { unpackTarGz } from '@tendriller/core/archive';
import { createReleaseDownloader, extractVerifiedTarGz } from '@tendriller/core/release-verify';

const failure = (/** @type {string} */ code, /** @type {string} */ message, exit = 1) => Object.assign(new Error(message), { code, exit });
const COMMIT = /^[a-f0-9]{40}$/u;
const RELEASES = 'https://github.com/werg/tendriller/releases/download/source-';

/** What `host.json` holds. @typedef {{ format: string, publicBase: string, pageDomain: string, port: number, release: string, variables: Record<string, string> }} HostConfig */
/** @typedef {Record<string, string>} Secrets The names and values in `secrets.json`. */
/** An installed release's `release.json`. @typedef {{ commit: string, version: string, compositionId?: string, storageRevision: number, manifestSha256: string }} Release */
/** @typedef {{ release: string, reason: string, backup?: string | null }} UpgradeFailure */
/** What `status.json` holds. @typedef {{ release?: string, running?: boolean, at?: string, problem?: string, upgradeFailed?: UpgradeFailure }} Status */
/** A release's sealed manifest, as far as installing reads it. @typedef {{ source_commit?: string, version: string, composition?: { id?: string }, artifacts?: { role: string, file: string, sha256: string, size: number }[] }} Manifest */
/** @typedef {{ source?: string, dirty?: boolean, files?: Record<string, string>, storageSchemaRevision: number }} Provenance */
/** @typedef {{ status: number | undefined, body: { error?: string | { code?: string, message?: string }, mode?: string, build?: { sourceCommit?: string }, creation?: { available?: boolean } } }} Readiness */

/**
 * The runtime. Its SQLite, R2 and assets support is marked experimental and may change between
 * versions, so one exact version is pinned and qualified with this CLI (scripts/test-self-host.mjs).
 */
export const WORKERD = Object.freeze({
  version: '1.20261217.1',
  packages: Object.freeze({
    'linux-x64': ['workerd-linux-64', 'sha512-6ireDdUoF4mykvpddXSOxGRAnsYAAtEHTNhKgM5fJOinZalq27RsMBib6pkKtEIhhsrECpRr3kO/T/fe/hOEWA=='],
    'linux-arm64': ['workerd-linux-arm64', 'sha512-TmJ1AnmaTfeU+I1dMbUMuKN6fzD+y2eAcDDqVC4jntuuEwuNjMjqDIJDsqEuJ/HgbgKqvNO8/e9mWR/+RmkSMQ=='],
    'darwin-x64': ['workerd-darwin-64', 'sha512-k1IwYOb1yEq/a8fxjs/Gm/VZj+4Qu15JPRN+XOcBOIgWCXQOaIcBdKtp6NMg2juIRKes0cgTwOd/MDVh+ArVhA=='],
    'darwin-arm64': ['workerd-darwin-arm64', 'sha512-J1i6nu3XecojgFjm1/CPP7/FapGyEjBd5gnexK2S0XepQdrUZ634WtoVhdYFGlIpM5BnbXtxuuu+5hI9TQNeiA=='],
    'win32-x64': ['workerd-windows-64', 'sha512-743Lrj03iVREPzW/pR6Ogj5DFvs3CjM+SQtz/IiU6J3u9CyW00W5WfChXUB+0dFnybK+cT+T3c9L2s/rISUh6w=='],
  }),
});

/** The names this machine's storage is kept under. They never change: a new name would start a host empty. */
const STORAGE = Object.freeze({
  service: 'tendriller',
  database: Object.freeze({ database_name: 'tendriller-accounts', database_id: '00000000-0000-4000-8000-000000000001' }),
  bucket: 'tendriller-files',
});

export const defaultHostDirectory = (/** @type {Record<string, string | undefined>} */ env = process.env) =>
  resolve(env.TENDRIL_HOST_DIR || join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'tendriller', 'host'));
const paths = (/** @type {string} */ directory) => ({ directory, config: join(directory, 'host.json'), secrets: join(directory, 'secrets.json'), data: join(directory, 'data'),
  status: join(directory, 'status.json'), lock: join(directory, 'host.lock'), wrangler: join(directory, 'wrangler.json'),
  release: (/** @type {string} */ commit) => join(directory, 'releases', commit) });
/**
 * One of this command's JSON files, or `missing` when it was never written.
 * @param {string} path @param {unknown} [missing] @returns {Promise<unknown>}
 */
const readJson = async (path, missing) => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (thrown) { const error = /** @type {NodeJS.ErrnoException} */ (thrown); if (error.code === 'ENOENT' && missing !== undefined) return missing; throw error; }
};
/** Replaced whole, for this user only: a crash leaves the old file or the new one. */
async function writeJson(/** @type {string} */ path, /** @type {unknown} */ value) {
  const next = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  await writeFile(next, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
  await rename(next, path);
}
/** @param {string} directory */
async function hostConfig(directory) {
  const config = /** @type {HostConfig | null} */ (await readJson(paths(directory).config, null));
  if (!config) throw failure('host_not_initialized', `There is no host in ${directory}. Start with: tendril host init --origin https://SERVICE --pages PAGES_DOMAIN`);
  if (config.format !== 'tendriller-host/v1') throw failure('host_config_unknown', `${paths(directory).config} was written by another version of tendril.`);
  return config;
}

/** The pinned workerd for this machine, downloaded once and checked against the hash in this file. */
export async function ensureWorkerd(/** @type {string} */ directory, /** @type {{ platform?: string, fetcher?: typeof fetch, signal?: AbortSignal }} */ { platform = `${process.platform}-${process.arch}`, fetcher = globalThis.fetch, signal } = {}) {
  const [name, integrity] = /** @type {Record<string, string[]>} */ (WORKERD.packages)[platform] ?? [];
  if (!name) throw failure('host_platform', `workerd has no build for ${platform}. It runs on ${Object.keys(WORKERD.packages).join(', ')}.`);
  const file = platform.startsWith('win32') ? 'workerd.exe' : 'workerd', target = join(directory, 'workerd', WORKERD.version, file);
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
async function latestRelease(/** @type {string} */ service, /** @type {{ fetcher: typeof fetch, signal?: AbortSignal }} */ { fetcher, signal }) {
  const url = new URL('/.well-known/tendriller.json', service);
  const response = await fetcher(url, { signal });
  const manifest = response.ok ? /** @type {{ firstApp?: { release?: { manifest?: unknown } } } | null} */ (await response.json())?.firstApp?.release?.manifest : null;
  const commit = typeof manifest === 'string' && manifest.startsWith(RELEASES) ? manifest.slice(RELEASES.length).split('/')[0] : '';
  if (!COMMIT.test(commit)) throw failure('host_release_unknown', `${url} names no release. Pass --release with a full source commit.`);
  return commit;
}

/**
 * Download one release and check it: its manifest names the sealed deployment by SHA-256, and the
 * engine's own record names every engine file.
 * @param {string} directory @returns {Promise<Release>}
 */
export async function installRelease(directory, /** @type {string} */ commit, /** @type {{ artifacts?: string, fetcher?: typeof fetch, signal?: AbortSignal }} */ { artifacts, fetcher = globalThis.fetch, signal } = {}) {
  if (!COMMIT.test(commit ?? '')) throw failure('host_release_invalid', 'A release is a full 40-character source commit.', 64);
  const at = paths(directory), target = at.release(commit);
  if (existsSync(join(target, 'release.json'))) return /** @type {Release} */ (await readJson(join(target, 'release.json')));
  const base = RELEASES + commit;
  const local = async (/** @type {Parameters<typeof fetch>[0]} */ input) => {
    const file = String(input).slice(base.length + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(file)) return new Response(null, { status: 404 });
    try { return new Response(await readFile(join(resolve(/** @type {string} */ (artifacts)), file))); }
    catch (thrown) { const error = /** @type {NodeJS.ErrnoException} */ (thrown); if (error.code === 'ENOENT') return new Response(null, { status: 404 }); throw error; }
  };
  const downloader = createReleaseDownloader(base, { fetcher: artifacts ? local : fetcher, signal });
  const manifestBytes = /** @type {Uint8Array} `retain` returns them */ (await downloader.download('manifest.json', undefined, undefined, true)), manifest = /** @type {Manifest} */ (JSON.parse(Buffer.from(manifestBytes).toString('utf8')));
  const deployment = manifest.artifacts?.find(item => item.role === 'deployment');
  if (manifest.source_commit !== commit || !deployment) throw failure('host_release_invalid', `Release ${commit} has no sealed deployment.`);
  const archive = /** @type {Uint8Array} */ (await downloader.download(deployment.file, deployment.sha256, deployment.size, true));
  const staged = `${target}.${process.pid}.new`;
  await rm(staged, { recursive: true, force: true });
  extractVerifiedTarGz(archive, staged, { expectedSha256: deployment.sha256, maxTotalBytes: 1024 * 1024 * 1024 });
  const engine = join(staged, 'dist', 'engine'), proof = /** @type {Provenance} */ (await readJson(join(engine, 'provenance.json'), {}));
  if (proof.source !== commit || proof.dirty !== false) throw failure('host_release_invalid', `The engine in release ${commit} was not built from it.`);
  for (const [file, expected] of Object.entries(proof.files ?? {}))
    if (createHash('sha256').update(await readFile(join(engine, file))).digest('hex') !== expected) throw failure('host_release_invalid', `The engine file ${file} failed verification.`);
  if (!proof.files?.['self-host.json'] || !existsSync(join(engine, 'self-host.json')))
    throw failure('host_release_too_old', `Release ${commit} predates self-hosting on this machine. Choose a newer one.`);
  // Pages keep the runtime they were published with, so a new release carries the earlier ones along
  await carryRuntimes(directory, staged);
  const release = { commit, version: manifest.version, compositionId: manifest.composition?.id, storageRevision: proof.storageSchemaRevision, manifestSha256: createHash('sha256').update(manifestBytes).digest('hex') };
  await writeJson(join(staged, 'release.json'), release);
  await rename(staged, target);
  return release;
}
async function carryRuntimes(/** @type {string} */ directory, /** @type {string} */ staged) {
  const runtimes = (/** @type {string} */ root) => join(root, 'server', 'public', '_tendril', 'runtime');
  const share = async (/** @type {string} */ from, /** @type {string} */ to) => {
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const source = join(from, entry.name), target = join(to, entry.name);
      if (entry.isDirectory()) { await mkdir(target, { recursive: true }); await share(source, target); }
      else await link(source, target).catch(() => cp(source, target));
    }
  };
  for (const release of await readdir(join(directory, 'releases')).catch(() => [])) {
    if (!COMMIT.test(release)) continue;
    for (const id of await readdir(runtimes(join(directory, 'releases', release))).catch(() => [])) {
      if (!/^[a-f0-9]{64}$/u.test(id) || existsSync(join(runtimes(staged), id))) continue;
      await mkdir(join(runtimes(staged), id), { recursive: true });
      await share(join(runtimes(join(directory, 'releases', release)), id), join(runtimes(staged), id));
    }
  }
}

/** `pbkdf2_sha256$…`, as server/src/accounts/local-auth.ts verifies it. */
export function passwordHash(/** @type {unknown} */ password, salt = randomBytes(16)) {
  if (typeof password !== 'string' || password.length < 12) throw failure('host_password_short', 'Choose a password of at least 12 characters.', 64);
  return `pbkdf2_sha256$100000$${salt.toString('base64url')}$${pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('base64url')}`;
}

function publicAddresses(/** @type {string | undefined} */ origin, /** @type {string | undefined} */ pages) {
  let url;
  try { url = new URL(/** @type {string} an absent origin is refused like a bad one */ (origin)); } catch { throw failure('host_origin_invalid', '--origin is the service address people open, such as https://app.example.org.', 64); }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username) throw failure('host_origin_invalid', '--origin must be an https:// address with no path.', 64);
  const domain = String(pages ?? '').toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(domain)) throw failure('host_pages_invalid', '--pages is the domain pages live under, such as pages.example.org.', 64);
  if (url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    throw failure('host_pages_invalid', `Pages run other people's code, so the service cannot share their domain: ${url.hostname} is inside ${domain}.`, 64);
  return { publicBase: url.origin, pageDomain: domain };
}

/**
 * @param {string} directory
 * @param {{ origin?: string, pages?: string, port?: number, release?: string, artifacts?: string, email?: string, password?: string, service?: string, fetcher?: typeof fetch, signal?: AbortSignal }} [options]
 */
export async function initHost(directory, { origin, pages, port = 8787, release, artifacts, email, password, service = 'https://tendriller.dev', fetcher = globalThis.fetch, signal } = {}) {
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
  await writeJson(at.secrets, { HOST_ATTESTATION_KEY: JSON.stringify({ publicKey: Buffer.from(mldsa65PublicKeyFromSeedSync(seed)).toString('hex'), privateKey: seed.toString('hex') }),
    OAUTH_CONFIG_KEY: randomBytes(32).toString('base64'), ...passwordSettings });
  await writeJson(at.config, { format: 'tendriller-host/v1', ...addresses, port, release: commit, variables: email ? { LOCAL_OWNER_EMAIL: email } : {} });
  await writeFile(join(directory, 'Caddyfile'), caddyfile({ ...addresses, port }));
  return { directory, ...addresses, port, release: installed.commit, version: installed.version, caddyfile: join(directory, 'Caddyfile'),
    signIn: email ? `password for ${email}` : 'none yet: run tendril host set, or give it GitHub or Google sign-in secrets', next: `tendril host run --dir ${directory}` };
}

/**
 * The reverse proxy. It ends TLS, compresses, and replaces any CF-Connecting-IP a client sends with
 * the address it really connected from: the service trusts that header for its rate limits.
 */
/** @param {{ publicBase: string, pageDomain: string, port: number }} config */
export function caddyfile({ publicBase, pageDomain, port }) {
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
/** @param {string} directory @param {string} name @param {string} value `''` removes the setting */
export async function setHost(directory, name, value, { secret = false } = {}) {
  const at = paths(directory), config = await hostConfig(directory);
  if (!/^[A-Z][A-Z0-9_]{1,63}$/u.test(name) || OWNED.has(name)) throw failure('host_setting_invalid', `${name} is not a setting you can change here.`, 64);
  const secrets = /** @type {Secrets} */ (await readJson(at.secrets));
  if (name === 'LOCAL_PASSWORD') { secrets.LOCAL_PASSWORD_HASH = passwordHash(value); await writeJson(at.secrets, secrets); return { set: 'LOCAL_PASSWORD_HASH', secret: true }; }
  const [target, other] = secret ? [secrets, config.variables] : [config.variables, secrets];
  if (value === '') delete target[name]; else target[name] = value;
  delete other[name];
  await writeJson(at.secrets, secrets);
  await writeJson(at.config, config);
  return { [value === '' ? 'removed' : 'set']: name, secret };
}

/** What workerd runs: the release's own needs, and this machine's fixed storage names. @param {string} directory @param {HostConfig} config @param {Secrets} secrets */
export async function workerdConfig(directory, config, secrets) {
  const release = paths(directory).release(config.release), { compositionId } = /** @type {Release} */ (await readJson(join(release, 'release.json')));
  return releaseConfig(release, { ...config.variables, ...secrets, PUBLIC_BASE: config.publicBase, PAGE_BASE_DOMAIN: config.pageDomain,
    SERVICE_ENVIRONMENT: 'self-hosted', SERVICE_SOURCE_COMMIT: config.release, ...(compositionId ? { SERVICE_COMPOSITION_ID: compositionId } : {}) });
}
/** The same for an unpacked release anywhere (scripts/dev-host.mjs). @param {string} release @param {Record<string, string>} vars @returns {Promise<{ name: string, main: string, vars: Record<string, string>, [key: string]: unknown }>} */
export async function releaseConfig(release, vars) {
  const engine = join(release, 'dist', 'engine'), { main, config: needs } = /** @type {{ main: string, config: { assets?: Record<string, unknown> } & Record<string, unknown> }} */ (await readJson(join(engine, 'self-host.json')));
  return { name: STORAGE.service, main: join(engine, main), no_bundle: true, ...needs,
    assets: { ...needs.assets, directory: join(release, 'server', 'public') },
    d1_databases: [{ binding: 'ACCOUNTS', ...STORAGE.database }], r2_buckets: [{ binding: 'FILES', bucket_name: STORAGE.bucket }],
    vars };
}

/**
 * Start workerd on a configuration file. `ended` is null while it runs, and says why it stopped afterwards.
 * @param {string} binary @param {{ config: string, data: string, port: number, cwd: string, log: (line: string) => void }} options
 */
export function serveWorkerd(binary, { config, data, port, cwd, log }) {
  const child = spawn(binary, ['serve', '--experimental', '--data-dir', data, '-s', `http=127.0.0.1:${port}`, config], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (/** @type {string} */ text) => { for (const line of text.split('\n')) if (line.trim()) log(line); });
  /** @type {Promise<string>} */
  const exited = new Promise(done => { child.once('error', error => done(error.message)); child.once('exit', (code, name) => done(name ?? `exit code ${code}`)); });
  const running = { pid: child.pid, exited, ended: /** @type {string | null} */ (null), async stop() {
    if (running.ended !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    await exited;
    clearTimeout(timer);
  } };
  exited.then(reason => { running.ended = reason; });
  return running;
}

/**
 * Ask the host itself, as the proxy does.
 * @param {{ port: number, publicBase: string }} config
 * @returns {Promise<Readiness>}
 */
export function readiness(config, timeoutMs = 5000) {
  return new Promise((done, reject) => {
    const asked = request({ host: '127.0.0.1', port: config.port, path: '/api/readiness', timeout: timeoutMs, agent: false,
      headers: { host: new URL(config.publicBase).host, 'cf-connecting-ip': '127.0.0.1' } }, response => {
      /** @type {Buffer[]} */
      const chunks = [];
      response.on('data', (/** @type {Buffer} */ chunk) => chunks.push(chunk));
      response.on('end', () => { try { done({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
    });
    asked.on('timeout', () => asked.destroy(new Error('timed out')));
    asked.on('error', reject);
    asked.end();
  });
}

const KEPT_BACKUPS = 3;
async function directorySize(/** @type {string} */ path) {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) if (entry.isFile()) bytes += (await stat(join(entry.parentPath, entry.name))).size;
  return bytes;
}
/** Copy the data directory while nothing writes to it. A file system that can share blocks takes no extra space. */
/** @param {string} directory @param {string} label */
export async function backupHost(directory, label, { now = new Date() } = {}) {
  const at = paths(directory);
  if (!existsSync(at.data)) return null;
  const bytes = await directorySize(at.data), disk = await statfs(directory);
  if (disk.bavail * disk.bsize < bytes * 1.1)
    throw failure('host_backup_space', `A backup needs ${Math.ceil(bytes / 1048576)} MiB, and the disk has ${Math.floor(disk.bavail * disk.bsize / 1048576)} MiB free. Nothing was changed.`);
  const name = `${now.toISOString().replaceAll(/[:.]/gu, '-')}-${label}`, target = join(directory, 'backups', name);
  await mkdir(join(directory, 'backups'), { recursive: true, mode: 0o700 });
  await cp(at.data, `${target}.partial`, { recursive: true, mode: constants.COPYFILE_FICLONE });
  await rename(`${target}.partial`, target);
  // Only copies this function made for an upgrade are ever removed, oldest first
  const own = (await readdir(join(directory, 'backups'))).filter(entry => /^\d{4}-\d\d-\d\dT[\d-]+Z-before-[a-f0-9]{12}$/u.test(entry)).sort();
  for (const old of own.slice(0, -KEPT_BACKUPS)) await rm(join(directory, 'backups', old), { recursive: true });
  return target;
}

const alive = (/** @type {number} */ pid) => { try { process.kill(pid, 0); return true; } catch (error) { return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'; } };
async function lockHost(/** @type {ReturnType<typeof paths>} */ at) {
  for (;;) {
    try { const lock = await open(at.lock, 'wx', 0o600); await lock.writeFile(String(process.pid)); await lock.close(); return; }
    catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error; }
    const pid = Number(await readFile(at.lock, 'utf8').catch(() => ''));
    if (pid && alive(pid)) throw failure('host_running', `This host already runs as process ${pid}.`);
    await rm(at.lock, { force: true });
  }
}

/**
 * Run the host until `signal` aborts. It restarts workerd when it exits, and moves to a new release
 * or setting when host.json or secrets.json changes. An upgrade stops the old release, copies the
 * data, starts the new one, and goes back to the old release if the new one does not become ready.
 */
export async function runHost(/** @type {string} */ directory, /** @type {{ signal?: AbortSignal, log?: (line: string) => void, readyTimeoutMs?: number, retryMs?: number }} */ { signal, log = line => console.log(line), readyTimeoutMs = 120_000, retryMs = 1000 } = {}) {
  const at = paths(directory);
  await hostConfig(directory);
  await mkdir(at.data, { recursive: true, mode: 0o700 });
  await lockHost(at);
  /** @type {ReturnType<typeof serveWorkerd> | null} */
  let child = null;
  let events = 0, wake = () => {};
  /** Something happened: workerd stopped, a file changed, or the host is asked to stop. */
  const notify = () => { events++; wake(); };
  /** Wait for the next event after `since`, at most `ms`. One that already happened is not missed. */
  const pause = (/** @type {number} */ ms, since = events) => new Promise(done => {
    if (events !== since) return done(null);
    const timer = setTimeout(done, ms);
    wake = () => { clearTimeout(timer); done(null); };
  });
  const wanted = async () => (await Promise.all([at.config, at.secrets].map(file => readFile(file, 'utf8')))).join('\n');
  signal?.addEventListener('abort', notify, { once: true });
  for (const file of [at.config, at.secrets]) watchFile(file, { interval: 1000 }, notify);
  const status = (/** @type {object} */ value) => writeJson(at.status, { ...value, supervisor: process.pid, at: new Date().toISOString() });

  const start = async (/** @type {HostConfig} */ config) => {
    await writeJson(at.wrangler, await workerdConfig(directory, config, /** @type {Secrets} */ (await readJson(at.secrets))));
    const running = serveWorkerd(await ensureWorkerd(directory, { signal }), { config: at.wrangler, data: at.data, port: config.port, cwd: directory, log });
    running.exited.then(notify);
    return running;
  };
  /** Null once it answers for this release; otherwise why it never did. */
  const untilReady = async (/** @type {HostConfig} */ config, /** @type {ReturnType<typeof serveWorkerd>} */ running) => {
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
      } catch (error) { last = /** @type {Error} */ (error).message; }
    }
    return last;
  };

  try {
    let delay = retryMs;
    while (!signal?.aborted) {
      const selected = await wanted(), config = await hostConfig(directory), previous = /** @type {Status} */ (await readJson(at.status, {}));
      const upgrading = previous.release && previous.release !== config.release;
      let backup = null;
      if (upgrading) {
        log(`Upgrading from ${/** @type {string} */ (previous.release).slice(0, 12)} to ${config.release.slice(0, 12)}`);
        try { backup = await backupHost(directory, `before-${config.release.slice(0, 12)}`); }
        catch (error) {
          await writeJson(at.config, { ...config, release: previous.release });
          const reason = /** @type {Error} */ (error).message;
          await status({ ...previous, upgradeFailed: { release: config.release, reason } });
          log(`Not upgraded: ${reason}`);
          continue;
        }
        if (backup) log(`Copied the data to ${backup}`);
      }
      const running = child = await start(config);
      const problem = await untilReady(config, running);
      if (signal?.aborted) break;
      if (problem) {
        await child?.stop();
        log(`The host did not become ready: ${problem}`);
        if (upgrading) {
          // The old release still works: migrations are additive, and a failed one changed nothing
          await writeJson(at.config, { ...config, release: previous.release });
          await status({ ...previous, upgradeFailed: { release: config.release, reason: problem, backup } });
          log(`Went back to ${/** @type {string} */ (previous.release).slice(0, 12)}. The data copy is in ${backup}`);
          continue;
        }
        await status({ ...previous, running: false, problem });
        await pause(delay);
        delay = Math.min(delay * 2, 60_000);
        continue;
      }
      delay = retryMs;
      const keepFailure = previous.upgradeFailed && previous.release === config.release ? { upgradeFailed: previous.upgradeFailed } : {};
      await status({ running: true, release: config.release, publicBase: config.publicBase, port: config.port, workerd: WORKERD.version, workerdProcess: running.pid, ...keepFailure });
      log(`Ready: ${config.publicBase} on 127.0.0.1:${config.port}, release ${config.release.slice(0, 12)}`);
      for (let since = events; !signal?.aborted && running.ended === null && await wanted() === selected; since = events) await pause(3_600_000, since);
      if (running.ended !== null && !signal?.aborted) { log(`workerd stopped (${running.ended}); starting it again`); await pause(delay); }
      await child?.stop();
    }
  } finally {
    for (const file of [at.config, at.secrets]) unwatchFile(file, notify);
    signal?.removeEventListener('abort', notify);
    await child?.stop();
    await status({ .../** @type {Status} */ (await readJson(at.status, {})), running: false, workerdProcess: null }).catch(() => {});
    await rm(at.lock, { force: true });
  }
}

/** Install a release and select it. A running host moves to it at once; otherwise its next start does. */
export async function upgradeHost(/** @type {string} */ directory, /** @type {{ release?: string, artifacts?: string, service?: string, fetcher?: typeof fetch, signal?: AbortSignal, waitMs?: number }} */ { release, artifacts, service = 'https://tendriller.dev', fetcher = globalThis.fetch, signal, waitMs = 300_000 } = {}) {
  const at = paths(directory), config = await hostConfig(directory);
  const commit = release ?? await latestRelease(service, { fetcher, signal });
  const from = config.release;
  if (commit === from) return { upgraded: false, release: commit, current: true };
  const target = await installRelease(directory, commit, { artifacts, fetcher, signal }), current = /** @type {Release} */ (await readJson(join(at.release(from), 'release.json')));
  if (target.storageRevision < current.storageRevision)
    throw failure('host_downgrade', `Release ${commit} supports page storage revision ${target.storageRevision}, and this host is at ${current.storageRevision}. Select a newer release.`);
  await ensureWorkerd(directory, { fetcher, signal });
  const requested = new Date().toISOString();
  await writeJson(at.config, { ...await hostConfig(directory), release: commit });
  const supervisor = Number(await readFile(at.lock, 'utf8').catch(() => ''));
  if (!supervisor || !alive(supervisor)) return { upgraded: false, selected: commit, from, next: 'The host is stopped. It upgrades when it next runs.' };
  for (const deadline = Date.now() + waitMs; Date.now() < deadline; await new Promise(done => setTimeout(done, 250))) {
    signal?.throwIfAborted();
    const status = /** @type {Status} */ (await readJson(at.status, {}));
    if (!(status.at !== undefined && status.at > requested)) continue;
    if (status.upgradeFailed?.release === commit)
      throw failure('host_upgrade_failed', `Release ${commit} did not start (${status.upgradeFailed.reason}), so the host went back to ${from}.${status.upgradeFailed.backup ? ` A copy of the data is in ${status.upgradeFailed.backup}.` : ''}`);
    if (status.running && status.release === commit) return { upgraded: true, release: commit, from, version: target.version };
  }
  throw failure('host_upgrade_pending', `The host has not reported release ${commit} yet. Check tendril host status and its log.`);
}

/** @param {string} directory */
export async function hostStatus(directory) {
  const at = paths(directory), config = await hostConfig(directory), status = /** @type {Status} */ (await readJson(at.status, {}));
  const supervisor = Number(await readFile(at.lock, 'utf8').catch(() => '')), running = Boolean(supervisor && alive(supervisor));
  const answer = running ? await readiness(config).catch((/** @type {Error} */ error) => /** @type {Readiness} */ ({ status: 0, body: { error: error.message } })) : null;
  return { directory, running, ready: answer?.status === 200, publicBase: config.publicBase, pageDomain: config.pageDomain, port: config.port, release: config.release,
    ...(answer ? { creation: answer.body.creation?.available === true, ...(answer.status !== 200 ? { problem: answer.body.error ?? answer.body.mode } : {}) } : {}),
    ...(status.upgradeFailed ? { upgradeFailed: status.upgradeFailed } : {}), ...(status.problem ? { problem: status.problem } : {}),
    data: at.data, backups: await readdir(join(directory, 'backups')).catch(() => []) };
}

const secretFromInput = async () => {
  if (process.stdin.isTTY) throw failure('host_value_missing', 'Send the value on standard input, so it stays out of your shell history: tendril host set NAME < file', 64);
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  return text.replace(/\r?\n$/u, '');
};

/** `tendril host <action>`: the command line for everything above. */
export async function hostCommand(/** @type {string[]} */ args, /** @type {import('./args.mjs').Flags} */ flags, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const [action, name] = args, directory = flags.dir ? resolve(flags.dir) : defaultHostDirectory();
  const source = { release: flags.release, artifacts: flags.artifacts, ...(flags.server ? { service: flags.server } : {}), signal };
  if (action === 'init') return initHost(directory, { origin: flags.origin, pages: flags.pages, ...(flags.port ? { port: Number(flags.port) } : {}), ...source,
    ...(flags.email ? { email: flags.email, password: await secretFromInput() } : {}) });
  if (action === 'run') { await runHost(directory, { signal }); return { stopped: true, directory }; }
  if (action === 'status') return hostStatus(directory);
  if (action === 'upgrade') return upgradeHost(directory, source);
  if (action === 'set' && name) return setHost(directory, name, flags.value ?? await secretFromInput(), { secret: flags.value === undefined });
  if (action === 'caddyfile') return { caddyfile: caddyfile(await hostConfig(directory)) };
  throw failure('invalid_arguments', 'Use: tendril host init|run|status|upgrade|set NAME|caddyfile', 64);
}
