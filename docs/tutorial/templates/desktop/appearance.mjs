// Appearance & instance customization: theme, motion, sounds, wallpaper, accent palette,
// window chrome style, and instance name/description. Works identically in Private Persisted
// mode (stored in Chronolog's local private persisted branch + mirrored to localStorage for
// zero-flicker paint) and Shared mode (synced via `wm.setDesktopMeta` + `PATCH _tendril/room-meta`).
import { PALETTE } from './desktop-design.mjs';
import { desktopSounds } from './desktop-sounds.mjs';

const THEME = 'chronolog.desktop.theme';
const MOTION = 'chronolog.desktop.motion';
const privateMetaKey = () => 'chronolog.desktop.privateMeta:' + (globalThis.location?.pathname ?? '/');

const read = (/** @type {string} */ key) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (/** @type {string} */ key, /** @type {string | null | undefined} */ value) => {
  try {
    if (value === 'system' || value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
};

export const WALLPAPERS = Object.freeze([
  { id: 'default', label: 'Chronolog', swatch: 'linear-gradient(135deg, #0d261d 0%, #165c43 52%, #f3b544 100%)' },
  { id: 'dusk', label: 'Dusk', swatch: 'linear-gradient(135deg, #1b183d 0%, #42276a 55%, #b85d7c 100%)' },
  { id: 'midnight-grid', label: 'Blueprint', swatch: 'radial-gradient(circle at 25% 25%, #1d4e89 0%, #0b1829 70%)' },
  { id: 'botanical', label: 'Botanical', swatch: 'linear-gradient(145deg, #0b1f17 0%, #1d4d3a 55%, #4a7c59 100%)' },
  { id: 'warm-paper', label: 'Editorial', swatch: 'linear-gradient(135deg, #f3eadc 0%, #e1cfb5 55%, #b6895b 100%)' },
  { id: 'nebula', label: 'Nebula', swatch: 'linear-gradient(135deg, #160c2b 0%, #5b21b6 48%, #0ea5e9 100%)' },
  { id: 'matrix', label: 'Phosphor', swatch: 'linear-gradient(145deg, #05110a 0%, #0d3b20 55%, #22c55e 100%)' },
  { id: 'sunset', label: 'Sunset', swatch: 'linear-gradient(135deg, #3b1725 0%, #b4422c 52%, #f59e0b 100%)' },
]);

export const ACCENTS = Object.freeze([
  { id: 'emerald', label: 'Emerald', light: '#165c43', dark: '#6ed39f' },
  { id: 'amber', label: 'Amber', light: '#b45309', dark: '#f5b041' },
  { id: 'sky', label: 'Sky', light: '#0369a1', dark: '#5cc8ff' },
  { id: 'rose', label: 'Rose', light: '#be123c', dark: '#fb7185' },
  { id: 'violet', label: 'Violet', light: '#6d28d9', dark: '#b59cff' },
  { id: 'mono', label: 'Mono', light: '#27272a', dark: '#d4d4d8' },
]);

export const CHROMES = Object.freeze([
  { id: 'glass', label: 'Glass' },
  { id: 'crisp', label: 'Crisp' },
  { id: 'retro', label: 'Retro' },
]);

export function wallpaperSwatch(/** @type {string | undefined} */ id) {
  return (WALLPAPERS.find(w => w.id === id) ?? WALLPAPERS[0]).swatch;
}

export function accentColor(/** @type {string | undefined} */ id, dark = true) {
  const a = ACCENTS.find(item => item.id === id) ?? ACCENTS[0];
  return dark ? a.dark : a.light;
}

/** The theme to show for a stored preference and the system setting. */
export const resolveTheme = (/** @type {unknown} */ preference, /** @type {boolean} */ systemDark) =>
  (preference === 'light' || preference === 'dark' ? preference : systemDark ? 'dark' : 'light');

/** The look a desktop wears. @typedef {{ wallpaper?: string, accent?: string, theme?: string, chrome?: string }} DesktopStyle */
/** A desktop's own name, description and look. @typedef {{ name?: string, description?: string, style?: DesktopStyle }} DesktopMeta */

/** @returns {DesktopMeta | null} */
export function loadCachedPrivateMeta() {
  try {
    const raw = read(privateMetaKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveCachedPrivateMeta(/** @type {DesktopMeta | null | undefined} */ meta) {
  try {
    if (!meta || typeof meta !== 'object') localStorage.removeItem(privateMetaKey());
    else localStorage.setItem(privateMetaKey(), JSON.stringify(meta));
  } catch {}
}

/**
 * @param {Document} doc
 * @param {{ name: string, legend: string, options: string[][], value: string, onChange: (value: string) => unknown }} spec
 */
function choice(doc, { name, legend, options, value, onChange }) {
  const set = /** @type {HTMLFieldSetElement & { setValue?: (next: string) => void }} */ (doc.createElement('fieldset'));
  set.className = 'pop-choice';
  const title = doc.createElement('legend');
  title.textContent = legend;
  const seg = doc.createElement('div');
  seg.className = 'pop-seg';
  const inputs = new Map();
  for (const [key, text] of options) {
    const label = doc.createElement('label');
    const input = doc.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = key;
    input.checked = key === value;
    input.addEventListener('change', () => { if (input.checked) onChange(key); });
    inputs.set(key, input);
    const span = doc.createElement('span');
    span.textContent = text;
    label.append(input, span);
    seg.append(label);
  }
  set.append(title, seg);
  set.setValue = (/** @type {string} */ next) => {
    for (const [k, inp] of inputs) inp.checked = k === next;
  };
  return set;
}

export function mountAppearance(doc = document) {
  const root = doc.documentElement;
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const cached = loadCachedPrivateMeta();
  let theme = cached?.style?.theme ?? read(THEME) ?? 'system';
  let motion = read(MOTION) ?? 'system';
  let wallpaper = cached?.style?.wallpaper ?? 'default';
  let accent = cached?.style?.accent ?? 'emerald';
  let chrome = cached?.style?.chrome ?? 'glass';
  let metaName = cached?.name ?? '';
  let metaDescription = cached?.description ?? '';
  /** @type {((style: Required<DesktopStyle>) => unknown) | null} */
  let onStyleChange = null;
  const sounds = desktopSounds();

  function paint() {
    const dark = resolveTheme(theme, scheme.matches) === 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    if (wallpaper && wallpaper !== 'default') root.dataset.wallpaper = wallpaper;
    else delete root.dataset.wallpaper;
    if (accent && accent !== 'emerald') root.dataset.accent = accent;
    else delete root.dataset.accent;
    if (chrome && chrome !== 'glass') root.dataset.chrome = chrome;
    else delete root.dataset.chrome;
    const meta = /** @type {HTMLMetaElement | null} */ (doc.querySelector('meta[name=theme-color]'));
    if (meta) meta.content = dark ? PALETTE.dark.paper : PALETTE.light.paper;
    if (motion === 'system') delete root.dataset.motion; else root.dataset.motion = motion;
  }
  scheme.addEventListener('change', paint);
  paint();

  const host = doc.getElementById('appearance-settings');
  /** @type {ReturnType<typeof choice> | null} */
  let themeControl = null;
  /** @type {ReturnType<typeof choice> | null} */
  let chromeControl = null;
  const wpButtons = new Map();
  const acButtons = new Map();

  function syncControls() {
    themeControl?.setValue?.(theme);
    chromeControl?.setValue?.(chrome);
    for (const [id, btn] of wpButtons) btn.setAttribute('aria-pressed', String(id === wallpaper));
    for (const [id, btn] of acButtons) btn.setAttribute('aria-pressed', String(id === accent));
  }

  function currentStyle() {
    return { wallpaper, accent, theme, chrome };
  }

  function emitStyle() {
    paint();
    syncControls();
    onStyleChange?.(currentStyle());
  }

  if (host) {
    themeControl = choice(doc, {
      name: 'os-theme',
      legend: 'Theme',
      value: theme,
      options: [['system', 'Match system'], ['light', 'Light'], ['dark', 'Dark']],
      onChange: value => { theme = value; write(THEME, value); emitStyle(); },
    });
    themeControl.dataset.panelOnly = 'customize';

    const wpSet = doc.createElement('fieldset');
    wpSet.className = 'pop-choice';
    wpSet.dataset.panelOnly = 'customize';
    const wpLegend = doc.createElement('legend');
    wpLegend.textContent = 'Wallpaper';
    const wpGrid = doc.createElement('div');
    wpGrid.className = 'swatch-grid';
    for (const wp of WALLPAPERS) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch-btn';
      btn.dataset.wallpaper = wp.id;
      btn.title = wp.label;
      btn.setAttribute('aria-pressed', String(wp.id === wallpaper));
      const chip = doc.createElement('span');
      chip.className = 'swatch-chip';
      chip.style.background = wp.swatch;
      const lbl = doc.createElement('span');
      lbl.textContent = wp.label;
      btn.append(chip, lbl);
      btn.addEventListener('click', () => { wallpaper = wp.id; emitStyle(); });
      wpButtons.set(wp.id, btn);
      wpGrid.append(btn);
    }
    wpSet.append(wpLegend, wpGrid);

    const acSet = doc.createElement('fieldset');
    acSet.className = 'pop-choice';
    acSet.dataset.panelOnly = 'customize';
    const acLegend = doc.createElement('legend');
    acLegend.textContent = 'Accent';
    const acRow = doc.createElement('div');
    acRow.className = 'accent-row';
    for (const ac of ACCENTS) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'accent-dot';
      btn.dataset.accent = ac.id;
      btn.title = ac.label;
      btn.setAttribute('aria-label', ac.label);
      btn.setAttribute('aria-pressed', String(ac.id === accent));
      btn.style.background = ac.dark;
      btn.addEventListener('click', () => { accent = ac.id; emitStyle(); });
      acButtons.set(ac.id, btn);
      acRow.append(btn);
    }
    acSet.append(acLegend, acRow);

    chromeControl = choice(doc, {
      name: 'os-chrome',
      legend: 'Window style',
      value: chrome,
      options: CHROMES.map(c => [c.id, c.label]),
      onChange: value => { chrome = value; emitStyle(); },
    });
    chromeControl.dataset.panelOnly = 'customize';

    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pop-toggle';
    const paintSounds = () => {
      toggle.setAttribute('aria-pressed', String(sounds.enabled));
      toggle.textContent = sounds.enabled ? 'On' : 'Off';
    };
    toggle.addEventListener('click', () => { sounds.setEnabled(!sounds.enabled); paintSounds(); });
    paintSounds();
    const soundRow = doc.createElement('div');
    soundRow.className = 'pop-switch';
    const soundText = doc.createElement('span');
    soundText.id = 'sounds-label';
    soundText.textContent = 'Sounds';
    const soundHint = doc.createElement('small');
    soundHint.textContent = 'Quiet sounds when a window opens, for notifications and for errors.';
    soundText.append(soundHint);
    toggle.setAttribute('aria-labelledby', 'sounds-label');
    soundRow.append(soundText, toggle);

    // Motion and sounds are about this device, not the look of the VM: they live in Settings
    const motionControl = choice(doc, {
      name: 'os-motion',
      legend: 'Motion',
      value: motion,
      options: [['system', 'Match system'], ['reduce', 'Reduced'], ['full', 'Full']],
      onChange: value => { motion = value; write(MOTION, value); paint(); },
    });
    motionControl.dataset.panelOnly = soundRow.dataset.panelOnly = 'settings';

    host.replaceChildren(
      themeControl,
      wpSet,
      acSet,
      chromeControl,
      motionControl,
      soundRow,
    );
  }

  return {
    currentStyle,
    currentMeta() {
      return { name: metaName, description: metaDescription, style: currentStyle() };
    },
    applyMeta(/** @type {DesktopMeta | null | undefined} */ meta) {
      if (!meta || typeof meta !== 'object') return;
      if (typeof meta.name === 'string') metaName = meta.name;
      if (typeof meta.description === 'string') metaDescription = meta.description;
      if (meta.style && typeof meta.style === 'object') {
        if (typeof meta.style.wallpaper === 'string') wallpaper = meta.style.wallpaper;
        if (typeof meta.style.accent === 'string') accent = meta.style.accent;
        if (meta.style.theme === 'system' || meta.style.theme === 'light' || meta.style.theme === 'dark') theme = meta.style.theme;
        if (meta.style.chrome === 'glass' || meta.style.chrome === 'crisp' || meta.style.chrome === 'retro') chrome = meta.style.chrome;
      }
      paint();
      syncControls();
    },
    toggleTheme() {
      const currentDark = doc.documentElement.dataset.theme === 'dark';
      theme = currentDark ? 'light' : 'dark';
      write(THEME, theme);
      emitStyle();
      return theme;
    },
    onStyleChange(/** @type {(style: Required<DesktopStyle>) => unknown} */ fn) { onStyleChange = fn; },
  };
}
