/**
 * Retina Canvas2D display-list renderer & coalesced semantic input dispatcher
 * for `chronolog-canvas/v1` Wasm apps (`canvas-paint`, `life-sim`, etc.).
 */

const PALETTE = ['#f59e0b', '#22d3ee', '#34d399', '#fb7185', '#a78bfa', '#f8fafc'];

export function drawDisplayList(canvas, frame, ghost = null) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = frame?.width || 640;
  const h = frame?.height || 360;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = frame?.bg || '#0d1017';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  for (let x = 20; x < w; x += 20) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  for (let y = 20; y < h; y += 20) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  for (const op of frame?.ops ?? []) {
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
    } else if (op.op === 'text') {
      ctx.fillStyle = op.color || '#e2e8f0';
      ctx.font = `${op.size || 13}px ui-monospace, monospace`;
      ctx.textAlign = 'left';
      ctx.fillText(op.text || '', op.x, op.y);
    }
  }

  if (ghost) {
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = ghost.color || '#f59e0b';
    ctx.lineWidth = 2;
    if (ghost.type === 'line') {
      ctx.beginPath(); ctx.moveTo(ghost.x1, ghost.y1); ctx.lineTo(ghost.x2, ghost.y2); ctx.stroke();
    } else if (ghost.type === 'rect') {
      ctx.strokeRect(ghost.x, ghost.y, ghost.w, ghost.h);
    } else if (ghost.type === 'circle') {
      ctx.beginPath(); ctx.arc(ghost.x, ghost.y, ghost.r, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }
  ctx.restore();
}

export function createCanvasAppView(container, { appName = 'canvas-paint', onAction, authorLabel = 'peer' } = {}) {
  const isLife = appName === 'life-sim';
  let tool = isLife ? 'toggle' : 'line';
  let color = PALETTE[0];
  let currentFrame = null;
  let dragStart = null;
  let ghost = null;

  const wrap = document.createElement('div');
  wrap.className = 'canvas-app';

  const bar = document.createElement('div');
  bar.className = 'canvas-toolbar';

  const metaEl = document.createElement('span');
  metaEl.className = 'canvas-meta';
  metaEl.textContent = isLife ? 'gen 0' : '0 shapes';

  if (isLife) {
    for (const [label, type] of [['Step', 'step'], ['Step ×10', 'step10'], ['+ Glider', 'glider'], ['Clear', 'clear']]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (type === 'step') btn.className = 'primary';
      btn.dataset.lifeAction = type;
      btn.textContent = label;
      btn.onclick = () => void onAction({ type });
      bar.appendChild(btn);
    }
    bar.appendChild(metaEl);
  } else {
    const toolBtns = ['line', 'rect', 'circle'].map(t => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = t;
      btn.className = t === tool ? 'on' : '';
      btn.onclick = () => {
        tool = t;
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
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.textContent = 'Undo';
    undoBtn.onclick = () => void onAction({ type: 'undo' });
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.textContent = 'Clear';
    clearBtn.onclick = () => void onAction({ type: 'clear' });
    bar.append(...toolBtns, ...swatches, undoBtn, clearBtn, metaEl);
  }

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
    if (!dragStart || isLife) return;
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
    if (isLife) {
      action = { type: 'toggle', x: p.x, y: p.y };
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
      metaEl.textContent = isLife
        ? `gen ${step} · ${count} alive · ram:${ram}`
        : `${count} shape${count === 1 ? '' : 's'} · step ${step} · ram:${ram}`;
    },
  };
}
