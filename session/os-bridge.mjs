// SPDX-License-Identifier: MIT
/**
 * Practical bidirectional bridge between Tendriller web apps and `chronolog-os` (`os/<name>`,
 * `vfs`, `procs`, `session.signals`).
 *
 * - Direct VFS reads/writes (`os.file`, `os.tree`, `os.importFile`, `os.blobUrl`) talk straight
 *   to the `vfs` topic with zero shell overhead and CAS-hash memoization.
 * - `os.run` and `os.execBin` default to auto-ephemeral execution on `session.branch()` (0 log
 *   facts for read-only commands, 1 atomic fact on VFS mutation).
 * - `os.job` wraps resumable Asyncify WASI `proc-tree` processes (`spawn`, `deliver`, `resize`,
 *   `signal`, `fork`, `kill`).
 * - `os.buildPreview` / `os.mountPreviewIframe` run in-browser `/pkg/tendril-build` (Oxc Wasm)
 *   and mount sandboxed live previews.
 * - `os.presence` broadcasts and observes `os.presence/v1` human & agent live activity over
 *   `session.signals`.
 */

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

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** Inline `page.mjs` into `index.html` for a self-contained iframe `srcdoc` preview. */
export function buildSelfContainedPreviewHtml(built) {
  const dec = new TextDecoder();
  const byPath = new Map((built?.entries ?? []).map(e => [e.path, dec.decode(e.bytes)]));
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
  domain = 'os',
  presenceTopic = 'os-presence',
  actorId = null,
  actorLabel = null,
} = {}) {
  const blobCache = new Map(); // key: `${path}:${size}:${hash}` -> objectUrl
  const activeUrls = new Set();
  const knownDirs = new Set(['/']);

  const queryWithView = async (targetTopic, input) => {
    const view = await session.readView();
    try {
      return await view.query(targetTopic, input);
    } finally {
      view.release?.();
    }
  };

  const ensureParentDirs = async vfsPath => {
    const clean = normalizeVfsPath(vfsPath);
    const idx = clean.lastIndexOf('/');
    const dir = idx > 0 ? clean.slice(0, idx) : '/';
    if (dir === '/' || knownDirs.has(dir)) return;
    const parts = dir.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      if (knownDirs.has(acc)) continue;
      const existing = await queryWithView(vfsTopic, { query: 'stat', arguments: { path: acc } }).catch(() => null);
      if (existing) {
        knownDirs.add(acc);
        continue;
      }
      await (await session.write(vfsTopic, 'mkdir', { command: 'mkdir', arguments: { path: acc } })).materialized().catch(() => {});
      knownDirs.add(acc);
    }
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
        if (typeof res?.text === 'string') return new TextEncoder().encode(res.text);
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

  /** Direct VFS directory handle (zero shell overhead!). */
  const tree = (rawDir = '/') => {
    const dir = normalizeVfsPath(rawDir);
    return {
      path: dir,
      async list() {
        const raw = await queryWithView(vfsTopic, { query: 'readdir', arguments: { path: dir } }).catch(() => null);
        const entries = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : []);
        return entries
          .map(e => {
            const p = e.path ?? `${dir === '/' ? '' : dir}/${e.name}`;
            const name = e.name ?? p.slice(p.lastIndexOf('/') + 1);
            return { name, path: p, kind: e.kind ?? 'file', size: e.size ?? 0, hash: e.hash ?? null };
          })
          .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
      },
      async walk(maxDepth = 4) {
        const out = [];
        const visit = async (cur, depth) => {
          if (depth > maxDepth) return;
          const entries = await tree(cur).list();
          for (const entry of entries) {
            out.push(entry);
            if (entry.kind === 'dir') await visit(entry.path, depth + 1);
          }
        };
        await visit(dir, 0);
        return out;
      },
    };
  };

  /**
   * Run a command on `os/<name>`.
   * - `mode: 'auto'` (default): probes on `session.branch({ domain })`; if VFS root is unchanged
   *   (read-only query), returns immediately with 0 log writes! If mutated, commits atomically.
   * - `mode: 'ephemeral'`: executes strictly on a local branch (or provided `branch`) with 0 shared writes.
   * - `mode: 'commit'`: commits directly to the shared log (`attest: 'deferred'` by default).
   */
  const run = async (cmd, {
    cwd = '/mnt/shared',
    mode = 'auto',
    branch = null,
    json = false,
    attest = 'deferred',
  } = {}) => {
    const updates = [
      { topic, command: 'run', input: { command: { cmd: String(cmd), cwd } } },
      { topic: vfsTopic, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ];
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

    if (mode === 'ephemeral' || mode === 'auto') {
      // Fast path: when no persistent branch handle is requested and `session.simulate` is available,
      // run directly on the existing warm Worker isolate (1 IPC round-trip, 0 branch create/close).
      if (!branch && typeof session.simulate === 'function') {
        const res = await session.simulate({ domain, updates });
        const accepted = res.accepted ?? (Array.isArray(res.outcomes) && res.outcomes.length > 0 && res.outcomes.every(o => o.outcome === 'accepted'));
        const osState = res.states?.[topic];
        const latest = Array.isArray(osState?.results) ? osState.results[osState.results.length - 1] : null;
        const out = latest?.result ?? null;
        const reason = res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? null;
        const driveCmds = osState?.driveOutput?.commands;
        const stagedTopics = osState?.staged?.topics;
        const mutated = mode === 'auto' && (
          (Array.isArray(driveCmds) && driveCmds.length > 0) ||
          (stagedTopics && typeof stagedTopics === 'object' && Object.keys(stagedTopics).length > 0)
        );
        if (mode === 'ephemeral' || !mutated || !accepted) {
          return formatResult(accepted, out, reason, true);
        }
      } else {
        const ownedBranch = branch ?? await session.branch({ domain });
        try {
          const beforeVfs = mode === 'auto' ? await ownedBranch.query(vfsTopic, null).catch(() => null) : null;
          const res = await ownedBranch.submit({ updates });
          const afterVfs = mode === 'auto' ? await ownedBranch.query(vfsTopic, null).catch(() => null) : null;
          const osState = res.states?.[topic];
          const latest = Array.isArray(osState?.results) ? osState.results[osState.results.length - 1] : null;
          const out = latest?.result ?? null;
          const reason = res.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? null;
          const mutated = mode === 'auto' && (
            beforeVfs?.rootHash !== afterVfs?.rootHash || beforeVfs?.root !== afterVfs?.root
          );
          if (mode === 'ephemeral' || !mutated || !res.accepted) {
            return formatResult(res.accepted, out, reason, true);
          }
        } finally {
          if (!branch) await ownedBranch.close().catch(() => {});
        }
      }
    }

    const operationId = `os.run.${crypto.randomUUID()}`;
    const op = await session.submit({
      domain,
      operationId,
      attest,
      updates,
    });
    const done = await op.materialized();
    const matched = await queryWithView(topic, { query: 'result', operationId }).catch(() => null);
    let result = matched?.result ?? null;
    if (!result) {
      const state = await queryWithView(topic, null).catch(() => null);
      const entry = Array.isArray(state?.results)
        ? (state.results.find(r => r.operationId === operationId) ?? state.results[state.results.length - 1])
        : null;
      result = entry?.result ?? null;
    }
    return formatResult(done.outcome === 'accepted', result, done.rejectionCode ?? null, false);
  };

  /** Direct structured `/pkg/<bin>` invocation without manual shell quoting. */
  const execBin = async (bin, argv = [], opts = {}) => {
    const cleanBin = String(bin).trim();
    if (!/^[A-Za-z0-9._/-]{1,80}$/u.test(cleanBin)) throw new Error(`Invalid binary name: ${cleanBin}`);
    const parts = [cleanBin, ...argv.map(arg => shellQuote(String(arg)))];
    return run(parts.join(' '), opts);
  };

  /** Resumable Asyncify WASI `proc-tree` job controls. */
  const procSubmit = async (updates, { attest = 'deferred' } = {}) => {
    const op = await session.submit({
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
    async spawn({ pid, descriptorRef, tty = null, maxFuel = 4_000_000, quantumFuel = 2_000_000, args = [], env = {} }) {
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
      }], { attest: true });
      return pid;
    },
    deliver: (pid, { kind = 'message', data, step = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'deliver',
      input: {
        command: 'deliver',
        arguments: { pid, kind, data: typeof data === 'string' ? data : JSON.stringify(data), step },
      },
    }]),
    resize: (pid, cols, rows, { step = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'resize',
      input: { command: 'resize', arguments: { pid, cols, rows, step } },
    }]),
    signal: (pid, sig = 'SIGINT', { step = true } = {}) => procSubmit([{
      topic: procTopic,
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: sig, step } },
    }]),
    fork: (pid, childPid) => procSubmit([{
      topic: procTopic,
      command: 'fork',
      input: { command: 'fork', arguments: { pid, childPid } },
    }], { attest: true }),
    kill: pid => procSubmit([{
      topic: procTopic,
      command: 'signal',
      input: { command: 'signal', arguments: { pid, signal: 'SIGKILL' } },
    }]),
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
    const dec = new TextDecoder();
    const byPath = new Map((built.entries ?? []).map(e => [e.path, dec.decode(e.bytes)]));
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
      for (const p of targets) {
        const st = await file(p).stat();
        const sig = st ? `${st.size ?? 0}:${st.hash ?? st.blobRef ?? ''}:${st.mtimeMs ?? ''}` : 'missing';
        if (seen.has(p) && seen.get(p) !== sig) changed.push(p);
        seen.set(p, sig);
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
