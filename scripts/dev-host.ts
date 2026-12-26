#!/usr/bin/env node
// A loopback-only, persistent host for one verified source release.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { mkdir, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { BrowserContext } from '@playwright/test';
import { prepareDevHostRelease } from './dev-host-release.ts';
import { localhostCertificate, spkiPin, startH2Front } from './harness/h2-front.ts';
import { ensureWorkerd, readiness, releaseConfig, serveWorkerd } from '../tools/cli/lib/host.ts';
import { createAttestationKey } from './attestation-key.ts';

const require = createRequire(import.meta.url);
const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const json = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
const usage = `Usage: npm run dev:host -- --release FULL_SOURCE_SHA [options]

  --state DIR       Retained local host and browser state (default .tendriller-dev-host/SHA)
  --port N          Loopback HTTPS port (default 8790)
  --open            Open an isolated Chromium profile with local DNS and certificate trust
  --headless        With --open, run Chromium without a window for automation
  --artifacts DIR   Read a complete manifest-bound release from DIR instead of GitHub

Requires a source release with a sealed deployment that supports self-hosting.
Uses the release's packed Worker, public assets and first-app kit without a build,
on the workerd that \`tendril host\` runs (docs/SELF_HOSTING.md).
No Cloudflare account or production credentials are needed. See docs/LOCAL_HOST.md.`;

export interface StartedDevHost {
  source: string;
  manifestSha256: string;
  version: string;
  compositionId: string;
  serviceOrigin: string;
  owner: string;
  kitDirectory: string;
  preload: string;
  state: string;
  loginUrl: string;
  host: ReturnType<typeof serveWorkerd>;
  browser: BrowserContext | undefined;
  close: () => Promise<void>;
}

/** Reserve nothing, only check: a port in use fails here instead of inside workerd. Zero finds a free one. */
async function availablePort(port: number): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => done()); });
  const { port: found } = server.address() as AddressInfo;
  await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  return found;
}

/** The workerd `tendril host` pins, kept in the user's cache for every state directory. */
export const devHostWorkerd = (signal?: AbortSignal) =>
  ensureWorkerd(join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'tendriller'), { signal });

/** This opt-in preload trusts only this local certificate and refuses remote requests. */
export function localNetworkSource({ port, cert, undiciUrl }: { port: number; cert: { pem: string; sha256: string }; undiciUrl: string }): string {
  return `import { Agent, setGlobalDispatcher } from ${JSON.stringify(undiciUrl)};
import { createHash } from 'node:crypto';
class LocalAgent extends Agent {
  dispatch(options, handler) {
    const url = new URL(options.origin);
    if (url.protocol !== 'https:' || !(url.hostname === 'service.localhost' || /^[a-z2-7]{12}\\.pages\\.localhost$/.test(url.hostname)) ||
        url.port && url.port !== ${JSON.stringify(String(port))}) throw Error('The dev-host preload only permits this loopback host.');
    url.port = ${JSON.stringify(String(port))};
    return super.dispatch({ ...options, origin: url.origin }, handler);
  }
}
setGlobalDispatcher(new LocalAgent({ connect: {
  ca: ${JSON.stringify(cert.pem)},
  checkServerIdentity(_hostname, peer) {
    if (createHash('sha256').update(peer.raw).digest('hex') !== ${JSON.stringify(cert.sha256)}) return Error('Local host certificate changed. Restart the native process with the current preload.');
  },
  lookup(_hostname, options, callback) {
    if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
    else callback(null, '127.0.0.1', 4);
  },
} }));
`;
}

export interface StartDevHostOptions {
  release?: string;
  state?: string;
  port?: number;
  artifacts?: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  openBrowser?: boolean;
  headless?: boolean;
  fillImages?: boolean;
  readyTimeoutMs?: number;
}

export async function startDevHost({
  release,
  state,
  port = 8790,
  artifacts,
  signal,
  fetcher,
  openBrowser = false,
  headless = false,
  fillImages = true,
  readyTimeoutMs = 60_000,
}: StartDevHostOptions): Promise<StartedDevHost> {
  let filler: ChildProcess | null = null;
  if (!release || !/^[a-f0-9]{40}$/.test(release)) throw Error('--release requires a full 40-character source commit SHA.');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('--port must be an integer between 1024 and 65535.');
  const directory = resolve(state ?? join('.tendriller-dev-host', release));
  const serviceOrigin = `https://service.localhost:${port}`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'host.lock');
  let lock: FileHandle;
  try { lock = await open(lockPath, 'wx', 0o600); await lock.writeFile(String(process.pid)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('This state directory is locked. Stop its host first; after a crash, remove host.lock only after checking its recorded PID.');
    throw error;
  }
  let host: ReturnType<typeof serveWorkerd> | undefined;
  let front: Awaited<ReturnType<typeof startH2Front>> | undefined;
  let browser: BrowserContext | undefined;
  let closing: Promise<void> | undefined;
  let stage = 'release verification';
  const close = (): Promise<void> => (closing ??= (async () => {
    filler?.kill();
    try { await browser?.close(); }
    finally { try { await front?.close(); await host?.stop(); } finally { await lock.close(); await rm(lockPath, { force: true }); } }
  })());
  try {
    let previous: { source?: string; serviceOrigin?: string; manifestSha256?: string } | undefined;
    try { previous = await json(join(directory, 'host.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (previous && (previous.source !== release || previous.serviceOrigin !== serviceOrigin)) {
      throw Error('This state directory belongs to another release or origin. Resume it with the original options, or choose a new --state directory.');
    }
    if (existsSync(join(directory, 'storage')) && !existsSync(join(directory, 'data'))) {
      throw Error(`This state directory was made by an earlier dev-host, which kept its data in ${join(directory, 'storage')}. Continue it with that checkout, or choose a new --state directory.`);
    }
    await availablePort(port);
    const selected = await prepareDevHostRelease({ release, directory, artifacts, signal, fetcher, manifestSha256: previous?.manifestSha256 });
    signal?.throwIfAborted();
    const { Agent, fetch } = await import('undici');
    const { manifest, manifestSha256 } = selected;
    const engine = join(selected.directory, 'dist/engine');
    const preload = join(directory, 'local-network.mjs');
    const info = {
      source: release,
      manifestSha256,
      version: manifest.version,
      compositionId: manifest.composition!.id,
      serviceOrigin,
      owner: 'owner@example.test',
      kitDirectory: selected.kitDirectory,
      preload,
      state: directory,
    };
    // Pin state before workerd can initialize storage, including failed starts.
    await writeFile(join(directory, 'host.json'), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
    const accountId = 'test_' + digest('tendriller-dev-host:' + release).slice(0, 32);
    const owner = 'owner@example.test';
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAt = now + 86_400_000;
    // Retained pages pin this key in their signed admission policy; keep it with the state.
    const attestationPath = join(directory, 'attestation-key.json');
    let attestationKey: string;
    try { attestationKey = await readFile(attestationPath, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      attestationKey = JSON.stringify(createAttestationKey());
      await writeFile(attestationPath, attestationKey, { mode: 0o600, flag: 'wx' });
    }
    const runs = (await releaseConfig(selected.directory, {
      PUBLIC_BASE: serviceOrigin,
      PAGE_BASE_DOMAIN: 'pages.localhost',
      SERVICE_ENVIRONMENT: 'local',
      SERVICE_SOURCE_COMMIT: release,
      SERVICE_COMPOSITION_ID: manifest.composition!.id,
      LOCAL_OWNER_EMAIL: owner,
      TEST_ACCESS_JSON: JSON.stringify({ accountId, tokenSha256: digest(token), expiresAt }),
      HOST_ATTESTATION_KEY: attestationKey.trim(),
    })) as Record<string, unknown>;
    runs.ratelimits = (await json<{ ratelimits: unknown }>(join(engine, 'testing-ratelimits.json'))).ratelimits;
    const config = join(directory, 'wrangler.json');
    const upstreamPort = await availablePort(0);
    await writeFile(config, JSON.stringify(runs), { mode: 0o600 });
    await mkdir(join(directory, 'data'), { recursive: true, mode: 0o700 });
    stage = 'runtime startup';
    const binary = await devHostWorkerd(signal);
    const log: string[] = [];
    host = serveWorkerd(binary, { config, data: join(directory, 'data'), port: upstreamPort, cwd: directory, log: (line: string) => { if (log.push(line) > 200) log.shift(); } });
    // The first request brings the accounts database up to this release and adds the synthetic owner
    for (const until = Date.now() + readyTimeoutMs; ; await new Promise(done => setTimeout(done, 100))) {
      signal?.throwIfAborted();
      const answer = await readiness({ port: upstreamPort, publicBase: serviceOrigin }).catch(() => null);
      if (answer?.status === 200) break;
      const errCode = (answer?.body as { error?: { code?: string } } | undefined)?.error?.code;
      if (errCode === 'storage_upgrade_failed' || host.ended !== null || Date.now() > until) {
        throw Error(`${host.ended !== null ? `workerd stopped (${host.ended})` : JSON.stringify(answer?.body ?? 'no answer')}\n${log.slice(-20).join('\n')}`);
      }
    }
    stage = 'local certificate setup';
    const pair = await localhostCertificate({ days: 90 });
    const x509 = new X509Certificate(pair.cert);
    const cert = { pem: x509.toString(), sha256: digest(x509.raw), spki: spkiPin(pair.cert) };
    front = await startH2Front({ port, upstreamPort, plain: true, certificate: pair });
    stage = 'readiness verification';
    const local = new Agent({
      connect: {
        ca: cert.pem,
        checkServerIdentity(_hostname, peer) { if (digest(peer.raw) !== cert.sha256) return Error('Local certificate changed.'); },
        lookup(_hostname, options, callback) {
          if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
          else callback(null, '127.0.0.1', 4);
        },
      },
    });
    try {
      // Probe the actual listening endpoint, including its TLS front.
      const ready = await fetch(serviceOrigin + '/api/readiness', { dispatcher: local, redirect: 'error', signal: AbortSignal.timeout(5000) });
      const text = await ready.text();
      let readinessBody: { creation?: { available?: boolean }; build?: { sourceCommit?: string; compositionId?: string } };
      try { readinessBody = JSON.parse(text) as typeof readinessBody; }
      catch { throw Error(`Local readiness returned HTTP ${ready.status} without JSON: ${text.slice(0, 200)}`); }
      if (!ready.ok || readinessBody.creation?.available !== true || readinessBody.build?.sourceCommit !== release ||
          readinessBody.build?.compositionId !== manifest.composition!.id) {
        throw Error('The local host did not advertise the verified release and open creation readiness.');
      }
    } finally {
      await local.close();
    }
    await writeFile(preload, localNetworkSource({ port, cert, undiciUrl: pathToFileURL(require.resolve('undici')).href }), { mode: 0o600 });
    // The release's OS images, from this checkout's image package, in the background: the host is
    // ready at once, and a Desktop set up meanwhile waits for the fill (shared-os-image.ts).
    // Once per state directory; a filled host answers at once.
    if (fillImages) {
      filler = spawn(process.execPath, ['--import', preload, join(import.meta.dirname, 'fill-shared-images.ts'), serviceOrigin, '--best-effort'],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      const prefix = (stream: NodeJS.ReadableStream | null) => stream?.on('data', (chunk: Buffer) => {
        for (const line of String(chunk).split('\n')) if (line.trim()) console.log(`[OS image] ${line}`);
      });
      prefix(filler.stdout);
      prefix(filler.stderr);
      filler.once('exit', code => {
        if (code && !closing) console.warn(`[OS image] The fill stopped (exit ${code}); run node scripts/fill-shared-images.ts ${serviceOrigin} --best-effort with --import ${preload} to finish it.`);
        filler = null;
      });
    }
    const loginUrl = serviceOrigin + '/auth/test#token=' + token;
    if (openBrowser) {
      stage = 'browser startup';
      const { chromium } = await import('@playwright/test');
      browser = await chromium.launchPersistentContext(join(directory, 'browser'), {
        headless,
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
        args: [
          `--host-resolver-rules=MAP *.localhost:443 127.0.0.1:${port}, MAP *.localhost 127.0.0.1`,
          `--ignore-certificate-errors-spki-list=${cert.spki}`,
        ],
      });
      const page = browser.pages()[0] ?? await browser.newPage();
      await page.goto(loginUrl);
    }
    return { ...info, loginUrl, host, browser, close };
  } catch (error) {
    await close();
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error) error.message = `Local host ${stage} failed: ${message}`;
    throw error;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      release: { type: 'string' },
      state: { type: 'string' },
      port: { type: 'string', default: '8790' },
      artifacts: { type: 'string' },
      open: { type: 'boolean' },
      headless: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) { console.log(usage); return; }
  if (values.headless && !values.open) throw Error('--headless requires --open.');
  const lifetime = new AbortController();
  const stop = (): void => lifetime.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let running: StartedDevHost | undefined;
  try {
    console.log('Verifying the complete release before starting the local host…');
    running = await startDevHost({
      release: values.release,
      state: values.state,
      port: Number(values.port),
      artifacts: values.artifacts,
      signal: lifetime.signal,
      openBrowser: values.open,
      headless: values.headless,
    });
    console.log(JSON.stringify({
      source: running.source,
      version: running.version,
      compositionId: running.compositionId,
      serviceOrigin: running.serviceOrigin,
      owner: running.owner,
      loginUrl: running.loginUrl,
      kitDirectory: running.kitDirectory,
      preload: running.preload,
      state: running.state,
    }, null, 2));
    console.log('Local host ready. Keep this process running. Use the isolated Chromium window for owner sign-in and pairing; see docs/LOCAL_HOST.md.');
    if (!lifetime.signal.aborted) await new Promise<void>(done => lifetime.signal.addEventListener('abort', () => done(), { once: true }));
  } catch (error) {
    if (!lifetime.signal.aborted) throw error;
  } finally {
    await running?.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
