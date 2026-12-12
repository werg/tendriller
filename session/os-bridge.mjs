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
 * - `os.presence` broadcasts and observes `os.presence/v1` human & agent live activity over
 *   `session.signals`.
 */

import { isOsRunModifying } from '@chronolog/wasm-os/browser';
import { buildPageOnSandbox, publishSandboxBuild } from './sandbox-build.mjs';
import { shellQuote } from '../contract/sandbox-tools.mjs';
import {
  PRESENCE_SIGNAL_FORMAT,
  makePresenceSignal,
  parseChronologViewFromOutput,
} from '../contract/view-protocol.mjs';

function normalizeVfsPath(raw) {
  let p = String(raw || '/').trim();
  if (p.startsWith('/mnt/')) p = p.slice(4);
  else if (p === '/mnt') p = '/';
  if (!p.startsWith('/')) p = `/${p}`;
  return p.replace(/\/+/gu, '/').replace(/\/$/u, '') || '/';
}

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

function base64ToBytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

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

/** Inline `page.mjs` into `index.html` for a self-contained iframe `srcdoc` preview. */
export function buildSelfContainedPreviewHtml(built) {
  const byPath = new Map((built?.entries ?? []).map(e => [e.path, TEXT_DECODER.decode(e.bytes)]));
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

/** The `sandbox` attribute for a preview iframe: keeps `allow-scripts allow-forms` plus any other allowed tokens. */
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
 */
export function withPreviewBaseHref(srcdoc, origin = typeof globalThis.location?.origin === 'string' ? globalThis.location.origin : null) {
  const html = String(srcdoc ?? '');
  if (!html || /<base\b/iu.test(html) || !origin || !/^https?:\/\/[^\s"'<>]+$/u.test(origin)) return html;
  const tag = `<base href="${origin}/">`;
  if (/<head(?:\s[^>]*)?>/iu.test(html)) return html.replace(/<head(?:\s[^>]*)?>/iu, m => `${m}\n${tag}`);
  return `${tag}\n${html}`;
}

/**
 * Create a bidirectional `chronolog-os` bridge bound to a Tendriller page `session`.
 */
export function createOsBridge(session, {
  topic = 'os/desktop',
  procTopic = 'procs',
  vfsTopic = 'vfs',
  writeTopics = [],
  domain = 'os',
  presenceTopic = 'os-presence',
  actorId = null,
  actorLabel = null,
} = {}) {
  const blobCache = new Map(); // key: `${path}:${size}:${hash}` -> objectUrl
  const activeUrls = new Set();
  const knownDirs = new Set(['/']);
  let activeWriteTopics = typeof session.session?.domainOfTopic === 'function'
    ? writeTopics.filter(t => session.session.domainOfTopic(t) === domain)
    : [...writeTopics];

  const queryWithView = async (targetTopic, input) => {
    const view = await session.readView();
    try {
      return await view.query(targetTopic, input);
    } finally {
      view.release?.();
    }
  };

  const ensureParentDirs = async vfsPaths => {
    const list = Array.isArray(vfsPaths) ? vfsPaths : [vfsPaths];
    const candidates = [];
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
    const missing = [];
    const view = await session.readView();
    try {
      const stats = await Promise.all(
        candidates.map(acc => view.query(vfsTopic, { query: 'stat', arguments: { path: acc } }).catch(() => null)),
      );
      for (let i = 0; i < candidates.length; i++) {
        if (stats[i]) knownDirs.add(candidates[i]);
        else missing.push(candidates[i]);
      }
    } finally {
      view.release?.();
    }
    if (missing.length === 0) return;
    if (missing.length > 1 && typeof session.submit === 'function') {
      const op = await session.submit({
        domain,
        operationId: `vfs.mkdir.${crypto.randomUUID()}`,
        updates: missing.map(path => ({ topic: vfsTopic, command: 'mkdir', input: { command: 'mkdir', arguments: { path } } })),
      });
      await op.materialized().catch(() => {});
      for (const acc of missing) knownDirs.add(acc);
      return;
    }
    for (const acc of missing) {
      await (await session.write(vfsTopic, 'mkdir', { command: 'mkdir', arguments: { path: acc } })).materialized().catch(() => {});
      knownDirs.add(acc);
    }
  };

  /** Write multiple VFS files in size-bounded consensus batches (<= 44 KiB/op) and verify acceptance.
   * Any single file larger than 30 KiB raw bytes is automatically chunked into `writeFile` + `append`
   * operations using raw byte slices (UTF-8 safe) so every op stays strictly under 64 KiB wire limits. */
  const writeFiles = async entries => {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const normalized = entries.map(e => ({ ...e, path: normalizeVfsPath(e.path) }));
    await ensureParentDirs(normalized.map(e => e.path));
    const MAX_RAW_CHUNK = 30 * 1024;
    const MAX_BATCH_BYTES = 44 * 1024;
    const MAX_BATCH_FILES = 16;
    const expandEntry = ({ path, text, bytes, mediaType }) => {
      const rawBytes = bytes !== undefined
        ? (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
        : TEXT_ENCODER.encode(String(text ?? ''));
      const mime = mediaType ?? (bytes !== undefined ? 'application/octet-stream' : 'text/plain');
      if (rawBytes.byteLength <= MAX_RAW_CHUNK) {
        const args = bytes !== undefined
          ? { path, base64: bytesToBase64(rawBytes), mediaType: mime }
          : { path, text: String(text ?? ''), mediaType: mime };
        const approxBytes = (args.text?.length ?? args.base64?.length ?? 0) + path.length + 128;
        return [{ approxBytes, update: { topic: vfsTopic, command: 'writeFile', input: { command: 'writeFile', arguments: args } } }];
      }
      const chunks = [];
      for (let off = 0; off < rawBytes.byteLength; off += MAX_RAW_CHUNK) {
        const slice = rawBytes.subarray(off, Math.min(rawBytes.byteLength, off + MAX_RAW_CHUNK));
        const b64 = bytesToBase64(slice);
        const cmd = off === 0 ? 'writeFile' : 'append';
        const args = off === 0
          ? { path, base64: b64, mediaType: mime }
          : { path, base64: b64 };
        chunks.push({
          approxBytes: b64.length + path.length + 128,
          update: { topic: vfsTopic, command: cmd, input: { command: cmd, arguments: args } },
        });
      }
      return chunks;
    };

    if (typeof session.submit === 'function') {
      const updates = normalized.flatMap(expandEntry);
      let last = null;
      let batch = [];
      let batchBytes = 0;
      const flush = async () => {
        if (batch.length === 0) return;
        const op = await session.submit({
          domain,
          operationId: `vfs.batch.${crypto.randomUUID()}`,
          updates: batch,
        });
        const done = await op.materialized();
        if (done && done.outcome && done.outcome !== 'accepted') {
          throw new Error(`vfs_write_rejected:${done.rejectionCode ?? done.outcome}`);
        }
        last = done;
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
      return last;
    }
    let last = null;
    for (const e of normalized) {
      for (const item of expandEntry(e)) {
        const op = await session.write(vfsTopic, item.update.command, item.update.input);
        last = await op.materialized();
      }
    }
    return last;
  };

  /** Reactive direct-VFS file handle (zero shell overhead!). */
  const file = rawPath => {
    const path = normalizeVfsPath(rawPath);
    return {
      path,
      async stat() {
        return queryWithView(vfsTopic, { query: 'stat', arguments: { path } }).catch(() => null);
      },
      async readText() {
        const res = await queryWithView(vfsTopic, { query: 'readRange', arguments: { path, encoding: 'utf8' } }).catch(() => null);
        return res?.text ?? null;
      },
      async readBytes() {
        const res = await queryWithView(vfsTopic, { query: 'readRange', arguments: { path, encoding: 'base64' } }).catch(() => null);
        if (typeof res?.base64 === 'string') return base64ToBytes(res.base64);
        if (typeof res?.text === 'string') return TEXT_ENCODER.encode(res.text);
        return null;
      },
      async writeText(text, { mediaType = 'text/plain' } = {}) {
        await ensureParentDirs(path);
        const op = await session.write(vfsTopic, 'writeFile', {
          command: 'writeFile',
          arguments: { path, text: String(text), mediaType },
        });
        return op.materialized();
      },
      async writeBytes(bytes, { mediaType = 'application/octet-stream' } = {}) {
        await ensureParentDirs(path);
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const op = await session.write(vfsTopic, 'writeFile', {
          command: 'writeFile',
          arguments: { path, base64: bytesToBase64(data), mediaType },
        });
        return op.materialized();
      },
      async remove() {
        const op = await session.write(vfsTopic, 'delete', {
          command: 'delete',
          arguments: { path },
        });
        return op.materialized();
      },
    };
  };

  const listDirWithView = async (view, dir) => {
    const raw = await view.query(vfsTopic, { query: 'readdir', arguments: { path: dir } }).catch(() => null);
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
          const visit = async (cur, depth) => {
            if (depth > maxDepth) return [];
            const entries = await listDirWithView(view, cur);
            if (depth === maxDepth) return entries;
            const childLists = await Promise.all(
              entries.map(entry => (entry.kind === 'dir' ? visit(entry.path, depth + 1) : null)),
            );
            const out = [];
            for (let i = 0; i < entries.length; i++) {
              out.push(entries[i]);
              if (childLists[i]?.length) out.push(...childLists[i]);
            }
            return out;
          };
          return await visit(dir, 0);
        } finally {
          view.release?.();
        }
      },
      async mkdir() {
        await ensureParentDirs(`${dir}/_`);
        return dir;
      },
    };
  };

  /** Auto mode submits only writes; a matching submit reuses the simulation's execution. */
  const run = async (cmd, {
    cwd = '/mnt/shared',
    env = null,
    mode = 'auto',
    branch = null,
    json = false,
    attest = true,
    authorTimeMs = Date.now(),
  } = {}) => {
    if (!['auto', 'ephemeral', 'commit'].includes(mode)) throw new Error(`Unknown OS run mode: ${mode}`);
    const operationId = `os.run.${crypto.randomUUID()}`;
    const envOpt = env && typeof env === 'object' && Object.keys(env).length > 0 ? { env } : {};
    const buildUpdates = topics => [
      { topic, command: 'run', input: { command: { cmd: String(cmd), cwd, ...envOpt }, ...(topics.length ? { writes: topics } : {}) } },
      ...[vfsTopic, ...topics].map(target => ({ topic: target, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
    ];
    const isCrossDomainOrUnknown = err => /CROSS_DOMAIN_WRITE|UNKNOWN_TOPIC/u.test(String(err?.message ?? err));
    const dropIncompatibleWriteTopics = err => {
      const msg = String(err?.message ?? err);
      const filtered = activeWriteTopics.filter(t => !msg.includes(t));
      activeWriteTopics = filtered.length < activeWriteTopics.length ? filtered : [];
    };
    const execute = async () => {
      const updates = buildUpdates(activeWriteTopics);
      const submission = { domain, operationId, authorTimeMs, updates };
      const formatResult = (ok, out, reason, ephemeral) => {
        const stdout = out?.stdout ?? '';
        const stderr = out?.stderr ?? '';
        let parsed = null;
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
          reason: reason ?? null,
          ephemeral,
          json: parsed,
          view: parseChronologViewFromOutput(stdout),
        };
      };

      const isModifying = (state, before) => {
        if (isOsRunModifying(state, before)) return true;
        if (typeof before?.count === 'number' && state?.accounts && typeof state.accounts === 'object') {
          return Object.keys(state.accounts).length > before.count;
        }
        return false;
      };

      if (mode !== 'commit') {
        const simulate = !branch && typeof session.simulate === 'function';
        const ownedBranch = simulate ? null : branch ?? await session.branch({ domain, follow: false });
        try {
          const before = mode === 'auto'
            ? await (ownedBranch ? ownedBranch.query(topic, { query: 'accountCount' }) : queryWithView(topic, { query: 'accountCount' })).catch(() => null)
            : null;
          const res = simulate ? await session.simulate(submission) : await ownedBranch.submit({ updates, authorTimeMs });
          const outcomes = res.outcomes ?? [];
          const accepted = res.accepted ?? (outcomes.length > 0 && outcomes.every(o => o.outcome === 'accepted'));
          const state = res.states?.[topic];
          const reason = outcomes.find(o => o.outcome !== 'accepted' && !String(o.reason).startsWith('ATOMIC_FACT_'))?.reason
            ?? outcomes.find(o => o.outcome !== 'accepted')?.reason;
          if (mode === 'ephemeral' || !accepted || !isModifying(state, before)) {
            return formatResult(accepted, accepted ? state?.results?.at(-1)?.result : null, reason, true);
          }
        } finally {
          if (!branch) await ownedBranch?.close().catch(() => {});
        }
      }

      const op = await session.submit({ ...submission, attest });
      const done = await op.materialized();
      const matched = done.outcome === 'accepted'
        ? await queryWithView(topic, { query: 'result', operationId }).catch(() => null)
        : null;
      return formatResult(done.outcome === 'accepted', matched?.result, done.rejectionCode, false);
    };

    for (let attempt = 0; attempt <= writeTopics.length; attempt++) {
      try {
        return await execute();
      } catch (err) {
        if (activeWriteTopics.length === 0 || !isCrossDomainOrUnknown(err)) throw err;
        dropIncompatibleWriteTopics(err);
      }
    }
    return execute();
  };

  /** Direct structured `/pkg/<bin>` invocation without manual shell quoting. */
  const execBin = async (bin, argv = [], opts = {}) => {
    const cleanBin = String(bin).trim();
    if (!/^[A-Za-z0-9._/-]{1,80}$/u.test(cleanBin)) throw new Error(`Invalid binary name: ${cleanBin}`);
    const parts = [cleanBin, ...argv.map(arg => shellQuote(String(arg)))];
    return run(parts.join(' '), opts);
  };

  /** Resumable Asyncify WASI `proc-tree` job controls.
   * Defaults to `attest: true` so interactive inputs (`deliver`, `resize`, `signal`) fold
   * provisionally locally in ~25ms and carry a signed claim for zero-exec sync to peers, rather
   * than blocking every keystroke on a remote sequencer roundtrip (`attest: 'deferred'`). */
  const procSubmit = async (updates, { attest = true } = {}) => {
    const op = await session.submit({
      domain,
      operationId: `proc.${crypto.randomUUID()}`,
      attest,
      updates,
    });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'proc_refused');
    return done;
  };

  const job = {
    async list() {
      const res = await queryWithView(procTopic, { query: 'list', arguments: {} }).catch(() => null);
      return res?.procs ?? {};
    },
    async spawn({ pid, descriptorRef, tty = null, maxFuel = 4_000_000, quantumFuel = 2_000_000, args = [], env = {}, attest = true }) {
      await procSubmit([{
        topic: procTopic,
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
    deliver: (pid, { kind = 'message', data, step = true, attest = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'deliver',
      input: {
        command: 'deliver',
        arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step },
      },
    }], { attest }),
    flushVfs: async () => {
      try {
        await procSubmit([{
          topic: vfsTopic,
          command: 'applyFrom',
          input: { command: 'applyFrom', arguments: { topic: procTopic } },
        }], { attest: false });
      } catch (err) {
        if (!String(err?.message ?? err).includes('nothing_to_apply')) throw err;
      }
    },
    step: (pid, { attest = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'step',
      input: { command: 'step', arguments: { pid } },
    }], { attest }),
    resize: (pid, cols, rows, { step = true, attest = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'resize',
      input: { command: 'resize', arguments: { pid, cols, rows, step } },
    }], { attest }),
    signal: (pid, sig = 'SIGINT', { step = true, attest = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: sig, step } },
    }], { attest }),
    fork: (pid, childPid, { fromStep, fromCheckpointRoot, attest = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'fork',
      input: { command: 'fork', arguments: { pid, childPid, ...(fromStep !== undefined ? { fromStep } : {}), ...(fromCheckpointRoot !== undefined ? { fromCheckpointRoot } : {}) } },
    }], { attest }),
    kill: (pid, { attest = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: 'SIGKILL' } },
    }], { attest }),
  };

  /** Import a browser `File` or `Uint8Array` straight into CAS VFS. */
  const importFile = async (input, destPath, { mediaType = null } = {}) => {
    const bytes = input instanceof Uint8Array
      ? input
      : new Uint8Array(await input.arrayBuffer());
    const mime = mediaType || (typeof input?.type === 'string' && input.type) || 'application/octet-stream';
    await file(destPath).writeBytes(bytes, { mediaType: mime });
    return { path: normalizeVfsPath(destPath), bytes: bytes.byteLength, mediaType: mime };
  };

  /**
   * Serve any VFS file directly into `<img>`/`<iframe>`/`<a>` via memoized `Blob` URL (zero server!).
   * A blob URL has this page's origin, so `.html` is served as text: VFS-authored HTML that should
   * render goes through `mountPreviewIframe(frame, { srcdoc })`, which sandboxes it.
   */
  const blobUrl = async (vfsPath, { mime = null } = {}) => {
    const clean = normalizeVfsPath(vfsPath);
    const st = await file(clean).stat();
    if (!st) return null;
    const key = `${clean}:${st.size ?? 0}:${st.hash ?? st.blobRef ?? ''}:${mime ?? ''}`;
    if (blobCache.has(key)) return blobCache.get(key);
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

  /** Compile a Tendriller page directory inside `os/<name>` using `/pkg/tendril-build` (Oxc Wasm). */
  const buildPreview = async ({ pageDir, outDir = null, minify = true, lint = true } = {}) => {
    const clean = String(pageDir || '/mnt/shared/app');
    const built = await buildPageOnSandbox(session, {
      topic,
      domain,
      pageDir: clean,
      outDir: outDir ?? `${clean}/dist`,
      preview: true,
      minify,
      lint,
    });
    if (!built.ok) return built;
    const byPath = new Map((built.entries ?? []).map(e => [e.path, TEXT_DECODER.decode(e.bytes)]));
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
  const mountPreviewIframe = (iframe, built, { origin } = {}) => {
    if (!iframe || !built?.srcdoc) return false;
    iframe.setAttribute('sandbox', previewSandbox(iframe.getAttribute?.('sandbox')));
    iframe.srcdoc = withPreviewBaseHref(built.srcdoc, origin);
    iframe.hidden = false;
    return true;
  };

  const publishPreview = ({ request, built, branch }) => publishSandboxBuild({ request, session, built, branch });

  /** Reactive hash-diff watcher over VFS paths (triggers only on real changes, 0 log writes). */
  const watch = (paths, callback) => {
    const targets = paths.map(normalizeVfsPath);
    const seen = new Map();
    let disposed = false;
    const check = async () => {
      if (disposed) return;
      const changed = [];
      const view = await session.readView();
      try {
        const stats = await Promise.all(
          targets.map(p => view.query(vfsTopic, { query: 'stat', arguments: { path: p } }).catch(() => null)),
        );
        for (let i = 0; i < targets.length; i++) {
          const p = targets[i];
          const st = stats[i];
          const sig = st ? `${st.size ?? 0}:${st.hash ?? st.blobRef ?? ''}:${st.mtimeMs ?? ''}` : 'missing';
          if (seen.has(p) && seen.get(p) !== sig) changed.push(p);
          seen.set(p, sig);
        }
      } finally {
        view.release?.();
      }
      if (changed.length > 0 && !disposed) await callback(changed);
    };
    void check();
    const stop = session.onChange?.(() => void check());
    return () => {
      disposed = true;
      stop?.();
    };
  };

  /** Standardized live human & agent presence over `session.signals` (`os.presence/v1`). */
  const presencePeers = new Map();
  const presence = {
    announce(phase, { kind = 'human', path = null, summary = '', branchId = null, label = null, from = null } = {}) {
      if (!session.signals?.available) return;
      const payload = makePresenceSignal({
        from: from ?? actorId ?? session.publicKeyHex?.slice(0, 12) ?? 'local',
        label: label ?? actorLabel ?? 'peer',
        kind,
        phase,
        path,
        summary,
        branchId,
      });
      void session.signals.send(presenceTopic, payload).catch(() => {});
    },
    subscribe(onUpdate, { ttlMs = 30_000, signal = null } = {}) {
      if (!session.signals?.available) return () => {};
      const ac = new AbortController();
      if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
      const prune = () => {
        const now = Date.now();
        let changed = false;
        for (const [k, v] of presencePeers.entries()) {
          if (now - v.receivedAt > ttlMs) {
            presencePeers.delete(k);
            changed = true;
          }
        }
        if (changed) onUpdate([...presencePeers.values()]);
      };
      const timer = setInterval(prune, Math.max(2_000, Math.min(5_000, Math.floor(ttlMs / 3))));
      if (typeof timer.unref === 'function') timer.unref();
      void (async () => {
        try {
          for await (const sig of session.signals.subscribe({ topics: [presenceTopic], signal: ac.signal })) {
            const msg = sig?.payload;
            if (!msg || msg.format !== PRESENCE_SIGNAL_FORMAT) continue;
            presencePeers.set(msg.from, { ...msg, receivedAt: Date.now() });
            prune();
            onUpdate([...presencePeers.values()]);
          }
        } catch {}
      })();
      return () => {
        clearInterval(timer);
        ac.abort();
      };
    },
    peers() { return [...presencePeers.values()]; },
  };

  return {
    topic,
    procTopic,
    vfsTopic,
    file,
    writeFiles,
    tree,
    run,
    execBin,
    job,
    importFile,
    blobUrl,
    revokeBlobUrls,
    buildPreview,
    mountPreviewIframe,
    publishPreview,
    watch,
    presence,
  };
}
