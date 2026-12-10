/**
 * Retina Canvas2D display-list renderer & coalesced semantic input handler for
 * `chronolog-canvas/v1` Wasm apps (`canvas-paint.wasm` on `chronolog/proc-tree`).
 */

const PALETTE = ['#f59e0b', '#34d399', '#38bdf8', '#f43f5e', '#a78bfa', '#f8fafc'];

export function drawDisplayList(canvas, frame, ghost = null) {
  const width = frame?.width || 640;
  const height = frame?.height || 360;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = frame?.bg || '#0d1017';
  ctx.fillRect(0, 0, width, height);

  const ops = Array.isArray(frame?.ops) ? frame.ops : [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (op.op === 'grid') {
      const step = Math.max(8, Number(op.step) || 24);
      ctx.strokeStyle = op.color || 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = step; x < width; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, height); }
      for (let y = step; y < height; y += step) { ctx.moveTo(0, y); ctx.lineTo(width, y); }
      ctx.stroke();
    } else if (op.op === 'line') {
      ctx.strokeStyle = op.color || '#f59e0b';
      ctx.lineWidth = Number(op.width) || 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(op.x1, op.y1);
      ctx.lineTo(op.x2, op.y2);
      ctx.stroke();
    } else if (op.op === 'circle') {
      ctx.fillStyle = op.fill || '#34d399';
      ctx.beginPath();
      ctx.arc(op.x, op.y, Math.max(2, Number(op.r) || 14), 0, Math.PI * 2);
      ctx.fill();
      if (op.label) {
        ctx.fillStyle = '#0b0e14';
        ctx.font = '600 11px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(op.label), op.x, op.y);
        ctx.textAlign = 'start';
        ctx.textBaseline = 'alphabetic';
      }
    } else if (op.op === 'rect') {
      ctx.fillStyle = op.fill || '#38bdf8';
      ctx.fillRect(op.x, op.y, op.w, op.h);
    } else if (op.op === 'text') {
      ctx.fillStyle = op.color || '#e2e8f0';
      ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(String(op.text ?? ''), op.x, op.y);
    }
  }

  // Local 60fps ghost preview while dragging (0 log facts until pointer-up!)
  if (ghost) {
    ctx.save();
    ctx.globalAlpha = 0.65;
    if (ghost.type === 'line') {
      ctx.strokeStyle = ghost.color;
      ctx.lineWidth = 3;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(ghost.x1, ghost.y1);
      ctx.lineTo(ghost.x2, ghost.y2);
      ctx.stroke();
    } else if (ghost.type === 'rect') {
      ctx.strokeStyle = ghost.color;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(ghost.x, ghost.y, ghost.w, ghost.h);
    } else if (ghost.type === 'circle') {
      ctx.strokeStyle = ghost.color;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(ghost.x, ghost.y, ghost.r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
  ctx.restore();
}

/**
 * Mount a multiplayer Canvas2D Wasm App view inside `container`.
 */
export function createCanvasAppView(container, { onAction, authorLabel = '' }) {
  let tool = 'line';
  let color = PALETTE[0];
  let currentFrame = null;
  let dragStart = null;
  let ghost = null;

  const wrap = document.createElement('div');
  wrap.className = 'canvas-app';

  const bar = document.createElement('div');
  bar.className = 'canvas-toolbar';

  const toolBtns = {};
  for (const [id, label] of [['line', 'Line'], ['circle', 'Circle'], ['rect', 'Rect']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.className = id === tool ? 'on' : '';
    b.onclick = () => {
      tool = id;
      for (const [k, btn] of Object.entries(toolBtns)) btn.className = k === tool ? 'on' : '';
    };
    toolBtns[id] = b;
    bar.append(b);
  }

  const swatches = [];
  for (const hex of PALETTE) {
    const s = document.createElement('button');
    s.type = 'button';
    s.className = 'swatch' + (hex === color ? ' on' : '');
    s.style.background = hex;
    s.title = hex;
    s.onclick = () => {
      color = hex;
      for (const el of swatches) el.className = 'swatch' + (el.title === color ? ' on' : '');
    };
    swatches.push(s);
    bar.append(s);
  }

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.textContent = 'Undo';
  undoBtn.onclick = () => void onAction({ type: 'undo' });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.textContent = 'Clear';
  clearBtn.onclick = () => void onAction({ type: 'clear' });

  const metaEl = document.createElement('span');
  metaEl.className = 'canvas-meta';
  metaEl.textContent = '0 shapes';

  bar.append(undoBtn, clearBtn, metaEl);

  const canvas = document.createElement('canvas');
  canvas.className = 'canvas-surface';
  canvas.style.width = '100%';
  canvas.style.aspectRatio = '16 / 9';

  const toCoords = event => {
    const rect = canvas.getBoundingClientRect();
    const w = currentFrame?.width || 640;
    const h = currentFrame?.height || 360;
    return {
      x: Math.max(0, Math.min(w, Math.round(((event.clientX - rect.left) / rect.width) * w))),
      y: Math.max(0, Math.min(h, Math.round(((event.clientY - rect.top) / rect.height) * h))),
    };
  };

  canvas.addEventListener('pointerdown', event => {
    canvas.setPointerCapture(event.pointerId);
    dragStart = toCoords(event);
    ghost = null;
  });

  canvas.addEventListener('pointermove', event => {
    if (!dragStart) return;
    const p = toCoords(event);
    if (tool === 'line') {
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
    drawDisplayList(canvas, currentFrame, ghost);
  });

  canvas.addEventListener('pointerup', event => {
    if (!dragStart) return;
    const p = toCoords(event);
    const start = dragStart;
    dragStart = null;
    ghost = null;
    let action;
    if (tool === 'line') {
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
    drawDisplayList(canvas, currentFrame, null);
    void onAction(action);
  });

  wrap.append(bar, canvas);
  container.replaceChildren(wrap);

  return {
    canvas,
    update(frame, proc) {
      currentFrame = frame;
      drawDisplayList(canvas, frame, ghost);
      const count = frame?.count ?? 0;
      const step = frame?.step ?? proc?.step ?? 0;
      const ram = typeof proc?.ramRoot === 'string' ? proc.ramRoot.slice(11, 19) : '—';
      metaEl.textContent = `${count} shape${count === 1 ? '' : 's'} · step ${step} · ram:${ram}`;
    },
  };
}
