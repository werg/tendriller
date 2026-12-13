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

export async function readPoint(os, build, branch, point) {
  if (build !== branch.build) throw Error('Application build mismatch.');
  const blocks = [];
  for (let i = 0; i * chunk < point.size; i++) {
    const bytes = await os.file(path(point.file, i)).readBytes();
    if (!bytes || bytes.length !== Math.min(chunk, point.size - i * chunk))
      throw Error('Shared checkpoint is incomplete.');
    blocks.push(bytes);
  }
  return decodePoint(new Blob(blocks), point);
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
  settle = false,
  noticeMs = 8000,
  onPending,
  settleMs = 45000,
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
  const updates = [];
  const entries = [];
  for (let i = 0; i * chunk < blob.size; i++)
    entries.push({
      path: path(id, i), expectedVersion:0,
      bytes: new Uint8Array(await blob.slice(i * chunk, (i + 1) * chunk).arrayBuffer()),
    });
  if (entries.length > 1) await os.writeFiles(entries,{push:true});
  else
    updates.push({
      topic: 'vfs',
      command: 'writeFile',
      input: {
        command: 'writeFile',
        arguments: {
          path: path(id, 0), expectedVersion:0, onConflict:'reject',
          base64: btoa(String.fromCharCode(...entries[0].bytes)),
        },
      },
    });
  if (closed()) throw Error('Window closed.');
  updates.push({
    topic: 'wm',
    command: 'saveGui',
    input: {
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
  // A pre-admission domain mismatch means this batch was never signed.
  // Stage immutable content first on split machines, then publish the same
  // conditional pointer. Never retry a lost or ambiguous submission.
  const submit = batch => session.submit({operationId:'gui.' + id, attest:true, updates:batch});
  let op;
  try { op = await submit(updates); }
  catch (error) {
    if (updates.length !== 2 || !/^CROSS_DOMAIN_WRITE:vfs,wm$/.test(error.message)) throw error;
    await os.writeFiles(entries,{push:true});
    if (closed()) throw Error('Window closed.');
    op = await submit(updates.slice(1));
  }
  // Shown at once from the local fold; `settle` also hands it to the room's host before resolving
  // (others see it on arrival). Nothing waits for finality. A slow push is not a failed save: keep
  // the device copy and the same operation, and never submit another move.
  const done = await op.materialized();
  if (settle && done.outcome === 'accepted' && typeof session?.sync === 'function') {
    const notice = onPending && setTimeout(() => { if (!closed()) onPending(); }, noticeMs);
    let timer;
    try {
      await Promise.race([session.sync(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(Error('The shared copy has not reached the room yet.'), {
          code:'wm:gui_pending',
        })), settleMs);
      })]);
    } finally { clearTimeout(notice); clearTimeout(timer); }
  }
  if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode || 'Shared edit refused.'), {
    code: done.rejectionCode, rejected: done.outcome === 'rejected',
  });
  return point;
}
