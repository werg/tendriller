import { applicationCommand } from '@chronolog/peer-session/browser';

// Composable Repo Tools & Encrypted CAS Asset Tree helpers (`@tendriller/kit/helpers/hub-tools`).
//
// Enables any repository to ship self-contained interactive tools (`.tendriller/tools/<id>/`)
// that slot directly into a Project Command Center (`project-hub`) with:
//   - Dynamically-bound Chronolog reducers (`tool/<id>`) without touching hub `domain.mjs`
//   - Deduplicated encrypted CAS asset trees (`publishAssetTree` / `mountAssetTree`) mounted in
//     the Service Worker at `/_tendril/private/<treeId>/*` (with instant Blob/memory fallback)
//   - Dynamic hot-swappable CAS or publication UI modules (`loadToolModule`)
//   - Atomic multi-topic `submitAndNotify` (writes tool state + wakes targeted `@handle` in chat)

const TREE_FORMAT = 'tendril-asset-tree/v1';
const HEX64 = /^[a-f0-9]{64}$/u;

const toBytes = value => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  throw TypeError('Expected Uint8Array, ArrayBuffer, or string bytes.');
};

const sessionReadQueues = new WeakMap();

function runSerializedContentRead(session, fn) {
  if (!session || typeof session !== 'object') return fn();
  const prev = sessionReadQueues.get(session) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.then(() => {}, () => {});
  sessionReadQueues.set(session, tail);
  return next;
}

async function fetchContentBytes(session, ref, opts = {}, { retries = 8, retryDelayMs = 120 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const raw = await runSerializedContentRead(
        session,
        () => session.content.get(ref, ...(opts && Object.keys(opts).length ? [opts] : [])),
      );
      if (raw !== null && raw !== undefined) return toBytes(raw);
      lastError = Object.assign(new Error('Content blob is still syncing from peers — try again in a moment.'), { code: 'CONTENT_SYNCING' });
    } catch (err) {
      lastError = err;
      const msg = String(err?.code ?? err?.message ?? '');
      const retryable = /ENDPOINT_REQUEST_LIMIT|CONTENT_KEY_MISSING|CONTENT_MISSING|CONTENT_SYNCING|CONTENT_CACHE_CONTENTION|timeout/i.test(msg);
      if (!retryable || attempt === retries) throw err;
    }
    if (attempt < retries) {
      await new Promise(resolve => setTimeout(resolve, Math.min(800, retryDelayMs * (attempt + 1))));
    }
  }
  throw lastError ?? Object.assign(new Error('Content blob is unavailable.'), { code: 'CONTENT_UNAVAILABLE' });
}

async function mapBounded(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let index = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (index < items.length) {
      const i = index++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function sha256Hex(bytes) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

function normalizePath(path) {
  const clean = String(path ?? '').replace(/^\/+/u, '').replace(/\\/gu, '/');
  if (!clean || clean.includes('..') || clean.startsWith('/') || clean.endsWith('/')) {
    throw Error(`INVALID_ASSET_PATH:${path}`);
  }
  return clean;
}

function inferMimeType(path) {
  const lower = path.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

/**
 * Publish a multi-file directory tree (for example rendered HTML previews + SVG brand assets)
 * into Chronolog CAS (`session.content.put` with convergent deduplication).
 *
 * Unchanged files deduplicate cleanly; returns one compact `manifestRef` that can be stored in
 * any Chronolog reducer and mounted live in browsers without rebuilding or republishing the page's release.
 * @param {any} session
 * @param {any} files
 * @param {{ visibility?: any, group?: any, deduplicate?: boolean }} [options]
 */
export async function publishAssetTree(session, files, { visibility, group, deduplicate = true } = {}) {
  if (!session?.content?.put) throw Error('ASSET_TREE_CONTENT_API_REQUIRED');
  const effectiveVisibility = visibility ?? (session.genesis?.privateLog === false ? 'public' : 'private');
  const entries = files instanceof Map
    ? [...files.entries()].map(([path, entry]) => (entry && typeof entry === 'object' && 'bytes' in entry ? { path, ...entry } : { path, bytes: entry }))
    : Array.isArray(files)
      ? files
      : Object.entries(files ?? {}).map(([path, entry]) => (entry && typeof entry === 'object' && 'bytes' in entry ? { path, ...entry } : { path, bytes: entry }));

  const manifestFiles = {};
  let totalBytes = 0;
  const sorted = entries.map(item => ({
    path: normalizePath(item.path),
    bytes: toBytes(item.bytes),
    type: item.type || inferMimeType(item.path),
  })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); // code-unit order: the manifest is the same in every locale

  for (const item of sorted) {
    const hash = await sha256Hex(item.bytes);
    const ref = await session.content.put(item.bytes, {
      visibility: effectiveVisibility,
      ...(group ? { group } : {}),
      mediaType: item.type,
      deduplicate,
    });
    manifestFiles[item.path] = { ref, type: item.type, sha256: hash, bytes: item.bytes.byteLength };
    totalBytes += item.bytes.byteLength;
  }

  const canonicalIndex = sorted.map(f => `${f.path}:${manifestFiles[f.path].sha256}`).join('\n');
  const treeId = await sha256Hex(new TextEncoder().encode(`${TREE_FORMAT}\n${canonicalIndex}`));
  const manifest = {
    format: TREE_FORMAT,
    id: treeId,
    files: manifestFiles,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const manifestRef = await session.content.put(manifestBytes, {
    visibility: effectiveVisibility,
    ...(group ? { group } : {}),
    mediaType: 'application/json',
    deduplicate,
  });

  return { treeId, manifestRef, manifest, fileCount: sorted.length, totalBytes };
}

async function mountFilesInServiceWorker(releaseId, filesMap) {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  const sw = navigator.serviceWorker.controller;
  if (!sw || !HEX64.test(releaseId)) return false;
  const files = [...filesMap.entries()].map(([path, entry]) => ({
    path,
    bytes: entry.bytes,
    type: entry.type,
  }));
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 2500);
    channel.port1.onmessage = ev => {
      clearTimeout(timer);
      resolve(ev.data?.status === 'ready');
    };
    try {
      sw.postMessage({ t: 'private_mount', releaseId, files }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

function unmountFilesInServiceWorker(releaseId) {
  try {
    navigator?.serviceWorker?.controller?.postMessage({ t: 'private_unmount', releaseId });
  } catch { /* ignore */ }
}

/**
 * Fetch, SHA-256 verify, and mount a published `tendril-asset-tree/v1` in RAM via the Service Worker
 * at `/_tendril/private/<treeId>/*` (falling back cleanly to Blob URLs + in-memory reads when no SW
 * controls the page).
 */
export async function mountAssetTree(session, manifestOrRef, { preferServiceWorker = true, verifyHashes = true, concurrency = 1 } = {}) {
  if (!session?.content?.get) throw Error('ASSET_TREE_CONTENT_API_REQUIRED');
  let manifest = manifestOrRef;
  if (!manifest || manifest.format !== TREE_FORMAT) {
    const rawBytes = await fetchContentBytes(session, manifestOrRef);
    manifest = JSON.parse(new TextDecoder().decode(rawBytes));
  }
  if (!manifest || manifest.format !== TREE_FORMAT || !HEX64.test(manifest.id ?? '') || typeof manifest.files !== 'object') {
    throw Error('ASSET_TREE_MANIFEST_INVALID');
  }

  const fileEntries = Object.entries(manifest.files);
  const files = new Map();
  await mapBounded(fileEntries, concurrency, async ([rawPath, meta]) => {
    const path = normalizePath(rawPath);
    const bytes = await fetchContentBytes(session, meta.ref, meta.bytes ? { expectedBytes: meta.bytes } : {});
    if (verifyHashes && meta.sha256) {
      const actual = await sha256Hex(bytes);
      if (actual !== meta.sha256) throw Error(`ASSET_TREE_HASH_MISMATCH:${path}`);
    }
    files.set(path, { bytes, type: meta.type || inferMimeType(path), sha256: meta.sha256 ?? null });
  });

  const swMounted = preferServiceWorker ? await mountFilesInServiceWorker(manifest.id, files) : false;
  const blobUrls = new Map();
  const baseHref = typeof location !== 'undefined' ? location.href : 'https://tendril.local/';
  const baseUrl = swMounted ? new URL(`_tendril/private/${manifest.id}/`, baseHref).href : null;

  const urlFor = rawPath => {
    const path = normalizePath(rawPath);
    const entry = files.get(path);
    if (!entry) return null;
    if (swMounted && baseUrl) return new URL(path, baseUrl).href;
    if (!blobUrls.has(path) && typeof URL?.createObjectURL === 'function') {
      blobUrls.set(path, URL.createObjectURL(new Blob([entry.bytes], { type: entry.type })));
    }
    return blobUrls.get(path) ?? null;
  };

  return {
    treeId: manifest.id,
    mode: swMounted ? 'sw' : 'memory',
    baseUrl,
    files,
    list: () => [...files.keys()].sort(),
    readBytes: rawPath => files.get(normalizePath(rawPath))?.bytes ?? null,
    readText: rawPath => {
      const entry = files.get(normalizePath(rawPath));
      return entry ? new TextDecoder().decode(entry.bytes) : null;
    },
    urlFor,
    unmount() {
      if (swMounted) unmountFilesInServiceWorker(manifest.id);
      for (const url of blobUrls.values()) {
        try { URL.revokeObjectURL(url); } catch {}
      }
      blobUrls.clear();
    },
  };
}

/**
 * Load a Repo Tool's interactive UI module (`mount(container, ctx)`) from EITHER:
 *   1. An encrypted/public CAS bundle (`tool.viewRef`, verified against `tool.viewSha`), mounted via
 *      Service Worker `/_tendril/private/<sha>/view.mjs` or verified Blob ESM import (zero page republish!), OR
 *   2. A publication-bundled facet module (`tool.facetModule`, e.g. `facets/copy-editor.mjs`).
 */
export async function loadToolModule(session, tool, { runtime = typeof window !== 'undefined' ? window.tendril : null } = {}) {
  if (!tool || typeof tool.id !== 'string') throw Error('TOOL_DESCRIPTOR_REQUIRED');
  // A candidate can show a tool card, but cannot select executable bytes or forge the
  // publisher approval stored in ordinary application data. Ignore caller-supplied code fields.
  if (typeof session?.query !== 'function') throw Error('TOOL_VERIFIED_DESCRIPTOR_REQUIRED');
  // The hub view rests on this device's own writes the service has not taken yet (`status.pendingOperations`):
  // they are in its fold, and no revision says so. Count them either side of the read; a count that is no
  // whole number, or a revision that names no evidence (`evidence`), is no basis to run code.
  const unsentBefore = session.status?.pendingOperations;
  const verified = await session.query('hubView', null);
  const unsentAfter = session.status?.pendingOperations;
  const counted = [unsentBefore, unsentAfter].every(count => Number.isSafeInteger(count) && count >= 0)
    && typeof verified?.revision?.evidence === 'string';
  let verifiedHub = null;
  if (verified?.stale !== true && counted && unsentBefore === 0 && unsentAfter === 0) {
    verifiedHub = verified.value;
  } else if (
    verified?.stale !== true
    && counted
    && typeof session.queryFinal === 'function'
  ) {
    // Pending offline writes on another topic (e.g. a tool draft) leave unsent writes in the fold even when
    // `hub` already has a verified final prefix on disk. Read only the finalized prefix so offline reloads
    // work without ever trusting provisional tool descriptors.
    const finalized = await session.queryFinal('hub', { query: 'hubView', arguments: null });
    if (finalized?.kind === 'final') verifiedHub = finalized.value;
  }
  if (!verifiedHub) throw Error('TOOL_VERIFIED_DESCRIPTOR_REQUIRED');
  tool = verifiedHub?.tools?.find(item => item.id === tool.id);
  if (!tool) throw Error('This tool is still syncing. Its view will open after it has been checked.');
  if (tool.executableApproved !== true) throw Error('A page publisher must sync this tool before its view can run.');

  if (tool.viewRef && session?.content?.get) {
    const bytes = await fetchContentBytes(session, tool.viewRef);
    const actualSha = await sha256Hex(bytes);
    if (actualSha !== tool.viewSha) {
      throw Error(`TOOL_MODULE_HASH_MISMATCH:${tool.id}`);
    }
    const mountId = HEX64.test(actualSha) ? actualSha : await sha256Hex(bytes);
    const swMounted = await mountFilesInServiceWorker(mountId, new Map([['view.mjs', { bytes, type: 'text/javascript; charset=utf-8' }]]));
    let modUrl;
    let revoke = null;
    if (swMounted && typeof location !== 'undefined') {
      modUrl = new URL(`_tendril/private/${mountId}/view.mjs`, location.href).href;
    } else {
      modUrl = URL.createObjectURL(new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (bytes)], { type: 'text/javascript; charset=utf-8' }));
      revoke = () => { try { URL.revokeObjectURL(modUrl); } catch {} };
    }
    try {
      const mod = await import(/* @vite-ignore */ modUrl);
      if (typeof mod?.mount !== 'function') throw Error(`TOOL_MODULE_MISSING_MOUNT:${tool.id}`);
      return {
        tool,
        mod,
        source: swMounted ? 'cas-sw' : 'cas-blob',
        dispose() {
          if (swMounted) unmountFilesInServiceWorker(mountId);
          revoke?.();
        },
      };
    } catch (err) {
      if (swMounted) unmountFilesInServiceWorker(mountId);
      revoke?.();
      throw err;
    }
  }

  if (tool.facetModule) {
    const assetUrl = typeof runtime?.publication?.assetUrl === 'function'
      ? runtime.publication.assetUrl(tool.facetModule)
      : new URL(tool.facetModule, typeof location !== 'undefined' ? location.href : import.meta.url).href;
    if (typeof location !== 'undefined' && new URL(assetUrl, location.href).origin !== location.origin) throw Error('TOOL_FACET_ORIGIN_INVALID');
    const mod = await import(/* @vite-ignore */ assetUrl);
    if (typeof mod?.mount !== 'function') throw Error(`TOOL_MODULE_MISSING_MOUNT:${tool.id}`);
    return { tool, mod, source: 'publication', dispose() {} };
  }

  throw Error(`TOOL_VIEW_NOT_CONFIGURED:${tool.id}`);
}

const opUuid = prefix => `${prefix}-${globalThis.crypto.randomUUID()}`;

/**
 * Composable Chronolog bridge passed into every mounted Repo Tool (`ctx.bridge`).
 *
 * Allows any tool module to read and write its own dynamically-bound Chronolog topic (`tool/<id>`)
 * AND atomically notify a targeted `@handle` in Project Hub chat (`submitAndNotify`) without
 * editing `project-hub/domain.mjs` or spinning up a separate workspace/inbox.
 * @param {any} session
 * @param {{ toolId?: any, topic?: string, defaultRoom?: string, defaultTargetHandle?: any }} [options]
 */
export function createToolSessionBridge(session, {
  toolId,
  topic = `tool/${toolId}`,
  defaultRoom = 'main',
  defaultTargetHandle = null,
} = {}) {
  if (!session) throw Error('TOOL_BRIDGE_SESSION_REQUIRED');
  if (!toolId) throw Error('TOOL_BRIDGE_ID_REQUIRED');

  /**
   * @param {any} updates
   * @param {{ operationId?: any }} [options]
   */
  const submitUpdates = (updates, { operationId } = {}) => {
    const id = operationId ?? opUuid(`tool-${toolId}`);
    if (typeof session.submit === 'function') {
      return session.submit({ updates, operationId: id });
    }
    throw Error('SESSION_SUBMIT_REQUIRED');
  };

  const query = async (arg = null) => {
    const view = await session.readView();
    try {
      return await view.query(topic, arg);
    } finally {
      await view.release?.();
    }
  };

  /**
   * @param {any} input
   * @param {{ operationId?: any }} [options]
   */
  const submit = (input, { operationId } = {}) =>
    submitUpdates([{ topic, input }], { operationId });

  /**
   * Atomically commit a tool topic update AND post a structured notification message to chat
   * targeting only `toHandles` (so Claude Code, Codex, Antigravity, or `tendril hub wait`
   * wake the exact responsible agent with a clickable deep link back into this tool).
   * @param {any} input
   * @param {{ text?: any, room?: any, toHandles?: any, data?: any, channel?: any, operationId?: any }} [options]
   */
  const submitAndNotify = (input, {
    text,
    room = defaultRoom,
    toHandles = defaultTargetHandle ? [defaultTargetHandle] : [],
    data = null,
    channel,
    operationId,
  } = {}) => {
    const cleanHandles = [...new Set((toHandles ?? []).map(h => String(h).replace(/^@/, '').toLowerCase()).filter(Boolean))];
    const effectiveChannel = channel ?? (room === 'agents' ? 'agents' : 'chat');
    const msgInput = {
      channel: effectiveChannel,
      ...(room && room !== 'main' ? { room } : {}),
      to: cleanHandles.includes('*') ? ['*'] : [],
      ...(cleanHandles.length ? { toHandles: cleanHandles } : {}),
      text: String(text ?? `Updated ${toolId}`).slice(0, 8000),
      ...(data !== null && data !== undefined ? { data: typeof data === 'string' ? data : JSON.stringify(data) } : {}),
    };
    const route = session.definition?.commands?.agentMessage;
    if (!route) throw Error('CHAT_COMMAND_UNDECLARED');
    return submitUpdates([{ topic, input }, applicationCommand(route, msgInput)], { operationId });
  };

  /**
   * @param {any} action
   * @param {Record<string, any>} [payload]
   * @param {{ targetMachine?: any, operationId?: any }} [options]
   */
  const requestHostAction = (action, payload = {}, { targetMachine, operationId } = {}) => {
    const actionId = opUuid(`tool-${toolId}`);
    const body = { ...payload, tool: toolId, action };
    return session.command('requestHostAction', {
      id: actionId,
      kind: 'tool_action',
      ...(targetMachine ? { targetMachine } : {}),
      payloadJson: JSON.stringify(body),
    }, { operationId: operationId ?? actionId });
  };

  const subscribe = (listener, arg = null) => {
    const abort = new AbortController();
    let lastJson = null;
    let running = false;
    let dirty = false;
    const poll = async () => {
      if (abort.signal.aborted) return;
      if (running) { dirty = true; return; }
      running = true;
      try {
        do {
          dirty = false;
          const value = await query(arg);
          const nextJson = JSON.stringify(value);
          if (nextJson !== lastJson) {
            lastJson = nextJson;
            listener(value);
          }
        } while (dirty && !abort.signal.aborted);
      } catch { /* topic may not be bound yet or transient read error */ }
      finally { running = false; }
    };
    void poll();
    if (typeof session.onChange === 'function') {
      const off = session.onChange(() => { void poll(); });
      abort.signal.addEventListener('abort', () => off(), { once: true });
    } else if (typeof session.changes === 'function') {
      void (async () => {
        try { for await (const _ of session.changes({ signal: abort.signal })) await poll(); } catch {}
      })();
    }
    return () => abort.abort();
  };

  return Object.freeze({
    toolId,
    topic,
    query,
    submit,
    submitAndNotify,
    requestHostAction,
    subscribe,
    mountAssetTree: (manifestOrRef, opts) => mountAssetTree(session, manifestOrRef, opts),
    publishAssetTree: (files, opts) => publishAssetTree(session, files, opts),
  });
}
