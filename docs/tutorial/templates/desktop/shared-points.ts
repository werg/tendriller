import type { LogSubmission } from '@chronolog/peer-session';
import { encode, decodePoint, type SaveAction, type SaveBranch, type SaveEntry } from './app-saves.ts';
import { resolveDesktopDomain } from './domain-id.ts';
import type { DesktopWindow } from './desktop-store.ts';

/** A submitted write, as much of it as a checkpoint save follows. */
export interface PointOperation {
  materialized(): Promise<{ outcome: string; rejectionCode?: string | null }>;
  finalized(): Promise<unknown>;
}

/** A `wm` topic command. */
export interface WmCommand {
  command: string;
  arguments: Record<string, unknown>;
}

/** What checkpoint storage uses of a page session. */
export interface PointSession {
  domainOf?(topic: string): unknown;
  content: {
    put(bytes: Uint8Array, options: object): Promise<unknown>;
    get(ref: unknown, options: object): Promise<Uint8Array<ArrayBuffer> | null | undefined>;
    unpublished?: number;
  };
  submit(submission: LogSubmission): Promise<PointOperation>;
  sync?(): Promise<unknown>;
}

/** A checkpoint as a shared window keeps it: a saved entry whose bytes are in CAS (`content`). */
export type SharedPoint = SaveEntry & {
  file?: string;
  tabId?: string;
  content?: unknown;
  node?: string;
  execution?: { root?: string; descriptor?: string };
};

export function record(w: DesktopWindow) {
  return {
    id: w.id,
    app: w.appName,
    title: w.title,
    build: w.build,
    head: w.points?.at(-1)?.id ?? null,
    entries: structuredClone(w.points as SharedPoint[]),
  };
}

/**
 * Store immutable checkpoint/tape bytes in Chronolog CAS (`session.content`).
 * Uses upstream domain visibility inference (`domain: 'os'`) and `publish: 'background'`
 * so local UI & `submit` proceed in ~3 ms while the CAS upload overlaps with signing/pushing.
 */
export async function putContentBlob(session: PointSession, blobOrBytes: Blob | Uint8Array, visibility: string | null = null) {
  if (typeof session?.content?.put !== 'function') {
    throw Error('Shared checkpoints require Chronolog content storage (session.content.put).');
  }
  const bytes = blobOrBytes instanceof Uint8Array
    ? blobOrBytes
    : new Uint8Array(await blobOrBytes.arrayBuffer());
  const resolvedDomain = resolveDesktopDomain(session);
  const settings = (session as { genesis?: { settings?: Readonly<Record<string, { readonly readers?: unknown }>> } }).genesis?.settings;
  const readers = settings?.[resolvedDomain]?.readers ?? settings?.['/']?.readers;
  const inferred = readers === undefined || readers === 'public' ? 'public' : null;
  const explicit = visibility === 'public' || visibility === 'private' ? visibility : inferred;
  const ref = await session.content.put(bytes, {
    ...(explicit ? { visibility: explicit } : {}),
    domain: resolvedDomain,
    deduplicate: true,
    mediaType: 'application/octet-stream',
    publish: 'background',
  });
  return JSON.parse(JSON.stringify(ref)) as unknown;
}

/** Read a CAS-backed shared checkpoint or tape blob as one `Blob`. */
export async function readChunks(point: Partial<SharedPoint> | null | undefined, session: PointSession | null) {
  const content = point?.content;
  if (content === undefined || typeof session?.content?.get !== 'function') {
    throw Error('Shared checkpoint is missing CAS content reference.');
  }
  const bytes = await session.content.get(content, { cache: true });
  if (!bytes || (typeof point?.size === 'number' && bytes.byteLength !== point.size)) {
    throw Error('Shared checkpoint is incomplete.');
  }
  return new Blob([bytes]);
}

export async function readPoint(
  build: string | undefined,
  branch: { build?: string },
  point: SharedPoint,
  session: PointSession | null = null,
) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  return decodePoint(await readChunks(point, session), point);
}

export interface WriteChunkedOptions {
  session: PointSession;
  operationId: string;
  blob: Blob | Uint8Array;
  wm: WmCommand;
  closed?: () => boolean;
  preview?: object | null;
  visibility?: string | null;
  link?: ((ref: unknown) => Promise<string | null | undefined>) | null;
}

/**
 * Persist `blob` in Chronolog CAS and submit the `wm` command carrying its `content` reference.
 * `link(ref)`, when given, puts a CAS node linking the blob and other content and resolves to its
 * hash: the point names it (`node`) and the write declares it, so the log holds it with the write.
 * Resolves to the submitted operation annotated with `{ contentRef }`.
 */
export async function writeChunked({
  session,
  operationId,
  blob,
  wm,
  closed = () => false,
  preview = null,
  visibility = null,
  link = null,
}: WriteChunkedOptions) {
  const ref = await putContentBlob(session, blob, visibility);
  const node = link ? await link(ref) : null;
  if (closed()) throw Error('Window closed.');
  const wmWithRef = wm?.arguments?.point && typeof wm.arguments.point === 'object'
    ? { ...wm, arguments: { ...wm.arguments, point: { ...wm.arguments.point, content: ref, ...(node && { node }) } } }
    : wm;
  const op = await session.submit({
    operationId,
    updates: [{ topic: 'wm', command: wmWithRef.command, input: wmWithRef }],
    ...(node && { content: [node] }),
    ...(preview && { preview: { ...preview, topic: 'wm' } }),
  } as unknown as LogSubmission);
  if ((session.content.unpublished ?? 0) > 0 && typeof session.sync === 'function') {
    void session.sync().catch(() => {});
  }
  return Object.assign(op, { contentRef: ref });
}

export interface WritePointOptions {
  session: PointSession;
  win: DesktopWindow;
  branch: SaveBranch;
  bytes: Uint8Array;
  label: string;
  parent?: string | null;
  route: string;
  action?: SaveAction | null;
  tabId?: string;
  term?: number | null;
  closed?: () => boolean;
  id?: string;
  packed?: Awaited<ReturnType<typeof encode>> | null;
  onSubmitted?: ((op: PointOperation, point: SharedPoint) => unknown) | null;
  onSettled?: ((settled: unknown) => unknown) | null;
  preview?: object | null;
  visibility?: string | null;
}

/** Save one checkpoint of window `win` to the log; null when it is what the window already holds. */
export async function writePoint({
  session,
  win,
  branch,
  bytes,
  label,
  parent,
  route,
  action,
  tabId,
  term,
  closed,
  id = crypto.randomUUID(),
  packed,
  onSubmitted = null,
  onSettled = null,
  preview = null,
  visibility = null,
}: WritePointOptions) {
  const { blob, digest, gzip } = packed ?? await encode(bytes);
  if (branch.entries.at(-1)?.digest === digest) return null;
  if (blob.size > 4194304) throw Error('Checkpoint exceeds the 4 MiB shared limit.');
  const point = JSON.parse(
    JSON.stringify({
      id,
      file: id,
      tabId,
      label,
      parent: parent || null,
      path: route,
      action,
      digest,
      length: bytes.length,
      size: blob.size,
      gzip,
    })
  ) as SharedPoint;
  if (JSON.stringify(point).length > 4096) point.action = { summary: label, verdict: 'saved' };
  const op = await writeChunked({
    session,
    operationId: 'gui.' + id,
    blob,
    closed,
    preview,
    visibility,
    wm: {
      command: 'saveGui',
      arguments: {
        id: win.id,
        build: win.build,
        base: branch.head,
        point,
        ...(term != null && { epoch: term, client: tabId }),
      },
    },
  });
  if (op?.contentRef !== undefined) point.content = op.contentRef;
  // The save holds as soon as the session folds it; nothing waits for settlement. A caller that
  // keeps a device copy (`onSettled`) drops it, or offers it back, once the save settles.
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode || 'Shared edit refused.'), {
    code: done.rejectionCode, rejected: done.outcome === 'rejected',
  });
  onSubmitted?.(op, point);
  if (onSettled) void Promise.resolve().then(() => op.finalized()).then(onSettled, () => {});
  return point;
}
