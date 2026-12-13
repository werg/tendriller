/**
 * Retina Canvas2D display-list renderer & coalesced semantic input dispatcher
 * for `chronolog-canvas/v1` and `v2` Wasm apps (`canvas-paint`, `life-sim`, etc.).
 */

const PALETTE = ['#f59e0b', '#22d3ee', '#34d399', '#fb7185', '#a78bfa', '#f8fafc'];

const MAX_RLE_BYTES = 131_072;

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const bitmapSurfaceCache = new Map();
const staticLayerCache = new WeakMap();

export function decodeRle1Bitmap(op) {
  const { w, h, palette, encoding, data } = op ?? {};
  if (encoding !== 'rle1') throw Error('Expected bitmap encoding rle1');
  if (![w, h].every(n => Number.isInteger(n) && n >= 1 && n <= 1024)) {
    throw Error('Bitmap width and height must be integers from 1 to 1024');
  }
  if (!Array.isArray(palette) || palette.length < 1 || palette.length > 256) {
    throw Error('Bitmap palette must have 1 to 256 colors');
  }
  const packedColors = new Uint32Array(palette.length);
  for (let i = 0; i < palette.length; i++) {
    const color = palette[i];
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
  const pixelCount = w * h;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  const u32 = new Uint32Array(rgba.buffer);
  let px = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    const count = bytes[i];
    const idx = bytes[i + 1];
    if (!count) throw Error('Bitmap RLE count must be at least 1');
    if (idx >= packedColors.length) throw Error('Bitmap RLE palette index is out of bounds');
    const end = px + count;
    if (end > pixelCount) throw Error('Bitmap RLE contains too many pixels');
    u32.fill(packedColors[idx], px, end);
    px = end;
  }
  if (px !== pixelCount) throw Error('Bitmap RLE contains too few pixels');
  return { width: w, height: h, rgba };
}

function bitmapScale(op) {
  return Number.isFinite(op.scale) && op.scale > 0 ? op.scale : 1;
}

function getBitmapSurface(width, height) {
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
  const entry = { surface, target, pixels };
  if (bitmapSurfaceCache.size > 16) bitmapSurfaceCache.clear();
  bitmapSurfaceCache.set(key, entry);
  return entry;
}

function drawBitmap(ctx, op) {
  let bitmap;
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
    ctx.fillStyle = `rgba(${rgba[i]},${rgba[i + 1]},${rgba[i + 2]},${rgba[i + 3] / 255})`;
    const pixel = i / 4;
    ctx.fillRect(x + (pixel % width) * scale, y + Math.floor(pixel / width) * scale, scale, scale);
  }
}

function roundedPath(ctx, x, y, w, h, radius) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    const corners = [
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

function centeredLabel(ctx, label, x, y, size, color, pill = false) {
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

function drawArrow(ctx, op) {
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

function drawSceneOp(ctx, op) {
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
    ctx.moveTo(op.points[0][0], op.points[0][1]);
    for (let i = 1; i < op.points.length; i++) ctx.lineTo(op.points[i][0], op.points[i][1]);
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
    ctx.moveTo(...op.points[0]);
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

function drawStaticFrame(ctx, frame, w, h) {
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

function getStaticLayer(canvas, frame, w, h, dpr) {
  if (typeof OffscreenCanvas !== 'function') return null;
  let entry = staticLayerCache.get(canvas);
  if (entry && entry.frame === frame && entry.w === w && entry.h === h && entry.dpr === dpr) {
    return entry.surface;
  }
  const pw = w * dpr;
  const ph = h * dpr;
  let surface = entry?.surface;
  let offCtx = entry?.ctx;
  if (!surface || surface.width !== pw || surface.height !== ph) {
    surface = new OffscreenCanvas(pw, ph);
    offCtx = surface.getContext?.('2d');
    if (typeof offCtx?.save !== 'function' || typeof offCtx?.scale !== 'function' || typeof offCtx?.fillRect !== 'function') {
      return null;
    }
  }
  offCtx.save();
  offCtx.scale(dpr, dpr);
  drawStaticFrame(offCtx, frame, w, h);
  offCtx.restore();
  staticLayerCache.set(canvas, { surface, ctx: offCtx, frame, w, h, dpr });
  return surface;
}

function drawGhostOverlay(ctx, ghost, label = null) {
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = ghost.color || '#f59e0b';
  ctx.lineWidth = 2;
  let tagX = null;
  let tagY = null;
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
    ctx.moveTo(ghost.points[0][0], ghost.points[0][1]);
    for (let i = 1; i < ghost.points.length; i++) ctx.lineTo(ghost.points[i][0], ghost.points[i][1]);
    ctx.stroke();
    const last = ghost.points[ghost.points.length - 1];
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

export function drawDisplayList(canvas, frame, ghost = null, remoteCursors = null, pendingOps = null, remoteDrafts = null) {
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

function button(label, handler) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.onclick = handler;
  return element;
}

// The bundled Calc Grid v2 guest draws its grid at these logical coordinates
// and publishes only the selected cell's formula. A supplied layout takes precedence.
const calcLayout = {x:64,y:48,columns:8,rows:16,cellWidth:110,cellHeight:28};
const selectedFormula = (frame,cell) => frame?.selected === cell
  ? frame.selectedExpr ?? '' : frame?.cells?.[cell]?.expr ?? '';

function spreadsheetCell(frame, point) {
  const { columns = 8, rows = 12, x = 0, y = 0, cellWidth, cellHeight } = frame?.cellGrid ?? (frame?.app === 'calc-grid' ? calcLayout : {});
  const width = cellWidth ?? ((frame?.width || 640) - x) / columns;
  const height = cellHeight ?? ((frame?.height || 360) - y) / rows;
  let col = Math.floor((point.x - x) / width);
  const row = Math.floor((point.y - y) / height);
  if (!(col >= 0 && col < columns && row >= 0 && row < rows)) return null;
  let letters = '';
  for (col += 1; col > 0; col = Math.floor((col - 1) / 26)) {
    letters = String.fromCharCode(65 + (col - 1) % 26) + letters;
  }
  return letters + (row + 1);
}

export function createCanvasAppView(container, { appName = 'canvas-paint', onAction, onCursor = null, onDraftOverlay = null, authorLabel = 'peer' } = {}) {
  const isLife = appName === 'life-sim';
  const isCalc = appName === 'calc-grid';
  const isDiagram = appName === 'canvas-diagram';
  const isChip = appName === 'chip8';
  let tool = isDiagram ? 'box' : 'pen';
  let selectedCell = 'A1';
  let arrowStart = null;
  let history = [];
  let preview = null;
  let onFork;
  let liveStep = 0;
  let color = PALETTE[0];
  let currentFrame = null;
  let dragStart = null;
  let freehandPts = [];
  let ghost = null;
  let pendingOps = [];
  let rafId = null;
  let playing = false;
  let playTimer = null;
  const remoteCursors = new Map();
  // One deadline per view. A moving pointer updates its stamp without
  // creating a new timer per packet. An idle view still clears stale ink.
  let cursorTimer;
  function expireCursors() {
    cursorTimer = undefined;
    const now = Date.now();
    let next = Infinity;
    for (const [id,entry] of remoteCursors) {
      const remaining = entry.at + cursorLifetime - now;
      if (remaining <= 0) remoteCursors.delete(id);
      else next = Math.min(next,remaining);
    }
    if (next !== Infinity) cursorTimer = setTimeout(expireCursors,next);
    scheduleRender();
  }
  const remoteDrafts = new Map();

  const wrap = document.createElement('div');
  wrap.className = 'canvas-app';

  const bar = document.createElement('div');
  bar.className = 'canvas-toolbar';

  const metaEl = document.createElement('span');
  metaEl.className = 'canvas-meta';
  metaEl.textContent = isLife ? 'gen 0' : '0 shapes';

  const send = action => onAction?.(action);
  const actionButton = (label, type) => button(label, () => void send({ type }));
  const keypad = document.createElement('div');
  keypad.className = 'canvas-keypad';
  let cellBadge;
  let formula;
  let formulaDirty = false;
  let calcStatus, exportPath;
  const heldKeys = new Set();
  let chipQueue = Promise.resolve();
  let playStepPending = false;
  function chipActions(...actions) {
    const result = chipQueue.then(async () => {
      for (const action of actions) await send(action);
    });
    // Keep later inputs usable after a failed action.
    chipQueue = result.catch(error => console.error('CHIP-8 action failed', error));
    return chipQueue;
  }

  if (isLife || isChip) {
    const playBtn = button('▶ Play', () => {
      playing = !playing;
      playBtn.textContent = playing ? '⏸ Pause' : '▶ Play';
      clearInterval(playTimer);
      playTimer = null;
      if (playing) {
        playTimer = setInterval(() => {
          if (preview || playStepPending) return;
          if (!isChip) {
            void send({ type: 'step' });
            return;
          }
          playStepPending = true;
          void chipActions({ type: 'step' }).finally(() => { playStepPending = false; });
        }, isChip ? 100 : 900);
      }
    });
    playBtn.className = 'primary';
    bar.appendChild(playBtn);
    if (isLife) {
      for (const [label, type] of [['Step', 'step'], ['Step ×10', 'step10'], ['+ Glider', 'glider'], ['+ Pulsar', 'pulsar'], ['Clear', 'clear']]) {
        const btn = actionButton(label, type);
        btn.dataset.lifeAction = type;
        bar.appendChild(btn);
      }
    } else {
      const rom = document.createElement('select');
      rom.setAttribute('aria-label', 'ROM');
      for (const name of ['bouncer', 'maze', 'pong']) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        rom.appendChild(option);
      }
      rom.onchange = () => void chipActions({ type: 'load_rom', rom: rom.value });
      bar.append(button('Step', () => void chipActions({ type: 'step' })),
        button('Reset', () => void chipActions({ type: 'reset' })), rom);
      keypad.style.cssText = 'display:grid;grid-template-columns:repeat(4, minmax(0, 3rem));gap:.2rem;padding:.3rem;justify-content:center;touch-action:none';
      keypad.setAttribute('role', 'group');
      keypad.setAttribute('aria-label', 'CHIP-8 keypad');
      for (const label of '123C456D789EA0BF') {
        const key = parseInt(label, 16);
        const down = () => {
          if (preview || heldKeys.has(key)) return;
          heldKeys.add(key);
          void chipActions({ type: 'key_down', key }, { type: 'step' });
        };
        const up = () => {
          if (!heldKeys.delete(key)) return;
          void chipActions({ type: 'key_up', key }, { type: 'step' });
        };
        const btn = button(label, event => {
          if (event.detail === 0 && !heldKeys.has(key)) {
            down();
            up();
          }
        });
        btn.onpointerdown = event => {
          if (event.button > 0) return;
          btn.setPointerCapture?.(event.pointerId);
          down();
        };
        btn.onpointerup = up;
        btn.onpointercancel = up;
        btn.onlostpointercapture = up;
        keypad.appendChild(btn);
      }
    }
    bar.appendChild(metaEl);
  } else if (isCalc) {
    cellBadge = document.createElement('span');
    cellBadge.className = 'canvas-meta';
    cellBadge.textContent = selectedCell;
    formula = document.createElement('input');
    formula.type = 'text';
    formula.placeholder = 'Formula';
    formula.setAttribute('aria-label', 'Cell formula');
    formula.oninput = () => { formulaDirty = true; };
    const apply = () => {
      const cell = selectedCell;
      const expr = formula.value;
      void Promise.resolve(send({ type: 'set_cell', cell, expr })).then(() => {
        if (selectedCell === cell && formula.value === expr) formulaDirty = false;
      });
    };
    formula.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        apply();
      }
    };
    calcStatus = document.createElement('span');
    calcStatus.setAttribute('role','status');
    bar.append(cellBadge, formula, button('Apply', apply),
      button('Export CSV', () => {
        exportPath = '/mnt/shared/sheet-' + crypto.randomUUID() + '.csv';
        calcStatus.textContent = 'Export requested · ' + exportPath;
        void send({type:'export_csv',path:exportPath});
      }), actionButton('Sample', 'sample'),calcStatus);
  } else {
    const tools = isDiagram ? ['box', 'sticky', 'circle', 'arrow'] : ['pen', 'line', 'rect', 'circle'];
    const toolBtns = tools.map(t => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = t;
      btn.className = t === tool ? 'on' : '';
      btn.onclick = () => {
        tool = t;
        arrowStart = null;
        ghost = null;
        render();
        toolBtns.forEach(b => b.classList.toggle('on', b.textContent === t));
      };
      return btn;
    });
    const swatches = (isDiagram ? [] : PALETTE).map(c => {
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
    if (isDiagram) bar.append(actionButton('Auto Layout', 'auto_layout'), actionButton('Export SVG', 'export_svg'));
    bar.append(actionButton('Undo', 'undo'), actionButton('Clear', 'clear'), metaEl);
  }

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
    if (isChip && frame?.width > 0 && frame?.height > 0) {
      canvas.style.aspectRatio = `${frame.width} / ${frame.height}`;
      canvas.style.height = 'auto';
      canvas.style.imageRendering = 'pixelated';
    }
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

  function optimisticOpFor(action) {
    if (!action) return null;
    if (action.type === 'line') return { op: 'line', x1: action.x1, y1: action.y1, x2: action.x2, y2: action.y2, color: action.color, width: action.width };
    if (action.type === 'polyline') return { op: 'polyline', points: action.points, color: action.color, width: action.width };
    if (action.type === 'circle') return { op: 'circle', x: action.x, y: action.y, r: action.r ?? 28, color: action.color || '#34d399', label: action.label };
    if (action.type === 'rect') return { op: 'rect', x: action.x, y: action.y, w: action.w, h: action.h, color: action.color };
    if (action.type === 'arrow') return { op: 'arrow', x1: action.x1, y1: action.y1, x2: action.x2, y2: action.y2, color: '#f59e0b', width: 2 };
    if (action.type === 'box') return { op: 'roundRect', x: action.x - 52, y: action.y - 24, w: 104, h: 48, r: 8, color: '#22d3ee' };
    if (action.type === 'sticky') return { op: 'roundRect', x: action.x - 46, y: action.y - 24, w: 92, h: 48, r: 6, color: '#f59e0b' };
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
    keypad.inert = Boolean(preview);
  }

  function selectPreview(entry) {
    preview = entry;
    dragStart = null;
    arrowStart = null;
    freehandPts = [];
    ghost = null;
    onDraftOverlay?.(null);
    renderScrubber();
    render();
  }

  range.oninput = () => selectPreview(history[Number(range.value)] ?? null);

  const toCoords = event => {
    const rect = canvas.getBoundingClientRect();
    const w = currentFrame?.width || 640;
    const h = currentFrame?.height || 360;
    const x = ((event.clientX - rect.left) / rect.width) * w;
    const y = ((event.clientY - rect.top) / rect.height) * h;
    return {
      x: Math.max(0, Math.min(w, isCalc ? x : Math.round(x))),
      y: Math.max(0, Math.min(h, isCalc ? y : Math.round(y))),
    };
  };

  canvas.addEventListener('pointerdown', event => {
    if (preview || isChip || event.button > 0) return;
    canvas.setPointerCapture?.(event.pointerId);
    dragStart = toCoords(event);
    freehandPts = [[dragStart.x, dragStart.y]];
    ghost = null;
  });

  canvas.addEventListener('pointermove', event => {
    if (preview) return;
    const p = toCoords(event);
    onCursor?.({ x: p.x, y: p.y, color });
    if (!dragStart || isLife || isCalc || isDiagram) return;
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
    let action;
    if (isCalc) {
      const cell = spreadsheetCell(currentFrame, p);
      if (cell && cell !== selectedCell) {
        selectedCell = cell;
        cellBadge.textContent = cell;
        formulaDirty = false;
        formula.value = selectedFormula(currentFrame,cell);
        if (currentFrame?.selected !== undefined) void send({type:'select',cell});
      }
      return;
    }
    if (isDiagram) {
      if (tool === 'arrow') {
        if (!arrowStart) {
          arrowStart = p;
          ghost = { type: 'circle', ...p, r: 5 };
          render();
          return;
        }
        action = { type: 'arrow', x1: arrowStart.x, y1: arrowStart.y, x2: p.x, y2: p.y };
        arrowStart = null;
      } else {
        action = { type: tool, x: p.x, y: p.y };
      }
    } else if (isLife) {
      action = { type: 'toggle', x: p.x, y: p.y };
    } else if (tool === 'pen') {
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
    const settled = send(action);
    if (pendingEntry && settled && typeof settled.then === 'function') {
      void settled.catch(() => {
        const idx = pendingOps.indexOf(pendingEntry);
        if (idx >= 0) {
          pendingOps.splice(idx, 1);
          scheduleRender();
        }
      });
    }
  });

  wrap.append(bar, canvas);
  if (isChip) wrap.appendChild(keypad);
  wrap.appendChild(scrubber);
  container.replaceChildren(wrap);

  return {
    canvas,
    setRemoteCursor(from, label, cursor) {
      if (!cursor) remoteCursors.delete(from);
      else {
        remoteCursors.set(from, { label, cursor, at: Date.now() });
        cursorTimer ??= setTimeout(expireCursors,cursorLifetime);
      }
      scheduleRender();
    },
    setRemoteDraft(from, label, overlay) {
      if (!overlay) remoteDrafts.delete(from);
      else remoteDrafts.set(from, { label, overlay, at: Date.now() });
      scheduleRender();
    },
    update(frame, proc) {
      const nextStep = frame?.step ?? proc?.step ?? 0;
      if (pendingOps.length && (nextStep !== liveStep || (frame && frame !== currentFrame))) {
        pendingOps = pendingOps.filter(item => item.step >= nextStep && frame === currentFrame);
      }
      currentFrame = frame;
      liveStep = nextStep;
      if (isCalc) {
        if (!formulaDirty) {
          selectedCell = frame?.selected ?? selectedCell;
          cellBadge.textContent = selectedCell;
          formula.value = selectedFormula(frame,selectedCell);
        }
        calcStatus.textContent = frame?.status || (exportPath ? 'Export requested · '+exportPath : '');
      }
      render();
      renderScrubber();
      const count = frame?.count ?? 0;
      const step = liveStep;
      metaEl.textContent = isLife
        ? `gen ${step} · ${count} alive`
        : isChip ? `step ${step}`
        : `${count} shape${count === 1 ? '' : 's'} · step ${step}`;
    },
    setHistory(entries, options = {}) {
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
      clearInterval(playTimer);
      playTimer = null;
      for (const key of heldKeys) void chipActions({ type: 'key_up', key }, { type: 'step' });
      heldKeys.clear();
    },
  };
}
