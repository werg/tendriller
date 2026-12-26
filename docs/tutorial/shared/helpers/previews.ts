// Previews: a small picture an author signs into a write (a window's thumbnail), at most 16 KiB.
// It is an observation, never state: replicas fold the write without it. A reader lists previews
// without fetching anything and reads one (a single content node) only while it shows it.
//
//   const previews = sessionPreviews(session);
//   const preview = previewOfWrite(previews, 'wm', point.id);   // the write that saved the point
//   const stop = showPreview(img, preview, { read: previews.read, shown: () => view.visible });
//
// Writers attach one with `previewAttachment(canvas)` or the bytes an app hands back on save.

import type { LogApplicationSession, LogPreview } from '@chronolog/peer-session';

/** The most bytes a preview may have: one content leaf. */
export const PREVIEW_MAX_BYTES = 16 * 1024;

/** A preview a write carries: what reading and showing one needs, and whose write it is. */
export type Preview = Pick<LogPreview, 'ref' | 'mediaType'> & Partial<LogPreview>;
export type PreviewListOptions = NonNullable<Parameters<LogApplicationSession['previews']['list']>[1]>;
export interface SessionPreviews {
  list(topic: string, options?: PreviewListOptions): Promise<readonly Preview[]>;
  read(preview: Preview): Promise<Uint8Array | null>;
}

/**
 * The previews `session` offers: its own (`session.previews`, Chronolog's API), else the page
 * Worker's read-only methods (`previews.list`, `previews.read`), else none.
 */
export function sessionPreviews(
  session: {
    previews?: Partial<LogApplicationSession['previews']>;
    extensions?: { call(method: string, args: unknown[]): Promise<unknown> };
  } | null | undefined,
): SessionPreviews {
  const own = session?.previews;
  if (typeof own?.list === 'function' && typeof own?.read === 'function') {
    const { list, read } = own as LogApplicationSession['previews'];
    return {
      list: (topic, options) => Promise.resolve(list.call(own, topic, options) ?? []),
      read: (preview) => read.call(own, preview as Parameters<typeof read>[0]),
    };
  }
  const call = session?.extensions?.call?.bind(session.extensions);
  if (!call) return { list: async () => [], read: async () => null };
  return {
    list: (topic, options = {}) => call('previews.list', [topic, options]).then((list) => (Array.isArray(list) ? (list as Preview[]) : []), () => []),
    read: (preview) => call('previews.read', [preview]).then((bytes) => (bytes instanceof Uint8Array ? bytes : bytes ? new Uint8Array(bytes as ArrayBuffer) : null), () => null),
  };
}

/**
 * The preview signed into the write whose fact id is `factId` (a Desktop point's `factId`, which
 * its reducer takes from `tx.factId`; an operation id is not a fact id), or null.
 */
export async function previewOfWrite(
  previews: Pick<SessionPreviews, 'list'>,
  topic: string,
  factId: unknown,
): Promise<Preview | null> {
  if (typeof factId !== 'string' || !factId) return null;
  const list = await previews.list(topic);
  return list.findLast?.((p) => p.factId === factId) ?? [...list].reverse().find((p) => p.factId === factId) ?? null;
}

/**
 * Show `preview` in `img`, reading its bytes the first time `shown()` is true, and again only
 * for another preview. Call `refresh()` when visibility may have changed. Nothing is read while
 * hidden. Returns `{ refresh, set(preview), stop }`; `stop` revokes the picture's URL.
 */
export function showPreview(
  img: HTMLImageElement,
  preview: Preview | null | undefined,
  {
    read,
    shown = () => true,
    onShown = () => {},
  }: { read: SessionPreviews['read']; shown?: () => boolean; onShown?: (preview: Preview) => unknown },
) {
  let current: Preview | null = preview ?? null;
  let loaded: string | null = null;
  let url: string | null = null;
  let reading: string | null = null;
  let stopped = false;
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
    void Promise.resolve(read(want)).then((bytes) => {
      if (reading === want.ref) reading = null;
      if (stopped || current !== want || !bytes || bytes.byteLength > PREVIEW_MAX_BYTES) return;
      clear();
      loaded = want.ref;
      url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: want.mediaType }));
      img.src = url;
      img.hidden = false;
      onShown(want);
    }, () => { if (reading === want.ref) reading = null; });
  };
  refresh();
  return {
    refresh,
    set(next: Preview | null | undefined) {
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
 */
export async function previewAttachment(
  canvas: HTMLCanvasElement | null | undefined,
  { width = 192, maxBytes = PREVIEW_MAX_BYTES, document = globalThis.document }: { width?: number; maxBytes?: number; document?: Document } = {},
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mediaType: string } | null> {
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
      const blob = await new Promise<Blob | null>((resolve) => small.toBlob(resolve, 'image/webp', quality));
      if (!blob) continue;
      if (blob.size <= maxBytes) return { bytes: new Uint8Array(await blob.arrayBuffer()), mediaType: blob.type || 'image/webp' };
    }
  }
  return null;
}

/** `{ bytes, mediaType }` an app returned on save, if it is a usable preview. */
export function validPreview(input: unknown): { bytes: Uint8Array; mediaType: string } | null {
  const value = input as { bytes?: unknown; mediaType?: unknown } | null | undefined;
  const bytes = value?.bytes instanceof Uint8Array ? value.bytes : value?.bytes instanceof ArrayBuffer ? new Uint8Array(value.bytes) : null;
  if (!bytes || bytes.byteLength < 1 || bytes.byteLength > PREVIEW_MAX_BYTES) return null;
  if (typeof value?.mediaType !== 'string' || !/^image\/[a-z0-9.+-]{1,64}$/u.test(value.mediaType)) return null;
  return { bytes, mediaType: value.mediaType };
}
