import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasAppView, decodeRle1Bitmap, drawDisplayList } from '../../docs/tutorial/shared/helpers/canvas-view.mjs';

const encode = bytes => Buffer.from(bytes).toString('base64');
const bitmap = {
  op: 'bitmap',
  w: 2,
  h: 1,
  palette: ['#102030', '#abcdef80'],
  encoding: 'rle1',
  data: encode([1, 0, 1, 1]),
};

test('RLE1 decodes a 64×32 checkerboard with opaque and alpha hex colors', () => {
  const pairs = [];
  const expected = [];
  const colors = [[16, 32, 48, 255], [171, 205, 239, 128]];
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 64; x++) {
      const index = (x + y) % 2;
      pairs.push(1, index);
      expected.push(...colors[index]);
    }
  }
  const op = { ...bitmap, w: 64, h: 32, data: encode(pairs) };
  const expectedBitmap = { width: 64, height: 32, rgba: Uint8ClampedArray.from(expected) };
  assert.deepEqual(decodeRle1Bitmap(op), expectedBitmap);

  const buffer = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    assert.deepEqual(decodeRle1Bitmap(op), expectedBitmap);
  } finally {
    globalThis.Buffer = buffer;
  }
});

test('RLE1 rejects invalid sizes, palettes, base64, runs and pixel totals', () => {
  for (const [invalid, error] of [
    [{ encoding: 'other' }, /encoding/i],
    [{ w: 1025 }, /width/i],
    [{ h: 0 }, /height/i],
    [{ h: 1.5 }, /height/i],
    [{ palette: Array(257).fill('#000000') }, /palette/i],
    [{ palette: ['red'] }, /palette/i],
    [{ palette: new Array(2) }, /palette/i],
    [{ data: encode(new Uint8Array(131_073)) }, /128 KiB/],
    [{ data: 'AQ!BAQ==' }, /base64/i],
    [{ data: encode([1, 0, 1]) }, /truncated/i],
    [{ data: encode([2, 2]) }, /palette index/i],
    [{ data: encode([0, 0, 2, 1]) }, /count/i],
    [{ data: encode([3, 0]) }, /too many/i],
    [{ data: encode([1, 0]) }, /too few/i],
  ]) {
    assert.throws(() => decodeRle1Bitmap({ ...bitmap, ...invalid }), error);
  }
  assert.deepEqual(decodeRle1Bitmap({ ...bitmap, w: 255, data: encode([255, 0]) }).rgba.slice(-4),
    Uint8ClampedArray.of(16, 32, 48, 255));
});

function mockCanvas() {
  const calls = [];
  const ctx = { measureText: text => ({ width: text.length * 6 }) };
  for (const method of [
    'save', 'restore', 'scale', 'fillRect', 'strokeRect', 'beginPath', 'moveTo', 'lineTo',
    'stroke', 'arc', 'arcTo', 'fill', 'fillText', 'closePath', 'quadraticCurveTo',
  ]) {
    ctx[method] = (...args) => calls.push([method, ...args]);
  }
  return { calls, ctx, canvas: { getContext: () => ctx } };
}

test('drawDisplayList renders each legacy v1 operation', () => {
  const { calls, canvas } = mockCanvas();
  drawDisplayList(canvas, {
    format: 'chronolog-canvas/v1', grid: false,
    ops: [
      { op: 'line', x1: 1, y1: 2, x2: 3, y2: 4 },
      { op: 'circle', x: 5, y: 6, r: 7, label: 'Circle' },
      { op: 'rect', x: 8, y: 9, w: 10, h: 11 },
      { op: 'polyline', points: [[12, 13], [14, 15], [16, 17]] },
      { op: 'text', text: 'Text', x: 18, y: 19 },
    ],
  });
  assert.deepEqual(calls, [
    ['save'], ['scale', 1, 1], ['fillRect', 0, 0, 640, 360],
    ['beginPath'], ['moveTo', 1, 2], ['lineTo', 3, 4], ['stroke'],
    ['beginPath'], ['arc', 5, 6, 7, 0, Math.PI * 2], ['fill'], ['stroke'],
    ['fillText', 'Circle', 5, 10], ['fillRect', 8, 9, 10, 11], ['strokeRect', 8, 9, 10, 11],
    ['beginPath'], ['moveTo', 12, 13], ['lineTo', 14, 15], ['lineTo', 16, 17], ['stroke'],
    ['fillText', 'Text', 18, 19], ['restore'],
  ]);
});

test('drawDisplayList renders v2 shapes and falls back to painting bitmap pixels', () => {
  const { calls, canvas } = mockCanvas();
  drawDisplayList(canvas, {
    format: 'chronolog-canvas/v2', grid: false,
    ops: [
      { op: 'roundRect', x: 1, y: 2, w: 20, h: 10, r: 3, label: 'Box' },
      { op: 'arrow', x1: 3, y1: 15, x2: 43, y2: 15, label: 'Curve', curved: true },
      { op: 'arrow', x1: 4, y1: 30, x2: 44, y2: 30 },
      { op: 'path', points: [[60, 2], [60, 8], [52, 4]], fill: '#abcdef', closed: true },
      { ...bitmap, x: 80, y: 4, scale: 3 },
    ],
  });
  assert.deepEqual(calls.filter(([method]) => method === 'arcTo').slice(0, 4), [
    ['arcTo', 21, 2, 21, 12, 3], ['arcTo', 21, 12, 1, 12, 3],
    ['arcTo', 1, 12, 1, 2, 3], ['arcTo', 1, 2, 21, 2, 3],
  ]);
  assert.deepEqual(calls.filter(([method]) => method === 'fillText'), [
    ['fillText', 'Box', 11, 7], ['fillText', 'Curve', 23, 20],
  ]);
  assert.ok(calls.some(call => call.join() === 'quadraticCurveTo,23,25,43,15'));
  const straight = calls.findIndex(call => call.join() === 'moveTo,4,30');
  assert.deepEqual(calls.slice(straight + 1, straight + 9).map(([method]) => method),
    ['lineTo', 'stroke', 'beginPath', 'moveTo', 'lineTo', 'lineTo', 'closePath', 'fill']);
  const path = calls.findIndex(call => call.join() === 'moveTo,60,2');
  assert.deepEqual(calls.slice(path + 1, path + 6), [
    ['lineTo', 60, 8], ['lineTo', 52, 4], ['closePath'], ['fill'], ['stroke'],
  ]);
  assert.deepEqual(calls.slice(-3), [['fillRect', 80, 4, 3, 3], ['fillRect', 83, 4, 3, 3], ['restore']]);
});

test('drawDisplayList blits a full-bleed bitmap with nearest-neighbor and skips the grid', t => {
  const { calls, ctx, canvas } = mockCanvas();
  const offscreen = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (image, x, y) => calls.push(['putImageData', [...image.data], x, y]),
  };
  const previous = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class {
    getContext() { return offscreen; }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = previous;
  });
  ctx.drawImage = (source, x, y, w, h) =>
    calls.push(['drawImage', source.width, source.height, x, y, w, h, ctx.imageSmoothingEnabled]);
  drawDisplayList(canvas, { width: 64, height: 32, ops: [{ ...bitmap, w: 2, h: 1, scale: 32 }] });
  assert.deepEqual(calls, [
    ['save'], ['scale', 1, 1], ['fillRect', 0, 0, 64, 32],
    ['putImageData', [16, 32, 48, 255, 171, 205, 239, 128], 0, 0],
    ['drawImage', 2, 1, 0, 0, 64, 32, false], ['restore'],
  ]);
  calls.length = 0;
  drawDisplayList(canvas, { width: 64, height: 32, ops: [bitmap] });
  assert.ok(calls.some(call => call.join() === 'moveTo,20,0'));
});

function mockView(t, appName) {
  const { ctx, calls } = mockCanvas();
  ctx.setLineDash = () => {};
  const elements = [];
  const previous = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      const element = {
        tag, style: {}, dataset: {}, listeners: {}, value: '',
        classList: { toggle() {} },
        append() {}, appendChild() {}, setAttribute() {},
        addEventListener(name, fn) { this.listeners[name] = fn; },
        getContext: () => ctx,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }),
      };
      elements.push(element);
      return element;
    },
  };
  const actions = [];
  const view = createCanvasAppView({ replaceChildren() {} }, {
    appName, onAction: action => actions.push(action),
  });
  t.after(() => {
    view.destroy();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const clickAt = (clientX, clientY) => {
    const event = { clientX, clientY, button: 0, pointerId: 1 };
    view.canvas.listeners.pointerdown(event);
    view.canvas.listeners.pointerup(event);
  };
  return {
    actions, calls, clickAt, view,
    control: label => elements.find(element => element.tag === 'button' && element.textContent === label),
    input: type => elements.find(element => element.tag === 'input' && element.type === type),
    select: elements.find(element => element.tag === 'select'),
  };
}

test('calc-grid maps a canvas click to a cell and sends formula and toolbar actions', t => {
  const { actions, clickAt, control, input, view } = mockView(t, 'calc-grid');
  view.update({
    width: 200, height: 100, grid: false,
    cellGrid: { x: 20, y: 10, columns: 3, rows: 3, cellWidth: 50, cellHeight: 20 },
    cells: { B2: { expr: '=A1' } },
  });
  clickAt(160, 70);
  const formula = input('text');
  assert.equal(formula.value, '=A1');
  formula.value = '=A1+1';
  control('Apply').onclick();
  control('Export CSV').onclick();
  control('Sample').onclick();
  assert.deepEqual(actions, [
    { type: 'set_cell', cell: 'B2', expr: '=A1+1' },
    { type: 'export_csv', path:actions[1].path }, { type: 'sample' },
  ]);
});

test('canvas-diagram places nodes and connects two clicks with a single arrow', t => {
  const { actions, clickAt, control, view } = mockView(t, 'canvas-diagram');
  view.update({ width: 400, height: 200, grid: false });
  for (const tool of ['box', 'sticky', 'circle']) {
    control(tool).onclick();
    clickAt(20, 30);
  }
  control('arrow').onclick();
  clickAt(20, 30);
  assert.equal(actions.length, 3);
  clickAt(80, 90);
  for (const label of ['Auto Layout', 'Export SVG', 'Undo', 'Clear']) control(label).onclick();
  assert.deepEqual(actions, [
    ...['box', 'sticky', 'circle'].map(type => ({ type, x: 20, y: 30 })),
    { type: 'arrow', x1: 20, y1: 30, x2: 80, y2: 90 },
    { type: 'auto_layout' }, { type: 'export_svg' }, { type: 'undo' }, { type: 'clear' },
  ]);
});

test('chip8 orders keypad press and release with steps, then sends ROM and reset actions', async t => {
  const { actions, control, select } = mockView(t, 'chip8');
  const hex = control('F');
  hex.onpointerdown({ button: 0 });
  hex.onpointerup();
  hex.onlostpointercapture();
  select.value = 'maze';
  select.onchange();
  control('Step').onclick();
  control('Reset').onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, [
    { type: 'key_down', key: 15 }, { type: 'step' },
    { type: 'key_up', key: 15 }, { type: 'step' },
    { type: 'load_rom', rom: 'maze' }, { type: 'step' }, { type: 'reset' },
  ]);
});

test('history previews stay local across live updates and fork with the selected entry', t => {
  const { actions, clickAt, control, input, view } = mockView(t, 'canvas-paint');
  view.update({ width: 200, height: 100, step: 3, grid: false });
  const entries = [
    { step: 1, checkpointRoot: 'root1', frame: { width: 50, height: 25, grid: false } },
    { step: 2, checkpointRoot: 'root2', frame: { width: 100, height: 50, grid: false } },
  ];
  const forks = [];
  view.setHistory(entries, { onFork: entry => forks.push(entry) });
  const range = input('range');
  range.value = '1';
  range.oninput();
  assert.equal(view.canvas.width, 100);
  view.update({ width: 300, height: 150, step: 4, grid: false });
  clickAt(50, 50);
  assert.equal(view.canvas.width, 100);
  assert.deepEqual(actions, []);
  control('Fork from Here').onclick();
  assert.deepEqual(forks, [entries[1]]);
  control('Live').onclick();
  assert.equal(view.canvas.width, 300);
});

test('optimistic canvas shape renders immediately on pointerup, clears on next step, and rolls back on reject', async t => {
  const { calls, ctx } = mockCanvas();
  ctx.setLineDash = () => {};
  const elements = [];
  const previous = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      const element = {
        tag, style: {}, dataset: {}, listeners: {}, value: '',
        classList: { toggle() {} },
        append() {}, appendChild() {}, setAttribute() {},
        addEventListener(name, fn) { this.listeners[name] = fn; },
        getContext: () => ctx,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }),
      };
      elements.push(element);
      return element;
    },
  };
  let rejectAction;
  const view = createCanvasAppView({ replaceChildren() {} }, {
    appName: 'canvas-paint',
    onAction: () => new Promise((_, reject) => { rejectAction = reject; }),
  });
  t.after(() => {
    view.destroy();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });

  view.update({ width: 640, height: 360, step: 1, grid: false, ops: [] });
  calls.length = 0;
  view.canvas.listeners.pointerdown({ clientX: 20, clientY: 30, button: 0, pointerId: 1 });
  view.canvas.listeners.pointermove({ clientX: 80, clientY: 90, button: 0, pointerId: 1 });
  calls.length = 0;
  view.canvas.listeners.pointerup({ clientX: 80, clientY: 90, button: 0, pointerId: 1 });
  // Optimistic polyline must remain drawn right after pointerup (zero blank flash).
  assert.ok(calls.some(([method, x, y]) => method === 'lineTo' && x === 80 && y === 90));

  // If the action is rejected, the optimistic overlay rolls back cleanly.
  calls.length = 0;
  rejectAction(new Error('refused'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!calls.some(([method, x, y]) => method === 'lineTo' && x === 80 && y === 90));

  // When a newer step arrives, the optimistic overlay clears cleanly.
  view.canvas.listeners.pointerdown({ clientX: 10, clientY: 10, button: 0, pointerId: 2 });
  view.canvas.listeners.pointermove({ clientX: 50, clientY: 50, button: 0, pointerId: 2 });
  view.canvas.listeners.pointerup({ clientX: 50, clientY: 50, button: 0, pointerId: 2 });
  calls.length = 0;
  view.update({ width: 640, height: 360, step: 2, grid: false, ops: [] });
  assert.ok(!calls.some(([method, x, y]) => method === 'lineTo' && x === 50 && y === 50));
});

test('idle canvas removes disconnected cursors without another pointer or process update', t => {
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const {view,calls} = mockView(t,'canvas-paint');
  view.update({grid:false,ops:[]});
  view.setRemoteCursor('a','Ada',{x:10,y:15});
  t.mock.timers.tick(5000);
  view.setRemoteCursor('b','Bob',{x:30,y:20});
  calls.length=0;
  t.mock.timers.tick(3001);
  assert.deepEqual(calls.filter(([op])=>op==='fillText').map(([,label])=>label),['Bob']);
  calls.length=0;
  t.mock.timers.tick(5000);
  assert.ok(calls.some(([op])=>op==='fillRect'),'repaint after the last cursor expires');
  assert.ok(!calls.some(([op])=>op==='fillText'));
  view.setRemoteCursor('a','Ada',{x:5,y:2});
  view.destroy();
  calls.length=0;
  t.mock.timers.tick(10000);
  assert.equal(calls.length,0);
});

test('Calc Grid v2 uses the guest selection, ignores headers and retains in-progress formulas', t => {
  const {actions,clickAt,control,input,view} = mockView(t,'calc-grid');
  const frame = {app:'calc-grid',format:'chronolog-canvas/v2',width:960,height:520,
    selected:'A1',selectedExpr:'=7*6',values:{A1:42},ops:[]};
  const formula = input('text');
  view.update(frame);
  assert.equal(formula.value,'=7*6');
  clickAt(10,65);
  assert.deepEqual(actions,[]);
  clickAt(390,185);
  assert.deepEqual(actions,[{type:'select',cell:'H16'}]);
  view.update({...frame,selected:'H16',selectedExpr:'=A1'});
  assert.equal(formula.value,'=A1');
  formula.value='=A1+1';
  formula.oninput();
  view.update({...frame,selectedExpr:'24'});
  assert.equal(formula.value,'=A1+1');
  control('Apply').onclick();
  assert.deepEqual(actions.at(-1),{type:'set_cell',cell:'H16',expr:'=A1+1'});
  control('Export CSV').onclick();
  assert.match(actions.at(-1).path,/^\/mnt\/shared\/sheet-[a-f0-9-]+\.csv$/);
});
