/**
 * Retina Canvas2D display-list renderer & coalesced semantic input dispatcher
 * for `chronolog-canvas/v1` and `v2` Wasm apps.
 */

export type CanvasPoint = [number, number];
export interface LineOp { op: 'line'; x1: number; y1: number; x2: number; y2: number; color?: string; width?: number; }
export interface CircleOp { op: 'circle'; x: number; y: number; r?: number; color?: string; label?: string; }
export interface RectOp { op: 'rect'; x: number; y: number; w: number; h: number; color?: string; fill?: string; stroke?: string; width?: number; }
export interface PolylineOp { op: 'polyline'; points: CanvasPoint[]; color?: string; width?: number; }
export interface RoundRectOp { op: 'roundRect'; x: number; y: number; w: number; h: number; r?: number; color?: string; fill?: string; stroke?: string; width?: number; label?: string; size?: number; textColor?: string; }
export interface ArrowOp { op: 'arrow'; x1: number; y1: number; x2: number; y2: number; curved?: boolean; color?: string; width?: number; label?: string; }
export interface PathOp { op: 'path'; points: CanvasPoint[]; closed?: boolean; fill?: string; color?: string; width?: number; }
export interface BitmapOp { op: 'bitmap'; x?: number; y?: number; w: number; h: number; scale?: number; encoding: string; palette: string[]; data: string; }
export interface TextOp { op: 'text'; x: number; y: number; text?: string; color?: string; size?: number; }
/** One entry of an app's display list. */
export type CanvasOp = LineOp | CircleOp | RectOp | PolylineOp | RoundRectOp | ArrowOp | PathOp | BitmapOp | TextOp;
/** A `chronolog-canvas` frame. */
export interface CanvasFrame { format?: string; width?: number; height?: number; bg?: string; grid?: boolean; ops?: readonly CanvasOp[]; step?: number; count?: number; }
/** A shape being drawn, not yet sent. */
export type CanvasGhost = { color?: string } & (
  | { type: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { type: 'rect'; x: number; y: number; w: number; h: number }
  | { type: 'circle'; x: number; y: number; r: number }
  | { type: 'polyline'; points: CanvasPoint[] }
);
/** What a drawing tool or a toolbar button asks of the app. */
export type CanvasAction =
  | { type: 'undo' | 'clear' }
  | { type: 'line'; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
  | { type: 'polyline'; points: CanvasPoint[]; color: string; width: number }
  | { type: 'circle'; x: number; y: number; r: number; color: string; label: string }
  | { type: 'rect'; x: number; y: number; w: number; h: number; color: string };
export interface CanvasCursor { x: number; y: number; color?: string; }
export interface RemoteCursor { label?: string | null; cursor: CanvasCursor; at: number; }
export interface RemoteDraft { label?: string | null; overlay: CanvasGhost; at: number; }
/** A step of the frame history. */
export interface CanvasHistoryEntry { frame: CanvasFrame | null; step: number; checkpointRoot?: string | null; label?: string | null; }

const PALETTE = ['#f59e0b', '#22d3ee', '#34d399', '#fb7185', '#a78bfa', '#f8fafc'];

const MAX_RLE_BYTES = 131_072;

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

type Draw2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
interface BitmapSurface {
  surface: OffscreenCanvas | HTMLCanvasElement;
  target: Draw2D;
  pixels: ImageData;
}
interface StaticLayer {
  surface: OffscreenCanvas;
  ctx: OffscreenCanvasRenderingContext2D;
  frame: CanvasFrame;
  w: number;
  h: number;
  dpr: number;
}

const bitmapSurfaceCache = new Map<string, BitmapSurface>();
const staticLayerCache = new WeakMap<HTMLCanvasElement, StaticLayer>();

/**
 * @param op a `bitmap` op, checked here
 */
export function decodeRle1Bitmap(op: unknown): { width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> } {
  const { w, h, palette, encoding, data } = (op ?? {}) as { w?: unknown; h?: unknown; palette?: unknown; encoding?: unknown; data?: unknown };
  if (encoding !== 'rle1') throw Error('Expected bitmap encoding rle1');
  if (![w, h].every((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 1024)) {
    throw Error('Bitmap width and height must be integers from 1 to 1024');
  }
  const width = w as number;
  const height = h as number;
  if (!Array.isArray(palette) || palette.length < 1 || palette.length > 256) {
    throw Error('Bitmap palette must have 1 to 256 colors');
  }
  const packedColors = new Uint32Array(palette.length);
  for (let i = 0; i < palette.length; i++) {
    const color = palette[i] as unknown;
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(color)) {
      throw Error('Bitmap palette colors must use #rrggbb or #rrggbbaa');
    }
    const r = parseInt(color.slice(1, 3), 16);
    const g = parseInt(color.slice(3, 5), 16);
    const b = parseInt(color.slice(5, 7), 16);
    const a = color.length === 9 ? parseInt(color.slice(7, 9), 16) : 255;
    packedColors[i] = IS_LITTLE_ENDIAN
      ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
      : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
  }
  if (typeof data !== 'string') throw Error('Bitmap data must be base64');
  if (data.length > 4 * Math.ceil(MAX_RLE_BYTES / 3)) throw Error('Bitmap data exceeds 128 KiB');
  const payload = data.replace(/={1,2}$/, '');
  const padding = data.length - payload.length;
  if (/[^A-Za-z0-9+/]/.test(payload) || payload.length % 4 === 1 ||
      (padding && (data.length % 4 || payload.length % 4 < 2))) {
    throw Error('Invalid bitmap base64 data');
  }
  const byteLength = Math.floor(payload.length * 3 / 4);
  if (byteLength > MAX_RLE_BYTES) throw Error('Bitmap data exceeds 128 KiB');
  if (byteLength % 2) throw Error('Truncated bitmap RLE pair');

  const bytes = typeof Uint8Array.fromBase64 === 'function'
    ? Uint8Array.fromBase64(data)
    : typeof Buffer !== 'undefined'
      ? Buffer.from(data, 'base64')
      : Uint8Array.from(atob(data), char => char.charCodeAt(0));
  const pixelCount = width * height;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  const u32 = new Uint32Array(rgba.buffer);
  let px = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    const count = bytes[i] ?? 0;
    const idx = bytes[i + 1] ?? 0;
    if (!count) throw Error('Bitmap RLE count must be at least 1');
    if (idx >= packedColors.length) throw Error('Bitmap RLE palette index is out of bounds');
    const end = px + count;
    if (end > pixelCount) throw Error('Bitmap RLE contains too many pixels');
    u32.fill(packedColors[idx] ?? 0, px, end);
    px = end;
  }
  if (px !== pixelCount) throw Error('Bitmap RLE contains too few pixels');
  return { width, height, rgba };
}

function bitmapScale(op: BitmapOp): number {
  const { scale } = op;
  return typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 1;
}

function getBitmapSurface(width: number, height: number): BitmapSurface | null {
  const key = `${width}x${height}`;
  const cached = bitmapSurfaceCache.get(key);
  if (cached) return cached;
  const surface = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(width, height)
    : globalThis.document?.createElement('canvas');
  if (!surface) return null;
  surface.width = width;
  surface.height = height;
  const target = surface.getContext?.('2d');
  if (!target?.putImageData) return null;
  const pixels = typeof ImageData === 'function'
    ? new ImageData(width, height)
    : target.createImageData?.(width, height);
  if (!pixels) return null;
  const entry: BitmapSurface = { surface, target, pixels };
  if (bitmapSurfaceCache.size > 16) bitmapSurfaceCache.clear();
  bitmapSurfaceCache.set(key, entry);
  return entry;
}

function drawBitmap(ctx: Draw2D, op: BitmapOp): void {
  let bitmap: ReturnType<typeof decodeRle1Bitmap>;
  try {
    bitmap = decodeRle1Bitmap(op);
  } catch {
    // A malformed frame op should not prevent the rest of the display list from drawing.
    return;
  }
  const { width, height, rgba } = bitmap;
  const x = op.x ?? 0;
  const y = op.y ?? 0;
  const scale = bitmapScale(op);
  if (typeof ctx.drawImage === 'function') {
    const cached = getBitmapSurface(width, height);
    if (cached) {
      cached.pixels.data.set(rgba);
      cached.target.putImageData(cached.pixels, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(cached.surface, x, y, width * scale, height * scale);
      return;
    }
  }
  // Also works on minimal Canvas2D implementations without an image buffer.
  for (let i = 0; i < rgba.length; i += 4) {
    if (!rgba[i + 3]) continue;
    ctx.fillStyle = `rgba(${rgba[i]},${rgba[i + 1]},${rgba[i + 2]},${(rgba[i + 3] ?? 0) / 255})`;
    const pixel = i / 4;
    ctx.fillRect(x + (pixel % width) * scale, y + Math.floor(pixel / width) * scale, scale, scale);
  }
}

function roundedPath(ctx: Draw2D, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    const corners: [number, number, number, number][] = [
      [x + w, y, x + w, y + h],
      [x + w, y + h, x, y + h],
      [x, y + h, x, y],
      [x, y, x + w, y],
    ];
    for (const [cx, cy, nx, ny] of corners) {
      if (ctx.arcTo && r) ctx.arcTo(cx, cy, nx, ny, r);
      else ctx.lineTo(cx, cy);
    }
    ctx.closePath();
  }
}

function centeredLabel(ctx: Draw2D, label: string, x: number, y: number, size: number, color: string, pill = false): void {
  ctx.save();
  ctx.font = `${size}px ui-monospace, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (pill) {
    const w = (ctx.measureText?.(label).width ?? label.length * size * 0.6) + 12;
    roundedPath(ctx, x - w / 2, y - size / 2 - 3, w, size + 6, 6);
    ctx.fillStyle = '#0d1017';
    ctx.fill();
  }
  ctx.fillStyle = color;
  ctx.fillText(label, x, y);
  ctx.restore();
}

function drawArrow(ctx: Draw2D, op: ArrowOp): void {
  const { x1, y1, x2, y2 } = op;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (!dx && !dy) return;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const cx = mx - dy / 4;
  const cy = my + dx / 4;
  const curved = op.curved && typeof ctx.quadraticCurveTo === 'function';
  const angle = Math.atan2(curved ? y2 - cy : dy, curved ? x2 - cx : dx);
  const color = op.color || '#f59e0b';
  const width = op.width || 2;
  const size = Math.max(8, width * 3);
  const bx = x2 - Math.cos(angle) * size;
  const by = y2 - Math.sin(angle) * size;
  const sx = Math.sin(angle) * size * 0.45;
  const sy = Math.cos(angle) * size * 0.45;

  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  if (curved) ctx.quadraticCurveTo(cx, cy, x2, y2);
  else ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(bx + sx, by - sy);
  ctx.lineTo(bx - sx, by + sy);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  if (op.label) {
    centeredLabel(ctx, op.label, curved ? (mx + cx) / 2 : mx,
      curved ? (my + cy) / 2 : my, 11, '#f8fafc', true);
  }
}

function drawSceneOp(ctx: Draw2D, op: CanvasOp): void {
  if (op.op === 'line') {
    ctx.strokeStyle = op.color || '#f59e0b';
    ctx.lineWidth = op.width || 3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(op.x1, op.y1);
    ctx.lineTo(op.x2, op.y2);
    ctx.stroke();
  } else if (op.op === 'circle') {
    ctx.beginPath();
    ctx.arc(op.x, op.y, op.r || 12, 0, Math.PI * 2);
    ctx.fillStyle = `${op.color || '#34d399'}33`;
    ctx.fill();
    ctx.strokeStyle = op.color || '#34d399';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    if (op.label) {
      ctx.fillStyle = '#f8fafc';
      ctx.font = '11px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(op.label, op.x, op.y + 4);
    }
  } else if (op.op === 'rect') {
    ctx.fillStyle = op.fill || `${op.color || '#22d3ee'}26`;
    ctx.fillRect(op.x, op.y, op.w, op.h);
    ctx.strokeStyle = op.stroke || op.color || '#22d3ee';
    ctx.lineWidth = op.width || 2;
    ctx.strokeRect(op.x, op.y, op.w, op.h);
  } else if (op.op === 'polyline' && Array.isArray(op.points) && op.points.length >= 2) {
    ctx.strokeStyle = op.color || '#f59e0b';
    ctx.lineWidth = op.width || 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    const first = op.points[0]!;
    ctx.moveTo(first[0], first[1]);
    for (let i = 1; i < op.points.length; i++) {
      const pt = op.points[i]!;
      ctx.lineTo(pt[0], pt[1]);
    }
    ctx.stroke();
  } else if (op.op === 'roundRect') {
    roundedPath(ctx, op.x, op.y, op.w, op.h, op.r ?? 8);
    const color = op.color || '#22d3ee';
    ctx.fillStyle = op.fill || `${color}26`;
    ctx.fill();
    ctx.strokeStyle = op.stroke || color;
    ctx.lineWidth = op.width || 2;
    ctx.stroke();
    if (op.label) {
      centeredLabel(ctx, op.label, op.x + op.w / 2, op.y + op.h / 2,
        op.size || 13, op.textColor || '#f8fafc');
    }
  } else if (op.op === 'arrow') {
    drawArrow(ctx, op);
  } else if (op.op === 'path' && Array.isArray(op.points) && op.points.length >= 2) {
    ctx.beginPath();
    ctx.moveTo(...op.points[0]!);
    for (const [x, y] of op.points.slice(1)) ctx.lineTo(x, y);
    if (op.closed) ctx.closePath();
    if (op.fill) {
      ctx.fillStyle = op.fill;
      ctx.fill();
    }
    ctx.strokeStyle = op.color || '#f59e0b';
    ctx.lineWidth = op.width || 3;
    ctx.stroke();
  } else if (op.op === 'bitmap') {
    drawBitmap(ctx, op);
  } else if (op.op === 'text') {
    ctx.fillStyle = op.color || '#e2e8f0';
    ctx.font = `${op.size || 13}px ui-monospace, monospace`;
    ctx.textAlign = 'left';
    ctx.fillText(op.text || '', op.x, op.y);
  }
}

function drawStaticFrame(ctx: Draw2D, frame: CanvasFrame | null | undefined, w: number, h: number): void {
  ctx.fillStyle = frame?.bg || '#0d1017';
  ctx.fillRect(0, 0, w, h);

  const ops = frame?.ops ?? [];
  const fullBleed = ops.some(op => {
    if (op.op !== 'bitmap') return false;
    const x = op.x ?? 0;
    const y = op.y ?? 0;
    const scale = bitmapScale(op);
    return x <= 0 && y <= 0 && x + op.w * scale >= w && y + op.h * scale >= h;
  });
  if (frame?.grid !== false && !fullBleed) {
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 20; x < w; x += 20) {
      ctx.moveTo(x, 0); ctx.lineTo(x, h);
    }
    for (let y = 20; y < h; y += 20) {
      ctx.moveTo(0, y); ctx.lineTo(w, y);
    }
    ctx.stroke();
  }

  for (const op of ops) drawSceneOp(ctx, op);
}

function getStaticLayer(canvas: HTMLCanvasElement, frame: CanvasFrame, w: number, h: number, dpr: number): OffscreenCanvas | null {
  if (typeof OffscreenCanvas !== 'function') return null;
  const entry = staticLayerCache.get(canvas);
  if (entry && entry.frame === frame && entry.w === w && entry.h === h && entry.dpr === dpr) {
    return entry.surface;
  }
  const pw = w * dpr;
  const ph = h * dpr;
  let surface = entry?.surface;
  let offCtx: OffscreenCanvasRenderingContext2D | undefined = entry?.ctx;
  if (!surface || surface.width !== pw || surface.height !== ph || !offCtx) {
    surface = new OffscreenCanvas(pw, ph);
    const created = surface.getContext?.('2d') ?? null;
    if (!created || typeof created.save !== 'function' || typeof created.scale !== 'function' || typeof created.fillRect !== 'function') {
      return null;
    }
    offCtx = created;
  }
  offCtx.save();
  offCtx.scale(dpr, dpr);
  drawStaticFrame(offCtx, frame, w, h);
  offCtx.restore();
  staticLayerCache.set(canvas, { surface, ctx: offCtx, frame, w, h, dpr });
  return surface;
}

function drawGhostOverlay(ctx: Draw2D, ghost: CanvasGhost, label: string | null = null): void {
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = ghost.color || '#f59e0b';
  ctx.lineWidth = 2;
  let tagX: number | null = null;
  let tagY: number | null = null;
  if (ghost.type === 'line') {
    ctx.beginPath(); ctx.moveTo(ghost.x1, ghost.y1); ctx.lineTo(ghost.x2, ghost.y2); ctx.stroke();
    tagX = ghost.x2; tagY = ghost.y2;
  } else if (ghost.type === 'rect') {
    ctx.strokeRect(ghost.x, ghost.y, ghost.w, ghost.h);
    tagX = ghost.x + ghost.w; tagY = ghost.y;
  } else if (ghost.type === 'circle') {
    ctx.beginPath(); ctx.arc(ghost.x, ghost.y, ghost.r, 0, Math.PI * 2); ctx.stroke();
    tagX = ghost.x + ghost.r; tagY = ghost.y;
  } else if (ghost.type === 'polyline' && ghost.points?.length >= 2) {
    ctx.beginPath();
    const first = ghost.points[0]!;
    ctx.moveTo(first[0], first[1]);
    for (let i = 1; i < ghost.points.length; i++) {
      const pt = ghost.points[i]!;
      ctx.lineTo(pt[0], pt[1]);
    }
    ctx.stroke();
    const last = ghost.points[ghost.points.length - 1]!;
    tagX = last[0]; tagY = last[1];
  }
  if (label && tagX !== null && tagY !== null) {
    ctx.setLineDash([]);
    ctx.font = '10.5px ui-monospace, monospace';
    const text = `⚡ ${String(label).slice(0, 12)}`;
    const tw = (ctx.measureText?.(text).width ?? text.length * 6.5) + 8;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fillRect(tagX + 6, tagY - 14, tw, 15);
    ctx.fillStyle = ghost.color || '#f59e0b';
    ctx.fillText(text, tagX + 10, tagY - 3);
  }
  ctx.restore();
}

const cursorLifetime = 8000;

/**
 * @param remoteCursors expired entries are dropped from it
 * @param remoteDrafts expired entries are dropped from it
 */
export function drawDisplayList(
  canvas: HTMLCanvasElement,
  frame: CanvasFrame | null | undefined,
  ghost: CanvasGhost | null = null,
  remoteCursors: Map<string, RemoteCursor> | null = null,
  pendingOps: readonly CanvasOp[] | null = null,
  remoteDrafts: Map<string, RemoteDraft> | null = null,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = frame?.width || 640;
  const h = frame?.height || 360;
  const dpr = Math.min(2, globalThis.window?.devicePixelRatio || 1);
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  ctx.save();
  ctx.scale(dpr, dpr);
  const hasOverlay = Boolean(ghost) || (pendingOps && pendingOps.length > 0) || (remoteCursors && remoteCursors.size > 0) || (remoteDrafts && remoteDrafts.size > 0);
  const cachedLayer = hasOverlay && frame && typeof ctx.drawImage === 'function'
    ? getStaticLayer(canvas, frame, w, h, dpr)
    : null;
  if (cachedLayer) {
    ctx.drawImage(cachedLayer, 0, 0, w, h);
  } else {
    drawStaticFrame(ctx, frame, w, h);
  }

  if (pendingOps && pendingOps.length > 0) {
    ctx.save();
    for (const op of pendingOps) drawSceneOp(ctx, op);
    ctx.restore();
  }

  if (remoteDrafts && remoteDrafts.size > 0) {
    const now = Date.now();
    for (const [id, entry] of remoteDrafts.entries()) {
      if (!entry?.overlay || now - entry.at > 4_000) { remoteDrafts.delete(id); continue; }
      drawGhostOverlay(ctx, entry.overlay, entry.label || 'peer');
    }
  }

  if (ghost) {
    drawGhostOverlay(ctx, ghost);
  }
  if (remoteCursors && remoteCursors.size > 0) {
    const now = Date.now();
    for (const [id, entry] of remoteCursors.entries()) {
      if (!entry?.cursor || now - entry.at >= cursorLifetime) { remoteCursors.delete(id); continue; }
      const { x, y, color: c = '#22d3ee' } = entry.cursor;
      ctx.save();
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(x, y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = '11px ui-monospace, monospace';
      const label = String(entry.label || 'peer').slice(0, 14);
      const tw = ctx.measureText(label).width + 8;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.fillRect(x + 7, y - 14, tw, 16);
      ctx.fillStyle = c;
      ctx.fillText(label, x + 11, y - 2);
      ctx.restore();
    }
  }
  ctx.restore();
}

function button(label: string, handler: () => unknown): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.onclick = handler;
  return element;
}

export interface CanvasAppViewOptions {
  /** A returned promise that rejects takes the optimistic shape back. */
  onAction?: (action: CanvasAction) => unknown;
  onCursor?: ((cursor: CanvasCursor | null) => unknown) | null;
  onDraftOverlay?: ((overlay: CanvasGhost | null) => unknown) | null;
  authorLabel?: string;
}

// Drawing tools: pen, line, rectangle and circle, with undo and clear.
export function createCanvasAppView(
  container: HTMLElement,
  { onAction, onCursor = null, onDraftOverlay = null, authorLabel = 'peer' }: CanvasAppViewOptions = {},
) {
  let tool = 'pen';
  let history: CanvasHistoryEntry[] = [];
  let preview: CanvasHistoryEntry | null = null;
  let onFork: ((entry: CanvasHistoryEntry) => unknown) | undefined;
  let liveStep = 0;
  let color = PALETTE[0]!;
  let currentFrame: CanvasFrame | null | undefined = null;
  let dragStart: { x: number; y: number } | null = null;
  let freehandPts: CanvasPoint[] = [];
  let ghost: CanvasGhost | null = null;
  let pendingOps: { step: number; op: CanvasOp }[] = [];
  let rafId: number | null = null;
  const remoteCursors = new Map<string, RemoteCursor>();
  // One deadline per view. A moving pointer updates its stamp without
  // creating a new timer per packet. An idle view still clears stale ink.
  let cursorTimer: ReturnType<typeof setTimeout> | undefined;
  function expireCursors() {
    cursorTimer = undefined;
    const now = Date.now();
    let next = Infinity;
    for (const [id, entry] of remoteCursors) {
      const remaining = entry.at + cursorLifetime - now;
      if (remaining <= 0) remoteCursors.delete(id);
      else next = Math.min(next, remaining);
    }
    if (next !== Infinity) cursorTimer = setTimeout(expireCursors, next);
    scheduleRender();
  }
  const remoteDrafts = new Map<string, RemoteDraft>();

  const wrap = document.createElement('div');
  wrap.className = 'canvas-app';

  const bar = document.createElement('div');
  bar.className = 'canvas-toolbar';

  const metaEl = document.createElement('span');
  metaEl.className = 'canvas-meta';
  metaEl.textContent = '0 shapes';

  const send = (action: CanvasAction) => onAction?.(action);
  const actionButton = (label: string, type: 'undo' | 'clear') => button(label, () => void send({ type }));

  const tools = ['pen', 'line', 'rect', 'circle'];
  const toolBtns = tools.map(t => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = t;
    btn.className = t === tool ? 'on' : '';
    btn.onclick = () => {
      tool = t;
      ghost = null;
      render();
      toolBtns.forEach(b => b.classList.toggle('on', b.textContent === t));
    };
    return btn;
  });
  const swatches = PALETTE.map(c => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `swatch${c === color ? ' on' : ''}`;
    btn.style.background = c;
    btn.title = c;
    btn.onclick = () => {
      color = c;
      swatches.forEach(s => s.classList.toggle('on', s === btn));
    };
    return btn;
  });
  bar.append(...toolBtns, ...swatches);
  bar.append(actionButton('Undo', 'undo'), actionButton('Clear', 'clear'), metaEl);

  const canvas = document.createElement('canvas');
  canvas.className = 'canvas-surface';
  canvas.style.width = '100%';
  canvas.style.aspectRatio = '16 / 9';

  const scrubber = document.createElement('div');
  scrubber.className = 'canvas-toolbar canvas-scrubber';
  scrubber.hidden = true;
  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0';
  range.step = '1';
  range.setAttribute('aria-label', 'Frame history');
  range.style.flex = '1 1 7rem';
  const stepLabel = document.createElement('span');
  stepLabel.className = 'canvas-meta';
  const liveBtn = button('Live', () => selectPreview(null));
  const forkBtn = button('Fork from Here', () => {
    if (preview) void onFork?.(preview);
  });
  scrubber.append(range, stepLabel, liveBtn, forkBtn);

  function render() {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    const frame = preview ? preview.frame : currentFrame;
    const overlays = preview || !pendingOps.length ? null : pendingOps.map(item => item.op);
    drawDisplayList(canvas, frame, preview ? null : ghost, preview ? null : remoteCursors, overlays, preview ? null : remoteDrafts);
  }

  function scheduleRender() {
    if (typeof requestAnimationFrame !== 'function') {
      render();
      return;
    }
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      render();
    });
  }

  function optimisticOpFor(action: CanvasAction | null): CanvasOp | null {
    if (!action) return null;
    if (action.type === 'line') return { op: 'line', x1: action.x1, y1: action.y1, x2: action.x2, y2: action.y2, color: action.color, width: action.width };
    if (action.type === 'polyline') return { op: 'polyline', points: action.points, color: action.color, width: action.width };
    if (action.type === 'circle') return { op: 'circle', x: action.x, y: action.y, r: action.r ?? 28, color: action.color || '#34d399', label: action.label };
    if (action.type === 'rect') return { op: 'rect', x: action.x, y: action.y, w: action.w, h: action.h, color: action.color };
    return null;
  }

  function renderScrubber() {
    scrubber.hidden = history.length <= 1;
    // The toolbar's flex style can otherwise override the hidden attribute.
    scrubber.style.display = scrubber.hidden ? 'none' : '';
    range.max = String(Math.max(0, history.length - 1));
    range.value = String(preview ? history.indexOf(preview) : Math.max(0, history.length - 1));
    stepLabel.textContent = preview
      ? `Step ${preview.step}${preview.label ? ` · ${preview.label}` : ''}`
      : `Live · Step ${liveStep}`;
    liveBtn.disabled = !preview;
    forkBtn.disabled = !preview || !onFork;
    bar.inert = Boolean(preview);
  }

  function selectPreview(entry: CanvasHistoryEntry | null) {
    preview = entry;
    dragStart = null;
    freehandPts = [];
    ghost = null;
    onDraftOverlay?.(null);
    renderScrubber();
    render();
  }

  range.oninput = () => selectPreview(history[Number(range.value)] ?? null);

  const toCoords = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const w = currentFrame?.width || 640;
    const h = currentFrame?.height || 360;
    const x = ((event.clientX - rect.left) / rect.width) * w;
    const y = ((event.clientY - rect.top) / rect.height) * h;
    return {
      x: Math.max(0, Math.min(w, Math.round(x))),
      y: Math.max(0, Math.min(h, Math.round(y))),
    };
  };

  canvas.addEventListener('pointerdown', event => {
    if (preview || event.button > 0) return;
    canvas.setPointerCapture?.(event.pointerId);
    dragStart = toCoords(event);
    freehandPts = [[dragStart.x, dragStart.y]];
    ghost = null;
  });

  canvas.addEventListener('pointermove', event => {
    if (preview) return;
    const p = toCoords(event);
    onCursor?.({ x: p.x, y: p.y, color });
    if (!dragStart) return;
    if (tool === 'pen') {
      const prev = freehandPts[freehandPts.length - 1];
      if (!prev || Math.hypot(p.x - prev[0], p.y - prev[1]) >= 4) {
        if (freehandPts.length < 48) freehandPts.push([p.x, p.y]);
      }
      ghost = { type: 'polyline', points: freehandPts, color };
    } else if (tool === 'line') {
      ghost = { type: 'line', x1: dragStart.x, y1: dragStart.y, x2: p.x, y2: p.y, color };
    } else if (tool === 'rect') {
      ghost = {
        type: 'rect',
        x: Math.min(dragStart.x, p.x),
        y: Math.min(dragStart.y, p.y),
        w: Math.max(8, Math.abs(p.x - dragStart.x)),
        h: Math.max(8, Math.abs(p.y - dragStart.y)),
        color,
      };
    } else if (tool === 'circle') {
      const r = Math.max(10, Math.round(Math.hypot(p.x - dragStart.x, p.y - dragStart.y)));
      ghost = { type: 'circle', x: dragStart.x, y: dragStart.y, r, color };
    }
    onDraftOverlay?.(ghost);
    scheduleRender();
  });

  canvas.addEventListener('pointerleave', () => onCursor?.(null));

  canvas.addEventListener('pointercancel', () => {
    dragStart = null;
    freehandPts = [];
    ghost = null;
    onDraftOverlay?.(null);
    scheduleRender();
  });

  canvas.addEventListener('pointerup', event => {
    if (!dragStart || preview) return;
    const p = toCoords(event);
    const start = dragStart;
    const pts = freehandPts;
    dragStart = null;
    freehandPts = [];
    ghost = null;
    onDraftOverlay?.(null);
    let action: CanvasAction | null = null;
    if (tool === 'pen') {
      action = pts.length >= 2
        ? { type: 'polyline', points: pts, color, width: 3 }
        : { type: 'circle', x: start.x, y: start.y, r: 8, color, label: authorLabel.slice(0, 6) };
    } else if (tool === 'line') {
      const moved = Math.hypot(p.x - start.x, p.y - start.y);
      action = moved < 4
        ? { type: 'circle', x: start.x, y: start.y, r: 16, color, label: authorLabel.slice(0, 6) }
        : { type: 'line', x1: start.x, y1: start.y, x2: p.x, y2: p.y, color, width: 4 };
    } else if (tool === 'circle') {
      const r = Math.max(14, Math.round(Math.hypot(p.x - start.x, p.y - start.y)));
      action = { type: 'circle', x: start.x, y: start.y, r, color, label: authorLabel.slice(0, 6) };
    } else {
      action = {
        type: 'rect',
        x: Math.min(start.x, p.x),
        y: Math.min(start.y, p.y),
        w: Math.max(24, Math.abs(p.x - start.x)),
        h: Math.max(20, Math.abs(p.y - start.y)),
        color,
      };
    }
    const optOp = optimisticOpFor(action);
    const pendingEntry = optOp ? { step: liveStep, op: optOp } : null;
    if (pendingEntry) {
      pendingOps.push(pendingEntry);
      if (pendingOps.length > 16) pendingOps.shift();
    }
    render();
    const settled = send(action) as Partial<Promise<unknown>> | null | undefined;
    if (pendingEntry && settled && typeof settled.then === 'function') {
      void (settled as Promise<unknown>).catch(() => {
        const idx = pendingOps.indexOf(pendingEntry);
        if (idx >= 0) {
          pendingOps.splice(idx, 1);
          scheduleRender();
        }
      });
    }
  });

  wrap.append(bar, canvas, scrubber);
  container.replaceChildren(wrap);

  return {
    canvas,
    setRemoteCursor(from: string, label: string | null | undefined, cursor: CanvasCursor | null | undefined) {
      if (!cursor) remoteCursors.delete(from);
      else {
        remoteCursors.set(from, { label, cursor, at: Date.now() });
        cursorTimer ??= setTimeout(expireCursors, cursorLifetime);
      }
      scheduleRender();
    },
    setRemoteDraft(from: string, label: string | null | undefined, overlay: CanvasGhost | null | undefined) {
      if (!overlay) remoteDrafts.delete(from);
      else remoteDrafts.set(from, { label, overlay, at: Date.now() });
      scheduleRender();
    },
    /**
     * @param input the process's frame
     */
    update(input: object | null | undefined, proc?: { step?: number } | null) {
      const frame = input as CanvasFrame | null | undefined;
      const nextStep = frame?.step ?? proc?.step ?? 0;
      if (pendingOps.length && (nextStep !== liveStep || (frame && frame !== currentFrame))) {
        pendingOps = pendingOps.filter(item => item.step >= nextStep && frame === currentFrame);
      }
      currentFrame = frame;
      liveStep = nextStep;
      render();
      renderScrubber();
      const count = frame?.count ?? 0;
      const step = liveStep;
      metaEl.textContent = `${count} shape${count === 1 ? '' : 's'} · step ${step}`;
    },
    setHistory(
      entries: readonly CanvasHistoryEntry[],
      options: { onFork?: (entry: CanvasHistoryEntry) => unknown } = {},
    ) {
      history = entries.slice();
      onFork = options.onFork;
      const previous = preview;
      const match = history.length > 1 && previous
        ? history.find(entry => entry === previous ||
          (entry.step === previous.step && entry.checkpointRoot === previous.checkpointRoot))
        : null;
      if (match || previous) selectPreview(match || null);
      else renderScrubber();
    },
    destroy() {
      clearTimeout(cursorTimer);
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingOps = [];
    },
  };
}
