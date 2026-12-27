// The kit's content a page's OS setup installs (the WASI tools, the page builder, the interactive
// apps' programs), shared by every page of a host like an OS image (docs/design/SHARED_OS_IMAGE.md#kit-content).
// A release admits one root over all of it (runtime-release.json `kitContent`), which the deploy's
// fill sends the host once. A setup then stores a part only in a scratch store when the page's host
// holds it whole (`holdsContent`): the page's log names it, and no device sends its bytes.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { publicNames, type LogSession } from '@chronolog/peer-session';
import { readContinuationFile } from '@chronolog/wasm-os/continuation-file';
import {
  ContentAddressedStore,
  MemoryBytesStore,
  casRef,
  putBlobDag,
  putTreeDag,
  putWasmContinuationProgram,
} from '@chronolog/peer-session/kernel';

export const KIT_CONTENT_FORMAT = 'tendriller-kit-content/v1';
const REF = /^cas:sha256-([0-9a-f]{64})$/u;
const hashOf = (ref: string): string | null => REF.exec(ref)?.[1] ?? null;

/** The files of a tool's `lib.zip` (headers and libraries a tool reads), by path. */
export function extractLibZip(zipBytes: Uint8Array): Record<string, Uint8Array> {
  const buf = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid tool lib.zip archive (missing EOCD)');
  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const files: Record<string, Uint8Array> = Object.create(null);
  for (let i = 0; i < cdCount; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.includes('..') || name.startsWith('/')) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    files[name] = method === 0 ? new Uint8Array(raw) : new Uint8Array(inflateRawSync(raw));
  }
  return files;
}

/**
 * A tool's install input, with the image's interactive build of the same command. An installed
 * package stands in for the image's command whole: installed without that build, `sqlite3` in a
 * terminal would run once on no input and end, instead of opening its prompt.
 */
export function withImageJob<Input extends { name: string }>(
  input: Input,
  osConfig: { jobs?: Readonly<Record<string, string | { descriptor?: string }>> } | null | undefined,
): Input & { job?: string } {
  const jobs = osConfig?.jobs;
  const entry = jobs && Object.hasOwn(jobs, input.name) ? jobs[input.name] : null;
  const job = typeof entry === 'string' ? entry : entry?.descriptor;
  return typeof job === 'string' ? { ...input, job } : input;
}

// Each part as a setup stores it: a tool's module and its lib tree, an app's continuation program
export const putToolWasm = async (cas: ContentAddressedStore, bytes: Uint8Array): Promise<string> =>
  (await putBlobDag(cas, bytes, 'public')).hash;
export const putToolLib = async (cas: ContentAddressedStore, zipBytes: Uint8Array): Promise<string | null> =>
  hashOf((await putTreeDag(cas, extractLibZip(zipBytes), 'public')).ref);
export const putAppProgram = async (
  cas: ContentAddressedStore,
  program: Parameters<typeof putWasmContinuationProgram>[1],
): Promise<string | null> =>
  hashOf(await putWasmContinuationProgram(cas, program, 'public'));

/** A pre-instrumented continuation (`<name>.continuation.{wasm,json}`) in `dir`, or null. */
export function readContinuation(dir: string, name: string) {
  const wasmPath = join(dir, `${name}.continuation.wasm`), jsonPath = join(dir, `${name}.continuation.json`);
  if (!existsSync(wasmPath) || !existsSync(jsonPath)) return null;
  return readContinuationFile(JSON.parse(readFileSync(jsonPath, 'utf8')), new Uint8Array(readFileSync(wasmPath)), name);
}

/** The hash of what `<name>.lib.zip` holds, which a kit carries in the archive's place (`<name>.lib.json`). */
export const appPackageHash = async (zipBytes: Uint8Array): Promise<string | null> =>
  putToolLib(new ContentAddressedStore({ store: new MemoryBytesStore() }), zipBytes);

/**
 * Make sure the page can name the package `<name>` reads at `/pkg/<name>`, and return its hash. `file` is its
 * archive, `<name>.lib.zip`, or what a kit has of a big one: its hash in `<name>.lib.json`. The host holds the
 * files with the release's kit content, and a device fetches them when it starts the program. Null: neither
 * this machine nor the host has them.
 */
export async function putAppPackage(app: HeldContentApp, file: string): Promise<string | null> {
  if (file.endsWith('.zip')) return putUnlessHostHolds(app, cas => putToolLib(cas, new Uint8Array(readFileSync(file))));
  const { hash } = JSON.parse(readFileSync(file, 'utf8')) as { hash: string };
  return (await heldByHost(app, [hash])).has(hash) ? hash : null;
}

/**
 * The kit's content root over the tools and apps installed beside `wasmOsDir` (the
 * `@chronolog/wasm-os-tools` and `@chronolog/wasm-os-apps` artifacts), stored in `cas`: one node
 * naming every part, as a setup stores each. Null when neither package is installed.
 */
export async function kitContentRoot(
  cas: ContentAddressedStore,
  { wasmOsDir }: { wasmOsDir: string },
): Promise<{ ref: ReturnType<typeof casRef>; parts: Record<string, string> } | null> {
  const parts: Record<string, string> = {};
  const tools = join(dirname(wasmOsDir), 'wasm-os-tools', 'artifacts');
  const apps = join(dirname(wasmOsDir), 'wasm-os-apps', 'artifacts');
  const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).sort() : [];
  for (const file of files(tools)) {
    const bytes = () => new Uint8Array(readFileSync(join(tools, file)));
    if (file.endsWith('.continuation.wasm')) continue;
    if (file.endsWith('.wasm')) parts[`tools/${file}`] = await putToolWasm(cas, bytes());
    else if (file.endsWith('.lib.zip')) parts[`tools/${file}`] = (await putToolLib(cas, bytes()))!; // a tree the store just put
  }
  for (const file of files(apps)) {
    if (file.endsWith('.lib.zip')) parts[`apps/${file}`] = (await putToolLib(cas, new Uint8Array(readFileSync(join(apps, file)))))!; // a tree the store just put
    if (!file.endsWith('.continuation.wasm')) continue;
    const name = file.slice(0, -'.continuation.wasm'.length);
    const program = readContinuation(apps, name);
    if (program !== null) parts[`apps/${name}`] = (await putAppProgram(cas, program))!; // a program the store just put
  }
  if (Object.keys(parts).length === 0) return null;
  const links = [...new Set(Object.values(parts))].sort();
  const bytes = new TextEncoder().encode(JSON.stringify({ format: KIT_CONTENT_FORMAT, parts }));
  const hash = await cas.put(bytes, links, 'public');
  return { ref: casRef(hash), parts };
}

/** What `putAllUnlessHostHolds` reads of a page's app. */
export interface HeldContentApp {
  cas: ContentAddressedStore;
  session?: Partial<Pick<LogSession, 'host' | 'logId'>>;
}

/**
 * Store a part with `put(cas)` (which returns its hash), and in `app`'s store only if the page's
 * host does not hold it whole: a host that holds it (the kit's root it shares with its other pages)
 * serves it to every device, so storing it here would only send it again. Returns the hash.
 */
export async function putUnlessHostHolds<Hash extends string | null>(
  app: HeldContentApp,
  put: (cas: ContentAddressedStore) => Promise<Hash>,
): Promise<Hash> {
  return (await putAllUnlessHostHolds(app, [put]))[0] as Hash;
}

/** The most hashes one `holdsContent` request asks about (the log service's limit). */
const HOLDS_CONTENT_HASHES = 256;

/** Which of `hashes` the page's host holds whole. One that cannot say holds nothing. */
async function heldByHost(app: HeldContentApp, hashes: readonly string[]): Promise<Set<string>> {
  const host = app.session?.host, logId = app.session?.logId, held = new Set<string>();
  if (!host || typeof host.holdsContent !== 'function' || typeof logId !== 'string') return held;
  for (let i = 0; i < hashes.length; i += HOLDS_CONTENT_HASHES) {
    const answer = await host.holdsContent(logId, publicNames(hashes.slice(i, i + HOLDS_CONTENT_HASHES))).then(a => a?.held ?? [], () => []);
    for (const hash of answer) held.add(hash);
  }
  return held;
}

/**
 * `putUnlessHostHolds` for several parts: their hashes found apart from the page's store, the host
 * asked about all of them in one `holdsContent` request (one per 256), and those it does not hold
 * stored in `app`'s store. Returns the hashes, in order.
 */
export async function putAllUnlessHostHolds<Hash extends string | null>(
  app: HeldContentApp,
  puts: ((cas: ContentAddressedStore) => Promise<Hash>)[],
): Promise<Hash[]> {
  const host = app.session?.host, logId = app.session?.logId;
  if (!host || typeof host.holdsContent !== 'function' || typeof logId !== 'string') {
    const out: Hash[] = [];
    for (const put of puts) out.push(await put(app.cas));
    return out;
  }
  const hashes = await Promise.all(puts.map(put => put(new ContentAddressedStore({ store: new MemoryBytesStore() }))));
  const held: ReadonlySet<string | null> = await heldByHost(app, [...new Set(hashes)] as string[]);
  // Write sequentially into `app.cas` so parallel multi-chunk DAGs do not contend on CAS retention revision.
  const out: Hash[] = [];
  for (let i = 0; i < puts.length; i++) {
    const hash = hashes[i];
    const put = puts[i];
    if (hash !== undefined && held.has(hash)) out.push(hash);
    else if (put) out.push(await put(app.cas));
  }
  return out;
}
