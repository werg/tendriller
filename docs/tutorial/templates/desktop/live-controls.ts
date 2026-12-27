// What a person does in a game that runs live (live-view.ts), as the program's input: held keys and
// an on-screen stick (Freedoom), or strokes and stamps on a board (Life). `input()` is what to send
// now; `taken()` says a tick took it, so what is done once is neither lost nor done twice.
import { button } from './desktop-design.ts';
import { sampledKeys, touchVector } from './game-lobby.ts';
import { LIFE_OPS, LIFE_STAMPS, stampInput } from './life-board.ts';
import type { LiveGame, TouchLayout } from './live-games.ts';

/** No input, in the live protocol. */
export const NO_INPUT = '-';

export type RegisterKey = (def: { id: string; keys: string[]; label: string; run: (event: KeyboardEvent) => unknown }) => unknown;
export interface TouchState {
  readonly stick: readonly number[];
  readonly held: readonly (readonly [field: string, sign: number])[];
}
export interface GameControls {
  input(): string;
  taken(): void;
  clear(): void;
  close(): void;
}
export interface KeyControls extends GameControls { setTouch(state: TouchState): void }
export interface LifeControls extends GameControls {
  readonly tool: string;
  readonly facing: number;
  action(name: keyof typeof LIFE_OPS, x?: number): void;
}

const LIFE_TOOLS = [['draw', 'Draw'], ['erase', 'Erase'], ['glider', 'Glider'], ['gun', 'Glider gun'], ['pulsar', 'Pulsar'], ['soup', 'Soup']];
// What a Life tool does, for its button's title (the drawing hints the controls strip shows for other games)
const LIFE_TOOL_TITLES: Record<string, string | undefined> = { draw: 'Drag on the board to draw · right-drag erases', erase: 'Drag on the board to erase',
  glider: 'Click to place a glider · R turns it', gun: 'Click to place a glider gun · R turns it', pulsar: 'Click to place a pulsar',
  soup: 'Click to scatter random cells' };

// Held keys: opposite directions cancel; never by DOM key repeat. On-screen
// touch controls (`game.touch`) add to the same vector, clamped to each field's bounds. The keys are
// registered with the Desktop's shortcuts (desktop-keys.ts) for the focused view, so its help
// lists them; a key's repeats and its release still reach the view itself.
export function keyControls(canvas: HTMLCanvasElement, game: LiveGame, register: RegisterKey, resetTouch: () => unknown = () => {}): KeyControls {
  const pressed = sampledKeys();
  let touch: TouchState = { stick: [0, 0], held: [] };
  const keys = new Set((game.keys ?? []).flatMap(([, , a, b]) => [...a, ...b]));
  const index = new Map(game.fields.map(([name], i) => [name, i]));
  const clear = () => {
    pressed.clear();
    touch = { stick: [0, 0], held: [] };
    resetTouch();
  };
  const down = (e: KeyboardEvent) => {
    // Don't carry spectator taps into a later seat or steal browser shortcuts.
    if (canvas.dataset.input !== 'on' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || !keys.has(e.code)) return;
    e.preventDefault();
    if (!e.repeat) pressed.down(e.code);
  };
  canvas.onkeydown = down;
  for (const [field, , negative, positive, negativeLabel, positiveLabel] of game.keys ?? []) {
    for (const [codes, label, side] of [[negative, negativeLabel, 'minus'], [positive, positiveLabel, 'plus']] as const) {
      if (codes.length) register({ id: field + '.' + side, keys: [...codes], label: label ?? field, run: down });
    }
  }
  canvas.onkeyup = e => { if (pressed.up(e.code)) e.preventDefault(); };
  canvas.onblur = clear;
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', clear);
  return {
    input() {
      pressed.read();
      const vector = game.fields.map(() => 0);
      for (const [field, scale, negative, positive] of game.keys ?? [])
        // Every key binds a field of the game.
        vector[index.get(field) as number] = scale * (Number(positive.some(k => pressed.has(k))) - Number(negative.some(k => pressed.has(k))));
      const said = (v: readonly number[]) => (v.some(Boolean) ? v.join(',') : NO_INPUT);
      if (!game.touch) return said(vector);
      const extra = touchVector(game.fields, game.touch, touch);
      return said(vector.map((v, i) => {
        const field = game.fields[i];
        return field ? Math.max(field[1], Math.min(field[2], v + (extra[i] ?? 0))) : v;
      }));
    },
    taken() { pressed.taken(); },
    clear,
    setTouch(state: TouchState) { if (canvas.dataset.input === 'on') touch = state; },
    close() {
      clear();
      canvas.onkeydown = canvas.onkeyup = canvas.onblur = null;
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', clear);
    },
  };
}

// Life: a stroke becomes a line for each tick that takes one; stamps and board actions wait in line. A
// stamp lands centred on the pointer, turned as its preview shows (R or Turn changes it).
export function lifeControls(
  canvas: HTMLCanvasElement,
  game: LiveGame,
  tools: HTMLElement,
  onTool: (name: string) => unknown,
  onHover: (at: number[] | null) => unknown = () => {},
  register: RegisterKey = () => {},
  aliveAt: (x: number, y: number) => boolean | undefined = () => undefined,
): LifeControls {
  const [width, height] = [(game.fields[1]?.[2] ?? 0) + 1, (game.fields[2]?.[2] ?? 0) + 1];
  const queue: number[][] = [];
  // An op said and not yet taken by a tick, and the number of the last one
  let said: string | null = null, count = Date.now() % 999_999_999;
  let tool = 'draw', facing = 0;
  let stroke: { op: number; from: number[]; to: number[]; pending: boolean; ended?: boolean } | null = null;
  let hover: number[] | null = null;
  const cell = (e: MouseEvent) => {
    // The board is letterboxed inside the element (object-fit: contain)
    const box = canvas.getBoundingClientRect(), scale = Math.min(box.width / width, box.height / height);
    const left = box.left + (box.width - width * scale) / 2, top = box.top + (box.height - height * scale) / 2;
    return [Math.min(width - 1, Math.max(0, Math.floor((e.clientX - left) / scale))),
      Math.min(height - 1, Math.max(0, Math.floor((e.clientY - top) / scale)))];
  };
  const hovered = (at: number[] | null) => { hover = at; onHover(at); };
  const turn = () => {
    if (!LIFE_STAMPS[tool]?.turns) return;
    facing = (facing + 1) & 3;
    onHover(hover);
  };
  canvas.oncontextmenu = e => e.preventDefault();
  canvas.onpointerdown = e => {
    if (canvas.dataset.input !== 'on') return;
    e.preventDefault();
    const [x = 0, y = 0] = cell(e);
    if (LIFE_STAMPS[tool]) {
      if (queue.length < 32) queue.push(stampInput(tool, x, y, facing, width, height));
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    stroke = { op: e.button === 2 || tool === 'erase' ? LIFE_OPS.erase : LIFE_OPS.draw, from: [x, y], to: [x, y], pending: true };
  };
  canvas.onpointermove = e => {
    const [x = 0, y = 0] = cell(e);
    if (!hover || hover[0] !== x || hover[1] !== y) hovered([x, y]);
    if (!stroke) return;
    if (x !== stroke.to[0] || y !== stroke.to[1]) { stroke.to = [x, y]; stroke.pending = true; }
  };
  canvas.onpointerleave = () => hovered(null);
  canvas.onpointerup = canvas.onpointercancel = () => { if (stroke) stroke.ended = true; };
  register({ id: 'turn', keys: ['R'], label: 'Turn the glider or the gun', run: turn });
  // A keyboard cursor, the same one the pointer moves: arrows move it (Shift: 8 cells), wrapping
  // like the board; Space or Enter flips the cell under it, or stamps the chosen pattern there
  const moveCursor = (dx: number, dy: number) => {
    const [x = width >> 1, y = height >> 1] = hover ?? [width >> 1, height >> 1];
    hovered(hover ? [(x + dx + width) % width, (y + dy + height) % height] : [x, y]);
  };
  const press = () => {
    if (!hover) return moveCursor(0, 0);
    const [x = 0, y = 0] = hover;
    if (queue.length >= 32) return;
    if (LIFE_STAMPS[tool]) queue.push(stampInput(tool, x, y, facing, width, height));
    else queue.push([tool === 'erase' || aliveAt(x, y) ? LIFE_OPS.erase : LIFE_OPS.draw, x, y, x, y]);
  };
  for (const [key, dx, dy, where] of [['ArrowLeft', -1, 0, 'left'], ['ArrowRight', 1, 0, 'right'], ['ArrowUp', 0, -1, 'up'], ['ArrowDown', 0, 1, 'down']] as Array<[string, number, number, string]>) {
    register({ id: 'cursor-' + where, keys: [key], label: `Move the drawing cursor ${where}`, run: () => moveCursor(dx, dy) });
    register({ id: 'cursor-far-' + where, keys: ['Shift+' + key], label: `Move the drawing cursor 8 cells ${where}`, run: () => moveCursor(dx * 8, dy * 8) });
  }
  register({ id: 'cursor-press', keys: ['Space', 'Enter'], label: 'Flip the cell at the cursor, or stamp the pattern there', run: press });
  for (const [name = '', label = ''] of LIFE_TOOLS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.tool = name;
    b.textContent = label;
    if (LIFE_TOOL_TITLES[name]) b.title = LIFE_TOOL_TITLES[name];
    b.onclick = () => { tool = name; onTool(name); onHover(hover); };
    tools.append(b);
  }
  const turner = document.createElement('button');
  turner.type = 'button';
  turner.dataset.sim = 'turn';
  turner.textContent = 'Turn';
  turner.title = 'Turn the glider or the gun (R)';
  turner.onclick = turn;
  tools.append(turner);
  onTool(tool);
  return {
    get tool() { return tool; },
    get facing() { return facing; },
    action(name, x = 0) { if (queue.length < 32) queue.push([LIFE_OPS[name], x, 0, 0, 0]); },
    input() {
      const op = said === null ? next() : null;
      // The program does an op once for each number, however many ticks hold it
      if (op) said = [...op, count = count % 999_999_999 + 1].join(',');
      return said ?? NO_INPUT;
    },
    taken() { said = null; },
    clear() { queue.length = 0; stroke = null; said = null; },
    close() { queue.length = 0; stroke = null; },
  };
  function next(): number[] | undefined {
    if (stroke?.pending) {
      const op = [stroke.op, ...stroke.from, ...stroke.to];
      stroke.from = stroke.to;
      stroke.pending = false;
      if (stroke.ended) stroke = null;
      return op;
    }
    if (stroke?.ended) stroke = null;
    return queue.shift();
  }
}

/** The on-screen stick and buttons of `layout`, in `stick` and `buttons`. Returns what lets go of everything. */
export function mountTouch(stick: HTMLElement, buttons: HTMLElement, layout: TouchLayout, set: (state: TouchState) => void): () => void {
  let at = [0, 0];
  const held = new Set<number>(), knob = stick.querySelector('span') as HTMLElement;
  const push = () => set({ stick: at, held: [...held].flatMap(i => { const b = layout.buttons[i]; return b ? [[b[0], b[1]] as const] : []; }) });
  const centre = () => { at = [0, 0]; knob.style.transform = ''; };
  const move = (e: PointerEvent) => {
    const box = stick.getBoundingClientRect(), r = box.width / 2;
    const dx = Math.max(-1, Math.min(1, (e.clientX - box.left - r) / r)), dy = Math.max(-1, Math.min(1, (e.clientY - box.top - r) / r));
    at = [dx, dy];
    knob.style.transform = `translate(${dx * r * 0.6}px, ${dy * r * 0.6}px)`;
    push();
  };
  stick.onpointerdown = e => { e.preventDefault(); stick.setPointerCapture(e.pointerId); move(e); };
  stick.onpointermove = e => { if (stick.hasPointerCapture(e.pointerId)) move(e); };
  stick.onpointerup = stick.onpointercancel = stick.onlostpointercapture = () => { centre(); push(); };
  buttons.replaceChildren(...layout.buttons.map(([, , text, title], i) => {
    const b = button(text, { title, label: title });
    b.onpointerdown = e => { e.preventDefault(); b.setPointerCapture(e.pointerId); held.add(i); push(); };
    b.onpointerup = b.onpointercancel = b.onlostpointercapture = () => { held.delete(i); push(); };
    b.oncontextmenu = e => e.preventDefault();
    return b;
  }));
  return () => { centre(); held.clear(); push(); };
}

function escapeHtml(text: unknown) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** A game's `help` as key hints. */
export function controlsHintHtml(game: LiveGame) {
  if (game.id === 'life') {
    return '<kbd>Drag</kbd> Draw · <kbd>Right-drag</kbd> Erase · <kbd>R</kbd> Rotate stamp';
  }
  // `W S move · A D strafe · ← → turn · Space use · F action`
  return game.help.split(/\s*·\s*/u).filter(Boolean).map(segment => {
    const m = /^((?:[A-Z0-9←→↑↓+-]|Space|Enter|Esc|Shift|Ctrl|Tab)(?:\s+(?:[A-Z0-9←→↑↓+-]|Space|Enter|Esc|Shift|Ctrl|Tab))*)\s+(.+)$/u.exec(segment.trim());
    return m ? `<kbd>${escapeHtml(m[1])}</kbd> ${escapeHtml(m[2])}` : escapeHtml(segment.trim());
  }).join(' · ');
}
