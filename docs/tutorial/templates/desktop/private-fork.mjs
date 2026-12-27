// A private fork of the whole computer: "Fork from here" in the History bar, or "Fork" for now.
//
// It is a copy in this browser (`sandbox.fork`, a scratch branch in the page's Worker): files,
// terminals and running programs as they were at that moment, in the Desktop itself, where every
// command, file and program runs on the copy. Nothing done there is sent or shown to anyone, it needs
// nothing of the host, and it is gone once this tab closes or reloads. One is kept at a time: Back to
// shared leaves it as it is, and the status bar's chip opens it again.
//
// Pure except `mountForkBar`: page.mjs owns the windows, scripts/test/private-fork-windows.test.mjs
// checks what opens in a fork.

import { badge, button } from './desktop-design.mjs';
import { decodePoint, encode } from './app-saves.mjs';

/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** @typedef {import('./app-saves.mjs').SaveBranch} SaveBranch */
/** @typedef {import('./app-saves.mjs').SaveEntry} SaveEntry */
/** What a shared terminal printed, as `os/journals` keeps it. @typedef {{ id?: string, rows?: { command: { cmd: string, cwd: string }, user?: string, result: { cwd: string, stdout?: unknown, stderr?: unknown, exitCode?: number } }[] }} Journal */
/** A window of the fork: private, and of that fork only. @typedef {DesktopWindow & { forkId: string, earlier?: NonNullable<Journal['rows']> }} ForkWindow */

/** The error a write to the shared computer gets while the Desktop shows a private fork. */
export function inForkError() {
  return Object.assign(new Error('You are in a private fork. Go back to shared to change things for everyone.'), { code: 'IN_PRIVATE_FORK' });
}

const PROGRAMS = new Set(['tui', 'canvas', 'view']);

/**
 * The windows a private fork opens from the window manager's `list` at its moment. `windows` run on the
 * fork; `apps` open from their last saved point (their bytes are the page's content, not the
 * fork's); `left` are those a private copy cannot have: a live game is the players' inputs, and a
 * package's program is run for the room.
 * @param {readonly DesktopWindow[] | null | undefined} list
 * @param {readonly Journal[] | null | undefined} journals
 * @param {string} fork
 */
export function forkWindows(list, journals, fork) {
  /** @type {ForkWindow[]} */
  const windows = [];
  /** @type {DesktopWindow[]} */
  const apps = [];
  /** @type {DesktopWindow[]} */
  const left = [];
  for (const win of list ?? []) {
    const id = `${fork}-${win.id}`;
    const { kind, title, appName, pid, procTopic } = win;
    const program = pid && procTopic ? { pid, procTopic } : {};
    if (kind === 'terminal') {
      const earlier = journals?.find(j => j.id === `sh:${win.order}:${win.id}:`)?.rows ?? [];
      windows.push({ id, kind, title, appName, ...program, forkId: fork, ...(earlier.length ? { earlier } : {}) });
    } else if (PROGRAMS.has(kind) && pid && procTopic) windows.push({ id, kind, title, appName, ...program, forkId: fork });
    else if (kind === 'gui' && !win.sim && !win.pkg && win.points?.length) apps.push(win);
    else left.push(win);
  }
  return { windows, apps, left };
}

/**
 * Where an app window in a private fork keeps its points: this tab's memory. Its first points are the
 * shared window's, read by `readShared(branch, entry)`.
 * @param {{ readShared: (branch: SaveBranch, entry: SaveEntry) => Promise<Uint8Array> }} options
 */
export function forkSaves({ readShared }) {
  /** @type {Map<string, Blob>} */
  const kept = new Map();
  return {
    async list() { return []; },
    async verdict() {},
    async load(/** @type {SaveBranch} */ branch, /** @type {SaveEntry} */ entry) {
      const blob = kept.get(entry.id);
      return blob ? decodePoint(blob, entry) : readShared(branch, entry);
    },
    async save(/** @type {SaveBranch} */ branch, /** @type {Uint8Array} */ bytes, /** @type {string} */ label, /** @type {string | null | undefined} */ from, /** @type {string} */ path,
      /** @type {import('./app-saves.mjs').SaveAction | null | undefined} */ action, _inverse = false, /** @type {{ packed?: Awaited<ReturnType<typeof encode>> | null }} */ { packed = null } = {}) {
      const { blob, gzip, digest } = packed ?? await encode(bytes);
      const last = branch.entries.at(-1);
      if (last?.digest === digest && last.path === path) return branch;
      const entry = { id: crypto.randomUUID(), time: Date.now(), path, parent: from || null, action, digest, gzip, length: bytes.length, size: blob.size, label: String(label || 'Checkpoint').slice(0, 100) };
      kept.set(entry.id, blob);
      return { ...branch, entries: [...branch.entries, entry], head: entry.id, updated: entry.time };
    },
  };
}

const STYLE = `
#fork-bar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--os-space-2);padding:var(--os-space-2) var(--os-space-3);z-index:var(--os-z-bar);
  background:var(--os-violet,#7c5cff);color:#fff;font:var(--os-text-sm)/1.35 var(--os-font-sans)}
#fork-bar[hidden],#sb-fork[hidden]{display:none}
#fork-bar p{flex:1 1 12rem;margin:0;min-width:0}
#fork-bar button{background:#fff;color:#1b1433;border-color:#fff}
#fork-bar button.ghost{background:transparent;color:#fff;border-color:rgba(255,255,255,.7)}
#fork-bar button:focus-visible{outline:2px solid #fff;outline-offset:2px}
#topbar #sb-fork{background:var(--os-violet,#7c5cff);color:#fff;border-radius:99px;padding:2px 10px}
#topbar #sb-fork:focus-visible{outline:2px solid var(--os-focus);outline-offset:2px}
:root[data-private-fork] #shell-layout{display:flex;flex-direction:column;outline:3px solid var(--os-violet,#7c5cff);outline-offset:-3px}
:root[data-private-fork] #desktop{flex:1 1 0;height:auto}
/* The bar says where this is and who sees it; the session chip is about the VM left behind */
:root[data-private-fork] #sb-session{display:none}
@media (max-width:540px){#fork-bar p{flex-basis:100%}}
`;

/**
 * The fork's mark: a bar over the Desktop while it shows the fork, and a status bar chip while it does
 * not. `render(null)` takes both away.
 * @param {{ doc?: Document, onBack: () => unknown, onOpen: () => unknown, onDiscard: () => unknown, onCompare: () => unknown }} options
 */
export function mountForkBar({ doc = globalThis.document, onBack, onOpen, onDiscard, onCompare }) {
  if (!doc.getElementById('fork-style')) {
    const style = doc.createElement('style');
    style.id = 'fork-style';
    style.textContent = STYLE;
    doc.head.append(style);
  }
  const bar = doc.createElement('section');
  bar.id = 'fork-bar';
  bar.hidden = true;
  bar.setAttribute('aria-label', 'Private fork');
  const text = doc.createElement('p');
  const back = button('Back to shared', { variant: 'primary', size: 'sm', onClick: onBack });
  back.dataset.action = 'fork-back';
  const compare = button('Compare', { variant: 'ghost', size: 'sm', title: 'What differs between this fork and the shared computer', onClick: onCompare });
  const discard = button('Discard', { variant: 'ghost', size: 'sm', title: 'Delete this fork', onClick: onDiscard });
  discard.dataset.action = 'fork-discard';
  bar.append(badge('Private fork', 'neutral', { dot: false }), text, back, compare, discard);
  const layout = doc.getElementById('shell-layout');
  layout?.prepend(bar); // Over the windows, not a row of the chassis: its rows are the status bar, the Desktop and the taskbar
  const chip = button('Private fork', { variant: 'ghost', size: 'sm', onClick: onOpen });
  chip.id = 'sb-fork';
  chip.hidden = true;
  const session = doc.getElementById('sb-session');
  session?.parentNode?.insertBefore(chip, session);
  return {
    /** @param {{ label: string, left: number, home: string } | null} fork @param {boolean} [shown] */
    render(fork, shown = false) {
      bar.hidden = !fork || !shown;
      chip.hidden = !fork || shown;
      if (fork && shown) doc.documentElement.dataset.privateFork = 'true';
      else delete doc.documentElement.dataset.privateFork;
      if (!fork) return;
      back.textContent = fork.home;
      chip.title = `Open your private fork: the computer ${fork.label}`;
      text.textContent = `This computer ${fork.label}. Only you see it, and nothing you do here is shared. Reloading this tab deletes it.` +
        (fork.left ? ` ${fork.left === 1 ? 'One live game or package window stays' : `${fork.left} live game or package windows stay`} in shared.` : '');
    },
  };
}
