import { encode, decodePoint } from './app-saves.mjs';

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

function contentVisibility(session, explicit = null) {
  if (explicit === 'public' || explicit === 'private') return explicit;
  const domains = session?.genesis?.domains;
  if (Array.isArray(domains) && domains.length > 0) {
    const target = domains.find(d => d.domain === 'os' || d.topics?.includes?.('wm'))
      ?? domains.find(d => d.isDefaultDomain) ?? domains[0];
    if (target?.privacy?.content === 'public') return 'public';
    if (target?.privacy?.content) return 'private';
  }
  if (session?.genesis?.privateLog === false) return 'public';
  if (session?.genesis?.privateLog === true) return 'private';
  return globalThis.__TENDRIL__?.privateLog === true ? 'private' : 'public';
}

/**
 * Store immutable checkpoint/tape bytes in Chronolog CAS (`session.content`).
 * Uses `publish: 'background'` so local UI & `submit` proceed in ~3 ms while the CAS upload
 * overlaps with signing/pushing (deduplicated automatically by `LogSession.publishContent`).
 */
export async function putContentBlob(session, blobOrBytes, visibility = null) {
  if (typeof session?.content?.put !== 'function') {
    throw Error('Shared checkpoints require Chronolog content storage (session.content.put).');
  }
  const bytes = blobOrBytes instanceof Uint8Array
    ? blobOrBytes
    : new Uint8Array(await blobOrBytes.arrayBuffer());
  const resolvedVisibility = contentVisibility(session, visibility);
  const ref = await session.content.put(bytes, {
    visibility: resolvedVisibility,
    deduplicate: true,
    mediaType: 'application/octet-stream',
    publish: 'background',
  });
  return JSON.parse(JSON.stringify(ref));
}

/**
 * Read a CAS-backed shared checkpoint or tape blob as one `Blob`.
 * Accepts either `(os, pointObj, sizeOrSession, session)` or `(pointObj, session)`.
 */
export async function readChunks(osOrPoint, fileOrPoint, size, session = null) {
  let point = fileOrPoint;
  let expectedSize = size;
  let effectiveSession = session;
  if (!point || typeof point !== 'object') {
    point = osOrPoint;
    expectedSize = point?.size;
    effectiveSession = fileOrPoint ?? session;
  } else if (typeof size !== 'number') {
    expectedSize = point.size;
    effectiveSession = size ?? session;
  }
  const content = point?.content;
  if (content === undefined || typeof effectiveSession?.content?.get !== 'function') {
    throw Error('Shared checkpoint is missing CAS content reference.');
  }
  const bytes = await effectiveSession.content.get(content, { cache: true });
  if (!bytes || (typeof expectedSize === 'number' && bytes.byteLength !== expectedSize)) {
    throw Error('Shared checkpoint is incomplete.');
  }
  return new Blob([bytes]);
}

export async function readPoint(os, build, branch, point, session = null) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  return decodePoint(await readChunks(os, point, point.size, session), point);
}

/**
 * Persist `blob` in Chronolog CAS and submit the `wm` command carrying its `content` reference.
 * Resolves to the submitted operation annotated with `{ contentRef }`.
 */
export async function writeChunked({ session, operationId, blob, wm, closed = () => false, preview = null, visibility = null }) {
  const ref = await putContentBlob(session, blob, visibility);
  if (closed()) throw Error('Window closed.');
  const wmWithRef = wm?.arguments?.point && typeof wm.arguments.point === 'object'
    ? { ...wm, arguments: { ...wm.arguments, point: { ...wm.arguments.point, content: ref } } }
    : wm;
  const op = await session.submit({
    operationId,
    attest: true,
    updates: [{ topic: 'wm', command: wmWithRef.command, input: wmWithRef }],
    ...(preview && { preview: { ...preview, topic: 'wm' } }),
  });
  if (session.content.unpublished > 0 && typeof session.sync === 'function') {
    void session.sync().catch(() => {});
  }
  return Object.assign(op, { contentRef: ref });
}
export async function writePoint({
  os,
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
  const op = await writeChunked({ os, session, operationId:'gui.' + id, file:id, blob, closed, preview, visibility, wm:{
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
  if (onSettled) void Promise.resolve().then(() => op.finalized()).then(onSettled, () => {});
  return point;
}
