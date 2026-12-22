import { encode, decodePoint } from './app-saves.mjs';
import { resolveDesktopDomain } from './domain-id.mjs';

/** A submitted write, as much of it as a checkpoint save follows. @typedef {{ materialized(): Promise<{ outcome: string, rejectionCode?: string | null }>, finalized(): Promise<unknown> }} PointOperation */
/** A `wm` topic command. @typedef {{ command: string, arguments: Record<string, unknown> }} WmCommand */
/**
 * What checkpoint storage uses of a page session.
 * @typedef {object} PointSession
 * @property {(topic: string) => unknown} [domainOfTopic]
 * @property {{ put(bytes: Uint8Array, options: object): Promise<unknown>, get(ref: unknown, options: object): Promise<Uint8Array<ArrayBuffer> | null | undefined>, unpublished?: number }} content
 * @property {(submission: import('@chronolog/peer-session').LogSubmission) => Promise<PointOperation>} submit
 * @property {() => Promise<unknown>} [sync]
 */

/**
 * A checkpoint as a shared window keeps it: a saved entry whose bytes are in CAS (`content`).
 * @typedef {import('./app-saves.mjs').SaveEntry & { file?: string, tabId?: string, content?: unknown, node?: string, execution?: { root?: string, descriptor?: string } }} SharedPoint
 */

export function record(/** @type {import('./desktop-store.mjs').DesktopWindow} */ w) {
  return {
    id: w.id,
    app: w.appName,
    title: w.title,
    build: w.build,
    head: w.points?.at(-1)?.id ?? null,
    entries: structuredClone(/** @type {SharedPoint[]} an app window has points */ (w.points)),
  };
}

/**
 * Store immutable checkpoint/tape bytes in Chronolog CAS (`session.content`).
 * Uses upstream domain visibility inference (`domain: 'os'`) and `publish: 'background'`
 * so local UI & `submit` proceed in ~3 ms while the CAS upload overlaps with signing/pushing.
 */
export async function putContentBlob(/** @type {PointSession} */ session, /** @type {Blob | Uint8Array} */ blobOrBytes, /** @type {string | null} */ visibility = null) {
  if (typeof session?.content?.put !== 'function') {
    throw Error('Shared checkpoints require Chronolog content storage (session.content.put).');
  }
  const bytes = blobOrBytes instanceof Uint8Array
    ? blobOrBytes
    : new Uint8Array(await blobOrBytes.arrayBuffer());
  const explicit = visibility === 'public' || visibility === 'private' ? visibility : null;
  const ref = await session.content.put(bytes, {
    ...(explicit ? { visibility: explicit } : { domain: resolveDesktopDomain(session) }),
    deduplicate: true,
    mediaType: 'application/octet-stream',
    publish: 'background',
  });
  return /** @type {unknown} */ (JSON.parse(JSON.stringify(ref)));
}

/** Read a CAS-backed shared checkpoint or tape blob as one `Blob`. */
export async function readChunks(/** @type {Partial<SharedPoint> | null | undefined} */ point, /** @type {PointSession | null} */ session) {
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

/**
 * @param {string | undefined} build
 * @param {{ build?: string }} branch
 * @param {SharedPoint} point
 * @param {PointSession | null} [session]
 */
export async function readPoint(build, branch, point, session = null) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  return decodePoint(await readChunks(point, session), point);
}

/**
 * Persist `blob` in Chronolog CAS and submit the `wm` command carrying its `content` reference.
 * `link(ref)`, when given, puts a CAS node linking the blob and other content and resolves to its
 * hash: the point names it (`node`) and the write declares it, so the log holds it with the write.
 * Resolves to the submitted operation annotated with `{ contentRef }`.
 * @param {{ session: PointSession, operationId: string, blob: Blob | Uint8Array, wm: WmCommand, closed?: () => boolean, preview?: object | null, visibility?: string | null, link?: ((ref: unknown) => Promise<string | null | undefined>) | null }} options
 */
export async function writeChunked({ session, operationId, blob, wm, closed = () => false, preview = null, visibility = null, link = null }) {
  const ref = await putContentBlob(session, blob, visibility);
  const node = link ? await link(ref) : null;
  if (closed()) throw Error('Window closed.');
  const wmWithRef = wm?.arguments?.point && typeof wm.arguments.point === 'object'
    ? { ...wm, arguments: { ...wm.arguments, point: { ...wm.arguments.point, content: ref, ...(node && { node }) } } }
    : wm;
  const op = await session.submit(/** @type {import('@chronolog/peer-session').LogSubmission} */ (/** @type {unknown} */ ({
    operationId,
    attest: true,
    updates: [{ topic: 'wm', command: wmWithRef.command, input: wmWithRef }],
    ...(node && { content: [node] }),
    ...(preview && { preview: { ...preview, topic: 'wm' } }),
  })));
  if ((session.content.unpublished ?? 0) > 0 && typeof session.sync === 'function') {
    void session.sync().catch(() => {});
  }
  return Object.assign(op, { contentRef: ref });
}
/**
 * Save one checkpoint of window `win` to the log; null when it is what the window already holds.
 * @param {object} save
 * @param {PointSession} save.session
 * @param {import('./desktop-store.mjs').DesktopWindow} save.win
 * @param {import('./app-saves.mjs').SaveBranch} save.branch
 * @param {Uint8Array} save.bytes
 * @param {string} save.label
 * @param {string | null | undefined} [save.parent]
 * @param {string} save.route
 * @param {import('./app-saves.mjs').SaveAction | null} [save.action]
 * @param {string} [save.tabId]
 * @param {number | null} [save.term]
 * @param {() => boolean} [save.closed]
 * @param {string} [save.id]
 * @param {Awaited<ReturnType<typeof encode>> | null} [save.packed]
 * @param {((op: PointOperation, point: SharedPoint) => unknown) | null} [save.onSubmitted]
 * @param {((settled: unknown) => unknown) | null} [save.onSettled]
 * @param {object | null} [save.preview]
 * @param {string | null} [save.visibility]
 */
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
}) {
  const { blob, digest, gzip } = packed ?? await encode(bytes);
  if (branch.entries.at(-1)?.digest === digest) return null;
  if (blob.size > 4194304) throw Error('Checkpoint exceeds the 4 MiB shared limit.');
  const point = /** @type {SharedPoint} */ (JSON.parse(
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
  ));
  if (JSON.stringify(point).length > 4096) point.action = { summary: label, verdict: 'saved' };
  const op = await writeChunked({ session, operationId:'gui.' + id, blob, closed, preview, visibility, wm:{
    command: 'saveGui',
    arguments: {
      id: win.id,
      build: win.build,
      base: branch.head,
      point,
      ...(term != null && { epoch: term, client: tabId }),
    },
  } });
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
