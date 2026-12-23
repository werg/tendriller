// SPDX-License-Identifier: MIT
/**
 * Practical bidirectional bridge between Tendriller web apps and `chronolog-os` (`os/<name>`,
 * `vfs`, `procs`, `session.signals`).
 *
 * - Direct VFS reads/writes (`os.file`, `os.tree`, `os.importFile`, `os.blobUrl`) talk straight
 *   to the `vfs` topic with zero shell overhead and CAS-hash memoization.
 * - `os.run` and `os.execBin` simulate in auto mode: no log fact for reads, one atomic fact for
 *   changes, reusing the simulation's execution when the intent is unchanged.
 * - `os.job` wraps resumable Asyncify WASI `proc-tree` processes (`spawn`, `deliver`, `resize`,
 *   `signal`, `fork`, `kill`).
 * - `os.buildPreview` / `os.mountPreviewIframe` run in-browser `/pkg/tendril-build` (Oxc Wasm)
 *   and mount sandboxed live previews.
 *
 * Who is active where is the page's one presence (`session.presence`), not part of this bridge.
 */

import { isOsRunModifying } from '@chronolog/wasm-os/browser';
import { readRunOutput } from '@chronolog/wasm-os/run-output';
export { shellQuote };
import { isStopError, withStops } from '../contract/page-stops.mjs';
import { asksForRoot, ROOT_VOTE_ENV } from '../contract/root-vote.mjs';
import { preparedProcessWrites } from '../contract/process-writes.mjs';
import { inferChronologWriteTopics, shellQuote } from '../contract/sandbox-tools.mjs';
import { parseChronologViewFromOutput } from '../contract/view-protocol.mjs';
import { buildVfsCasWriteFacts, registerVfsCasAdapter, resolveVfsBlobReader, resolveVfsBlobUploader } from '../contract/vfs-write-tree.mjs';

/** @typedef {Error & { operationId?: string, phase?: string }} OperationError An error that names the operation it ended and the phase it ended in. */

/** @typedef {import('./os-bridge-types.mjs').OsSession} OsSession */
/** @typedef {import('./os-bridge-types.mjs').OsBridgeOptions} OsBridgeOptions */
/** @typedef {import('./os-bridge-types.mjs').OsReadView} OsReadView */
/** @typedef {import('./os-bridge-types.mjs').OsBranch} OsBranch */
/** @typedef {import('./os-bridge-types.mjs').OsOperation} OsOperation */
/** @typedef {import('./os-bridge-types.mjs').OsWriteOutcome} OsWriteOutcome */
/** @typedef {import('./os-bridge-types.mjs').OsRunMode} OsRunMode */
/** @typedef {import('./os-bridge-types.mjs').OsRunOptions} OsRunOptions */
/** @typedef {import('./os-bridge-types.mjs').OsRunState} OsRunState */
/** @typedef {import('./os-bridge-types.mjs').OsRunOutcome} OsRunOutcome */
/** @typedef {import('./os-bridge-types.mjs').OsRunResult} OsRunResult */
/** @typedef {import('./os-bridge-types.mjs').OsCommandResult} OsCommandResult */
/** @typedef {import('./os-bridge-types.mjs').VfsStat} VfsStat */
/** @typedef {import('./os-bridge-types.mjs').VfsContent} VfsContent */
/** @typedef {import('./os-bridge-types.mjs').VfsEntry} VfsEntry */
/** @typedef {import('./os-bridge-types.mjs').VfsRevision} VfsRevision */
/** @typedef {import('./os-bridge-types.mjs').VfsGuard} VfsGuard */
/** @typedef {import('./os-bridge-types.mjs').VfsWriteOptions} VfsWriteOptions */
/** @typedef {import('./os-bridge-types.mjs').OsFileEntry} OsFileEntry */
/** @typedef {import('./os-bridge-types.mjs').ProcSubmitOptions} ProcSubmitOptions */
/** @typedef {import('./os-bridge-types.mjs').ProcUpdate} ProcUpdate */
/** @typedef {import('./os-bridge-types.mjs').ProcMessage} ProcMessage */
/** @typedef {import('./os-bridge-types.mjs').ProcSpawn} ProcSpawn */
/** @typedef {import('@chronolog/peer-session/log-service').LogSubmission} LogSubmission */
/** @typedef {import('./sandbox-build.mjs').PageBuildSession} PageBuildSession */
/** A caught value, as the bridge reads it. @typedef {{ readonly message?: string, readonly name?: string, readonly code?: string, readonly reason?: string, readonly outcome?: string, readonly phase?: string, readonly operationId?: string } | null | undefined} Caught */

let /** @type {Promise<typeof import('@chronolog/peer-session/kernel')> | null} */ kernelCasPromise = null;
/** @param {OsSession | null | undefined} session */
async function ensureKernelCasAdapter(session) {
  if (!session?.cas) return;
  try {
    kernelCasPromise ??= import('@chronolog/peer-session/kernel');
    const { putBlobDag, readBlobDag } = await kernelCasPromise;
    registerVfsCasAdapter({ putBlobDag, readBlobDag });
  } catch {}
}

/** @param {string | null | undefined} raw */
function normalizeVfsPath(raw) {
  let p = String(raw || '/').trim();
  if (p.startsWith('/mnt/')) p = p.slice(4);
  else if (p === '/mnt') p = '/';
  if (!p.startsWith('/')) p = `/${p}`;
  return p.replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
}

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/** @param {string} b64 @returns {Uint8Array<ArrayBuffer>} */
function base64ToBytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** @param {Uint8Array} bytes */
function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * Inline `page.mjs` into `index.html` for a self-contained iframe `srcdoc` preview.
 * @param {{ readonly entries?: readonly { readonly path: string, readonly bytes: Uint8Array }[] } | null | undefined} built
 */
export function buildSelfContainedPreviewHtml(built) {
  const byPath = new Map((built?.entries ?? []).map(e => /** @type {const} */ ([e.path, TEXT_DECODER.decode(e.bytes)])));
  const html = byPath.get('index.html') ?? '';
  const js = byPath.get('page.mjs') ?? '';
  if (!html) return '';
  if (!js) return html;
  const safeJs = js.replaceAll('</script>', '<\\/script>');
  return html.replace(
    /<script\s+type="module"\s+src="\.\/page\.mjs"\s*><\/script>/u,
    `<script type="module">\n${safeJs}\n</script>`,
  );
}

/** Sandbox tokens a preview may keep; anything that lends it this page's origin or leaves the sandbox goes. */
const PREVIEW_SANDBOX_ALLOWED = new Set(['allow-scripts', 'allow-forms', 'allow-modals', 'allow-pointer-lock', 'allow-popups', 'allow-downloads']);

/**
 * The `sandbox` attribute for a preview iframe: keeps `allow-scripts allow-forms` plus any other allowed tokens.
 * @param {string | null} [requested]
 */
export function previewSandbox(requested = '') {
  const tokens = new Set(['allow-scripts', 'allow-forms']);
  for (const token of String(requested ?? '').toLowerCase().split(/\s+/u)) {
    if (PREVIEW_SANDBOX_ALLOWED.has(token)) tokens.add(token);
  }
  return [...tokens].join(' ');
}

/**
 * Ensure an opaque-origin `srcdoc` preview can resolve root-relative `/_tendril/sdk/*` module
 * imports against the host origin over CORS (without `<base href>`, `about:srcdoc` cannot resolve `/...`).
 * @param {string | null | undefined} srcdoc @param {string | null} [origin]
 */
export function withPreviewBaseHref(srcdoc, origin = typeof globalThis.location?.origin === 'string' ? globalThis.location.origin : null) {
  const html = String(srcdoc ?? '');
  if (!html || /<base\b/iu.test(html) || !origin || !/^https?:\/\/[^\s"'<>]+$/u.test(origin)) return html;
  const tag = `<base href="${origin}/">`;
  if (/<head(?:\s[^>]*)?>/iu.test(html)) return html.replace(/<head(?:\s[^>]*)?>/iu, m => `${m}\n${tag}`);
  return `${tag}\n${html}`;
}

/**
 * Select only the optional cross-topic `applyFrom` targets a shell command may actually write.
 * Avoids waking unused QuickJS reducers (e.g. `mail`, `sudo`) on routine commands like `ls` or `cat`.
 * @param {string | null | undefined} cmd @param {readonly string[] | null | undefined} writeTopics @param {string | null} [cwd]
 * @returns {string[]}
 */
export function selectWriteTopicsForCommand(cmd, writeTopics, cwd = null) {
  if (!Array.isArray(writeTopics) || writeTopics.length === 0) return [];
  const text = String(cmd ?? '');
  if (!text) return [];
  // Any explicit `chronolog` CLI call or shell script invocation may stage cross-topic writes.
  if (/\bchronolog\b|(?:^|[;&|]\s*)(?:sh|bash|dash|source|\.)\s|\.\//u.test(text)) {
    return [...writeTopics];
  }
  const selected = new Set(inferChronologWriteTopics(text, null, cwd, writeTopics));
  for (const t of writeTopics) {
    const base = String(t).split('/').pop();
    if (!base) continue;
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'u').test(text)) selected.add(t);
  }
  return writeTopics.filter(t => selected.has(t));
}

/**
 * Create a bidirectional `chronolog-os` bridge bound to a Tendriller page `session`.
 * @param {Partial<OsSession>} page
 * @param {OsBridgeOptions} [options]
 */
export function createOsBridge(page, {
  topic = 'os/desktop',
  procTopic = 'procs',
  procTopicFor = () => procTopic,
  vfsTopic = 'vfs',
  writeTopics = [],
  domain = 'os',
} = {}) {
  // A write ends where the page stopped instead of waiting behind it; a method the page lacks fails the use that needs it
  const session = /** @type {OsSession} */ (withStops(page));
  const blobCache = /** @type {Map<string, string>} */ (new Map()); // key: `${path}:${size}:${hash}` -> objectUrl
  const activeUrls = /** @type {Set<string>} */ (new Set());
  const knownDirs = /** @type {Set<string>} */ (new Set());
  let /** @type {string | undefined} */ directoryHead;
  let activeWriteTopics = typeof session.session?.domainOfTopic === 'function'
    ? writeTopics.filter(t => session.session?.domainOfTopic?.(t) === domain)
    : [...writeTopics];

  const queryWithView = async (/** @type {string} */ targetTopic, /** @type {unknown} */ input) => {
    const view = await session.readView();
    try {
      return await view.query(targetTopic, input);
    } finally {
      view.release?.();
    }
  };

  // A single lookup can stay in the worker. A bound route can shadow
  // a topic name, in which case only the pinned view reads that topic.
  const canQueryTopic = (/** @type {string} */ name) => typeof session.query === 'function' && !Object.hasOwn(session.definition?.queries ?? {}, name);
  const singleQuery = (/** @type {string} */ name, /** @type {unknown} */ input) => canQueryTopic(name) ? session.query(name, input) : queryWithView(name, input);

  // Preserve the caller's id, even when a native owner scopes it for storage.
  /**
   * @param {string} operationId
   * @param {(operationId: string) => Promise<OsOperation>} send
   * @param {(result: OsWriteOutcome, operationId: string) => OsWriteOutcome} [accept]
   */
  const track = async (operationId, send, accept = result => result) => {
    let phase = 'submit';
    try {
      const op = await send(operationId);
      phase = 'materialized';
      return accept(await op.materialized(), operationId);
    } catch (caught) {
      const error = /** @type {Caught} */ (caught);
      const fields = { operationId, phase: error?.phase ?? phase };
      if (error instanceof Error && Object.isExtensible(error) && (!(/** @type {OperationError} */ (error)).operationId || (/** @type {OperationError} */ (error)).operationId === operationId)) {
        throw Object.assign(error, fields);
      }
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), fields, {
        code: error?.code, name: error?.name ?? 'Error', reason: error?.reason, outcome: error?.outcome,
      });
    }
  };
  const writeFileOperation = (/** @type {string} */ command, /** @type {unknown} */ input, id = 'vfs.' + crypto.randomUUID()) =>
    track(id, operationId => session.write(vfsTopic, command, input, { operationId }), acceptedWrite);
  const acceptedWrite = (/** @type {OsWriteOutcome} */ done) => {
    if (done?.outcome !== 'accepted') {
      const code = done?.rejectionCode ?? done?.outcome ?? 'unknown';
      throw Object.assign(Error('vfs_write_rejected:' + code), { code, reason: code, outcome: done?.outcome });
    }
    return done;
  };
  /**
   * @param {VfsRevision} options
   * @returns {VfsGuard}
   */
  const guard = ({expectedVersion, expectedPageRoot, expectedOpId}) => {
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw Error('vfs:invalid_version');
    return {expectedVersion, ...(expectedOpId === undefined ? {} : {expectedOpId}), onConflict:'reject', ...(expectedPageRoot === undefined ? {} : {expectedPageRoot})};
  };
  const revision = (/** @type {Pick<VfsStat, 'version' | 'pageRoot' | 'opId'> | null} */ entry) => guard(entry === null ? {expectedVersion:0} :
    {expectedVersion:entry.version, expectedPageRoot:entry.pageRoot, expectedOpId:entry.opId});

  // Read one pinned revision. Drain sibling requests before releasing it even
  // if one fails. Older attachments expose only individual queries.
  /** @template T @param {readonly (T | Promise<T>)[]} requests @returns {Promise<T[]>} */
  const collect = async requests => {
    const results = await Promise.allSettled(requests);
    return results.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
  };
  const readStats = async (/** @type {OsReadView} */ view, /** @type {readonly string[]} */ paths) => {
    const stats = /** @type {(VfsStat | null)[]} */ ([]);
    for (let i = 0; i < paths.length; i += 16) {
      const requests = paths.slice(i, i + 16).map(path => ({
        topic: vfsTopic, input: { query: 'stat', arguments: { path } },
      }));
      if (typeof view.queryMany !== 'function') {
        stats.push(...await collect(requests.map(async ({ topic, input }) => /** @type {VfsStat | null} */ (await view.query(topic, input)))));
        continue;
      }
      const results = await view.queryMany(requests);
      if (results.length !== requests.length) throw Error('READ_VIEW_QUERY_COUNT_MISMATCH');
      for (const result of results) {
        if (result.ok !== true) throw Object.assign(Error(result.message), { code: result.code, phase: 'read' });
        stats.push(/** @type {VfsStat | null} */ (result.value));
      }
    }
    return stats;
  };

  const ensureParentDirs = async (/** @type {string | readonly string[]} */ vfsPaths, /** @type {string | undefined} */ operationId) => {
    const head = session.revision?.stateRoot;
    if (!head || head !== directoryHead) {
      knownDirs.clear();
      directoryHead = head;
    }
    const list = typeof vfsPaths === 'string' ? [vfsPaths] : vfsPaths;
    const candidates = /** @type {string[]} */ ([]);
    const seen = new Set();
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
    const missing = /** @type {string[]} */ ([]);
    const view = await session.readView();
    try {
      const stats = await readStats(view, candidates);
      for (let i = 0; i < candidates.length; i++) {
        if (!stats[i]) missing.push(candidates[i]);
        else if (head && directoryHead === head && view.revision?.stateRoot === head) knownDirs.add(candidates[i]);
      }
    } finally {
      view.release?.();
    }
    if (missing.length === 0) return;
    if ((missing.length > 1 || operationId) && typeof session.submit === 'function') {
      await track(operationId ?? `vfs.mkdir.${crypto.randomUUID()}`, operationId => session.submit({
        domain, operationId,
        updates: missing.map(path => ({ topic: vfsTopic, command: 'mkdir', input: { command: 'mkdir', arguments: { path } } })),
      }), acceptedWrite);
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
  /**
   * @param {readonly OsFileEntry[]} entries
   * @param {{ readonly push?: boolean, readonly signal?: AbortSignal, readonly operationId?: string }} [options]
   */
  const writeFiles = async (entries, {push=false,signal,operationId}={}) => {
    signal?.throwIfAborted();
    if(push && !session.submit) throw Error('Pushed VFS writes require a signed session.');
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const normalized = entries.map(e => ({ ...e, path: normalizeVfsPath(e.path) }));
    const rootId = operationId ?? 'vfs.batch.' + crypto.randomUUID();
    let index = 0;
    const batchId = () => index <= 1 ? rootId : rootId + '.' + index;
    let /** @type {OsWriteOutcome | null} */ last = null;
    let /** @type {OsFileEntry[]} */ remaining = normalized;

    // Fast CAS path for bulk writes and individual large files (>= 24 KiB):
    // uploads blobs in parallel, emits disjoint `writeTree` updates on fresh subtrees and O(1)
    // CAS-ref `writeFile` updates for oversized flat dirs / existing dirs / large single files.
    if (typeof session.submit === 'function') {
      await ensureKernelCasAdapter(session);
      const putBlob = await resolveVfsBlobUploader(session, { domain });
      if (putBlob) {
        try {
          const checkDirExists = async (/** @type {string} */ dirPath) => {
            const st = await session.query(vfsTopic, { query: 'stat', arguments: { path: dirPath } }).catch(() => null);
            return Boolean(st);
          };
          const { facts, inlineEntries } = await buildVfsCasWriteFacts(normalized, {
            putBlob,
            vfsTopic,
            checkDirExists,
            signal,
          });
          for (const fact of facts) {
            signal?.throwIfAborted();
            index++;
            last = await track(batchId(), id => session.submit({
              domain,
              operationId: id,
              content: fact.hashes,
              updates: fact.updates,
              ...(signal && { signal }),
            }), acceptedWrite);
          }
          remaining = inlineEntries;
        } catch (caught) {
          const error = /** @type {Caught} */ (caught);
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
    const implicit = remaining.filter(e => e.expectedVersion === undefined);
    if (implicit.length) {
      const view = await session.readView();
      try {
        const stats = await readStats(view, implicit.map(entry => entry.path));
        implicit.forEach((entry, i) => Object.assign(entry, revision(stats[i])));
      } finally { view.release?.(); }
    }
    const MAX_RAW_CHUNK = 30 * 1024;
    const MAX_BATCH_BYTES = 44 * 1024;
    const MAX_BATCH_FILES = 16;
    const versions = /** @type {Map<string, number>} */ (new Map());
    // Each entry names a version now: its own, or the one just read
    const expandEntry = (/** @type {OsFileEntry & { expectedVersion: number }} */ { path, text, bytes, mediaType, expectedVersion, expectedPageRoot }) => {
      const base = versions.get(path) ?? expectedVersion;
      const chunks = /** @type {ReturnType<typeof makeUpdate>[]} */ ([]);
      const rawBytes = bytes !== undefined
        ? (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
        : TEXT_ENCODER.encode(String(text ?? ''));
      const mime = mediaType ?? (bytes !== undefined ? 'application/octet-stream' : 'text/plain');
      const makeUpdate = (/** @type {'writeFile' | 'append'} */ cmd, /** @type {{ path: string, mediaType?: string, text?: string, base64?: string }} */ args) => {
        const check = guard({expectedVersion:base + chunks.length,
          expectedPageRoot: chunks.length || versions.has(path) ? undefined : expectedPageRoot});
        args = {...args, ...check};
        const update = { topic: vfsTopic, command: /** @type {string} */ (cmd), input: { command: cmd, arguments: args } };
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
        const args = off === 0 ? {path, mediaType: mime} : {path};
        if (decoder) {
          try {
            const item = makeUpdate(cmd, {...args, text: decoder.decode(slice)});
            if (item.approxBytes <= MAX_BATCH_BYTES) { chunks.push(item); continue; }
          } catch { /* A split code point uses the binary form. */ }
        }
        chunks.push(makeUpdate(cmd, {...args, base64: bytesToBase64(slice)}));
      }
      return chunks;
    };

    const updates = /** @type {(OsFileEntry & { expectedVersion: number })[]} */ (remaining).flatMap(entry => {
      const items = expandEntry(entry);
      versions.set(entry.path, (versions.get(entry.path) ?? entry.expectedVersion) + items.length);
      return items;
    });
    try {
      if (typeof session.submit === 'function') {
        let batch = /** @type {LogSubmission['updates'][number][]} */ ([]);
        let batchBytes = 0;
        const flush = async () => {
          if (batch.length === 0) return;
          signal?.throwIfAborted();
          index++;
          last = await track(batchId(), id => session.submit({
            domain, operationId: id, updates: batch, ...(signal && { signal }),
          }), acceptedWrite);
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
      for (const {update} of updates) {
        index++;
        last = await writeFileOperation(update.command, update.input, batchId());
      }
      return last;
    } catch (caught) {
      const error = /** @type {Caught} */ (caught);
      if (signal?.aborted && error === signal.reason) throw error;
      const fields = { batchOperationId: rootId, operationId: batchId(), phase: error?.phase ?? 'sync' };
      if (error instanceof Error && Object.isExtensible(error)) throw Object.assign(error, fields);
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), fields, { code: error?.code });
    }
  };

  const file = (/** @type {string} */ rawPath) => {
    const path = normalizeVfsPath(rawPath);
    const stat = () => /** @type {Promise<VfsStat | null>} */ (singleQuery(vfsTopic, {query:'stat', arguments:{path}}));
    /** @param {'utf8' | 'base64'} encoding @returns {Promise<VfsContent | null>} */
    const read = async (encoding, snapshot = false) => {
      const range = {query:'readRange', arguments:{path,encoding}};
      const readable = (/** @type {VfsContent | null} */ res) => typeof res?.text === 'string' || (encoding === 'base64' && typeof res?.base64 === 'string');
      const hydrateCasRef = async (/** @type {unknown} */ answer) => {
        const res = /** @type {VfsContent | null} */ (answer);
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
        if (res === null && await view.query(vfsTopic, {query:'stat', arguments:{path}}) === null) return null;
        if (!readable(res))
          throw Error('vfs:unreadable_file:' + path);
        // readRange omits the writing operation. Use this same read view
        // so a delete and recreate cannot silently change the snapshot.
        if (snapshot) {
          const metadata = /** @type {VfsStat | null} */ (await view.query(vfsTopic, {query:'stat', arguments:{path}}));
          return {...res, opId:metadata?.opId};
        }
        return res;
      } finally { view.release?.(); }
    };
    const write = async (/** @type {{ text: string, mediaType: string } | { base64: string, mediaType: string }} */ data, /** @type {VfsWriteOptions} */ options) => {
      const check = options.expectedVersion === undefined ? revision(await stat()) : guard(options);
      const done = await writeFileOperation('writeFile', {
        command:'writeFile', arguments:{path, ...data, ...check},
      }, options.operationId);
      return {...done, version:check.expectedVersion + 1};
    };
    return {
      path, stat,
      async readSnapshot() {
        const entry = await read('utf8', true);
        return {text:entry?.text ?? null, ...revision(entry)}; // Pass it to `writeText` or `remove`
      },
      async readText() { return (await read('utf8'))?.text ?? null; },
      async readBytes() {
        const res = await read('base64');
        if (res === null) return null;
        return typeof res.base64 === 'string' ? base64ToBytes(res.base64) : TEXT_ENCODER.encode(res.text ?? '');
      },
      writeText(/** @type {string} */ text, /** @type {VfsWriteOptions} */ options = {}) {
        return write({text:String(text),mediaType:options.mediaType ?? 'text/plain'}, options);
      },
      writeBytes(/** @type {Uint8Array | ArrayBuffer | readonly number[]} */ bytes, /** @type {VfsWriteOptions} */ options = {}) {
        return write({base64:bytesToBase64(new Uint8Array(bytes)),mediaType:options.mediaType ?? 'application/octet-stream'}, options);
      },
      async remove(/** @type {VfsWriteOptions} */ options = {}) {
        const check = options.expectedVersion === undefined ? revision(await stat()) : guard(options);
        const {expectedVersion:version, expectedPageRoot:pageRoot, expectedOpId:opId} = check;
        const expected = version === 0 ? null : {version, ...(pageRoot != null && {pageRoot}), ...(opId != null && {opId})};
        return writeFileOperation('delete', {command:'delete', arguments:{path, basedOnReads:{[path]:expected}}}, options.operationId);
      },
    };
  };

  /** @returns {Promise<VfsEntry[]>} */
  const listDirWithView = async (/** @type {OsReadView} */ view, /** @type {string} */ dir) => {
    /** @typedef {readonly { readonly path?: string, readonly name?: string, readonly kind?: string, readonly size?: number, readonly hash?: string | null }[]} Listing */
    const raw = /** @type {Listing & { readonly entries?: undefined } | { readonly entries?: Listing } | null} */ (await view.query(vfsTopic, { query: 'readdir', arguments: { path: dir } }));
    const entries = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : []);
    return entries
      .map(e => {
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
      async list() {
        const view = await session.readView();
        try {
          return await listDirWithView(view, dir);
        } finally {
          view.release?.();
        }
      },
      async walk(maxDepth = 4) {
        const view = await session.readView();
        try {
          /** @param {string} cur @param {number} depth @returns {Promise<VfsEntry[]>} */
          const visit = async (cur, depth) => {
            if (depth > maxDepth) return [];
            const entries = await listDirWithView(view, cur);
            if (depth === maxDepth) return entries;
            const childLists = await collect(
              entries.map(entry => (entry.kind === 'dir' ? visit(entry.path, depth + 1) : null)),
            );
            const out = [];
            for (let i = 0; i < entries.length; i++) {
              out.push(entries[i]);
              out.push(...childLists[i] ?? []);
            }
            return out;
          };
          return await visit(dir, 0);
        } finally {
          view.release?.();
        }
      },
      /**
       * @param {{ readonly operationId?: string }} [options]
       */
      async mkdir({ operationId } = {}) {
        await ensureParentDirs(`${dir}/_`, operationId);
        return dir;
      },
    };
  };

  /**
   * Auto mode submits only writes; a matching submit reuses the simulation's execution.
   * @param {string} cmd @param {OsRunOptions} [options]
   * @returns {Promise<OsRunResult>}
   */
  const run = async (cmd, {
    cwd = '/mnt/shared',
    env = null,
    mode = 'auto',
    branch = null,
    json = false,
    attest = true,
    authorTimeMs = Date.now(),
    operationId = 'os.run.' + crypto.randomUUID(),
    consume = null,
    journal = null,
    // Aborts the run while this device prepares it: a one-shot run on the session's run lane stops at
    // once, and nothing is recorded (an abort after the write is stored has no effect).
    signal = null,
  } = {}) => {
    if (journal && (consume || mode !== 'commit')) throw Error('A journal requires a standalone commit.');
    if (consume && (mode !== 'commit' || attest !== true)) throw Error('A derived consumer requires an attested commit.');
    if (!['auto', 'ephemeral', 'commit'].includes(mode)) throw new Error(`Unknown OS run mode: ${mode}`);

    const fullEnv = { ...(asksForRoot(String(cmd)) ? ROOT_VOTE_ENV : {}), ...(env && typeof env === 'object' ? env : {}) };
    const envOpt = Object.keys(fullEnv).length > 0 ? { env: fullEnv } : {};
    /**
     * @param {string[]} topics
     * @returns {{ topic: string, command: string, input: unknown }[]}
     */
    const buildUpdates = topics => [
      { topic, command: 'run', input: { command: { cmd: String(cmd), cwd, ...envOpt }, ...(topics.length ? { writes: topics } : {}) } },
      ...[vfsTopic, ...topics].map(target => ({ topic: target, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
    ];
    const messageOf = (/** @type {unknown} */ err) => String(/** @type {Caught} */ (err)?.message ?? err);
    const isCrossDomainOrUnknown = (/** @type {unknown} */ err) => /^(?:CROSS_DOMAIN_WRITE|UNKNOWN_TOPIC)(?::|$)/u.test(messageOf(err));
    const dropIncompatibleWriteTopics = (/** @type {unknown} */ err) => {
      const msg = messageOf(err);
      const filtered = activeWriteTopics.filter(t => !msg.includes(t));
      activeWriteTopics = filtered.length < activeWriteTopics.length ? filtered : [];
    };
    /** @returns {Promise<OsRunResult | { _retryWithAllWriteTopics: true }>} */
    const execute = async ({ forceAllWriteTopics = false } = {}) => {
      const selectedTopics = consume
        ? []
        : (forceAllWriteTopics ? activeWriteTopics : selectWriteTopicsForCommand(cmd, activeWriteTopics, cwd));
      const updates = buildUpdates(selectedTopics);
      if (consume) updates.push({topic:consume.topic,command:consume.command,
        input:{command:consume.command,arguments:consume.args}});
      if (journal) updates.push({topic:journal.topic,command:'record',
        input:{command:'record', arguments:{stream:journal.stream}}});
      const attemptOpId = forceAllWriteTopics ? `${operationId}.w` : operationId;
      const submission = { domain, operationId: attemptOpId, authorTimeMs, updates };
      // Output that is large, or not text, is recorded as a blob
      const readable = async (/** @type {OsCommandResult | null | undefined} */ out) => out && readRunOutput(/** @type {Parameters<typeof readRunOutput>[0]} */ (session), out);
      /** @param {boolean} ok @param {OsCommandResult | null | undefined} out @param {string | null | undefined} reason @param {boolean} ephemeral @returns {OsRunResult} */
      const formatResult = (ok, out, reason, ephemeral) => {
        if (ok && !Number.isInteger(out?.exitCode)) throw Error('OS result missing exit code');
        const stdout = out?.stdout ?? '';
        const stderr = out?.stderr ?? '';
        let /** @type {unknown} */ parsed = null;
        if (json && ok && stdout.trim()) {
          try { parsed = JSON.parse(stdout); } catch {}
        }
        return {
          ok: Boolean(ok) && (out?.exitCode ?? 0) === 0,
          accepted: Boolean(ok),
          exitCode: out?.exitCode ?? (ok ? 0 : 1),
          stdout,
          stderr,
          cwd: out?.cwd ?? cwd,
          // What the run read: each drive path it looked up (`/mnt/…`) by content, null where
          // nothing was (wasm-os `result.reads`); `readsOver` instead when it read more than the OS keeps
          ...(out?.reads && typeof out.reads === 'object' ? { reads: out.reads } : {}),
          ...(out?.readsOver === true || Number.isSafeInteger(out?.readsOver) ? { readsOver: out?.readsOver } : {}),
          ...(out?.binary ? { binary: out.binary } : {}),
          reason: reason ?? null,
          ephemeral,
          json: parsed,
          view: parseChronologViewFromOutput(stdout),
        };
      };

      const isModifying = (/** @type {OsRunState | undefined} */ state, /** @type {OsRunOutcome | undefined} */ run, /** @type {{ readonly count?: number } | null} */ before) => {
        if (isOsRunModifying(/** @type {Parameters<typeof isOsRunModifying>[0]} */ (/** @type {unknown} the same topic, as Chronolog OS types it */ (state)), /** @type {Parameters<typeof isOsRunModifying>[1]} */ (run), before)) return true;
        if (typeof before?.count === 'number' && state?.accounts && typeof state.accounts === 'object') {
          return Object.keys(state.accounts).length > before.count;
        }
        return false;
      };

      const abortError = () => signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      /** @template T @param {Promise<T>} promise @returns {Promise<T>} */
      const raceAbort = promise => {
        if (!signal) return promise;
        if (signal.aborted) {
          Promise.resolve(promise).catch(() => {});
          return Promise.reject(abortError());
        }
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            Promise.resolve(promise).catch(() => {});
            reject(abortError());
          };
          signal.addEventListener('abort', onAbort, { once: true });
          Promise.resolve(promise).then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            err => { signal.removeEventListener('abort', onAbort); reject(err); },
          );
        });
      };

      if (signal?.aborted) throw abortError();
      if (mode !== 'commit') {
        const simulate = !branch && typeof session.simulate === 'function';
        const openedBranch = simulate || branch ? null : await session.branch({ domain, follow: false });
        const previewBranch = branch ?? openedBranch;
        try {
          const before = /** @type {{ readonly count?: number } | null} */ (mode === 'auto'
            ? await raceAbort(previewBranch ? previewBranch.query(topic, { query: 'accountCount' }) : singleQuery(topic, { query: 'accountCount' }))
            : null);
          const res = previewBranch
            ? await raceAbort(previewBranch.submit({ updates, authorTimeMs, ...(signal ? { signal } : {}) }))
            : await raceAbort(session.simulate({ ...submission, ...(signal ? { signal } : {}) }));
          const outcomes = res.outcomes ?? [];
          const accepted = res.accepted ?? (outcomes.length > 0 && outcomes.every(o => o.outcome === 'accepted'));
          const state = /** @type {OsRunState | undefined} */ (res.states?.[topic]), run = /** @type {OsRunOutcome | undefined} */ (outcomes[0]?.result);
          const reason = outcomes.find(o => o.outcome !== 'accepted' && !String(o.reason).startsWith('ATOMIC_FACT_'))?.reason
            ?? outcomes.find(o => o.outcome !== 'accepted')?.reason;
          if (!accepted && reason === 'os:undeclared_write' && !forceAllWriteTopics && selectedTopics.length < activeWriteTopics.length) {
            return { _retryWithAllWriteTopics: true };
          }
          if (mode === 'ephemeral' || !accepted || !isModifying(state, run, before)) {
            return formatResult(accepted, accepted ? await raceAbort(readable(run?.result)) : null, reason, true);
          }
        } finally {
          if (openedBranch) {
            try { await openedBranch.close(); }
            catch (error) { console.warn('Closing OS preview branch failed', error); }
          }
        }
      }

      let /** @type {OsWriteOutcome | undefined} */ done, /** @type {{ readonly operationId?: string, readonly result?: OsCommandResult | null } | null | undefined} */ matched, /** @type {OsOperation | undefined} */ op;
      try {
        op = await raceAbort(session.submit({ ...submission, attest, ...(signal ? { signal } : {}) }));
        done = await raceAbort(op.materialized(signal ? { signal } : {}));
        if (done.outcome !== 'accepted' && done.rejectionCode === 'os:undeclared_write' &&
            !forceAllWriteTopics && selectedTopics.length < activeWriteTopics.length) {
          return { _retryWithAllWriteTopics: true };
        }
        if (done.outcome === 'accepted') {
          // A single lookup by operation ID needs no pinned multi-topic snapshot.
          // Remote readView.open copies every topic's state from the worker into the tab.
          // Native owners scope writes by attachment. Only the receipt uses
          // this ID. Keep the caller's ID for submission and retries.
          const receiptId = session.scopeOperationId?.(attemptOpId) ?? attemptOpId;
          const lookup = { query: 'result', operationId: receiptId };
          matched = /** @type {typeof matched} */ (await raceAbort(singleQuery(topic, lookup)));
          if (!Number.isInteger(matched?.result?.exitCode) || matched?.operationId !== receiptId)
            throw Error('Committed OS result no longer retained.');
          matched = { ...matched, result: await raceAbort(readable(matched.result)) };
        }
      } catch (caught) {
        const cause = /** @type {Caught} */ (caught);
        if (signal?.aborted || (!op && isCrossDomainOrUnknown(cause))) throw cause;
        // Nothing is unknown about these: the page stopped, or this device could not finish the run. They say what to do
        if (isStopError(caught)) throw Object.assign(caught, { operationId: attemptOpId });
        const accepted = done?.outcome === 'accepted';
        throw Object.assign(Error((accepted ? 'Command accepted, output unavailable' : 'Command status unknown') +
          ' (' + attemptOpId + '). Check history before retrying. ' + (cause?.message ?? String(cause)), {cause}), {
            operationId: attemptOpId, accepted, code: cause?.code, reason: cause?.reason,
            phase: accepted ? 'readback' : op ? 'materialized' : 'submit',
          });
      }
      return { ...formatResult(done.outcome === 'accepted', matched?.result, done.rejectionCode, false),
        operationId: attemptOpId, usage: matched?.result?.usage };
    };

    const runWithFallback = async () => {
      const first = await execute({ forceAllWriteTopics: false });
      if (!('_retryWithAllWriteTopics' in first)) return first;
      return /** @type {Promise<OsRunResult>} */ (execute({ forceAllWriteTopics: true })); // With every topic it never asks to retry
    };

    for (let attempt = 0; attempt <= writeTopics.length; attempt++) {
      try {
        return await runWithFallback();
      } catch (err) {
        if (signal?.aborted || activeWriteTopics.length === 0 || !isCrossDomainOrUnknown(err)) throw err;
        dropIncompatibleWriteTopics(err);
      }
    }
    return runWithFallback();
  };

  /** Direct structured `/pkg/<bin>` invocation without manual shell quoting. */
  const execBin = async (/** @type {string} */ bin, /** @type {readonly unknown[]} */ argv = [], /** @type {OsRunOptions} */ opts = {}) => {
    const cleanBin = String(bin).trim();
    if (!/^[A-Za-z0-9._/-]{1,80}$/u.test(cleanBin)) throw new Error(`Invalid binary name: ${cleanBin}`);
    const parts = [cleanBin, ...argv.map(arg => shellQuote(String(arg)))];
    return run(parts.join(' '), opts);
  };

  /** Resumable Asyncify WASI `proc-tree` job controls.
   * Defaults to `attest: true` so interactive inputs (`deliver`, `resize`, `signal`) fold
   * provisionally locally in ~25ms and carry a signed claim for zero-exec sync to peers, rather
   * than blocking every keystroke on a remote sequencer roundtrip (`attest: 'deferred'`). */
  // `signal` aborts the write while this device prepares it (a one-shot run on a run lane stops at once).
  /** @param {readonly ProcUpdate[]} updates @param {ProcSubmitOptions} [options] */
  const procSubmit = async (updates, { attest = true, operationId = null, authorTimeMs = undefined, assumes = undefined, signal = undefined, prepared = false } = {}) => {
    const id = operationId ?? `proc.${crypto.randomUUID()}`;
    const done = await track(id, async () => {
      const submission = {
        ...(signal ? { signal } : {}),
        domain,
        operationId: id,
        ...(authorTimeMs !== undefined ? { authorTimeMs } : {}),
        ...(assumes !== undefined && assumes.length > 0 ? { assumes } : {}),
        updates: /** @type {LogSubmission['updates']} */ (updates),
      };
      if (prepared || typeof session.simulate !== 'function') return session.submit({ ...submission, attest });
      // Tried again under its id, a write that was sent answers as it did
      const sent = operationId === null ? null : await session.operations?.get(operationId);
      if (sent) return sent;
      const checked = await preparedProcessWrites(submission, session);
      return session.submit({ ...checked, attest });
    });
    if (done.outcome !== 'accepted') {
      const placeholder = (/** @type {string} */ code) => code === 'ATOMIC_FACT_ROLLED_BACK' || code === 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE';
      let code = done.rejectionCode;
      if (!code || placeholder(code)) {
        const failed = done.outcomes?.find(item => item?.outcome !== 'accepted' && item?.reason && !placeholder(item.reason));
        code = failed?.reason ?? code ?? 'proc_refused';
      }
      throw Object.assign(new Error(code), { code, reason: code, outcome: done.outcome, operationId: id });
    }
    return done;
  };

  const job = {
    async list(/** @type {string | undefined} */ rootPid = undefined) {
      const res = /** @type {{ readonly procs?: Readonly<Record<string, unknown>> } | null} */ (await queryWithView(procTopicFor(rootPid), { query: 'list', arguments: {} }));
      return res?.procs ?? {};
    },
    async spawn(/** @type {ProcSpawn} */ { pid, descriptorRef, tty = null, maxFuel = 4_000_000, quantumFuel = 2_000_000, args = [], env = {}, attest = true }) {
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
            ...(args.length ? { args } : {}),
            ...(Object.keys(env).length ? { env } : {}),
            halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel },
            permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
            entry: '_start',
            wasi: true,
          },
        },
      }], { attest });
      return pid;
    },
    /**
     * @param {string} pid
     * @param {ProcMessage & Pick<ProcSubmitOptions, 'attest' | 'operationId' | 'authorTimeMs'>} [options]
     */
    deliver: (pid, { kind = 'message', data, step = true, attest = true, operationId = null, authorTimeMs = undefined } = {}) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'deliver',
      input: {
        command: 'deliver',
        arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step },
      },
    }], { attest, operationId, authorTimeMs }),
    /** @param {string} pid @param {readonly ProcMessage[]} items @param {Pick<ProcSubmitOptions, 'attest' | 'operationId' | 'authorTimeMs'>} [options] */
    deliverBatch: (pid, items, { attest = true, operationId = null, authorTimeMs = undefined } = {}) => procSubmit(
      items.map(({ kind = 'message', data, step = true }) => ({
        topic: procTopicFor(pid),
        command: 'deliver',
        input: {
          command: 'deliver',
          arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step },
        },
      })),
      { attest, operationId, authorTimeMs },
    ),
    submitBatch: (/** @type {readonly ProcUpdate[]} */ updates, /** @type {ProcSubmitOptions} */ opts = {}) => procSubmit(updates, opts),
    flushVfs: async (/** @type {string} */ pid) => {
      try {
        await procSubmit([{
          topic: vfsTopic,
          command: 'applyFrom',
          input: { command: 'applyFrom', arguments: { topic: procTopicFor(pid) } },
        }], { attest: false });
      } catch (caught) {
        const err = /** @type {Caught} */ (caught);
        if (err?.outcome !== 'rejected' || err.code !== 'vfs:nothing_to_apply') throw caught;
      }
    },
    step: (/** @type {string} */ pid, /** @type {Pick<ProcSubmitOptions, 'attest'>} */ { attest = true } = {}) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'step',
      input: { command: 'step', arguments: { pid } },
    }], { attest }),
    /** @param {string} pid @param {number} cols @param {number} rows @param {{ readonly step?: boolean } & Pick<ProcSubmitOptions, 'attest'>} [options] */
    resize: (pid, cols, rows, { step = true, attest = true } = {}) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'resize',
      input: { command: 'resize', arguments: { pid, cols, rows, step } },
    }], { attest }),
    /** @param {string} pid @param {string} [sig] @param {{ readonly step?: boolean } & Pick<ProcSubmitOptions, 'attest'>} [options] */
    signal: (pid, sig = 'SIGINT', { step = true, attest = true } = {}) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: sig, step } },
    }], { attest }),
    /**
     * @param {string} pid
     * @param {string} childPid
     * @param {{ readonly fromStep?: number, readonly fromCheckpointRoot?: string } & Pick<ProcSubmitOptions, 'attest'>} [options]
     */
    fork: (pid, childPid, { fromStep, fromCheckpointRoot, attest = true } = {}) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'fork',
      input: { command: 'fork', arguments: { pid, childPid, ...(fromStep !== undefined ? { fromStep } : {}), ...(fromCheckpointRoot !== undefined ? { fromCheckpointRoot } : {}) } },
    }], { attest }),
    kill: (/** @type {string} */ pid, /** @type {Pick<ProcSubmitOptions, 'attest'>} */ { attest = true } = {}) => procSubmit([{
      topic: procTopicFor(pid),
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: 'SIGKILL' } },
    }], { attest }),
  };

  /**
   * Import a browser `File` or `Uint8Array` straight into CAS VFS.
   * @param {Blob | Uint8Array} input @param {string} destPath @param {{ readonly mediaType?: string | null }} [options]
   */
  const importFile = async (input, destPath, { mediaType = null } = {}) => {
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
   * @param {string} vfsPath @param {{ readonly mime?: string | null }} [options]
   */
  const blobUrl = async (vfsPath, { mime = null } = {}) => {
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

  const revokeBlobUrls = () => {
    for (const url of activeUrls) {
      try { URL.revokeObjectURL(url); } catch {}
    }
    activeUrls.clear();
    blobCache.clear();
  };

  /**
   * Compile a Tendriller page directory inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm).
   * @param {{ readonly pageDir?: string, readonly outDir?: string | null, readonly minify?: boolean, readonly lint?: boolean }} [options]
   */
  const buildPreview = async ({ pageDir, outDir = null, minify = true, lint = true } = {}) => {
    const { buildPageOnSandbox } = await import('./sandbox-build.mjs');
    const clean = String(pageDir || '/mnt/shared/app');
    const built = await buildPageOnSandbox(/** @type {PageBuildSession} */ (/** @type {unknown} */ (session)), {
      topic,
      domain,
      pageDir: clean,
      outDir: outDir ?? `${clean}/dist`,
      preview: true,
      minify,
      lint,
    });
    if (!built.ok) return built;
    const byPath = new Map((built.entries ?? []).map(e => /** @type {const} */ ([e.path, TEXT_DECODER.decode(e.bytes)])));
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
   * @param {(Pick<HTMLIFrameElement, 'setAttribute' | 'srcdoc' | 'hidden'> & Partial<Pick<HTMLIFrameElement, 'getAttribute'>>) | null | undefined} iframe
   * @param {{ readonly srcdoc?: string } | null | undefined} built
   * @param {{ readonly origin?: string | null }} [options]
   */
  const mountPreviewIframe = (iframe, built, { origin } = {}) => {
    if (!iframe || !built?.srcdoc) return false;
    iframe.setAttribute('sandbox', previewSandbox(iframe.getAttribute?.('sandbox')));
    iframe.srcdoc = withPreviewBaseHref(built.srcdoc, origin);
    iframe.hidden = false;
    return true;
  };

  const publishPreview = async (/** @type {Pick<Parameters<typeof import('./sandbox-build.mjs').publishSandboxBuild>[0], 'request' | 'built' | 'branch'>} */ { request, built, branch }) => {
    const { publishSandboxBuild } = await import('./sandbox-build.mjs');
    return publishSandboxBuild({ request, session: /** @type {PageBuildSession} */ (/** @type {unknown} */ (session)), built, branch });
  };

  /**
   * Reactive hash-diff watcher over VFS paths (triggers only on real changes, 0 log writes).
   * @param {readonly string[]} paths @param {(changed: string[]) => unknown} callback
   * @param {{ readonly onError?: (error: unknown) => unknown }} [options]
   */
  const watch = (paths, callback, { onError = error => console.warn('VFS watch failed', error) } = {}) => {
    const targets = paths.map(normalizeVfsPath);
    const seen = /** @type {Map<string, string>} */ (new Map());
    let disposed = false;
    const check = async () => {
      if (disposed) return;
      const changed = [];
      const view = await session.readView();
      try {
        const stats = await readStats(view, targets);
        for (let i = 0; i < targets.length; i++) {
          const p = targets[i];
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
    let running = false, dirty = false;
    const schedule = () => {
      if (disposed) return;
      if (running) { dirty = true; return; }
      running = true;
      void check().catch(error => {
        if (!disposed) return onError(error);
      }).catch(error => console.warn('VFS watch error handler failed', error)).finally(() => {
        running = false;
        if (dirty) { dirty = false; schedule(); }
      });
    };
    const stop = session.onChange?.(schedule);
    schedule();
    return () => {
      disposed = true;
      stop?.();
    };
  };

  /**
   * @param {string} pkgName
   * @param {{ readonly bytes?: Uint8Array | ArrayBuffer | null, readonly ref?: string | null, readonly description?: string, readonly operationId?: string }} [options]
   */
  const installPackage = async (pkgName, { bytes = null, ref = null, description = '', operationId = 'os.installPkg.' + globalThis.crypto.randomUUID() } = {}) => {
    if (bytes && typeof session.extensions?.call === 'function') {
      try {
        return await session.extensions.call('os.installWasiTool', [{ name: pkgName, operationId, bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), description }]);
      } catch (caught) {
        const err = /** @type {Caught} */ (caught);
        if (err?.operationId || !/admin|not_found|unknown_method|forbidden|denied/iu.test(String(err?.message ?? err))) {
          if (err instanceof Error && Object.isExtensible(err)) {
            const failure = /** @type {OperationError} */ (err);
            failure.operationId ??= operationId;
            failure.phase ??= 'submit';
          }
          throw err;
        }
      }
    }
    if (ref && typeof ref === 'string' && ref.startsWith('cas:sha256-')) {
      const settled = await track(operationId, operationId => session.submit({
        domain, operationId,
        updates: [{
          topic,
          command: 'installPackage',
          input: { name: pkgName, ref, ...(description ? { description } : {}) },
        }],
      }));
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
    environment: () => queryWithView(topic, {query:'environment'}),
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
