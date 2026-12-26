// Media and attachments on the page log, over the session's `content`. A put stores the bytes on
// this device and on the page's log service (private content as ciphertext), retried on every
// sync; reads come from this device first, then the log service. Where an item stands comes from
// the page owner's `content.*` extensions (`contentExtensions` in `@tendriller/core/log-admission`).

import type { LogApplicationSession } from '@chronolog/peer-session';

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

async function normalizeInputBytes(
  input: unknown,
  fallbackType = 'application/octet-stream',
): Promise<{ bytes: Uint8Array; mediaType: string; name: string | null }> {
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

export type { LogApplicationSession };
export type SessionContent = LogApplicationSession['content'];

/**
 * A session, or a page's attachment, as far as media uses it; what it lacks is checked at use.
 */
export interface MediaSession {
  content?: Partial<SessionContent>;
  extensions?: { call(method: string, args: unknown[]): Promise<unknown> };
}

/** What a put answers: keep it in app state. */
export interface MediaRef {
  v: 1;
  visibility: 'public' | 'private';
  mediaType: string;
  bytes: number;
  name?: string;
  ref: Awaited<ReturnType<SessionContent['put']>>;
}

/** A `MediaRef`, a raw blob reference, or a 64-hex SHA-256 hash. */
export type MediaTarget = MediaRef | Awaited<ReturnType<SessionContent['put']>> | string;

/** A page session's `content.*` extensions. */
type ExtensionSession = Required<Pick<MediaSession, 'extensions'>>;

/**
 * Store media bytes on the page log (`session.content.put`): on this device now, on the log
 * service at the next sync. Without `visibility` or `group` it is as open as the page. Returns a compact JSON-serializable `MediaRef` safe to keep in app state.
 */
export async function putMedia(
  session: MediaSession | null | undefined,
  input: Uint8Array | ArrayBufferView | ArrayBuffer | Blob,
  {
    visibility,
    deduplicate = true,
    mediaType,
    name,
    pin = false,
    group,
    signal,
  }: {
    visibility?: 'public' | 'private';
    deduplicate?: boolean;
    mediaType?: string;
    name?: string;
    pin?: boolean;
    group?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Readonly<MediaRef>> {
  if (typeof session?.content?.put !== 'function') {
    throw Object.assign(new Error('Session does not expose session.content.put'), { code: 'CONTENT_UNSUPPORTED' });
  }
  const normalized = await normalizeInputBytes(input, mediaType ?? 'application/octet-stream');
  const effectiveType = mediaType || normalized.mediaType || 'application/octet-stream';
  const effectiveName = name ?? normalized.name ?? undefined;
  const ref = await session.content.put(normalized.bytes as Parameters<SessionContent['put']>[0], {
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

const targetOf = (mediaRefOrTarget: MediaTarget): Exclude<MediaTarget, MediaRef> => {
  const ref = mediaRefOrTarget as Partial<MediaRef>;
  return (ref?.v === 1 && ref.ref ? ref.ref : mediaRefOrTarget) as Exclude<MediaTarget, MediaRef>;
};

/**
 * Where a `MediaRef` stands on the page log: `available`, `saved-locally` (upload waiting),
 * `storage-full`, `access-required` or `unconfirmed` (the owner's `content.status`).
 */
export async function mediaStatus(session: MediaSession, mediaRefOrTarget: MediaTarget): Promise<string> {
  try { return (await (session as ExtensionSession).extensions.call('content.status', [targetOf(mediaRefOrTarget)])) as string; }
  catch { return 'unconfirmed'; }
}

/**
 * Sync with the page log now, so waiting uploads go again; answers the item's new status.
 */
export async function retryMedia(session: MediaSession, mediaRefOrTarget: MediaTarget): Promise<unknown> {
  return (session as ExtensionSession).extensions.call('content.retry', [targetOf(mediaRefOrTarget)]);
}

/**
 * Stop keeping a media item on this device (after the app removed its reference).
 */
export async function releaseMedia(session: MediaSession, mediaRefOrTarget: MediaTarget): Promise<unknown> {
  return (session as ExtensionSession).extensions.call('content.release', [targetOf(mediaRefOrTarget)]);
}

/**
 * Pin a media reference in the local content cache so LRU pruning never evicts it (in-process sessions; attached owners keep their own cache policy).
 */
export function pinMedia(session: { content: Pick<SessionContent, 'pin'> }, mediaRefOrTarget: MediaTarget) {
  return session.content.pin(targetOf(mediaRefOrTarget));
}

/**
 * Unpin a previously pinned media reference.
 */
export function unpinMedia(session: { content: Pick<SessionContent, 'unpin'> }, mediaRefOrTarget: MediaTarget) {
  return session.content.unpin(targetOf(mediaRefOrTarget));
}

/**
 * Resolve a `MediaRef`, raw `BlobReference`, or 64-hex SHA-256 hash into verified bytes,
 * from this device first and from the page's log service on a miss.
 */
export async function getMediaBytes(
  session: MediaSession | null | undefined,
  mediaRefOrTarget: MediaTarget,
  { signal, cache = true }: { signal?: AbortSignal; cache?: boolean } = {},
) {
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

function mediaCacheKey(mediaRef: MediaTarget): string {
  const whole = mediaRef as Partial<MediaRef>;
  const ref = (whole?.v === 1 ? whole.ref : mediaRef) as { hash?: string; id?: string } | string;
  if (typeof ref === 'string') return ref;
  if (ref && typeof ref === 'object') return String(ref.hash ?? ref.id ?? JSON.stringify(ref));
  return String(ref);
}

/**
 * Run `load` once, when `element` comes within `rootMargin` of the screen: a list renders every
 * card, and each card fetches its media only when someone scrolls to it. Without
 * IntersectionObserver it loads at once. Returns `stop()`.
 */
export function whenNearScreen(
  element: Element | null | undefined,
  load: () => unknown,
  { rootMargin = '200px' }: { rootMargin?: string } = {},
): () => void {
  let done = false;
  const run = (): void => { if (done) return; done = true; void Promise.resolve().then(load).catch(() => {}); };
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
 */
export function createMediaUrlCache(
  session: MediaSession | null | undefined,
  { maxEntries = 64 }: { maxEntries?: number } = {},
) {
  const cap = Math.max(1, Math.min(512, Number(maxEntries) || 64));
  const urls = new Map<string, string>();
  const inflight = new Map<string, Promise<string | null>>();
  let closed = false;

  const revokeUrl = (url: string): void => {
    try { URL.revokeObjectURL(url); } catch {}
  };

  /**
   * Resolves a `blob:` URL, or null when no one has the bytes.
   */
  async function resolve(mediaRef: MediaTarget, { signal }: { signal?: AbortSignal } = {}): Promise<string | null> {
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
    const promise = (async (): Promise<string | null> => {
      const bytes = await getMediaBytes(session, mediaRef, { signal });
      if (bytes === null || closed) return null;
      const typed = mediaRef as { mediaType?: string; ref?: { mediaType?: string } };
      const mime = typed?.mediaType || typed?.ref?.mediaType || 'application/octet-stream';
      const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
      if (closed) { revokeUrl(url); return null; }
      while (urls.size >= cap) {
        const oldestKey = urls.keys().next().value;
        if (oldestKey === undefined) break;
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

  function clear(): void {
    for (const url of urls.values()) revokeUrl(url);
    urls.clear();
  }

  return Object.freeze({
    resolve,
    size: (): number => urls.size,
    clear,
    destroy(): void { closed = true; clear(); },
  });
}

/**
 * Lightweight accessible attachment/media gallery widget using `putMedia` and `createMediaUrlCache`.
 */
export function mountMediaGallery({
  root,
  session,
  refs = [],
  onUpload,
  onRemove,
  accept = 'image/*,application/pdf,audio/*,text/plain',
  visibility,
}: {
  root?: Element | null;
  session?: MediaSession | null;
  refs?: readonly MediaRef[];
  onUpload?: (ref: Readonly<MediaRef>) => unknown;
  onRemove?: (ref: MediaRef) => unknown;
  accept?: string;
  visibility?: 'public' | 'private';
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
      status.textContent = `Upload failed: ${(err as Error)?.message ?? String(err)}`;
    } finally {
      input.value = '';
    }
  });

  let revision = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  function stopStatusUpdates(): void {
    revision++;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
  async function render(nextRefs: readonly MediaRef[] | null | undefined): Promise<void> {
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
        const label: Record<string, string> = {
          'storage-full': 'Page storage is full · saved on this device',
          'access-required': 'Upload needs write access · saved on this device',
          available: 'Ready for your other devices',
          'saved-locally': 'Saved on this device · upload pending',
          unconfirmed: 'Availability unconfirmed',
        };
        const retry = document.createElement('button');
        retry.type = 'button'; retry.textContent = 'Retry upload'; retry.hidden = true;
        retry.onclick = async () => {
          retry.disabled = true;
          try { await retryMedia(page, ref); await refresh(); }
          catch (error) { status.textContent = (error as Error).message; }
          finally { retry.disabled = false; }
        };
        card.append(retry);
        async function refresh(delay = 1000): Promise<void> {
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
          preview.textContent = (err as Error)?.message ?? String(err);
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
          } catch (error) { status.textContent = (error as Error).message; }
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
    destroy(): void { stopStatusUpdates(); cache.destroy(); wrap.remove(); },
  });
}
