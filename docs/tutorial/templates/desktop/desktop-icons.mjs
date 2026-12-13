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
  package: ['M21 8l-9-5-9 5v8l9 5 9-5zM3 8l9 5 9-5M12 13v8', '#b08cf0', '#6a43b8'],
  chat: ['M4 5h16v11H9l-5 4zM8 9.5h8M8 12.5h5', '#58b8f0', '#1f7cc2'],
  studio: ['M4 20L15 9l-2-2L2 18zM14 3v3M19.5 4.5l-2 2M21 10h-3M17 8l-2-2', '#ff9a6b', '#d4523a'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1', '#6dd3b2', '#23846a'],
  code: ['M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14', '#7c8cf8', '#3e48b8'],
  database: ['M4 5.5c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3', '#62a8d8', '#2a5f8e'],
  git: ['M6 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 17a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM18 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 7v10M18 10c0 4-6 3-12 7', '#f08a5d', '#b5482a'],
  doc: ['M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h6', '#9fb3c4', '#5b6f80'],
  chart: ['M4 20V11M10 20V5M16 20v-7M22 20H2', '#4cc38a', '#1d7d52'],
  repl: ['M3 4h18v16H3zM7 9l3 3-3 3M12 15h5', '#56657a', '#283241'],
  edit: ['M4 20h4L20 8l-4-4L4 16zM13.5 6.5l4 4', '#e6a85c', '#a86520'],
  js: ['M10 7v7.5a2.5 2.5 0 0 1-5 0M19 8.5a2.5 2.5 0 0 0-2.5-1.5c-1.4 0-2.5.9-2.5 2.2 0 3 5 1.8 5 4.8 0 1.4-1.1 2.3-2.6 2.3A2.6 2.6 0 0 1 14 15', '#f2d64b', '#b89512'],
  py: ['M12 3c-4 0-4 1.5-4 3v2h4.5v1H6c-2 0-3 1.5-3 4s1 4 3 4h2v-2.5c0-1.5 1-2.5 2.5-2.5h4c1.5 0 2.5-1 2.5-2.5V6c0-1.5-1-3-5-3zM12 21c4 0 4-1.5 4-3v-2h-4.5v-1H18c2 0 3-1.5 3-4M10 5.5h.01M14 18.5h.01', '#5a8fd8', '#2f5a9e'],
  activity: ['M3 12h4l3-7 4 14 3-7h4', '#f26d6d', '#b23434'],
  remix: ['M6 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM18 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM12 17a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 8c0 5 6 4 6 9M18 8c0 5-6 4-6 9', '#d68cf0', '#8a3fb0'],
  vector: ['M12 3l7 7-4 9H9l-4-9zM12 3v6.5M10.4 11a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 0 0-3.2 0', '#ff8f6b', '#c54d78'],
  robot: ['M4 20h8M8 20v-4l5-7 5 3M18 12v3M16 15h4M11.4 9a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 0 0-3.2 0', '#5ccf9b', '#257a72'],
  pixel: ['M7 5h4v2h2V5h4v2h2v5h-2v2h-2v2h-2v2h-2v-2H9v-2H7v-2H5V7h2z', '#ff7b73', '#c43b4a'],
  cube: ['M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9', '#f6a640', '#bf5e18'],
  dungeon: ['M5 21V8l7-5 7 5v13M9 21v-6a3 3 0 0 1 6 0v6', '#8a9a6a', '#4b5a33'],
  target: ['M12 5a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM12 2v5M12 17v5M2 12h5M17 12h5', '#d9534f', '#7d1f1d'],
  puzzle: ['M4 8h4a2 2 0 1 1 4 0h4v4a2 2 0 1 1 0 4v4H4v-4a2 2 0 1 0 0-4z', '#5fb8e8', '#2a6fb8'],
  gamepad: ['M6 8h12a4 4 0 0 1 4 4v1a4 4 0 0 1-7 2.6L14 14h-4l-1 1.6A4 4 0 0 1 2 13v-1a4 4 0 0 1 4-4zM7 11v3M5.5 12.5h3M16 12h.01M18 13.5h.01', '#8f7cf0', '#4b3bb0'],
  table: ['M3 4h18v16H3zM3 10h18M3 15h18M9 4v16M15 4v16', '#52c08a', '#1f7a50'],
  diagram: ['M3 3h7v6H3zM14 15h7v6h-7zM6.5 9v4a2 2 0 0 0 2 2H14', '#69a7f0', '#3159b8'],
  web: ['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM3 12h18M12 3c2.5 2.6 3.6 5.6 3.6 9s-1.1 6.4-3.6 9c-2.5-2.6-3.6-5.6-3.6-9S9.5 5.6 12 3z', '#5fa8d3', '#2c6188'],
  app: ['', '#7f9a8c', '#3d5a4c'],
};

const NAMES = {
  'canvas-paint': 'Canvas Paint', 'life-sim': 'Game of Life', 'tui-repl': 'Terminal REPL', 'tui-edit': 'Text Editor',
  pi: 'Pi Agent', 'data-explorer': 'Data Explorer', kilo: 'Kilo Editor', chip8: 'CHIP-8', 'calc-grid': 'Calc Grid',
  'canvas-diagram': 'Diagram',
};

const BY_APP = {
  'canvas-paint': 'paint', 'life-sim': 'life', 'tui-repl': 'repl', 'tui-edit': 'edit', kilo: 'edit', pi: 'pi',
  'data-explorer': 'chart', chip8: 'gamepad', 'calc-grid': 'table', 'canvas-diagram': 'diagram',
  fifteen: 'fifteen', vector: 'vector', qt: 'robot', art: 'pixel', cad: 'cube', nethack: 'dungeon', freedoom: 'target',
};
const BY_KIND = {
  terminal: 'terminal', 'file-explorer': 'folder', 'connect-agent': 'link',
  'sqlite-studio': 'database', 'git-viewer': 'git', 'markdown-studio': 'doc', 'forks-gallery': 'remix',
  procs: 'activity', editor: 'code', view: 'chart', canvas: 'paint', tui: 'repl',
};

export function iconKey(win = {}) {
  const app = win.appName || win.app?.id;
  if (app && BY_APP[app]) return BY_APP[app];
  if (app?.startsWith?.('puzzle-')) return 'puzzle';
  if (win.kind === 'terminal' && !win.isLocal) return 'shared';
  return BY_KIND[win.kind] || (win.kind === 'gui' || win.kind === 'local-app' ? 'gamepad' : 'app');
}

// Window titles of process apps default to the program name.
export function displayTitle(win = {}) {
  const title = win.title ?? '';
  return NAMES[title] ?? title.replace(/^([a-z0-9-]+)(?= · )/u, name => NAMES[name] ?? name);
}

function hue(text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

// Fill an element with the glyph for `key` (or a monogram of `label`).
export function paintIcon(el, key, label = '') {
  const spec = ICONS[key] ?? ICONS.app;
  el.classList.add('app-icon');
  el.setAttribute('aria-hidden', 'true');
  el.dataset.icon = key in ICONS ? key : 'app';
  if (spec[0]) {
    el.style.setProperty('--a', spec[1]);
    el.style.setProperty('--b', spec[2]);
    el.innerHTML = `<svg viewBox="0 0 24 24"><path d="${spec[0]}"/></svg>`;
  } else {
    const h = hue(label || '?');
    el.style.setProperty('--a', `hsl(${h} 55% 58%)`);
    el.style.setProperty('--b', `hsl(${(h + 25) % 360} 55% 36%)`);
    el.dataset.mono = (label.trim()[0] || '?').toUpperCase();
    el.replaceChildren();
  }
  return el;
}

export function createIcon(key, label) {
  return paintIcon(document.createElement('span'), key, label);
}

// Static markup names its glyph with data-icon; generated launchers get one from their id.
export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('.app-icon[data-icon]:empty:not([data-mono])')) paintIcon(el, el.dataset.icon, el.dataset.label);
}

export function decorateLauncher(button) {
  if (button.querySelector(':scope > .app-icon')) return;
  const label = button.textContent.trim();
  const id = button.id.replace(/^open-/u, '');
  const key = BY_APP[id] ?? (id.startsWith('puzzle-') ? 'puzzle' : 'app');
  const name = document.createElement('span');
  name.className = 'app-name';
  name.append(...button.childNodes);
  button.append(createIcon(key, label), name);
}
