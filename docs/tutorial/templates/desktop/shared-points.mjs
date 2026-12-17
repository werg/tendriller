import { encode, decodePoint } from './app-saves.mjs';
const chunk = 28 * 1024;
const path = (id, i) => '/shared/.gui-' + id + '-' + i;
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

/** Store immutable checkpoint/tape bytes in Chronolog CAS (`session.content`) instead of chunked VFS log facts. */
export async function putContentBlob(session, blobOrBytes, visibility = null) {
  const bytes = blobOrBytes instanceof Uint8Array
    ? blobOrBytes
    : new Uint8Array(await blobOrBytes.arrayBuffer());
  const resolvedVisibility = contentVisibility(session, visibility);
  const ref = await session.content.put(bytes, {
    visibility: resolvedVisibility,
    deduplicate: true,
    mediaType: 'application/octet-stream',
  });
  return JSON.parse(JSON.stringify(ref));
}

/** Read legacy VFS chunked files (`/shared/.gui-<file>-<i>`) for older checkpoints recorded before CAS storage. */
async function readVfsChunks(os, file, size) {
  const blocks = [];
  // Checkpoints are immutable. Read small groups concurrently while
  // keeping their original order and bounding work after an error.
  const read = async i => {
    const bytes = await os.file(path(file, i)).readBytes();
    if (!bytes || bytes.length !== Math.min(chunk, size - i * chunk))
      throw Error('Shared checkpoint is incomplete.');
    return bytes;
  };
  const count = Math.ceil(size / chunk);
  for (let i = 0; i < count; i += 4) {
    blocks.push(...await Promise.all(Array.from({length:Math.min(4,count-i)}, (_,j) => read(i+j))));
  }
  return new Blob(blocks);
}

/**
 * Read a shared checkpoint or tape blob as one `Blob`.
 * Prefers Chronolog CAS (`point.content` via `session.content.get`) and falls back to legacy
 * chunked VFS files (`/shared/.gui-<file>-<i>`) for checkpoints written before CAS storage.
 * Accepts either `(os, pointObj, sizeOrSession, session)` or `(os, file, size, session)`.
 */
export async function readChunks(os, fileOrPoint, size, session = null) {
  let file = fileOrPoint;
  let expectedSize = size;
  let content = undefined;
  let effectiveSession = session;
  if (fileOrPoint && typeof fileOrPoint === 'object') {
    file = fileOrPoint.file;
    content = fileOrPoint.content;
    if (typeof size === 'number') expectedSize = size;
    else {
      expectedSize = fileOrPoint.size;
      effectiveSession = size ?? session;
    }
  }
  if (content !== undefined && typeof effectiveSession?.content?.get === 'function') {
    const bytes = await effectiveSession.content.get(content, { cache: true });
    if (!bytes || bytes.byteLength !== expectedSize) {
      throw Error('Shared checkpoint is incomplete.');
    }
    return new Blob([bytes]);
  }
  return readVfsChunks(os, file, expectedSize);
}

export async function readPoint(os, build, branch, point, session = null) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  return decodePoint(await readChunks(os, point, point.size, session), point);
}

/**
 * Persist `blob` and submit `wm` (a `{ command, arguments }` input).
 * When `session.content.put` is available (every real Chronolog session), `blob` is stored once in
 * content-addressed storage (`session.content`) and attached as `wm.arguments.point.content`,
 * keeping binary snapshots completely out of the SQL/DO log. Falls back to chunked VFS staging
 * only for synthetic sessions without a content store.
 * Resolves to the materialized operation.
 */
export async function writeChunked({ os, session, operationId, file, blob, wm, closed = () => false, preview = null, visibility = null }) {
  const submit = batch => session.submit({operationId, attest:true, updates:batch, ...(preview && { preview: { ...preview, topic: 'wm' } })});
  if (typeof session?.content?.put === 'function') {
    const ref = await putContentBlob(session, blob, visibility);
    if (closed()) throw Error('Window closed.');
    const wmWithRef = wm?.arguments?.point && typeof wm.arguments.point === 'object'
      ? { ...wm, arguments: { ...wm.arguments, point: { ...wm.arguments.point, content: ref } } }
      : wm;
    const op = await submit([{ topic: 'wm', command: wmWithRef.command, input: wmWithRef }]);
    if (session.content.unpublished > 0 && typeof session.sync === 'function') {
      void session.sync().catch(() => {});
    }
    return Object.assign(op, { contentRef: ref });
  }
  const updates = [];
  const entries = [];
  for (let i = 0; i * chunk < blob.size; i++)
    entries.push({
      path: path(file, i), expectedVersion:0,
      bytes: new Uint8Array(await blob.slice(i * chunk, (i + 1) * chunk).arrayBuffer()),
    });
  if (entries.length > 1) await os.writeFiles(entries);
  else
    updates.push({
      topic: 'vfs',
      command: 'writeFile',
      input: {
        command: 'writeFile',
        arguments: {
          path: path(file, 0), expectedVersion:0, onConflict:'reject',
          base64: btoa(String.fromCharCode(...entries[0].bytes)),
        },
      },
    });
  if (closed()) throw Error('Window closed.');
  updates.push({ topic: 'wm', command: wm.command, input: wm });
  // A pre-admission domain mismatch means this batch was never signed.
  // Stage immutable content first on split machines, then publish the same
  // conditional pointer. Never retry a lost or ambiguous submission.
  // A picture of the window rides on the `wm` write, signed in its batch, never as state
  // (previews.mjs); only a public page asks for one (`sharedGui`'s `pictures`).
  let op;
  try { op = await submit(updates); }
  catch (error) {
    if (updates.length !== 2 || !/^CROSS_DOMAIN_WRITE:vfs,wm$/.test(error.message)) throw error;
    await os.writeFiles(entries);
    if (closed()) throw Error('Window closed.');
    op = await submit(updates.slice(1));
  }
  return op;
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
