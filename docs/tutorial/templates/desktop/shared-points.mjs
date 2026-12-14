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

/** The staged chunks of `file`, `size` bytes in all, as one Blob. */
export async function readChunks(os, file, size) {
  const blocks = [];
  for (let i = 0; i * chunk < size; i++) {
    const bytes = await os.file(path(file, i)).readBytes();
    if (!bytes || bytes.length !== Math.min(chunk, size - i * chunk))
      throw Error('Shared checkpoint is incomplete.');
    blocks.push(bytes);
  }
  return new Blob(blocks);
}

export async function readPoint(os, build, branch, point) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  return decodePoint(await readChunks(os, point.file, point.size), point);
}

/**
 * Stage `blob` as the immutable chunks of `file`, then submit `wm` (a `{ command, arguments }`
 * input) in the same operation when one chunk carries it, else right after the staged chunks.
 * Resolves to the materialized operation.
 */
const PREVIEW_REFUSED = new Set(['PREVIEW_PRIVATE_DOMAIN', 'CODEC_ASSERTION_NON_LOG_TARGET']);
export async function writeChunked({ os, session, operationId, file, blob, wm, closed = () => false, preview = null }) {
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
  // A picture of the window rides on the `wm` write, signed with it, never as state (previews.mjs).
  // Where Chronolog refuses one, before signing anything, the same operation goes on without it: a
  // private page's writes carry none (anyone may read a preview), and a preview is an assertion,
  // which the codec keeps off the fork-family target a public page writes to
  // (CODEC_ASSERTION_NON_LOG_TARGET, as of Chronolog 1d06fb8c). The save matters; its picture does not.
  let picture = preview;
  const submit = batch => session.submit({operationId, attest:true, updates:batch, ...(picture && { preview: { ...picture, topic: 'wm' } })})
    .catch(error => {
      if (!picture || !PREVIEW_REFUSED.has(error?.code)) throw error;
      picture = null;
      return submit(batch);
    });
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
  const op = await writeChunked({ os, session, operationId:'gui.' + id, file:id, blob, closed, preview, wm:{
    command: 'saveGui',
    arguments: {
      id: win.id,
      build: win.build,
      base: branch.head,
      point,
      ...(term != null && { epoch: term, client: tabId }),
    },
  } });
  // The save holds as soon as the session folds it; nothing waits for settlement. A caller that
  // keeps a device copy (`onSettled`) drops it, or offers it back, once the save settles.
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode || 'Shared edit refused.'), {
    code: done.rejectionCode, rejected: done.outcome === 'rejected',
  });
  if (onSettled) void Promise.resolve().then(() => op.finalized()).then(onSettled, () => {});
  return point;
}
