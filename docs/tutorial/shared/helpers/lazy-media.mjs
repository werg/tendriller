// Media and attachments on the page log, over the session's `content`. A put stores the bytes on
// this device and on the page's log service (private content as ciphertext), retried on every
// sync; reads come from this device first, then the log service. Where an item stands comes from
// the page owner's `content.*` extensions (`contentExtensions` in `@tendriller/core/log-admission`).

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

async function normalizeInputBytes(/** @type {unknown} */ input, fallbackType = 'application/octet-stream') {
  if (input instanceof Uint8Array) return { bytes: input, mediaType: fallbackType, name: null };
  if (ArrayBuffer.isView(input)) {
    return { bytes: new Uint8Array(input.buffer, input.byteOffset, input.byteLength), mediaType: fallbackType, name: null };
  }
  if (input instanceof ArrayBuffer) return { bytes: new Uint8Array(input), mediaType: fallbackType, name: null };
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return {
      bytes: new Uint8Array(await input.arrayBuffer()),
      mediaType: input.type || fallbackType,
      name: 'name' in input && typeof input.name === 'string' && input.name ? input.name : null,
    };
  }
  throw Object.assign(new TypeError('Expected Uint8Array, ArrayBuffer, Blob, or File'), { code: 'MEDIA_INPUT_INVALID' });
}

/** @typedef {import('@chronolog/peer-session').LogApplicationSession} LogApplicationSession */
/** @typedef {LogApplicationSession['content']} SessionContent */
/**
 * A session, or a page's attachment, as far as media uses it; what it lacks is checked at use.
 * @typedef {object} MediaSession
 * @property {Partial<SessionContent>} [content]
 * @property {{ call(method: string, args: unknown[]): Promise<unknown> }} [extensions]
 */
/** What a put answers: keep it in app state. @typedef {{ v: 1, visibility: 'public' | 'private', mediaType: string, bytes: number, name?: string, ref: Awaited<ReturnType<SessionContent['put']>> }} MediaRef */
/** A `MediaRef`, a raw blob reference, or a 64-hex SHA-256 hash. @typedef {MediaRef | Awaited<ReturnType<SessionContent['put']>> | string} MediaTarget */

/**
 * Store media bytes on the page log (`session.content.put`): on this device now, on the log
 * service at the next sync. Without `visibility` or `group` it is as open as the page. Returns a compact JSON-serializable `MediaRef` safe to keep in app state.
 * @param {MediaSession | null | undefined} session
 * @param {Uint8Array | ArrayBufferView | ArrayBuffer | Blob} input
 * @param {{ visibility?: 'public' | 'private', deduplicate?: boolean, mediaType?: string, name?: string, pin?: boolean, group?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<Readonly<MediaRef>>}
 */
export async function putMedia(session, input, {
  visibility,
  deduplicate = true,
  mediaType,
  name,
  pin = false,
  group,
  signal,
} = {}) {
  if (typeof session?.content?.put !== 'function') {
    throw Object.assign(new Error('Session does not expose session.content.put'), { code: 'CONTENT_UNSUPPORTED' });
  }
  const normalized = await normalizeInputBytes(input, mediaType ?? 'application/octet-stream');
  const effectiveType = mediaType || normalized.mediaType || 'application/octet-stream';
  const effectiveName = name ?? normalized.name ?? undefined;
  const ref = await session.content.put(/** @type {Parameters<SessionContent['put']>[0]} */ (normalized.bytes), {
    ...(visibility ? { visibility } : {}),
    ...(group ? { group } : {}),
    deduplicate,
    mediaType: effectiveType,
    ...(signal ? { signal } : {}),
  });
  if (pin && typeof session.content.pin === 'function') {
    await session.content.pin(ref);
  }
  return Object.freeze({
    v: 1,
    // A public reference says so; a private one names the key epoch that sealed it instead
    visibility: 'visibility' in ref ? ref.visibility : 'private',
    mediaType: effectiveType,
    bytes: normalized.bytes.byteLength,
    ...(effectiveName ? { name: effectiveName } : {}),
    ref,
  });
}

const targetOf = (/** @type {MediaTarget} */ mediaRefOrTarget) => {
  const ref = /** @type {Partial<MediaRef>} */ (mediaRefOrTarget);
  return /** @type {Exclude<MediaTarget, MediaRef>} */ (ref?.v === 1 && ref.ref ? ref.ref : mediaRefOrTarget);
};

/** A page session's `content.*` extensions. @typedef {Required<Pick<MediaSession, 'extensions'>>} ExtensionSession */

/**
 * Where a `MediaRef` stands on the page log: `available`, `saved-locally` (upload waiting),
 * `storage-full`, `access-required` or `unconfirmed` (the owner's `content.status`).
 *
 * @param {MediaSession} session
 * @param {MediaTarget} mediaRefOrTarget
 * @returns {Promise<string>}
 */
export async function mediaStatus(session, mediaRefOrTarget) {
  try { return /** @type {string} */ (await /** @type {ExtensionSession} */ (session).extensions.call('content.status', [targetOf(mediaRefOrTarget)])); }
  catch { return 'unconfirmed'; }
}

/**
 * Sync with the page log now, so waiting uploads go again; answers the item's new status.
 * @param {MediaSession} session
 * @param {MediaTarget} mediaRefOrTarget
 */
export async function retryMedia(session, mediaRefOrTarget) {
  return /** @type {ExtensionSession} */ (session).extensions.call('content.retry', [targetOf(mediaRefOrTarget)]);
}

/**
 * Stop keeping a media item on this device (after the app removed its reference).
 * @param {MediaSession} session
 * @param {MediaTarget} mediaRefOrTarget
 */
export async function releaseMedia(session, mediaRefOrTarget) {
  return /** @type {ExtensionSession} */ (session).extensions.call('content.release', [targetOf(mediaRefOrTarget)]);
}

/**
 * Pin a media reference in the local content cache so LRU pruning never evicts it (in-process sessions; attached owners keep their own cache policy).
 * @param {{ content: Pick<SessionContent, 'pin'> }} session
 * @param {MediaTarget} mediaRefOrTarget
 */
export function pinMedia(session, mediaRefOrTarget) {
  return session.content.pin(targetOf(mediaRefOrTarget));
}

/**
 * Unpin a previously pinned media reference.
 * @param {{ content: Pick<SessionContent, 'unpin'> }} session
 * @param {MediaTarget} mediaRefOrTarget
 */
export function unpinMedia(session, mediaRefOrTarget) {
  return session.content.unpin(targetOf(mediaRefOrTarget));
}

/**
 * Resolve a `MediaRef`, raw `BlobReference`, or 64-hex SHA-256 hash into verified bytes,
 * from this device first and from the page's log service on a miss.
 * @param {MediaSession | null | undefined} session
 * @param {MediaTarget} mediaRefOrTarget
 * @param {{ signal?: AbortSignal, cache?: boolean }} [options]
 */
export async function getMediaBytes(session, mediaRefOrTarget, { signal, cache = true } = {}) {
  if (typeof session?.content?.get !== 'function') {
    throw Object.assign(new Error('Session does not expose unified session.content.get'), { code: 'CONTENT_UNSUPPORTED' });
  }
  const target = targetOf(mediaRefOrTarget);
  if (!target || (typeof target === 'string' && !HEX_SHA256.test(target))) {
    throw Object.assign(new Error('Invalid media reference or SHA-256 hash'), { code: 'MEDIA_REF_INVALID' });
  }
  return session.content.get(target, {
    cache,
    ...(signal ? { signal } : {}),
  });
}

function mediaCacheKey(/** @type {MediaTarget} */ mediaRef) {
  const whole = /** @type {Partial<MediaRef>} */ (mediaRef);
  const ref = /** @type {{ hash?: string, id?: string } | string} */ (whole?.v === 1 ? whole.ref : mediaRef);
  if (typeof ref === 'string') return ref;
  if (ref && typeof ref === 'object') return String(ref.hash ?? ref.id ?? JSON.stringify(ref));
  return String(ref);
}

/**
 * Run `load` once, when `element` comes within `rootMargin` of the screen: a list renders every
 * card, and each card fetches its media only when someone scrolls to it. Without
 * IntersectionObserver it loads at once. Returns `stop()`.
 *
 * @param {Element | null | undefined} element
 * @param {() => unknown} load
 * @param {{ rootMargin?: string }} [options]
 */
export function whenNearScreen(element, load, { rootMargin = '200px' } = {}) {
  let done = false;
  const run = () => { if (done) return; done = true; void Promise.resolve().then(load).catch(() => {}); };
  if (typeof IntersectionObserver !== 'function' || !element) { run(); return () => {}; }
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); run(); }
  }, { rootMargin });
  observer.observe(element);
  return () => { done = true; observer.disconnect(); };
}

/**
 * Managed LRU cache of `blob:` ObjectURLs backed by lazy `getMediaBytes`, ensuring
 * ObjectURLs are deterministically revoked on eviction or component teardown.
 *
 * @param {MediaSession | null | undefined} session
 * @param {{ maxEntries?: number }} [options]
 */
export function createMediaUrlCache(session, { maxEntries = 64 } = {}) {
  const cap = Math.max(1, Math.min(512, Number(maxEntries) || 64));
  const urls = /** @type {Map<string, string>} */ (new Map());
  const inflight = /** @type {Map<string, Promise<string | null>>} */ (new Map());
  let closed = false;

  const revokeUrl = (/** @type {string} */ url) => {
    try { URL.revokeObjectURL(url); } catch {}
  };

  /**
   * @param {MediaTarget} mediaRef
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<string | null>} a `blob:` URL, or null when no one has the bytes
   */
  async function resolve(mediaRef, { signal } = {}) {
    if (closed) throw Object.assign(new Error('Media cache closed'), { code: 'MEDIA_CACHE_CLOSED' });
    const key = mediaCacheKey(mediaRef);
    const existing = urls.get(key);
    if (existing) {
      urls.delete(key);
      urls.set(key, existing);
      return existing;
    }
    const loading = inflight.get(key);
    if (loading) return loading;
    const promise = (async () => {
      const bytes = await getMediaBytes(session, mediaRef, { signal });
      if (bytes === null || closed) return null;
      const typed = /** @type {{ mediaType?: string, ref?: { mediaType?: string } }} */ (mediaRef);
      const mime = typed?.mediaType || typed?.ref?.mediaType || 'application/octet-stream';
      const url = URL.createObjectURL(new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (bytes)], { type: mime }));
      if (closed) { revokeUrl(url); return null; }
      while (urls.size >= cap) {
        const oldestKey = /** @type {string} a full cache has a first */ (urls.keys().next().value);
        const oldestUrl = urls.get(oldestKey);
        urls.delete(oldestKey);
        if (oldestUrl) revokeUrl(oldestUrl);
      }
      urls.set(key, url);
      return url;
    })().finally(() => { inflight.delete(key); });
    inflight.set(key, promise);
    return promise;
  }

  function clear() {
    for (const url of urls.values()) revokeUrl(url);
    urls.clear();
  }

  return Object.freeze({
    resolve,
    size: () => urls.size,
    clear,
    destroy() { closed = true; clear(); },
  });
}

/**
 * Lightweight accessible attachment/media gallery widget using `putMedia` and `createMediaUrlCache`.
 * @param {{ root?: Element | null, session?: MediaSession | null, refs?: readonly MediaRef[], onUpload?: (ref: Readonly<MediaRef>) => unknown, onRemove?: (ref: MediaRef) => unknown, accept?: string, visibility?: 'public' | 'private' }} [options]
 */
export function mountMediaGallery({
  root,
  session,
  refs = [],
  onUpload,
  onRemove,
  accept = 'image/*,application/pdf,audio/*,text/plain',
  visibility,
} = {}) {
  if (!root || !session) return { update() {}, destroy() {} };
  const page = session;
  const cache = createMediaUrlCache(session);
  const wrap = document.createElement('section');
  wrap.className = 'tm-gallery';
  const controls = document.createElement('div');
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  controls.append(input);
  wrap.append(controls, status, list);
  root.append(wrap);

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    status.textContent = `Storing ${file.name} locally (${Math.ceil(file.size / 1024)} KiB)…`;
    try {
      const mediaRef = await putMedia(session, file, { visibility, name: file.name, mediaType: file.type || 'application/octet-stream' });
      status.textContent = `Saved ${file.name} on this device.`;
      await onUpload?.(mediaRef);
    } catch (err) {
      status.textContent = `Upload failed: ${/** @type {Error} */ (err)?.message ?? String(err)}`;
    } finally {
      input.value = '';
    }
  });

  let revision = 0;
  const timers = /** @type {Set<ReturnType<typeof setTimeout>>} */ (new Set());
  function stopStatusUpdates() {
    revision++;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
  async function render(/** @type {readonly MediaRef[] | null | undefined} */ nextRefs) {
    stopStatusUpdates();
    const currentRevision = revision;
    const items = Array.isArray(nextRefs) ? nextRefs : [];
    const frag = document.createDocumentFragment();
    for (const ref of items) {
      const card = document.createElement('article');
      const title = document.createElement('strong');
      title.textContent = ref.name || mediaCacheKey(ref).slice(0, 16);
      const meta = document.createElement('small');
      meta.textContent = ` · ${ref.visibility === 'private' ? 'Encrypted' : 'Public'} · ${Math.ceil((ref.bytes ?? 0) / 1024)} KiB`;
      {
        const size = Math.ceil((ref.bytes ?? 0) / 1024);
        const label = /** @type {Record<string, string>} */ ({ 'storage-full': 'Page storage is full · saved on this device', 'access-required': 'Upload needs write access · saved on this device', available: 'Ready for your other devices', 'saved-locally': 'Saved on this device · upload pending', unconfirmed: 'Availability unconfirmed' });
        const retry = document.createElement('button');
        retry.type = 'button'; retry.textContent = 'Retry upload'; retry.hidden = true;
        retry.onclick = async () => {
          retry.disabled = true;
          try { await retryMedia(page, ref); await refresh(); }
          catch (error) { status.textContent = /** @type {Error} */ (error).message; }
          finally { retry.disabled = false; }
        };
        card.append(retry);
        async function refresh(delay = 1000) {
          const value = await mediaStatus(page, ref);
          if (currentRevision !== revision) return;
          meta.textContent = ` · ${label[value] ?? label.unconfirmed} · ${size} KiB`;
          retry.hidden = value !== 'storage-full' && value !== 'access-required';
          if (value === 'saved-locally' || !retry.hidden) {
            const timer = setTimeout(() => {
              timers.delete(timer);
              void refresh(Math.min(60000, delay * 2));
            }, delay);
            timers.add(timer);
          }
        }
        void refresh();
      }
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.textContent = 'Load';
      const preview = document.createElement('div');
      loadBtn.onclick = async () => {
        loadBtn.disabled = true;
        loadBtn.textContent = 'Loading…';
        try {
          const url = await cache.resolve(ref);
          if (!url) { preview.textContent = 'Not on this device or the page host yet.'; return; }
          if (String(ref.mediaType ?? '').startsWith('image/')) {
            const img = document.createElement('img');
            img.src = url;
            img.alt = ref.name || 'Attachment';
            img.style.maxWidth = '100%';
            preview.replaceChildren(img);
          } else {
            const a = document.createElement('a');
            a.href = url;
            a.download = ref.name || 'attachment';
            a.textContent = `Download ${ref.name || 'attachment'}`;
            preview.replaceChildren(a);
          }
          loadBtn.hidden = true;
        } catch (err) {
          preview.textContent = /** @type {Error} */ (err)?.message ?? String(err);
          loadBtn.disabled = false;
          loadBtn.textContent = 'Retry';
        }
      };
      card.append(title, meta, loadBtn);
      if (typeof onRemove === 'function') {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = 'Remove';
        rm.onclick = async () => {
          rm.disabled = true;
          try {
            await onRemove(ref);
            await releaseMedia(page, ref).catch(() => {});
          } catch (error) { status.textContent = /** @type {Error} */ (error).message; }
          finally { rm.disabled = false; }
        };
        card.append(rm);
      }
      card.append(preview);
      frag.append(card);
    }
    list.replaceChildren(frag);
  }

  void render(refs);
  return Object.freeze({
    element: wrap,
    update: render,
    destroy() { stopStatusUpdates(); cache.destroy(); wrap.remove(); },
  });
}
