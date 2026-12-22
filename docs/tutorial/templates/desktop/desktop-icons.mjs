// App icons and display names shared by the drawer, taskbar, desktop and
// window titlebars. Glyphs are 24x24 stroke drawings on a gradient tile.
const ICONS = {
  home: ['M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', '#f0a35e', '#c8612c'],
  terminal: ['M5 7l5 5-5 5M12 17h7', '#3f4f5c', '#1b252d'],
  shared: ['M5 7l5 5-5 5M12 17h7', '#d99a2b', '#a15c12'],
  folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', '#4fa4e0', '#2867b0'],
  pi: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z', '#5fd0a0', '#16795a'],
  paint: ['M18.4 3.6a2 2 0 0 1 2.8 2.8L12 15.6 8.4 12zM8 13c-2.5 0-4 1.6-4 4 0 1.5-.7 2.5-1.5 3 3.5.5 7.5-.5 7.5-4.5', '#f27aa0', '#b63c6a'],
  life: ['M4 4h6v6H4zM14 4h6v6h-6zM9 14h6v6H9z', '#47c5d6', '#147d8f'],
  fifteen: ['M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM15.5 17h3', '#f6c453', '#c88414'],
  chat: ['M4 5h16v11H9l-5 4zM8 9.5h8M8 12.5h5', '#58b8f0', '#1f7cc2'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1', '#6dd3b2', '#23846a'],
  chart: ['M4 20V11M10 20V5M16 20v-7M22 20H2', '#4cc38a', '#1d7d52'],
  repl: ['M3 4h18v16H3zM7 9l3 3-3 3M12 15h5', '#56657a', '#283241'],
  activity: ['M3 12h4l3-7 4 14 3-7h4', '#f26d6d', '#b23434'],
  remix: ['M6 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM18 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM12 17a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 8c0 5 6 4 6 9M18 8c0 5-6 4-6 9', '#d68cf0', '#8a3fb0'],
  dungeon: ['M5 21V8l7-5 7 5v13M9 21v-6a3 3 0 0 1 6 0v6', '#8a9a6a', '#4b5a33'],
  target: ['M12 5a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM12 2v5M12 17v5M2 12h5M17 12h5', '#d9534f', '#7d1f1d'],
  puzzle: ['M4 8h4a2 2 0 1 1 4 0h4v4a2 2 0 1 1 0 4v4H4v-4a2 2 0 1 0 0-4z', '#5fb8e8', '#2a6fb8'],
  whiteboard: ['M4 5h16v11H4zM8 20l4-4 4 4M7.5 12.5l3-4 2.5 3 1.5-2 2 3', '#8f8cf2', '#5046c8'],
  chess: ['M9 20h6M8 17h8M10 17l-.5-5h5L14 17M9.5 12h5M10 9.5h4M12 4v2.5M10.8 5.2h2.4', '#c9a26b', '#7a5530'],
  gamepad: ['M6 8h12a4 4 0 0 1 4 4v1a4 4 0 0 1-7 2.6L14 14h-4l-1 1.6A4 4 0 0 1 2 13v-1a4 4 0 0 1 4-4zM7 11v3M5.5 12.5h3M16 12h.01M18 13.5h.01', '#8f7cf0', '#4b3bb0'],
  globe: ['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM3.6 9h16.8M3.6 15h16.8M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18', '#38bdf8', '#0284c7'],
  browser: ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3 9.5h18M6 7.3h.01M8.5 7.3h.01M11 12l5.5 2-2.3 1-1 2.3z', '#7cc4f5', '#1f6fae'],
  rooms: ['M9 6a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM3.5 19c0-2.8 2.5-5 5.5-5s5.5 2.2 5.5 5M16.5 6.5a2.5 2.5 0 1 1 0 5M20.5 19c0-2.2-1.5-4.1-3.8-4.7', '#6ed39f', '#15803d'],
  palette: ['M12 3a9 9 0 0 0 0 18h1.5a2 2 0 0 0 1.4-3.4 1.8 1.8 0 0 1 1.3-3.1H18a3 3 0 0 0 3-3A8.5 8.5 0 0 0 12 3zM7.5 11.5h.01M10 8h.01M14 8h.01M16.5 11h.01', '#f472b6', '#be185d'],
  agent: ['M8 8h8a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3zM12 4v4M9.5 13h.01M14.5 13h.01M10 16.5h4', '#8f8cf2', '#5046c8'],
  history: ['M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5M12 7.5V12l3 2', '#f0a35e', '#c8612c'],
  shield: ['M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6zM9.5 12.2l1.8 1.8 3.6-3.8', '#4cc38a', '#1d7d52'],
  app: ['', '#7f9a8c', '#3d5a4c'],
};

/** @type {Record<string, string>} */
const NAMES = { pi: 'Pi Agent' };

/** @type {Record<string, string>} */
const BY_APP = {
  pi: 'pi', fifteen: 'fifteen', nethack: 'dungeon', freedoom: 'target', life: 'life',
  excalidraw: 'whiteboard', notebook: 'chart', chess: 'chess', puzzles: 'puzzle',
};
/** @type {Record<string, string>} */
const BY_KIND = {
  terminal: 'terminal', 'file-explorer': 'folder', 'live-preview': 'globe', 'shared-browser': 'browser', 'connect-agent': 'link', 'forks-gallery': 'remix',
  procs: 'activity', puzzles: 'puzzle', view: 'chart', canvas: 'paint', tui: 'repl',
};

/** What a window's icon and title are read from. @typedef {{ kind?: string, title?: string, appName?: string | null, app?: { id?: string }, isLocal?: boolean }} IconSubject */

export function iconKey(/** @type {IconSubject} */ win = {}) {
  const app = win.appName || win.app?.id;
  if (app && BY_APP[app]) return BY_APP[app];
  if (app?.startsWith?.('puzzle-')) return 'puzzle';
  if (win.kind === 'terminal' && !win.isLocal) return 'shared';
  return BY_KIND[win.kind ?? ''] || (win.kind === 'gui' || win.kind === 'local-app' ? 'gamepad' : 'app');
}

// Window titles of process apps default to the program name.
export function displayTitle(/** @type {IconSubject} */ win = {}) {
  const title = win.title ?? '';
  return NAMES[title] ?? title.replace(/^([a-z0-9-]+)(?= · )/u, name => NAMES[name] ?? name);
}

function hue(/** @type {string} */ text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + /** @type {number} */ (ch.codePointAt(0))) % 360;
  return h;
}

// Fill an element with the glyph for `key` (or a monogram of `label`).
export function paintIcon(/** @type {HTMLElement} */ el, /** @type {string} */ key, label = '') {
  const spec = /** @type {Record<string, string[]>} */ (ICONS)[key] ?? ICONS.app;
  el.classList.add('app-icon');
  el.setAttribute('aria-hidden', 'true');
  el.dataset.icon = key in ICONS ? key : 'app';
  if (spec[0]) {
    el.style.setProperty('--a', spec[1]);
    el.style.setProperty('--b', spec[2]);
    el.innerHTML = `<svg viewBox="0 0 24 24"><path d="${spec[0]}"/></svg>`;
    // Repainted from a monogram (a reused taskbar button): the letter goes
    delete el.dataset.mono;
  } else {
    const h = hue(label || '?');
    el.style.setProperty('--a', `hsl(${h} 55% 58%)`);
    el.style.setProperty('--b', `hsl(${(h + 25) % 360} 55% 36%)`);
    el.dataset.mono = (label.trim()[0] || '?').toUpperCase();
    el.replaceChildren();
  }
  return el;
}

export function createIcon(/** @type {string} */ key, /** @type {string} */ label = '') {
  return paintIcon(document.createElement('span'), key, label);
}

// Static markup names its glyph with data-icon; generated launchers get one from their id.
export function hydrateIcons(/** @type {ParentNode} */ root = document) {
  for (const el of root.querySelectorAll('.app-icon[data-icon]:empty:not([data-mono])')) paintIcon(el, /** @type {string} the selector requires it */ (el.dataset.icon), el.dataset.label);
}
