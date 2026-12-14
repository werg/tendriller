// `tendril upgrade` (and the first step of `tendril workspace upgrade` in the standalone binary): replace this executable with
// the service's current release binary for this platform. The asset is accepted only when its SHA-256 equals the release's
// SHA256SUMS entry; the executable is then swapped in with one rename, so an interrupted upgrade leaves the old one in place.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { unpackTarGz } from '@tendriller/core/archive';
import { CLI_PLATFORMS, cliAssetFile } from '@tendriller/core/onboarding';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const failure = (code, message, exit = 1) => Object.assign(new Error(message), { code, exit });
/** The release assets are well under this (the release bounds each executable asset at 64 MiB compressed). */
const MAX_ASSET_BYTES = 128 * 1024 * 1024;

/** Whether this process is the standalone binary (the SEA launcher sets this before loading the CLI). */
export const runningAsBinary = (env = process.env) => env.TENDRIL_SEA === '1';

/** Where the service's release keeps the binary for `platform`: from its descriptor, or derived from its first-app release. */
export async function binaryReleaseFor(service, platform, { fetcher = globalThis.fetch, signal } = {}) {
  const origin = new URL(service).origin, wellKnown = `${origin}/.well-known/tendriller.json`;
  const response = await fetcher(wellKnown, { headers: { accept: 'application/json' }, redirect: 'error', signal });
  if (!response.ok) throw failure('upgrade_binary_unavailable', `Could not read ${wellKnown} (HTTP ${response.status}).`);
  const descriptor = await response.json();
  const binary = descriptor?.cli?.binary;
  const version = binary?.version ?? descriptor?.core_release;
  const checksums = binary?.checksums ?? descriptor?.firstApp?.release?.checksums;
  const asset = binary?.assets?.[platform] ?? (checksums && version ? new URL(cliAssetFile(version, platform), checksums).href : null);
  if (!Object.hasOwn(CLI_PLATFORMS, platform)) throw failure('upgrade_binary_platform', `There is no tendril binary for ${platform}.`);
  if (typeof version !== 'string' || typeof checksums !== 'string' || typeof asset !== 'string')
    throw failure('upgrade_binary_unavailable', `${wellKnown} names no release binary for ${platform}.`);
  return { origin, version, checksums, asset, executable: binary?.executables?.[platform] ?? CLI_PLATFORMS[platform] };
}

async function download(fetcher, url, signal, what) {
  const response = await fetcher(url, { redirect: 'follow', signal });
  if (!response.ok) throw failure('upgrade_binary_download_failed', `Could not download ${what} from ${url} (HTTP ${response.status}).`);
  const length = Number(response.headers?.get?.('content-length') ?? 0);
  if (length > MAX_ASSET_BYTES) throw failure('upgrade_binary_too_large', `${url} is larger than a tendril binary can be.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_ASSET_BYTES) throw failure('upgrade_binary_too_large', `${url} is larger than a tendril binary can be.`);
  return bytes;
}

/**
 * Replace `executable` (this binary) with the service's release binary for `platform`. `check` reports without changing
 * anything. Returns `{ upgraded, current, version, path, sha256 }`; an asset whose SHA-256 differs from SHA256SUMS, or that
 * holds no executable, changes nothing and throws.
 */
export async function upgradeBinary({ service, executable = process.execPath, platform = `${process.platform}-${process.arch}`,
  check = false, fetcher = globalThis.fetch, signal } = {}) {
  const release = await binaryReleaseFor(service, platform, { fetcher, signal });
  const file = basename(new URL(release.asset).pathname);
  const sums = (await download(fetcher, release.checksums, signal, 'the release checksums')).toString('utf8');
  let expected = null;
  for (const line of sums.split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})\s+\*?(\S+)$/iu.exec(line.trim());
    if (match && basename(match[2]) === file) { expected = match[1].toLowerCase(); break; }
  }
  if (!expected) throw failure('upgrade_binary_checksum_missing', `The release SHA256SUMS (${release.checksums}) lists no ${file}.`);
  const archive = await download(fetcher, release.asset, signal, file);
  const actual = sha256(archive);
  if (actual !== expected)
    throw failure('upgrade_binary_checksum_mismatch', `${file} has SHA-256 ${actual}, but the release SHA256SUMS lists ${expected}. Nothing was changed.`);
  const next = unpackTarGz(archive, { maxTotalBytes: 512 * 1024 * 1024 }).get(release.executable);
  if (!next?.length) throw failure('upgrade_binary_invalid', `${file} holds no ${release.executable}. Nothing was changed.`);
  const current = await readFile(executable).catch(() => null);
  const result = { version: release.version, path: executable, service: release.origin, sha256: sha256(next) };
  if (current && sha256(current) === result.sha256) return { upgraded: false, current: true, ...result };
  if (check) return { upgraded: false, current: false, available: true, ...result };
  const staged = join(dirname(executable), `.${basename(executable)}.${randomBytes(6).toString('hex')}.new`);
  try {
    await writeFile(staged, next, { mode: 0o755, flush: true });
    await chmod(staged, 0o755);
    if (platform.startsWith('win32')) {
      // Windows can rename a running executable but not replace it: move it aside, then move the new one in.
      const aside = `${executable}.old`;
      await rm(aside, { force: true }).catch(() => {});
      if (current) await rename(executable, aside);
    }
    await rename(staged, executable);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => {});
    if (error?.code === 'EACCES' || error?.code === 'EPERM')
      throw failure('upgrade_binary_permission', `Cannot replace ${executable} (${error.code}). Rerun the install command for this service, or run tendril upgrade as the user who installed it.`);
    throw error;
  }
  return { upgraded: true, current: true, ...result };
}
