// The page builder (wasm-page-build.ts) kept ready between commands.
//
// Making it ready takes about ten times as long as building a small page: its log is made, and Chronolog
// turns the compiler into the form it runs, which is the same for everybody with these versions. A
// session keeps that form in its store. So the store of a builder that is ready goes into one file in
// this user's cache, and the next command opens the builder from it. The file holds no page, no
// source and no key: only the compiler and its empty OS. One that cannot be read is as good as none.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DomainLogGenesis, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { resolveWasmOsDir, wasmOsModulePath, type WasmOsLocatorOptions } from './wasm-os-runtime.ts';

const FORMAT = 'tendriller-page-builder/v1', UNUSED_MS = 7 * 24 * 60 * 60_000, DAY_MS = 24 * 60 * 60_000;

/** A builder that is ready: its log's first fact, the compiler's reference and all its session stored. */
export interface KeptBuilder {
  readonly genesis: DomainLogGenesis;
  readonly ref: string;
  readonly entries: Awaited<ReturnType<MemoryBytesStore['entries']>>;
}

const uid = process.getuid?.();
/** Windows names no owner that could be checked: there it is always the user's profile, which only they may write. */
const directory = (): string => join((uid !== undefined && process.env.XDG_CACHE_HOME) || join(homedir(), '.cache'), 'tendriller', 'page-builder');
/** Whether nobody else may write it. What is kept runs here. */
const isOwn = (at: { uid: number; mode: number }): boolean => uid === undefined || (at.uid === uid && (at.mode & 0o022) === 0);

/** The folder, where it is this user's alone to write. */
async function ownDirectory(): Promise<string | null> {
  const dir = directory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return isOwn(await stat(dir)) ? dir : null;
}

/** Names the builder that these packages and this compiler make; null where they are in no folder of their own (a single executable). */
export async function builderKey(tool: Uint8Array, options: WasmOsLocatorOptions): Promise<string | null> {
  try {
    const session = fileURLToPath(import.meta.resolve('@chronolog/peer-session/log-service')), os = resolveWasmOsDir(options);
    const hash = createHash('sha256').update(FORMAT).update(tool);
    // A checkout's packages change under one version
    for (const [file, at] of [[session, dirname(session)], [wasmOsModulePath(os, 'os') ?? os, os]] as const) {
      const { version } = JSON.parse(await readFile(join(at, 'package.json'), 'utf8')) as { version?: unknown };
      const { size, mtimeMs } = await stat(file);
      hash.update(JSON.stringify([version, file, size, mtimeMs]));
    }
    return hash.digest('hex');
  } catch { return null; }
}

export async function readKeptBuilder(key: string): Promise<KeptBuilder | null> {
  try {
    const dir = await ownDirectory();
    if (dir === null) return null;
    const file = join(dir, key), kept = await open(file), at = await kept.stat();
    const bytes = isOwn(at) ? await kept.readFile().finally(() => kept.close()) : await kept.close();
    if (!bytes) return null;
    const digest = bytes.subarray(0, 32), body = bytes.subarray(32);
    if (!createHash('sha256').update(body).digest().equals(digest)) return null;
    const { decodeLogValue } = await import('@chronolog/peer-session/log-service');
    if (Date.now() - at.mtimeMs > DAY_MS) await utimes(file, new Date(), new Date()).catch(() => {});
    return decodeLogValue(new Uint8Array(body)) as KeptBuilder;
  } catch { return null; }
}

/** Keep a builder for the next command, and drop those that no command used for a week. */
export async function keepBuilder(key: string, builder: KeptBuilder): Promise<void> {
  try {
    const dir = await ownDirectory();
    if (dir === null) return;
    const { encodeLogValue } = await import('@chronolog/peer-session/log-service');
    const body = encodeLogValue(builder), written = join(dir, `${key}.${randomUUID()}.tmp`);
    try {
      await writeFile(written, Buffer.concat([createHash('sha256').update(body).digest(), body]), { flag: 'wx', mode: 0o600 });
      await rename(written, join(dir, key));
    } finally { await rm(written, { force: true }); }
    for (const name of await readdir(dir)) {
      if (name !== key && Date.now() - (await stat(join(dir, name))).mtimeMs > UNUSED_MS) await rm(join(dir, name), { force: true });
    }
  } catch { /* a full disk, a folder that is not writable: the next command makes its own */ }
}

export async function dropKeptBuilder(key: string): Promise<void> {
  await rm(join(directory(), key), { force: true }).catch(() => {});
}
