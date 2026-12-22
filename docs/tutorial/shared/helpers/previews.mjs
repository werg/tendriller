// Previews: a small picture an author signs into a write (a window's thumbnail), at most 16 KiB.
// It is an observation, never state: replicas fold the write without it. A reader lists previews
// without fetching anything and reads one (a single content node) only while it shows it.
//
//   const previews = sessionPreviews(session);
//   const preview = previewOfWrite(previews, 'wm', point.id);   // the write that saved the point
//   const stop = showPreview(img, preview, { read: previews.read, shown: () => view.visible });
//
// Writers attach one with `previewAttachment(canvas)` or the bytes an app hands back on save.

/** The most bytes a preview may have: one content leaf. */
export const PREVIEW_MAX_BYTES = 16 * 1024;

/** A preview a write carries: what reading and showing one needs, and whose write it is. @typedef {Pick<import('@chronolog/peer-session').LogPreview, 'ref' | 'mediaType'> & Partial<import('@chronolog/peer-session').LogPreview>} Preview */
/** @typedef {NonNullable<Parameters<import('@chronolog/peer-session').LogApplicationSession['previews']['list']>[1]>} PreviewListOptions */
/** @typedef {{ list(topic: string, options?: PreviewListOptions): Promise<readonly Preview[]>, read(preview: Preview): Promise<Uint8Array | null> }} SessionPreviews */

/**
 * The previews `session` offers: its own (`session.previews`, Chronolog's API), else the page
 * Worker's read-only methods (`previews.list`, `previews.read`), else none.
 *
 * @param {{ previews?: Partial<import('@chronolog/peer-session').LogApplicationSession['previews']>, extensions?: { call(method: string, args: unknown[]): Promise<unknown> } } | null | undefined} session
 * @returns {SessionPreviews}
 */
export function sessionPreviews(session) {
  const own = session?.previews;
  if (typeof own?.list === 'function' && typeof own?.read === 'function') {
    const { list, read } = /** @type {import('@chronolog/peer-session').LogApplicationSession['previews']} */ (own);
    return { list: (topic, options) => Promise.resolve(list.call(own, topic, options) ?? []), read: preview => read.call(own, /** @type {Parameters<typeof read>[0]} */ (preview)) };
  }
  const call = session?.extensions?.call?.bind(session.extensions);
  if (!call) return { list: async () => [], read: async () => null };
  return {
    list: (topic, options = {}) => call('previews.list', [topic, options]).then(list => (Array.isArray(list) ? /** @type {Preview[]} */ (list) : []), () => []),
    read: preview => call('previews.read', [preview]).then(bytes => (bytes instanceof Uint8Array ? bytes : bytes ? new Uint8Array(/** @type {ArrayBuffer} */ (bytes)) : null), () => null),
  };
}

/**
 * The preview signed into the write whose fact id is `factId` (a Desktop point's `factId`, which
 * its reducer takes from `tx.factId`; an operation id is not a fact id), or null.
 *
 * @param {Pick<SessionPreviews, 'list'>} previews
 * @param {string} topic
 * @param {unknown} factId
 */
export async function previewOfWrite(previews, topic, factId) {
  if (typeof factId !== 'string' || !factId) return null;
  const list = await previews.list(topic);
  return list.findLast?.(p => p.factId === factId) ?? [...list].reverse().find(p => p.factId === factId) ?? null;
}

/**
 * Show `preview` in `img`, reading its bytes the first time `shown()` is true, and again only
 * for another preview. Call `refresh()` when visibility may have changed. Nothing is read while
 * hidden. Returns `{ refresh, set(preview), stop }`; `stop` revokes the picture's URL.
 * @param {HTMLImageElement} img
 * @param {Preview | null | undefined} preview
 * @param {{ read: SessionPreviews['read'], shown?: () => boolean, onShown?: (preview: Preview) => unknown }} options
 */
export function showPreview(img, preview, { read, shown = () => true, onShown = () => {} }) {
  let current = preview ?? null, loaded = /** @type {string | null} */ (null), url = /** @type {string | null} */ (null), reading = /** @type {string | null} */ (null), stopped = false;
  const clear = () => {
    if (url) { try { URL.revokeObjectURL(url); } catch { /* already gone */ } }
    url = null;
    img.removeAttribute?.('src');
    img.hidden = true;
  };
  const refresh = () => {
    if (stopped || !current || !shown() || loaded === current.ref || reading === current.ref) return;
    const want = current;
    reading = want.ref;
    void Promise.resolve(read(want)).then(bytes => {
      if (reading === want.ref) reading = null;
      if (stopped || current !== want || !bytes || bytes.byteLength > PREVIEW_MAX_BYTES) return;
      clear();
      loaded = want.ref;
      url = URL.createObjectURL(new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (bytes)], { type: want.mediaType }));
      img.src = url;
      img.hidden = false;
      onShown(want);
    }, () => { if (reading === want.ref) reading = null; });
  };
  refresh();
  return {
    refresh,
    set(/** @type {Preview | null | undefined} */ next) {
      if ((next?.ref ?? null) === (current?.ref ?? null)) return refresh();
      current = next ?? null;
      loaded = null;
      if (!current) clear();
      refresh();
    },
    stop() { stopped = true; clear(); },
  };
}

/**
 * A preview of `canvas` for a write: a scaled copy, WebP (else PNG), within 16 KiB. Null when the
 * canvas cannot be read or no size fits. `{ bytes, mediaType }` goes into the write's `preview`.
 *
 * @param {HTMLCanvasElement | null | undefined} canvas
 * @param {{ width?: number, maxBytes?: number, document?: Document }} [options]
 */
export async function previewAttachment(canvas, { width = 192, maxBytes = PREVIEW_MAX_BYTES, document = globalThis.document } = {}) {
  if (!canvas?.width || !canvas?.height || !document) return null;
  for (const scale of [1, 0.75, 0.5]) {
    const w = Math.max(1, Math.round(Math.min(width, canvas.width) * scale));
    const h = Math.max(1, Math.round(canvas.height * w / canvas.width));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const ctx = small.getContext('2d');
    if (!ctx) return null;
    try { ctx.drawImage(canvas, 0, 0, w, h); } catch { return null; }
    for (const quality of [0.7, 0.45]) {
      const blob = await /** @type {Promise<Blob | null>} */ (new Promise(resolve => small.toBlob(resolve, 'image/webp', quality)));
      if (!blob) continue;
      if (blob.size <= maxBytes) return { bytes: new Uint8Array(await blob.arrayBuffer()), mediaType: blob.type || 'image/webp' };
    }
  }
  return null;
}

/**
 * `{ bytes, mediaType }` an app returned on save, if it is a usable preview.
 * @param {unknown} input
 */
export function validPreview(input) {
  const value = /** @type {{ bytes?: unknown, mediaType?: unknown } | null | undefined} */ (input);
  const bytes = value?.bytes instanceof Uint8Array ? value.bytes : value?.bytes instanceof ArrayBuffer ? new Uint8Array(value.bytes) : null;
  if (!bytes || bytes.byteLength < 1 || bytes.byteLength > PREVIEW_MAX_BYTES) return null;
  if (typeof value?.mediaType !== 'string' || !/^image\/[a-z0-9.+-]{1,64}$/u.test(value.mediaType)) return null;
  return { bytes, mediaType: value.mediaType };
}
