import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasAppView, decodeRle1Bitmap, drawDisplayList, type CanvasOp } from '../../docs/tutorial/shared/helpers/canvas-view.ts';
import { fake } from './helpers/fake.ts';

const encode = (bytes: ArrayLike<number>): string => Buffer.from(bytes).toString('base64');

const bitmap: Extract<CanvasOp, { op: 'bitmap' }> = {
  op: 'bitmap',
  w: 2,
  h: 1,
  palette: ['#102030', '#abcdef80'],
  encoding: 'rle1',
  data: encode([1, 0, 1, 1]),
};

type RecordedCall = [string, ...unknown[]];

interface MockCanvasContext {
  imageSmoothingEnabled?: boolean;
  measureText(text: string): { width: number };
  drawImage?: (source: { width: number; height: number }, x: number, y: number, w: number, h: number) => void;
  setLineDash?: () => void;
  [method: string]: unknown;
}

interface MockElement {
  tag: string;
  style: Record<string, string>;
  dataset: Record<string, string>;
  listeners: Record<string, (event: PointerEventLike) => void>;
  value: string;
  type?: string;
  textContent?: string;
  onclick?: () => void;
  oninput?: () => void;
  classList: { toggle(): void };
  append(): void;
  appendChild(): void;
  setAttribute(): void;
  addEventListener(name: string, fn: (event: PointerEventLike) => void): void;
  getContext(): MockCanvasContext;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

interface PointerEventLike {
  clientX: number;
  clientY: number;
  button: number;
  pointerId: number;
}

test('RLE1 decodes a 64×32 checkerboard with opaque and alpha hex colors', () => {
  const pairs: number[] = [];
  const expected: number[] = [];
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

  const g = globalThis as { Buffer?: typeof Buffer };
  const buffer = g.Buffer;
  try {
    g.Buffer = undefined;
    assert.deepEqual(decodeRle1Bitmap(op), expectedBitmap);
  } finally {
    g.Buffer = buffer;
  }
});

test('RLE1 rejects invalid sizes, palettes, base64, runs and pixel totals', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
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
  ];
  for (const [invalid, error] of cases) {
    assert.throws(() => decodeRle1Bitmap({ ...bitmap, ...invalid } as Extract<CanvasOp, { op: 'bitmap' }>), error);
  }
  assert.deepEqual(decodeRle1Bitmap({ ...bitmap, w: 255, data: encode([255, 0]) }).rgba.slice(-4),
    Uint8ClampedArray.of(16, 32, 48, 255));
});

// A partial element: the view replaces its children only
const container = (): HTMLElement => fake<HTMLElement>({ replaceChildren() {} });

function mockCanvas() {
  const calls: RecordedCall[] = [];
  const ctx: MockCanvasContext = { measureText: text => ({ width: text.length * 6 }) };
  for (const method of [
    'save', 'restore', 'scale', 'fillRect', 'strokeRect', 'beginPath', 'moveTo', 'lineTo',
    'stroke', 'arc', 'arcTo', 'fill', 'fillText', 'closePath', 'quadraticCurveTo',
  ]) {
    ctx[method] = (...args: unknown[]) => calls.push([method, ...args]);
  }
  // A partial canvas: drawing asks it for its context only
  return { calls, ctx, canvas: fake<HTMLCanvasElement>({ getContext: () => ctx as unknown as CanvasRenderingContext2D }) };
}

test('drawDisplayList blits a full-bleed bitmap with nearest-neighbor and skips the grid', (t: TestContext) => {
  const { calls, ctx, canvas } = mockCanvas();
  const offscreen = {
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (image: { data: Uint8ClampedArray }, x: number, y: number) =>
      calls.push(['putImageData', [...image.data], x, y]),
  };
  const g = globalThis as { OffscreenCanvas?: typeof OffscreenCanvas };
  const previous = g.OffscreenCanvas;
  class MockOffscreenCanvas {
    getContext() { return offscreen; }
  }
  g.OffscreenCanvas = fake<typeof OffscreenCanvas>(MockOffscreenCanvas as unknown as Parameters<typeof fake<typeof OffscreenCanvas>>[0]);
  t.after(() => {
    if (previous === undefined) delete g.OffscreenCanvas;
    else g.OffscreenCanvas = previous;
  });
  ctx.drawImage = (source, x, y, w, h) =>
    calls.push(['drawImage', source.width, source.height, x, y, w, h, ctx.imageSmoothingEnabled]);
  drawDisplayList(canvas, { width: 64, height: 32, ops: [{ ...bitmap, w: 2, h: 1, scale: 32 }] });
  assert.deepEqual(calls, [
    ['save'], ['scale', 1, 1], ['fillRect', 0, 0, 64, 32],
    ['putImageData', [16, 32, 48, 255, 171, 205, 239, 128], 0, 0],
    ['drawImage', 2, 1, 0, 0, 64, 32, false], ['restore'],
  ]);
});

/** The listeners the view put on its canvas, which here is this file's fake element. */
const listeners = (view: { canvas: object }): Record<string, (event: PointerEventLike) => void> =>
  (view.canvas as { listeners: Record<string, (event: PointerEventLike) => void> }).listeners;

function installMockDocument(t: TestContext, ctx: MockCanvasContext, rect: { left: number; top: number; width: number; height: number }): MockElement[] {
  const elements: MockElement[] = [];
  const g = globalThis as { document?: Document };
  const previous = g.document;
  g.document = {
    createElement(tag: string) {
      const element: MockElement = {
        tag, style: {}, dataset: {}, listeners: {}, value: '',
        classList: { toggle() {} },
        append() {}, appendChild() {}, setAttribute() {},
        addEventListener(name, fn) { this.listeners[name] = fn; },
        getContext: () => ctx,
        getBoundingClientRect: () => rect,
      };
      elements.push(element);
      return element;
    },
  } as unknown as Document;
  t.after(() => {
    if (previous === undefined) delete g.document;
    else g.document = previous;
  });
  return elements;
}

function mockView(t: TestContext) {
  const { ctx, calls } = mockCanvas();
  ctx.setLineDash = () => {};
  const elements = installMockDocument(t, ctx, { left: 0, top: 0, width: 400, height: 200 });
  const actions: unknown[] = [];
  const view = createCanvasAppView(container(), {
    onAction: action => actions.push(action),
  });
  t.after(() => view.destroy());
  const clickAt = (clientX: number, clientY: number): void => {
    const event: PointerEventLike = { clientX, clientY, button: 0, pointerId: 1 };
    listeners(view).pointerdown(event);
    listeners(view).pointerup(event);
  };
  return {
    actions, calls, clickAt, view,
    control: (label: string): MockElement | undefined => elements.find(element => element.tag === 'button' && element.textContent === label),
    input: (type: string): MockElement | undefined => elements.find(element => element.tag === 'input' && element.type === type),
  };
}

test('history previews stay local across live updates and fork with the selected entry', (t: TestContext) => {
  const { actions, clickAt, control, input, view } = mockView(t);
  view.update({ width: 200, height: 100, step: 3, grid: false });
  const entries = [
    { step: 1, checkpointRoot: 'root1', frame: { width: 50, height: 25, grid: false } },
    { step: 2, checkpointRoot: 'root2', frame: { width: 100, height: 50, grid: false } },
  ];
  const forks: unknown[] = [];
  view.setHistory(entries, { onFork: entry => forks.push(entry) });
  const range = input('range');
  assert.ok(range);
  range.value = '1';
  range.oninput?.();
  assert.equal(view.canvas.width, 100);
  view.update({ width: 300, height: 150, step: 4, grid: false });
  clickAt(50, 50);
  assert.equal(view.canvas.width, 100);
  assert.deepEqual(actions, []);
  control('Fork from Here')?.onclick?.();
  assert.deepEqual(forks, [entries[1]]);
  control('Live')?.onclick?.();
  assert.equal(view.canvas.width, 300);
});

test('optimistic canvas shape renders immediately on pointerup, clears on next step, and rolls back on reject', async (t: TestContext) => {
  const { calls, ctx } = mockCanvas();
  ctx.setLineDash = () => {};
  installMockDocument(t, ctx, { left: 0, top: 0, width: 640, height: 360 });
  let rejectAction: (error: Error) => void = () => assert.fail('no action was sent');
  const view = createCanvasAppView(container(), {
    onAction: () => new Promise((_, reject) => { rejectAction = reject; }),
  });
  t.after(() => view.destroy());

  view.update({ width: 640, height: 360, step: 1, grid: false, ops: [] });
  calls.length = 0;
  listeners(view).pointerdown({ clientX: 20, clientY: 30, button: 0, pointerId: 1 });
  listeners(view).pointermove({ clientX: 80, clientY: 90, button: 0, pointerId: 1 });
  calls.length = 0;
  listeners(view).pointerup({ clientX: 80, clientY: 90, button: 0, pointerId: 1 });
  // Optimistic polyline must remain drawn right after pointerup (zero blank flash).
  assert.ok(calls.some(([method, x, y]) => method === 'lineTo' && x === 80 && y === 90));

  // If the action is rejected, the optimistic overlay rolls back cleanly.
  calls.length = 0;
  rejectAction(new Error('refused'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!calls.some(([method, x, y]) => method === 'lineTo' && x === 80 && y === 90));

  // When a newer step arrives, the optimistic overlay clears cleanly.
  listeners(view).pointerdown({ clientX: 10, clientY: 10, button: 0, pointerId: 2 });
  listeners(view).pointermove({ clientX: 50, clientY: 50, button: 0, pointerId: 2 });
  listeners(view).pointerup({ clientX: 50, clientY: 50, button: 0, pointerId: 2 });
  calls.length = 0;
  view.update({ width: 640, height: 360, step: 2, grid: false, ops: [] });
  assert.ok(!calls.some(([method, x, y]) => method === 'lineTo' && x === 50 && y === 50));
});

test('idle canvas removes disconnected cursors without another pointer or process update', (t: TestContext) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { view, calls } = mockView(t);
  view.update({ grid: false, ops: [] });
  view.setRemoteCursor('a', 'Ada', { x: 10, y: 15 });
  t.mock.timers.tick(5000);
  view.setRemoteCursor('b', 'Bob', { x: 30, y: 20 });
  calls.length = 0;
  t.mock.timers.tick(3001);
  assert.deepEqual(calls.filter(([op]) => op === 'fillText').map(([, label]) => label), ['Bob']);
  calls.length = 0;
  t.mock.timers.tick(5000);
  assert.ok(calls.some(([op]) => op === 'fillRect'), 'repaint after the last cursor expires');
  assert.ok(!calls.some(([op]) => op === 'fillText'));
  view.setRemoteCursor('a', 'Ada', { x: 5, y: 2 });
  view.destroy();
  calls.length = 0;
  t.mock.timers.tick(10000);
  assert.equal(calls.length, 0);
});
