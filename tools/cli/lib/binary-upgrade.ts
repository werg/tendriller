// `tendril upgrade` (and the first step of `tendril workspace upgrade` in the standalone binary):
// replace this executable with the platform binary. A configured release channel pins
// the archive digest in an authenticated cut.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { unpackTarGz } from '@tendriller/core/archive';
import { CLI_PLATFORMS } from '@tendriller/core/onboarding';
import type { parseReleaseChannelEntry } from '@tendriller/core/upstream';
import type { ChannelWorkspace, CutStore, ReleaseChannelSource } from './release-channels.ts';
import { readWorkspaceReleaseChannel } from './release-channels.ts';

/** The parser keeps fields it does not know. */
type ChannelEntry = NonNullable<ReturnType<typeof parseReleaseChannelEntry>> & { executable?: unknown };

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const failure = (code: string, message: string, exit = 1) => Object.assign(new Error(message), { code, exit });
/** The release assets are well under this (the release bounds each executable asset at 64 MiB compressed). */
const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const RELEASE_CHANNELS = new Set(['dev', 'staging', 'production']);

/** Whether this process is the standalone binary (the SEA launcher sets this before loading the CLI). */
export const runningAsBinary = (env: NodeJS.ProcessEnv = process.env) => env.TENDRIL_SEA === '1';

/** Normalize a release channel name (`dev`, `staging`, `production`, or `channel/<name>`). */
export function normalizeReleaseChannel(raw = 'production'): string {
  const name = String(raw ?? 'production').trim().replace(/^channel\//u, '').toLowerCase();
  if (!RELEASE_CHANNELS.has(name)) {
    throw failure('upgrade_binary_channel', `Unknown release channel "${raw}". Expected dev, staging, or production.`);
  }
  return name;
}

function resolveChannelEntry(
  entry: ChannelEntry | null,
  { service, platform, channel }: { service: string | undefined; platform: string; channel: string },
) {
  if (!entry || typeof entry !== 'object') {
    throw failure('upgrade_binary_unavailable', `No release-channel entry for shell/tendril-cli/${platform} on channel/${channel}.`);
  }
  if (entry.revoked === true) {
    throw failure('upgrade_binary_revoked', `Release channel entry for ${platform} (${entry.version ?? 'unknown'}) has been revoked.`);
  }
  const expectedSha256 = typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(entry.sha256)
    ? entry.sha256.toLowerCase()
    : null;
  const urls = (Array.isArray(entry.urls) ? entry.urls : []).filter((url: unknown): url is string => {
    if (typeof url !== 'string') return false;
    try { return ['http:', 'https:'].includes(new URL(url).protocol); }
    catch { return false; }
  });
  const asset = urls[0] ?? null;
  if (!expectedSha256 || !asset || typeof entry.version !== 'string' || !entry.version) {
    throw failure('upgrade_binary_unavailable', `Release channel entry for ${platform} is missing version, sha256, or download URL.`);
  }
  return {
    origin: service ? new URL(service).origin : new URL(asset).origin,
    channel,
    verification: 'release-channel' as const,
    version: entry.version,
    expectedSha256,
    asset,
    urls,
    // `platform` is validated against CLI_PLATFORMS by the caller.
    executable: typeof entry.executable === 'string' && entry.executable
      ? entry.executable
      : CLI_PLATFORMS[platform as keyof typeof CLI_PLATFORMS],
  };
}

export interface BinaryReleaseOptions {
  channel?: string;
  releaseSource?: ReleaseChannelSource | null;
  workspace?: ChannelWorkspace | null;
  store?: CutStore;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

/** Resolve a platform release from a pinned release log. */
export async function binaryReleaseFor(
  service: string | undefined,
  platform: string,
  { channel, releaseSource = null, workspace, store, fetcher = globalThis.fetch, signal }: BinaryReleaseOptions = {},
) {
  if (!Object.hasOwn(CLI_PLATFORMS, platform)) throw failure('upgrade_binary_platform', `There is no tendril binary for ${platform}.`);
  const normalizedChannel = normalizeReleaseChannel(channel ?? releaseSource?.viewName);
  if (!releaseSource) {
    throw failure('release_channel_unconfigured', `Pin a release log to use channel/${normalizedChannel}.`, 64);
  }
  if (releaseSource.authPolicy !== undefined && releaseSource.authPolicy !== 'quorum') {
    throw failure('upgrade_binary_quorum_required', 'A binary upgrade requires a quorum-authenticated release channel.');
  }
  const key = `shell/tendril-cli/${platform}`;
  const viewName = `channel/${normalizedChannel}`;
  const snapshot = await readWorkspaceReleaseChannel(
    { ...releaseSource, viewName, authPolicy: 'quorum' },
    { workspace, keys: [key], fetcher, signal, store },
  ).catch((error: unknown) => {
    const message = (error as { message?: string } | null)?.message ?? String(error);
    throw failure('upgrade_binary_unverified', `Could not verify ${viewName} from the configured release log (${message}).`);
  });
  if (snapshot.lastError || snapshot.staleChannel) throw failure('upgrade_binary_unverified', `Could not verify a current cut for ${viewName}.`);
  if (snapshot.cut.auth.kind !== 'quorum') {
    throw failure('upgrade_binary_quorum_required', 'A binary upgrade requires a quorum-authenticated release channel.');
  }
  const value = snapshot.entries.get(key);
  const { parseReleaseChannelEntry } = await import('@tendriller/core/upstream');
  const entry = value ? parseReleaseChannelEntry(value) : null;
  if (value && !entry) throw failure('upgrade_binary_invalid', `Malformed release entry for ${key}.`);
  return resolveChannelEntry(entry, { service, platform, channel: normalizedChannel });
}

export async function downloadReleaseAsset(
  fetcher: typeof fetch,
  url: string,
  signal: AbortSignal | undefined,
  what: string,
  kind = 'binary',
): Promise<Buffer> {
  const response = await fetcher(url, { redirect: 'follow', signal });
  if (!response.ok) throw failure(`upgrade_${kind}_download_failed`, `Could not download ${what} from ${url} (HTTP ${response.status}).`);
  const length = Number(response.headers?.get?.('content-length') ?? 0);
  if (length > MAX_ASSET_BYTES) throw failure(`upgrade_${kind}_too_large`, `${url} exceeds the release asset size limit.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_ASSET_BYTES) throw failure(`upgrade_${kind}_too_large`, `${url} exceeds the release asset size limit.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export interface UpgradeBinaryOptions extends BinaryReleaseOptions {
  service?: string;
  executable?: string;
  platform?: string;
  check?: boolean;
}

/**
 * Replace `executable` (this binary) with the release-channel binary for `platform`. `check`
 * reports without changing anything. Returns `{ upgraded, current, version, channel, path, service, sha256 }`.
 * Any archive whose SHA-256 differs from the channel entry, or that holds no executable, changes nothing and throws.
 */
export async function upgradeBinary({
  service,
  executable = process.execPath,
  platform = `${process.platform}-${process.arch}`,
  channel,
  releaseSource = null,
  workspace,
  store,
  check = false,
  fetcher = globalThis.fetch,
  signal,
}: UpgradeBinaryOptions = {}) {
  const release = await binaryReleaseFor(service, platform, { channel, releaseSource, workspace, store, fetcher, signal });
  const file = basename(new URL(release.asset).pathname);
  let archive: Buffer | null = null;
  let lastError: unknown = null;
  for (const url of release.urls) {
    try {
      const bytes = await downloadReleaseAsset(fetcher, url, signal, file);
      const actual = sha256(bytes);
      if (actual !== release.expectedSha256) {
        throw failure('upgrade_binary_checksum_mismatch', `${url} has SHA-256 ${actual}, but this release expects ${release.expectedSha256}.`);
      }
      archive = bytes;
      break;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  if (!archive) throw lastError ?? failure('upgrade_binary_download_failed', `Could not download ${file}.`);
  const next = unpackTarGz(archive, { maxTotalBytes: 512 * 1024 * 1024 }).get(release.executable);
  if (!next?.length) throw failure('upgrade_binary_invalid', `${file} holds no ${release.executable}. Nothing was changed.`);
  const current = await readFile(executable).catch(() => null);
  const result = {
    version: release.version,
    channel: release.channel,
    verification: release.verification,
    path: executable,
    service: release.origin,
    sha256: sha256(next),
  };
  if (current && sha256(current) === result.sha256) return { upgraded: false, current: true, ...result };
  if (check) return { upgraded: false, current: false, available: true, ...result };
  const staged = join(dirname(executable), `.${basename(executable)}.${randomBytes(6).toString('hex')}.new`);
  let aside: string | null = null;
  try {
    await writeFile(staged, next, { mode: 0o755, flush: true });
    await chmod(staged, 0o755);
    if (platform.startsWith('win32')) {
      const old = `${executable}.old`;
      await rm(old, { force: true }).catch(() => {});
      if (current) {
        await rename(executable, old);
        aside = old;
      }
    }
    await rename(staged, executable);
  } catch (error) {
    try { if (aside) await rename(aside, executable); }
    finally { await rm(staged, { force: true }).catch(() => {}); }
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EACCES' || code === 'EPERM') {
      throw failure('upgrade_binary_permission', `Cannot replace ${executable} (${code}). Rerun the install command for this service, or run tendril upgrade as the user who installed it.`);
    }
    throw error;
  }
  return { upgraded: true, current: true, ...result };
}
