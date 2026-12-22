import { encode, decodePoint } from './app-saves.mjs';
import { resolveDesktopDomain } from './domain-id.mjs';

export function record(w) {
  return {
    id: w.id,
    app: w.appName,
    title: w.title,
    build: w.build,
    head: w.points.at(-1)?.id ?? null,
    entries: structuredClone(w.points),
  };
}

/**
 * Store immutable checkpoint/tape bytes in Chronolog CAS (`session.content`).
 * Uses upstream domain visibility inference (`domain: 'os'`) and `publish: 'background'`
 * so local UI & `submit` proceed in ~3 ms while the CAS upload overlaps with signing/pushing.
 */
export async function putContentBlob(session, blobOrBytes, visibility = null) {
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
  return JSON.parse(JSON.stringify(ref));
}

/** Read a CAS-backed shared checkpoint or tape blob as one `Blob`. */
export async function readChunks(point, session) {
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

export async function readPoint(build, branch, point, session = null) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  return decodePoint(await readChunks(point, session), point);
}

/**
 * Persist `blob` in Chronolog CAS and submit the `wm` command carrying its `content` reference.
 * `link(ref)`, when given, puts a CAS node linking the blob and other content and resolves to its
 * hash: the point names it (`node`) and the write declares it, so the log holds it with the write.
 * Resolves to the submitted operation annotated with `{ contentRef }`.
 * @param {{ session?: any, operationId?: any, blob?: any, wm?: any, closed?: (...args: any[]) => any, preview?: any, visibility?: any, link?: any }} options
 */
export async function writeChunked({ session, operationId, blob, wm, closed = () => false, preview = null, visibility = null, link = null }) {
  const ref = await putContentBlob(session, blob, visibility);
  const node = link ? await link(ref) : null;
  if (closed()) throw Error('Window closed.');
  const wmWithRef = wm?.arguments?.point && typeof wm.arguments.point === 'object'
    ? { ...wm, arguments: { ...wm.arguments, point: { ...wm.arguments.point, content: ref, ...(node && { node }) } } }
    : wm;
  const op = await session.submit({
    operationId,
    attest: true,
    updates: [{ topic: 'wm', command: wmWithRef.command, input: wmWithRef }],
    ...(node && { content: [node] }),
    ...(preview && { preview: { ...preview, topic: 'wm' } }),
  });
  if (session.content.unpublished > 0 && typeof session.sync === 'function') {
    void session.sync().catch(() => {});
  }
  return Object.assign(op, { contentRef: ref });
}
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
  );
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
