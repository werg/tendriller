// SPDX-License-Identifier: MIT
/**
 * Practical bidirectional bridge between Tendriller web apps and `chronolog-os` (`os/<name>`,
 * `vfs`, `procs`, `session.signals`).
 *
 * - Direct VFS reads/writes (`os.file`, `os.tree`, `os.importFile`, `os.blobUrl`) talk straight
 *   to the `vfs` topic with zero shell overhead and CAS-hash memoization.
 * - `os.run` and `os.execBin` run a command as Chronolog OS does (`runOnOs`): one that changed nothing
 *   is answered here, any other is one write of the log.
 * - `os.job` wraps resumable Asyncify WASI `proc-tree` processes (`spawn`, `deliver`, `resize`,
 *   `signal`, `fork`, `kill`).
 * - `os.buildPreview` / `os.mountPreviewIframe` run in-browser `/pkg/tendril-build` (Oxc Wasm)
 *   and mount sandboxed live previews.
 *
 * Who is active where is the page's one presence (`session.presence`), not part of this bridge.
 */

import type { LogSubmission } from '@chronolog/peer-session/log-service';
import { base64ToBytes, bytesToBase64 } from '../contract/codec.ts';
import { withStops } from '../contract/page-stops.ts';
import { asksForRoot, ROOT_VOTE_ENV } from '../contract/root-vote.ts';
import { shellQuote } from '../contract/sandbox-tools.ts';
import { buildVfsCasWriteFacts, registerVfsCasAdapter, resolveVfsBlobReader, resolveVfsBlobUploader } from '../contract/vfs-write-tree.ts';
import { parseChronologViewFromOutput } from '../contract/view-protocol.ts';
import type { Caught as BaseCaught } from './log-primitives.ts';
import type { PageBuildSession } from './sandbox-build.ts';
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import type { DriveChunk, DriveStat, SandboxCommandResult, SandboxReader } from '../contract/sandbox-tools-types.d.mts';
import type { VfsWriteEntry } from '../contract/vfs-write-tree.ts';
import type { ChronologView } from '../contract/view-protocol.ts';

/** How a write folded; `outcomes` says it for each of its updates. */
export interface OsWriteOutcome {
  readonly outcome: string;
  readonly rejectionCode?: string | null;
  readonly outcomes?: readonly { readonly outcome: string; readonly reason?: string | null }[];
}
export interface OsOperation { materialized(options?: { readonly signal?: AbortSignal }): Promise<OsWriteOutcome> }
/** What a process write came to, as this device folded it: Chronolog OS's `Written`, named without the OS. */
export interface OsWritten extends OsWriteOutcome {
  readonly operationId: string;
  /** The id its programs saw, where the log holds it. */
  readonly opId: string | null;
  readonly stored: boolean;
  readonly accepted: boolean;
  readonly outcome: 'accepted' | 'rejected';
  readonly reason: string | null;
  readonly rejectionCode: string | null;
}
/** One pinned revision of the page's topics. */
export interface OsReadView {
  readonly revision?: { readonly stateRoot?: string };
  query(topic: string, input?: unknown): Promise<unknown>;
  /** Absent on an older attachment, which takes one query at a time. */
  queryMany?(requests: readonly { readonly topic: string; readonly input?: unknown }[]): Promise<readonly OsQueryResult[]>;
  release?(): void;
}
export type OsQueryResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code?: string; readonly message?: string };
/** What a run would do: a branch says `accepted`, a simulation only its outcomes. */
export interface OsPreview {
  readonly accepted?: boolean;
  readonly outcomes?: readonly { readonly outcome: string; readonly reason?: string | null; readonly result?: unknown }[];
  readonly states?: Readonly<Record<string, unknown>>;
}
export interface OsBranch {
  query(topic: string, input?: unknown): Promise<unknown>;
  submit(submission: Pick<LogSubmission, 'updates' | 'authorTimeMs' | 'content' | 'operationId' | 'signal'>): Promise<OsPreview>;
  close(): Promise<void>;
}
/**
 * What the bridge uses of a page session (`LogApplicationSession`, or a client of its owner).
 * Each use needs only its own methods: `createOsBridge` takes a session with any of them.
 */
export interface OsSession {
  readonly applicationId?: string;
  readonly cas?: ContentAddressedStore;
  readonly content?: SandboxReader['content'];
  readonly genesis?: SandboxReader['genesis'];
  readonly revision?: { readonly stateRoot?: string };
  /** The application's named queries: one named as a topic hides it from `query`. */
  readonly definition?: { readonly queries?: Readonly<Record<string, unknown>> } | null;
  readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  readView(): Promise<OsReadView>;
  query(topic: string, input?: unknown): Promise<unknown>;
  submit(submission: LogSubmission): Promise<OsOperation>;
  write(topic: string, command: string, input: unknown, options?: { readonly operationId?: string }): Promise<OsOperation>;
  simulate(submission: LogSubmission): Promise<OsPreview>;
  /** The writes this device sent, by id. */
  readonly operations?: { get(operationId: string): Promise<OsOperation | null | undefined> };
  branch(options?: { readonly follow?: boolean }): Promise<OsBranch>;
  sync?(): Promise<unknown>;
  onChange?(listener: () => void): () => void;
  /** A native owner scopes write ids by attachment: the id its receipts carry. */
  scopeOperationId?(operationId: string): string;
}
export interface OsBridgeOptions {
  /** The `os/<name>` topic. */
  readonly topic?: string;
  readonly procTopic?: string;
  /** The process topic of a pid (default: `procTopic` for all). */
  readonly procTopicFor?: (pid?: string) => string;
  readonly vfsTopic?: string;
  /** Does what the programs of a line ask of the outside (`tendril` does), once each; `line` is the line as it was typed. */
  readonly outside?: ((request: { readonly method: string; readonly url: string; readonly body: Uint8Array }, line: string) => Promise<{ readonly status: number; readonly body?: Uint8Array } | { readonly error: 'offline' }>) | null;
}

/** A path of the drive: its `stat`. */
export type VfsStat = DriveStat & {
  readonly opId?: string | null;
  readonly hash?: string | null;
  readonly blobRef?: string | null;
  readonly mtimeMs?: number;
  readonly mediaType?: string;
};
/** A file's content (`readRange`), as text or as base64. */
export type VfsContent = Partial<DriveChunk> & { readonly version?: number; readonly opId?: string | null; readonly mediaType?: string };
export interface VfsEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: string;
  readonly size: number;
  readonly hash: string | null;
}
/** The version of a file a write was made from: a file changed since refuses it. */
export interface VfsRevision {
  readonly expectedVersion?: number;
  readonly expectedPageRoot?: string | null;
  readonly expectedOpId?: string | null;
}
/** A checked revision, as a write carries it. */
export type VfsGuard = VfsRevision & { readonly expectedVersion: number; readonly onConflict: 'reject' };
/** Without `expectedVersion` the write is made over the file as it is now. */
export type VfsWriteOptions = VfsRevision & { readonly mediaType?: string; readonly operationId?: string };
export type OsFileEntry = VfsWriteEntry & { readonly mediaType?: string };

export interface OsRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>> | null;
  /** Only say what it would do: nothing is written or installed. */
  readonly preview?: boolean;
  /** Run it on this branch, and not on the page. */
  readonly branch?: Pick<OsBranch, 'query' | 'submit'> | null;
  /** Parse the output as JSON (`json` of the result). */
  readonly json?: boolean;
  readonly operationId?: string;
  /** Topics besides the OS's own that the command may write. */
  readonly writes?: readonly string[];
  /** Commands of other topics in the same write, after the run: a record of it, or what takes its output. Refused with it, or it with them. */
  readonly also?: LogSubmission['updates'];
  /**
   * Aborts the run while this device prepares it: a one-shot run on the session's run lane stops at
   * once, and nothing is recorded (an abort after the write is stored has no effect).
   */
  readonly signal?: AbortSignal | null;
  /** The command by its words, started in a terminal: refused as `os:needs_terminal` once it asks for input. */
  readonly terminal?: readonly string[] | null;
  /** Optional persisted `/tmp` snapshot (`chronolog-proc-tmp/v4`) from an earlier run. */
  readonly tmpRoot?: string | null;
  /** Persist `/tmp` across one-shot runs (returns `result.tmpRoot` when `/tmp` is non-empty). */
  readonly persistTmp?: boolean;
}
/** A program's result as the OS keeps it. */
export interface OsCommandResult extends SandboxCommandResult {
  readonly cwd?: string;
  readonly tmpRoot?: string;
  readonly reads?: OsRunResult['reads'];
  readonly readsOver?: number | true;
  readonly usage?: unknown;
}
export interface OsRunResult {
  /** Accepted, with exit code 0. */
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cwd: string;
  readonly tmpRoot?: string;
  /**
   * What the run read: each drive path it looked up (`/mnt/…`) by content, null where nothing was;
   * `readsOver` instead when it read more than the OS keeps: how many, or true when not even that is known.
   */
  readonly reads?: Readonly<Record<string, { readonly kind?: string; readonly contentRef?: string | null; readonly size?: number } | null>>;
  readonly readsOver?: number | true;
  /** Output that is not text: `stdout` / `stderr` say so in a line, and this has its size and content. */
  readonly binary?: OsCommandResult['binary'];
  readonly reason: string | null;
  /** False for a run that changed nothing, or was only a preview: nobody was sent anything. */
  readonly stored: boolean;
  /** The parsed output (`json: true`), or null when it is not JSON. */
  readonly json: unknown;
  readonly view: ChronologView | null;
  /** A recorded run's write, and what it used. One that installed packages has an ID made from the given one. */
  readonly operationId?: string;
  readonly usage?: unknown;
}

export interface ProcSubmitOptions {
  readonly expects?: readonly { readonly topic: string; readonly entry: string | null }[];
  readonly operationId?: string | null;
  /** Aborts the write while this device prepares it. */
  readonly signal?: AbortSignal;
}
export type ProcUpdate = Pick<LogSubmission['updates'][number], 'topic' | 'command'> & { readonly input?: unknown };
/** An input for a process; `data` other than text is sent as JSON. */
export interface ProcMessage { readonly kind?: string; readonly data?: unknown; readonly step?: boolean }
export interface ProcSpawn {
  readonly pid: string;
  readonly descriptorRef: string;
  readonly tty?: object | null;
  readonly maxFuel?: number;
  readonly quantumFuel?: number;
  readonly args?: readonly string[];
  readonly argv?: readonly string[] | null;
  readonly env?: Readonly<Record<string, string>>;
}

export { shellQuote };

/** An error that names the operation it ended and the phase it ended in. */
export type OperationError = Error & { operationId?: string; phase?: string };

/** A caught value, as the bridge reads it. */
type Caught = (NonNullable<BaseCaught> & {
  readonly reason?: string;
  readonly outcome?: string;
  readonly phase?: string;
  readonly operationId?: string;
}) | null | undefined;

type ListingEntry = {
  readonly path?: string;
  readonly name?: string;
  readonly kind?: string;
  readonly size?: number;
  readonly hash?: string | null;
};
type Listing = readonly ListingEntry[];

let kernelCasPromise: Promise<typeof import('@chronolog/peer-session/kernel')> | null = null;

async function ensureKernelCasAdapter(session: OsSession | null | undefined): Promise<void> {
  if (!session?.cas) return;
  try {
    kernelCasPromise ??= import('@chronolog/peer-session/kernel').catch(error => { kernelCasPromise = null; throw error; });
    const { putBlobDag, readBlobDag, contentListNodes } = await kernelCasPromise;
    registerVfsCasAdapter({ putBlobDag, readBlobDag, contentListNodes });
  } catch {}
}

function normalizeVfsPath(raw: string | null | undefined): string {
  let p = String(raw || '/').trim();
  if (p.startsWith('/mnt/')) p = p.slice(4);
  else if (p === '/mnt') p = '/';
  if (!p.startsWith('/')) p = `/${p}`;
  return p.replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
}

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/**
 * Inline `page.mjs` into `index.html` for a self-contained iframe `srcdoc` preview.
 */
export function buildSelfContainedPreviewHtml(
  built: { readonly entries?: readonly { readonly path: string; readonly bytes: Uint8Array }[] } | null | undefined,
): string {
  const byPath = new Map((built?.entries ?? []).map((e): readonly [string, string] => [e.path, TEXT_DECODER.decode(e.bytes)]));
  const html = byPath.get('index.html') ?? '';
  const js = byPath.get('page.mjs') ?? '';
  if (!html) return '';
  if (!js) return html;
  const safeJs = js.replaceAll('</script>', '<\\/script>');
  return html.replace(
    /<script\s+type="module"\s+src="\.\/page\.mjs"\s*><\/script>/u,
    () => `<script type="module">\n${safeJs}\n</script>`, // A function: `$&` or `$$` in the code is code
  );
}

/** Sandbox tokens a preview may keep; anything that lends it this page's origin or leaves the sandbox goes. */
const PREVIEW_SANDBOX_ALLOWED = new Set(['allow-scripts', 'allow-forms', 'allow-modals', 'allow-pointer-lock', 'allow-popups', 'allow-downloads']);

/**
 * The `sandbox` attribute for a preview iframe: keeps `allow-scripts allow-forms` plus any other allowed tokens.
 */
export function previewSandbox(requested: string | null = ''): string {
  const tokens = new Set(['allow-scripts', 'allow-forms']);
  for (const token of String(requested ?? '').toLowerCase().split(/\s+/u)) {
    if (PREVIEW_SANDBOX_ALLOWED.has(token)) tokens.add(token);
  }
  return [...tokens].join(' ');
}

/**
 * Ensure an opaque-origin `srcdoc` preview can resolve root-relative `/_tendril/sdk/*` module
 * imports against the host origin over CORS (without `<base href>`, `about:srcdoc` cannot resolve `/...`).
 */
export function withPreviewBaseHref(
  srcdoc: string | null | undefined,
  origin: string | null = typeof globalThis.location?.origin === 'string' ? globalThis.location.origin : null,
): string {
  const html = String(srcdoc ?? '');
  if (!html || /<base\b/iu.test(html) || !origin || !/^https?:\/\/[^\s"'<>]+$/u.test(origin)) return html;
  const tag = `<base href="${origin}/">`;
  if (/<head(?:\s[^>]*)?>/iu.test(html)) return html.replace(/<head(?:\s[^>]*)?>/iu, (m) => `${m}\n${tag}`);
  return `${tag}\n${html}`;
}

/**
 * Create a bidirectional `chronolog-os` bridge bound to a Tendriller page `session`.
 */
export function createOsBridge(
  page: Partial<OsSession>,
  {
    topic = 'os/desktop',
    procTopic = 'procs',
    procTopicFor = () => procTopic,
    vfsTopic = 'vfs',
    outside = null,
  }: OsBridgeOptions = {},
) {
  // A write ends where the page stopped instead of waiting behind it; a method the page lacks fails the use that needs it
  const session = withStops(page) as OsSession;
  const blobCache = new Map<string, string>(); // key: `${path}:${size}:${hash}` -> objectUrl
  const activeUrls = new Set<string>();
  const knownDirs = new Set<string>();
  let directoryHead: string | undefined;
  const queryWithView = async (targetTopic: string, input: unknown): Promise<unknown> => {
    const view = await session.readView();
    try {
      return await view.query(targetTopic, input);
    } finally {
      view.release?.();
    }
  };

  // A single lookup can stay in the worker. A bound route can shadow
  // a topic name, in which case only the pinned view reads that topic.
  const canQueryTopic = (name: string): boolean =>
    typeof session.query === 'function' && !Object.hasOwn(session.definition?.queries ?? {}, name);
  const singleQuery = (name: string, input: unknown): Promise<unknown> =>
    canQueryTopic(name) ? session.query(name, input) : queryWithView(name, input);

  // Preserve the caller's id, even when a native owner scopes it for storage.
  const track = async (
    operationId: string,
    send: (operationId: string) => Promise<OsOperation>,
    accept: (result: OsWriteOutcome, operationId: string) => OsWriteOutcome = (result) => result,
  ): Promise<OsWriteOutcome> => {
    let phase = 'submit';
    try {
      const op = await send(operationId);
      phase = 'materialized';
      return accept(await op.materialized(), operationId);
    } catch (caught) {
      const error = caught as Caught;
      const fields = { operationId, phase: error?.phase ?? phase };
      if (
        error instanceof Error &&
        Object.isExtensible(error) &&
        (!(error as OperationError).operationId || (error as OperationError).operationId === operationId)
      ) {
        throw Object.assign(error, fields);
      }
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), fields, {
        code: error?.code,
        name: error?.name ?? 'Error',
        reason: error?.reason,
        outcome: error?.outcome,
      });
    }
  };

  const acceptedWrite = (done: OsWriteOutcome): OsWriteOutcome => {
    if (done?.outcome !== 'accepted') {
      const code = done?.rejectionCode ?? done?.outcome ?? 'unknown';
      throw Object.assign(Error('vfs_write_rejected:' + code), { code, reason: code, outcome: done?.outcome });
    }
    return done;
  };

  const writeFileOperation = (command: string, input: unknown, id = 'vfs.' + crypto.randomUUID()): Promise<OsWriteOutcome> =>
    track(id, (operationId) => session.write(vfsTopic, command, input, { operationId }), acceptedWrite);

  const guard = ({ expectedVersion, expectedPageRoot, expectedOpId }: VfsRevision): VfsGuard => {
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw Error('vfs:invalid_version');
    }
    return {
      expectedVersion,
      ...(expectedOpId === undefined ? {} : { expectedOpId }),
      onConflict: 'reject',
      ...(expectedPageRoot === undefined ? {} : { expectedPageRoot }),
    };
  };

  const revision = (entry: Pick<VfsStat, 'version' | 'pageRoot' | 'opId'> | null): VfsGuard =>
    guard(entry === null ? { expectedVersion: 0 } : {
      expectedVersion: entry.version,
      expectedPageRoot: entry.pageRoot,
      expectedOpId: entry.opId,
    });

  // Read one pinned revision. Drain sibling requests before releasing it even
  // if one fails. Older attachments expose only individual queries.
  const collect = async <T>(requests: readonly (T | Promise<T>)[]): Promise<T[]> => {
    const results = await Promise.allSettled(requests);
    return results.map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
  };

  const readStats = async (view: OsReadView, paths: readonly string[]): Promise<(VfsStat | null)[]> => {
    const stats: (VfsStat | null)[] = [];
    for (let i = 0; i < paths.length; i += 16) {
      const requests = paths.slice(i, i + 16).map((path) => ({
        topic: vfsTopic,
        input: { query: 'stat', arguments: { path } },
      }));
      if (typeof view.queryMany !== 'function') {
        stats.push(
          ...(await collect(
            requests.map(async ({ topic: t, input }) => (await view.query(t, input)) as VfsStat | null),
          )),
        );
        continue;
      }
      const results = await view.queryMany(requests);
      if (results.length !== requests.length) throw Error('READ_VIEW_QUERY_COUNT_MISMATCH');
      for (const result of results) {
        if (result.ok !== true) throw Object.assign(Error(result.message), { code: result.code, phase: 'read' });
        stats.push(result.value as VfsStat | null);
      }
    }
    return stats;
  };

  const ensureParentDirs = async (vfsPaths: string | readonly string[], operationId: string | undefined): Promise<void> => {
    const head = session.revision?.stateRoot;
    if (!head || head !== directoryHead) {
      knownDirs.clear();
      directoryHead = head;
    }
    const list = typeof vfsPaths === 'string' ? [vfsPaths] : vfsPaths;
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
      const clean = normalizeVfsPath(raw);
      const idx = clean.lastIndexOf('/');
      const dir = idx > 0 ? clean.slice(0, idx) : '/';
      if (dir === '/' || knownDirs.has(dir)) continue;
      const parts = dir.split('/').filter(Boolean);
      let acc = '';
      for (const part of parts) {
        acc += `/${part}`;
        if (!knownDirs.has(acc) && !seen.has(acc)) {
          seen.add(acc);
          candidates.push(acc);
        }
      }
    }
    if (candidates.length === 0) return;
    const missing: string[] = [];
    const view = await session.readView();
    try {
      const stats = await readStats(view, candidates);
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (candidate === undefined) continue;
        if (!stats[i]) missing.push(candidate);
        else if (head && directoryHead === head && view.revision?.stateRoot === head) knownDirs.add(candidate);
      }
    } finally {
      view.release?.();
    }
    if (missing.length === 0) return;
    if ((missing.length > 1 || operationId) && typeof session.submit === 'function') {
      await track(
        operationId ?? `vfs.mkdir.${crypto.randomUUID()}`,
        (id) => session.submit({
          operationId: id,
          updates: missing.map((path) => ({ topic: vfsTopic, command: 'mkdir', input: { command: 'mkdir', arguments: { path } } })),
        }),
        acceptedWrite,
      );
      return;
    }
    for (const acc of missing) {
      // Use the original path position even if earlier parents now exist.
      const id = operationId && (acc === missing.at(-1) ? operationId : operationId + '.' + acc.split('/').length);
      await writeFileOperation('mkdir', { command: 'mkdir', arguments: { path: acc } }, id);
    }
  };

  /** Write multiple VFS files in size-bounded consensus batches (<= 44 KiB/op) and verify acceptance.
   * Any single file larger than 30 KiB raw bytes is automatically chunked into `writeFile` + `append`
   * operations using raw byte slices (UTF-8 safe) so every op stays strictly under 64 KiB wire limits. */
  // `push`: hand the batches to the page's host before resolving (others see them on arrival).
  // Nothing here waits for finality.
  const writeFiles = async (
    entries: readonly OsFileEntry[],
    { push = false, signal, operationId }: { readonly push?: boolean; readonly signal?: AbortSignal; readonly operationId?: string } = {},
  ): Promise<OsWriteOutcome | null> => {
    signal?.throwIfAborted();
    if (push && !session.submit) throw Error('Pushed VFS writes require a signed session.');
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const normalized: OsFileEntry[] = entries.map((e) => ({ ...e, path: normalizeVfsPath(e.path) }));
    const rootId = operationId ?? 'vfs.batch.' + crypto.randomUUID();
    let index = 0;
    const batchId = () => (index <= 1 ? rootId : rootId + '.' + index);
    let last: OsWriteOutcome | null = null;
    let remaining: OsFileEntry[] = normalized;

    // Fast CAS path for bulk writes and individual large files (>= 24 KiB):
    // uploads blobs in parallel, emits disjoint `writeTree` updates on fresh subtrees and O(1)
    // CAS-ref `writeFile` updates for oversized flat dirs / existing dirs / large single files.
    if (typeof session.submit === 'function') {
      await ensureKernelCasAdapter(session);
      const uploader = await resolveVfsBlobUploader(session, { topic: vfsTopic });
      if (uploader) {
        try {
          const checkDirExists = async (dirPath: string): Promise<boolean> => {
            const st = await session.query(vfsTopic, { query: 'stat', arguments: { path: dirPath } }).catch(() => null);
            return Boolean(st);
          };
          const { facts, inlineEntries } = await buildVfsCasWriteFacts(normalized, {
            ...uploader,
            vfsTopic,
            checkDirExists,
            signal,
          });
          for (const fact of facts) {
            signal?.throwIfAborted();
            index++;
            last = await track(
              batchId(),
              (id) => session.submit({
                operationId: id,
                content: fact.hashes,
                updates: fact.updates,
                ...(signal && { signal }),
              }),
              acceptedWrite,
            );
          }
          remaining = inlineEntries;
        } catch (caught) {
          const error = caught as Caught;
          if (signal?.aborted && error === signal.reason) throw error;
          const fields = { batchOperationId: rootId, operationId: batchId(), phase: error?.phase ?? 'sync' };
          if (error instanceof Error && Object.isExtensible(error)) throw Object.assign(error, fields);
          throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), fields, { code: error?.code });
        }
      }
    }

    if (remaining.length === 0) {
      if (push) await session.sync?.();
      return last;
    }

    // VFS creates parents in the same update. Pin all implicit bases to one read view.
    const implicit = remaining.filter((e) => e.expectedVersion === undefined);
    if (implicit.length) {
      const view = await session.readView();
      try {
        const stats = await readStats(view, implicit.map((entry) => entry.path));
        implicit.forEach((entry, i) => Object.assign(entry, revision(stats[i] ?? null)));
      } finally {
        view.release?.();
      }
    }
    const MAX_RAW_CHUNK = 30 * 1024;
    const MAX_BATCH_BYTES = 44 * 1024;
    const MAX_BATCH_FILES = 16;
    const versions = new Map<string, number>();
    // Each entry names a version now: its own, or the one just read
    interface ChunkItem {
      update: LogSubmission['updates'][number] & { command: 'writeFile' | 'append' };
      approxBytes: number;
    }
    const expandEntry = ({
      path,
      text,
      bytes,
      mediaType,
      expectedVersion,
      expectedPageRoot,
    }: OsFileEntry & { expectedVersion: number }): ChunkItem[] => {
      const base = versions.get(path) ?? expectedVersion;
      const chunks: ChunkItem[] = [];
      const rawBytes = bytes !== undefined
        ? (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
        : TEXT_ENCODER.encode(String(text ?? ''));
      const mime = mediaType ?? (bytes !== undefined ? 'application/octet-stream' : 'text/plain');
      const makeUpdate = (
        cmd: 'writeFile' | 'append',
        args: { path: string; mediaType?: string; text?: string; base64?: string },
      ): ChunkItem => {
        const check = guard({
          expectedVersion: base + chunks.length,
          expectedPageRoot: chunks.length || versions.has(path) ? undefined : expectedPageRoot,
        });
        const guardedArgs = { ...args, ...check };
        const update = { topic: vfsTopic, command: cmd, input: { command: cmd, arguments: guardedArgs } };
        return { update, approxBytes: TEXT_ENCODER.encode(JSON.stringify(update)).byteLength + 1 };
      };
      if (rawBytes.byteLength <= MAX_RAW_CHUNK) {
        const args = bytes !== undefined
          ? { path, base64: bytesToBase64(rawBytes), mediaType: mime }
          : { path, text: String(text ?? ''), mediaType: mime };
        const single = makeUpdate('writeFile', args);
        if (single.approxBytes <= MAX_BATCH_BYTES) return [single];
      }
      // Smaller slices share an operation, including the preceding file's tail. Plain text
      // avoids base64 expansion; a slice through a UTF-8 code point stays lossless as bytes.
      const sliceSize = typeof session.submit === 'function' ? 14 * 1024 : MAX_RAW_CHUNK;
      const decoder = bytes === undefined ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }) : null;
      for (let off = 0; off < rawBytes.length; off += sliceSize) {
        const slice = rawBytes.subarray(off, off + sliceSize);
        const cmd = off === 0 ? 'writeFile' : 'append';
        const args = off === 0 ? { path, mediaType: mime } : { path };
        if (decoder) {
          try {
            const item = makeUpdate(cmd, { ...args, text: decoder.decode(slice) });
            if (item.approxBytes <= MAX_BATCH_BYTES) {
              chunks.push(item);
              continue;
            }
          } catch { /* A split code point uses the binary form. */ }
        }
        chunks.push(makeUpdate(cmd, { ...args, base64: bytesToBase64(slice) }));
      }
      return chunks;
    };

    const updates = (remaining as (OsFileEntry & { expectedVersion: number })[]).flatMap((entry) => {
      const items = expandEntry(entry);
      versions.set(entry.path, (versions.get(entry.path) ?? entry.expectedVersion) + items.length);
      return items;
    });
    try {
      if (typeof session.submit === 'function') {
        let batch: LogSubmission['updates'][number][] = [];
        let batchBytes = 0;
        const flush = async (): Promise<void> => {
          if (batch.length === 0) return;
          signal?.throwIfAborted();
          index++;
          last = await track(
            batchId(),
            (id) => session.submit({
              operationId: id,
              updates: batch,
              ...(signal && { signal }),
            }),
            acceptedWrite,
          );
          batch = [];
          batchBytes = 0;
        };
        for (const item of updates) {
          if (batch.length > 0 && (batchBytes + item.approxBytes > MAX_BATCH_BYTES || batch.length >= MAX_BATCH_FILES)) {
            await flush();
          }
          batch.push(item.update);
          batchBytes += item.approxBytes;
        }
        await flush();
        if (push) await session.sync?.();
        return last;
      }
      for (const { update } of updates) {
        index++;
        last = await writeFileOperation(update.command, update.input, batchId());
      }
      return last;
    } catch (caught) {
      const error = caught as Caught;
      if (signal?.aborted && error === signal.reason) throw error;
      const fields = { batchOperationId: rootId, operationId: batchId(), phase: error?.phase ?? 'sync' };
      if (error instanceof Error && Object.isExtensible(error)) throw Object.assign(error, fields);
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), fields, { code: error?.code });
    }
  };

  const file = (rawPath: string) => {
    const path = normalizeVfsPath(rawPath);
    const stat = (): Promise<VfsStat | null> =>
      singleQuery(vfsTopic, { query: 'stat', arguments: { path } }) as Promise<VfsStat | null>;
    const read = async (encoding: 'utf8' | 'base64', snapshot = false): Promise<VfsContent | null> => {
      const range = { query: 'readRange', arguments: { path, encoding } };
      const readable = (res: VfsContent | null): boolean =>
        typeof res?.text === 'string' || (encoding === 'base64' && typeof res?.base64 === 'string');
      const hydrateCasRef = async (answer: unknown): Promise<VfsContent | null> => {
        const res = answer as VfsContent | null;
        if (!res || readable(res) || res.pageRoot || typeof res.ref !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(res.ref)) {
          return res;
        }
        const hash = res.ref.slice('cas:sha256-'.length);
        await ensureKernelCasAdapter(session);
        const readBlob = await resolveVfsBlobReader(session);
        const bytes = readBlob ? await readBlob(hash).catch(() => null) : null;
        if (!(bytes instanceof Uint8Array)) return res;
        if (encoding === 'base64') return { ...res, base64: bytesToBase64(bytes) };
        return { ...res, text: TEXT_DECODER.decode(bytes) };
      };
      if (!snapshot && canQueryTopic(vfsTopic)) {
        const result = await hydrateCasRef(await session.query(vfsTopic, range));
        if (readable(result)) return result;
        // A null range can also mean unreadable content. Recheck both
        // range and existence at one cut before reporting absence.
        if (result !== null) throw Error('vfs:unreadable_file:' + path);
      }
      const view = await session.readView();
      try {
        const res = await hydrateCasRef(await view.query(vfsTopic, range));
        if (res === null && (await view.query(vfsTopic, { query: 'stat', arguments: { path } })) === null) return null;
        if (!readable(res)) throw Error('vfs:unreadable_file:' + path);
        // readRange omits the writing operation. Use this same read view
        // so a delete and recreate cannot silently change the snapshot.
        if (snapshot) {
          const metadata = (await view.query(vfsTopic, { query: 'stat', arguments: { path } })) as VfsStat | null;
          return { ...res, opId: metadata?.opId };
        }
        return res;
      } finally {
        view.release?.();
      }
    };
    const write = async (
      data: { text: string; mediaType: string } | { base64: string; mediaType: string },
      options: VfsWriteOptions,
    ) => {
      const check = options.expectedVersion === undefined ? revision(await stat()) : guard(options);
      const done = await writeFileOperation(
        'writeFile',
        { command: 'writeFile', arguments: { path, ...data, ...check } },
        options.operationId,
      );
      return { ...done, version: check.expectedVersion + 1 };
    };
    return {
      path,
      stat,
      async readSnapshot() {
        const entry = await read('utf8', true);
        return { text: entry?.text ?? null, ...revision(entry) }; // Pass it to `writeText` or `remove`
      },
      async readText(): Promise<string | null> {
        return (await read('utf8'))?.text ?? null;
      },
      async readBytes(): Promise<Uint8Array<ArrayBuffer> | null> {
        const res = await read('base64');
        if (res === null) return null;
        return typeof res.base64 === 'string' ? base64ToBytes(res.base64) : TEXT_ENCODER.encode(res.text ?? '');
      },
      writeText(text: string, options: VfsWriteOptions = {}) {
        return write({ text: String(text), mediaType: options.mediaType ?? 'text/plain' }, options);
      },
      writeBytes(bytes: Uint8Array | ArrayBuffer | readonly number[], options: VfsWriteOptions = {}) {
        return write(
          { base64: bytesToBase64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)), mediaType: options.mediaType ?? 'application/octet-stream' },
          options,
        );
      },
      async remove(options: VfsWriteOptions = {}) {
        const check = options.expectedVersion === undefined ? revision(await stat()) : guard(options);
        const { expectedVersion: version, expectedPageRoot: pageRoot, expectedOpId: opId } = check;
        const expected = version === 0 ? null : { version, ...(pageRoot != null && { pageRoot }), ...(opId != null && { opId }) };
        return writeFileOperation(
          'delete',
          { command: 'delete', arguments: { path, basedOnReads: { [path]: expected } } },
          options.operationId,
        );
      },
    };
  };

  const listDirWithView = async (view: OsReadView, dir: string): Promise<VfsEntry[]> => {
    const raw = (await view.query(vfsTopic, { query: 'readdir', arguments: { path: dir } })) as
      | (Listing & { readonly entries?: undefined })
      | { readonly entries?: Listing }
      | null;
    const entries = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : []);
    return entries
      .map((e) => {
        const p = e.path ?? `${dir === '/' ? '' : dir}/${e.name}`;
        const name = e.name ?? p.slice(p.lastIndexOf('/') + 1);
        return { name, path: p, kind: e.kind ?? 'file', size: e.size ?? 0, hash: e.hash ?? null };
      })
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  };

  /** Direct VFS directory handle (zero shell overhead!). */
  const tree = (rawDir = '/') => {
    const dir = normalizeVfsPath(rawDir);
    return {
      path: dir,
      async list(): Promise<VfsEntry[]> {
        const view = await session.readView();
        try {
          return await listDirWithView(view, dir);
        } finally {
          view.release?.();
        }
      },
      async walk(maxDepth = 4): Promise<VfsEntry[]> {
        const view = await session.readView();
        try {
          const visit = async (cur: string, depth: number): Promise<VfsEntry[]> => {
            if (depth > maxDepth) return [];
            const entries = await listDirWithView(view, cur);
            if (depth === maxDepth) return entries;
            const childLists = await collect(
              entries.map((entry) => (entry.kind === 'dir' ? visit(entry.path, depth + 1) : null)),
            );
            const out: VfsEntry[] = [];
            for (let i = 0; i < entries.length; i++) {
              const entry = entries[i];
              if (!entry) continue;
              out.push(entry);
              out.push(...(childLists[i] ?? []));
            }
            return out;
          };
          return await visit(dir, 0);
        } finally {
          view.release?.();
        }
      },
      async mkdir({ operationId }: { readonly operationId?: string } = {}): Promise<string> {
        await ensureParentDirs(`${dir}/_`, operationId);
        return dir;
      },
    };
  };

  /** Run a command: one that changed nothing is answered here (`stored: false`), any other is one write of the log. */
  const run = async (
    cmd: string,
    { cwd = '/mnt/shared', env = null, preview = false, branch = null, json = false, operationId, writes, also, signal = null, terminal = null, tmpRoot = null, persistTmp = false }: OsRunOptions = {},
  ): Promise<OsRunResult> => {
    const { runOnOs } = await import('../contract/os-run.ts');
    // The app may have a query of its own under the OS topic's name: the run's receipt is read from the topic
    const on = branch ?? (canQueryTopic(topic) ? session : new Proxy(session, { get: (target, key) => {
      const value: unknown = key === 'query' ? singleQuery : Reflect.get(target, key, target);
      return typeof value === 'function' && key !== 'query' ? value.bind(target) : value;
    } }));
    const vars = { ...(asksForRoot(String(cmd)) ? ROOT_VOTE_ENV : {}), ...env };
    const done = await runOnOs(on as unknown as Parameters<typeof runOnOs>[0], {
      name: topic.slice('os/'.length),
      ...(terminal ? { argv: terminal, terminal: true } : { cmd: String(cmd) }),
      cwd,
      env: Object.keys(vars).length > 0 ? vars : null,
      preview,
      ...(operationId === undefined ? {} : { operationId }),
      ...(writes ? { writes } : {}),
      ...(also ? { also } : {}),
      ...(signal ? { signal } : {}),
      ...(tmpRoot ? { tmpRoot } : {}),
      ...(persistTmp ? { persistTmp: true } : {}),
      // What a private branch or a preview does stays there, and a command of the page would not
      ...(outside && !branch && !preview ? { outside: request => outside(request, String(cmd)) } : {}),
    } as Parameters<typeof runOnOs>[1]);
    const result = (done.result ?? null) as OsCommandResult | null;
    const stdout = result?.stdout ?? '';
    let parsed: unknown = null;
    if (json && stdout.trim()) {
      try { parsed = JSON.parse(stdout); } catch {}
    }
    return {
      ...result,
      ok: result?.exitCode === 0,
      accepted: result !== null,
      exitCode: result?.exitCode ?? 1,
      stdout,
      stderr: result?.stderr ?? '',
      cwd: result?.cwd ?? cwd,
      ...(typeof result?.tmpRoot === 'string' ? { tmpRoot: result.tmpRoot } : {}),
      reason: done.code ?? null,
      stored: done.stored,
      operationId: done.operationId,
      json: parsed,
      view: parseChronologViewFromOutput(stdout),
    };
  };

  /** Direct structured `/pkg/<bin>` invocation without manual shell quoting. */
  const execBin = async (bin: string, argv: readonly unknown[] = [], opts: OsRunOptions = {}): Promise<OsRunResult> => {
    const cleanBin = String(bin).trim();
    if (!/^[A-Za-z0-9._/-]{1,80}$/u.test(cleanBin)) throw new Error(`Invalid binary name: ${cleanBin}`);
    const parts = [cleanBin, ...argv.map((arg) => shellQuote(String(arg)))];
    return run(parts.join(' '), opts);
  };

  /** Resumable Asyncify WASI `proc-tree` job controls.
   * A write goes out before it runs. When a signed claim of what it came to follows is Chronolog's to say. */
  // `signal` aborts the write while this device prepares it (a one-shot run on a run lane stops at once).
  const procSubmit = async (
    updates: readonly ProcUpdate[],
    { operationId = null, expects = undefined, signal = undefined }: ProcSubmitOptions = {},
  ): Promise<OsWritten> => {
    const { write } = await import('../contract/os-run.ts');
    const id = operationId ?? `proc.${crypto.randomUUID()}`;
    const done = await write(session as unknown as Parameters<typeof write>[0], {
      operationId: id,
      ...(signal ? { signal } : {}),
      ...(expects !== undefined && expects.length > 0 ? { expects } : {}),
      updates: updates as LogSubmission['updates'],
    });
    if (!done.accepted) {
      const code = done.reason ?? 'proc_refused';
      throw Object.assign(new Error(code), { code, reason: code, outcome: done.outcome, operationId: id });
    }
    return done;
  };

  const job = {
    async list(rootPid: string | undefined = undefined): Promise<Readonly<Record<string, unknown>>> {
      const res = (await queryWithView(procTopicFor(rootPid), { query: 'list', arguments: {} })) as
        | { readonly procs?: Readonly<Record<string, unknown>> }
        | null;
      return res?.procs ?? {};
    },
    async spawn({
      pid,
      descriptorRef,
      tty = null,
      maxFuel = 1_000_000_000,
      quantumFuel = 500_000_000,
      args = [],
      argv = null,
      env = {},
    }: ProcSpawn): Promise<string> {
      const resolvedArgv = Array.isArray(argv) && argv.length > 0 ? argv : (args.length > 0 ? [pid, ...args] : []);
      await procSubmit([{
        topic: procTopicFor(pid),
        command: 'spawn',
        input: {
          command: 'spawn',
          arguments: {
            pid,
            descriptorRef,
            lifecycle: 'resident',
            ...(tty ? { tty } : {}),
            ...(resolvedArgv.length ? { argv: resolvedArgv } : {}),
            ...(Object.keys(env).length ? { env } : {}),
            halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel },
            permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
            entry: '_start',
            wasi: true,
          },
        },
      }]);
      return pid;
    },
    deliver: (
      pid: string,
      { kind = 'message', data, step = true, operationId = null }: ProcMessage & Pick<ProcSubmitOptions, 'operationId'> = {},
    ) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'deliver',
      input: {
        command: 'deliver',
        arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step },
      },
    }], { operationId }),
    deliverBatch: (
      pid: string,
      items: readonly ProcMessage[],
      { operationId = null }: Pick<ProcSubmitOptions, 'operationId'> = {},
    ) => procSubmit(
      items.map(({ kind = 'message', data, step = true }) => ({
        topic: procTopicFor(pid),
        command: 'deliver',
        input: {
          command: 'deliver',
          arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step },
        },
      })),
      { operationId },
    ),
    submitBatch: (updates: readonly ProcUpdate[], opts: ProcSubmitOptions = {}) => procSubmit(updates, opts),
    step: (pid: string) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'step',
      input: { command: 'step', arguments: { pid } },
    }]),
    resize: (
      pid: string,
      cols: number,
      rows: number,
      { step = true }: { readonly step?: boolean } = {},
    ) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'resize',
      input: { command: 'resize', arguments: { pid, cols, rows, step } },
    }]),
    signal: (
      pid: string,
      sig = 'SIGINT',
      { step = true }: { readonly step?: boolean } = {},
    ) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: sig, step } },
    }]),
    fork: (
      pid: string,
      childPid: string,
      {
        fromStep,
        fromCheckpointRoot,
      }: { readonly fromStep?: number; readonly fromCheckpointRoot?: string } = {},
    ) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'fork',
      input: {
        command: 'fork',
        arguments: {
          pid,
          childPid,
          ...(fromStep !== undefined ? { fromStep } : {}),
          ...(fromCheckpointRoot !== undefined ? { fromCheckpointRoot } : {}),
        },
      },
    }]),
    kill: (pid: string) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: 'SIGKILL' } },
    }]),
  };

  /**
   * Import a browser `File` or `Uint8Array` straight into CAS VFS.
   */
  const importFile = async (
    input: Blob | Uint8Array,
    destPath: string,
    { mediaType = null }: { readonly mediaType?: string | null } = {},
  ) => {
    const bytes = input instanceof Uint8Array
      ? input
      : new Uint8Array(await input.arrayBuffer());
    const mime = mediaType || ('type' in input && typeof input.type === 'string' && input.type) || 'application/octet-stream';
    await file(destPath).writeBytes(bytes, { mediaType: mime });
    return { path: normalizeVfsPath(destPath), bytes: bytes.byteLength, mediaType: mime };
  };

  /**
   * Serve any VFS file directly into `<img>`/`<iframe>`/`<a>` via memoized `Blob` URL (zero server!).
   * A blob URL has this page's origin, so `.html` is served as text: VFS-authored HTML that should
   * render goes through `mountPreviewIframe(frame, { srcdoc })`, which sandboxes it.
   */
  const blobUrl = async (
    vfsPath: string,
    { mime = null }: { readonly mime?: string | null } = {},
  ): Promise<string | null> => {
    const clean = normalizeVfsPath(vfsPath);
    const st = await file(clean).stat();
    if (!st) return null;
    const key = `${clean}:${st.size ?? 0}:${st.pageRoot ?? st.version ?? st.hash ?? st.blobRef ?? ''}:${mime ?? ''}`;
    const cached = blobCache.get(key);
    if (cached !== undefined) return cached;
    const bytes = await file(clean).readBytes();
    if (!bytes) return null;
    const inferred = mime
      || (clean.endsWith('.svg') ? 'image/svg+xml'
        : clean.endsWith('.png') ? 'image/png'
        : clean.endsWith('.jpg') || clean.endsWith('.jpeg') ? 'image/jpeg'
        : clean.endsWith('.webp') ? 'image/webp'
        : clean.endsWith('.pdf') ? 'application/pdf'
        : clean.endsWith('.html') || clean.endsWith('.htm') ? 'text/plain; charset=utf-8'
        : clean.endsWith('.json') ? 'application/json'
        : 'application/octet-stream');
    const url = URL.createObjectURL(new Blob([bytes], { type: inferred }));
    blobCache.set(key, url);
    activeUrls.add(url);
    return url;
  };

  const revokeBlobUrls = (): void => {
    for (const url of activeUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    activeUrls.clear();
    blobCache.clear();
  };

  /**
   * Compile a Tendriller page directory inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm).
   */
  const buildPreview = async ({
    pageDir,
    outDir = null,
    minify = true,
    lint = true,
  }: { readonly pageDir?: string; readonly outDir?: string | null; readonly minify?: boolean; readonly lint?: boolean } = {}) => {
    const { buildPageOnSandbox } = await import('./sandbox-build.ts');
    const clean = String(pageDir || '/mnt/shared/app');
    const built = await buildPageOnSandbox(session as unknown as PageBuildSession, {
      topic,
      pageDir: clean,
      outDir: outDir ?? `${clean}/dist`,
      preview: true,
      minify,
      lint,
    });
    if (!built.ok) return built;
    const byPath = new Map((built.entries ?? []).map((e): readonly [string, string] => [e.path, TEXT_DECODER.decode(e.bytes)]));
    const html = byPath.get('index.html') ?? '';
    const js = byPath.get('page.mjs') ?? '';
    const srcdoc = buildSelfContainedPreviewHtml(built);
    return { ...built, html, js, srcdoc };
  };

  /**
   * Show a build in `iframe` as an opaque-origin sandbox. The built code is whatever a VFS writer
   * staged (an agent's proposal included), so it must never run in this page's origin, where it could
   * reach the viewer's session, keys and storage: `allow-same-origin` (and top navigation or popups
   * that leave the sandbox) is removed from any `sandbox` the caller set, before `srcdoc` navigates.
   */
  const mountPreviewIframe = (
    iframe: (Pick<HTMLIFrameElement, 'setAttribute' | 'srcdoc' | 'hidden'> & Partial<Pick<HTMLIFrameElement, 'getAttribute'>>) | null | undefined,
    built: { readonly srcdoc?: string } | null | undefined,
    { origin }: { readonly origin?: string | null } = {},
  ): boolean => {
    if (!iframe || !built?.srcdoc) return false;
    iframe.setAttribute('sandbox', previewSandbox(iframe.getAttribute?.('sandbox')));
    iframe.srcdoc = withPreviewBaseHref(built.srcdoc, origin);
    iframe.hidden = false;
    return true;
  };

  const publishPreview = async ({
    request,
    built,
    branch,
  }: Pick<Parameters<typeof import('./sandbox-build.ts').publishSandboxBuild>[0], 'request' | 'built' | 'branch'>) => {
    const { publishSandboxBuild } = await import('./sandbox-build.ts');
    return publishSandboxBuild({ request, session: session as unknown as PageBuildSession, built, branch });
  };

  /**
   * Reactive hash-diff watcher over VFS paths (triggers only on real changes, 0 log writes).
   */
  const watch = (
    paths: readonly string[],
    callback: (changed: string[]) => unknown,
    { onError = (error: unknown) => console.warn('VFS watch failed', error) }: { readonly onError?: (error: unknown) => unknown } = {},
  ): (() => void) => {
    const targets = paths.map(normalizeVfsPath);
    const seen = new Map<string, string>();
    let disposed = false;
    const check = async (): Promise<void> => {
      if (disposed) return;
      const changed: string[] = [];
      const view = await session.readView();
      try {
        const stats = await readStats(view, targets);
        for (let i = 0; i < targets.length; i++) {
          const p = targets[i];
          if (p === undefined) continue;
          const st = stats[i];
          const sig = st ? `${st.size ?? 0}:${st.pageRoot ?? st.version ?? st.hash ?? st.blobRef ?? ''}:${st.mtimeMs ?? ''}` : 'missing';
          if (seen.has(p) && seen.get(p) !== sig) changed.push(p);
          seen.set(p, sig);
        }
      } finally {
        view.release?.();
      }
      if (changed.length > 0 && !disposed) await callback(changed);
    };
    let running = false;
    let dirty = false;
    const schedule = (): void => {
      if (disposed) return;
      if (running) {
        dirty = true;
        return;
      }
      running = true;
      void check()
        .catch((error) => {
          if (!disposed) return onError(error);
        })
        .catch((error) => console.warn('VFS watch error handler failed', error))
        .finally(() => {
          running = false;
          if (dirty) {
            dirty = false;
            schedule();
          }
        });
    };
    const stop = session.onChange?.(schedule);
    schedule();
    return () => {
      disposed = true;
      stop?.();
    };
  };

  const installPackage = async (
    pkgName: string,
    {
      bytes = null,
      ref = null,
      description = '',
      operationId = 'os.installPkg.' + globalThis.crypto.randomUUID(),
    }: {
      readonly bytes?: Uint8Array | ArrayBuffer | null;
      readonly ref?: string | null;
      readonly description?: string;
      readonly operationId?: string;
    } = {},
  ) => {
    if (bytes && typeof session.extensions?.call === 'function') {
      try {
        return await session.extensions.call('os.installWasiTool', [{
          name: pkgName,
          operationId,
          bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
          description,
        }]);
      } catch (caught) {
        const err = caught as Caught;
        if (err?.operationId || !/admin|not_found|unknown_method|forbidden|denied/iu.test(String(err?.message ?? err))) {
          if (err instanceof Error && Object.isExtensible(err)) {
            const failure = err as OperationError;
            failure.operationId ??= operationId;
            failure.phase ??= 'submit';
          }
          throw err;
        }
      }
    }
    if (ref && typeof ref === 'string' && ref.startsWith('cas:sha256-')) {
      const settled = await track(operationId, (id) =>
        session.submit({
          operationId: id,
          updates: [{
            topic,
            command: 'installPackage',
            input: { name: pkgName, ref, ...(description ? { description } : {}) },
          }],
        }),
      );
      if (settled.outcome === 'accepted') return { name: pkgName, ref };
      if (settled.rejectionCode !== 'os:admin_only') throw new Error(settled.rejectionCode ?? 'os:install_rejected');
    }
    if (bytes) {
      const vfsPath = `/shared/packages/wasi/${pkgName}.wasm`;
      await file(vfsPath).writeBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
      return { name: pkgName, ref: ref ?? vfsPath, vfsPath, scope: 'shared-vfs' };
    }
    throw new Error(`Unable to install package "${pkgName}": provide bytes or admin cas:sha256 ref`);
  };

  return {
    applicationId: session.applicationId,
    topic,
    procTopic,
    vfsTopic,
    file,
    writeFiles,
    tree,
    run,
    execBin,
    installPackage,
    environment: () => queryWithView(topic, { query: 'environment' }),
    job,
    importFile,
    blobUrl,
    revokeBlobUrls,
    buildPreview,
    mountPreviewIframe,
    publishPreview,
    watch,
  };
}
