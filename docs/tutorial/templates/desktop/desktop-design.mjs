// The Desktop's design system: one set of tokens (colours, spacing, radii, shadows, type, motion)
// for the light and dark themes, published as `--os-*` CSS custom properties, and five small
// primitives built on them: button, badge, panel, dialog and toast, plus a polite announcer.
//
// The token CSS is generated from the data below. index.html carries the same CSS between the
// `os-design:begin` and `os-design:end` markers so the first paint is already themed;
// scripts/test/desktop-design.test.mjs fails when the two differ and prints the block to paste.
// Vanilla DOM: text is always set as text, never parsed as HTML.

const hex = (/** @type {number[]} */ v) => '#' + v.map(c => Math.round(Math.max(0, Math.min(255, c))).toString(16).padStart(2, '0')).join('');
const rgb = (/** @type {string} */ h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
/** `a` moved toward `b` by `t` (0..1), as an opaque hex colour. */
export const mixHex = (/** @type {string} */ a, /** @type {string} */ b, /** @type {number} */ t) => hex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * t));

// Base colours. Every text colour here reaches 4.5:1 on every surface of its theme
// (scripts/test/desktop-design.test.mjs checks TEXT_PAIRS).
const base = {
  light: {
    wall: '#e9eee7', paper: '#f7f3e8', surface: '#fffdf7', 'surface-2': '#f3f5ef', 'surface-3': '#dcece1',
    ink: '#163828', muted: '#466454', faint: '#4c695c',
    accent: '#146344', 'on-accent': '#ffffff', shared: '#914309', 'on-shared': '#ffffff',
    ok: '#146344', warn: '#8a520e', danger: '#ac2146', info: '#03649a', violet: '#68439b',
    focus: '#146344',
    // Kept from the original chrome: brighter tints and greener lines than a plain mix.
    'accent-soft': '#d9efe1', 'shared-soft': '#faeace', 'info-soft': '#dceef8', line: '#d4dfd5', 'line-strong': '#afc8b7',
  },
  dark: {
    wall: '#0b1310', paper: '#0e1612', surface: '#111c17', 'surface-2': '#17251f', 'surface-3': '#1f3129',
    ink: '#f3efe4', muted: '#9eb5aa', faint: '#91aa9e',
    accent: '#6ed39f', 'on-accent': '#071911', shared: '#f3b544', 'on-shared': '#0c1410',
    ok: '#6ed39f', warn: '#f2b866', danger: '#fb7185', info: '#38bdf8', violet: '#c4b5fd',
    focus: '#6ed39f',
  },
};
export const TONES = Object.freeze(['accent', 'shared', 'ok', 'warn', 'danger', 'info', 'violet']);

/** Colours by token name. @typedef {Record<string, string>} Colours */

/** @param {Colours} c @param {boolean} dark */
function derive(c, dark) {
  /** @type {Colours} */
  const out = { ...c };
  // Tinted backgrounds for badges and banners: opaque, so their contrast is computable.
  for (const tone of TONES) out[tone + '-soft'] = c[tone + '-soft'] ?? mixHex(c.surface, c[tone], dark ? .16 : .12);
  out.line = c.line ?? mixHex(c.surface, c.accent, .14);
  out['line-strong'] = c['line-strong'] ?? mixHex(c.surface, c.accent, .26);
  return out;
}

/** Final colours per theme (`light`, `dark`), as opaque hex. */
export const PALETTE = Object.freeze({ light: Object.freeze(derive(base.light, false)), dark: Object.freeze(derive(base.dark, true)) });

/** Overrides under `prefers-contrast: more`: stronger text, borders and focus; opaque glass. */
export const MORE_CONTRAST = Object.freeze({
  light: Object.freeze({ ink: '#0b1f16', muted: '#23392e', faint: '#2b4236', line: '#6d8679', 'line-strong': '#3f5a4c', focus: '#0b4a32' }),
  dark: Object.freeze({ ink: '#ffffff', muted: '#dbe8e1', faint: '#cfdfd7', line: '#6f8d7e', 'line-strong': '#a3c2b2', focus: '#9df0c4' }),
});

/** Theme-independent scales. */
export const SCALE = Object.freeze({
  space: { 1: '4px', 2: '8px', 3: '12px', 4: '16px', 5: '24px', 6: '32px' },
  radius: { xs: '6px', sm: '8px', md: '12px', lg: '18px', pill: '999px' },
  text: { xs: '11px', sm: '12.5px', md: '13.5px', base: '15px', lg: '17px', xl: '20px', '2xl': '26px' },
  weight: { regular: '450', medium: '560', strong: '650', heavy: '720' },
  font: {
    sans: 'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    mono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  motion: { fast: '120ms', base: '200ms', slow: '320ms', ease: 'cubic-bezier(.2, .8, .2, 1)', 'ease-in': 'cubic-bezier(.4, 0, 1, 1)' },
  z: { drawer: '70', bar: '80', dialog: '9000', toast: '9500' },
});
const SHADOWS = {
  light: { sm: '0 1px 2px rgba(9, 34, 25, .12)', md: '0 24px 54px -22px rgba(9, 34, 25, .5), 0 6px 16px -8px rgba(9, 34, 25, .28)', lg: '0 28px 70px -20px rgba(9, 34, 25, .5)' },
  dark: { sm: '0 1px 2px rgba(0, 0, 0, .4)', md: '0 28px 64px -22px rgba(0, 0, 0, .8), 0 6px 18px -8px rgba(0, 0, 0, .55)', lg: '0 30px 80px -20px rgba(0, 0, 0, .8)' },
};

/**
 * Text colour on background colour, per theme: each pair must reach 4.5:1 (WCAG AA, normal text),
 * in the normal and the more-contrast palette. `[foreground, background]` token names.
 */
export const TEXT_PAIRS = Object.freeze([
  ...['ink', 'muted', 'faint'].flatMap(fg => ['surface', 'surface-2', 'surface-3', 'wall', 'paper'].map(bg => [fg, bg])),
  ...TONES.flatMap(tone => [[tone, 'surface'], [tone, 'surface-2'], [tone, tone + '-soft']]),
  ['ink', 'accent-soft'], ['ink', 'shared-soft'],
  ['on-accent', 'accent'], ['on-shared', 'shared'],
  ['surface', 'ink'], // toasts are inverted
]);
/** Non-text pairs that must reach 3:1 (WCAG 1.4.11): the focus ring on what it surrounds. */
export const UI_PAIRS = Object.freeze([['focus', 'surface'], ['focus', 'surface-2'], ['focus', 'wall']]);
/** Borders that must reach 3:1 when more contrast is asked for. */
export const MORE_CONTRAST_UI_PAIRS = Object.freeze([['line-strong', 'surface'], ['line', 'surface'], ...UI_PAIRS]);

// Older names in index.html and the panels map onto the tokens, so existing chrome follows them.
export const LEGACY = Object.freeze({
  '--deck-bg': 'wall', '--deck-surface': 'surface', '--deck-surface-2': 'surface-2', '--deck-hover': 'surface-3',
  '--deck-ink': 'ink', '--deck-muted': 'muted', '--deck-subtle': 'faint', '--deck-line': 'line', '--deck-line-strong': 'line-strong',
  '--mint': 'accent', '--mint-soft': 'accent-soft', '--on-mint': 'on-accent',
  '--accent': 'shared', '--accent-ink': 'on-shared', '--on-accent': 'on-shared', '--accent-soft': 'shared-soft',
  '--cyan': 'info', '--cyan-soft': 'info-soft', '--ok': 'ok', '--warn': 'danger', '--violet': 'violet',
  // Kit panels (forks, devices) mounted in a window use the Desktop's colours.
  '--ds-paper': 'paper', '--ds-surface': 'surface', '--ds-surface-2': 'surface-2', '--ds-surface-3': 'surface-3',
  '--ds-ink': 'ink', '--ds-muted': 'muted', '--ds-faint': 'faint', '--ds-line': 'line', '--ds-line-strong': 'line-strong',
  '--ds-accent': 'accent', '--ds-on-accent': 'on-accent', '--ds-ok': 'ok', '--ds-ok-soft': 'ok-soft', '--ds-warn': 'warn', '--ds-warn-soft': 'warn-soft',
  '--ds-danger': 'danger', '--ds-danger-soft': 'danger-soft', '--ds-info': 'info', '--ds-info-soft': 'info-soft',
  // The kit's accent tint and the text on it (@tendriller/kit/ui/foundation): accent on accent-soft is a tested pair
  '--ds-accent-soft': 'accent-soft', '--ds-accent-ink': 'accent',
});
/**
 * The kit's shape, type and glass tokens (@tendriller/kit/ui/foundation) take the Desktop's, so kit
 * panels in a window match the chrome. Glass is the 88% tint that keeps text at 4.5:1 over any
 * wallpaper. Declared in both theme blocks, because the kit redeclares them for dark.
 */
export const KIT_SHAPE = Object.freeze({
  '--ds-r-xs': 'r-xs', '--ds-r-sm': 'r-sm', '--ds-r': 'r-md', '--ds-r-lg': 'r-lg',
  '--ds-font': 'font-sans', '--ds-mono': 'font-mono', '--ds-ease': 'motion-ease',
  '--ds-shadow-sm': 'shadow-sm', '--ds-shadow': 'shadow-md', '--ds-shadow-lg': 'shadow-lg', '--ds-glass': 'glass-strong',
});

const decl = (/** @type {Record<string, string>} */ vars, /** @type {string} */ indent) => Object.entries(vars).map(([k, v]) => `${indent}${k}: ${v};`).join('\n');
const colours = (/** @type {Colours} */ palette) => Object.fromEntries(Object.entries(palette).map(([k, v]) => ['--os-' + k, v]));
const scale = () => {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [group, values] of Object.entries(SCALE)) {
    const prefix = /** @type {Record<string, string>} */ ({ space: 'space', radius: 'r', text: 'text', weight: 'weight', font: 'font', motion: 'motion', z: 'z' })[group];
    for (const [k, v] of Object.entries(values)) out[`--os-${prefix}-${k}`] = v;
  }
  return out;
};
const shadows = (/** @type {'light' | 'dark'} */ theme) => Object.fromEntries(Object.entries(SHADOWS[theme]).map(([k, v]) => ['--os-shadow-' + k, v]));
const glass = {
  '--os-glass': 'color-mix(in srgb, var(--os-surface) 70%, transparent)',
  '--os-glass-strong': 'color-mix(in srgb, var(--os-surface) 88%, transparent)',
  '--os-hover': 'color-mix(in srgb, var(--os-ink) 8%, transparent)',
  '--os-press': 'color-mix(in srgb, var(--os-ink) 13%, transparent)',
  '--os-ring': '0 0 0 2px var(--os-surface), 0 0 0 4px var(--os-focus)',
};
const legacy = () => Object.fromEntries(Object.entries({ ...LEGACY, ...KIT_SHAPE }).map(([k, token]) => [k, `var(--os-${token})`]));
const opaqueGlass = { '--os-glass': 'var(--os-surface)', '--os-glass-strong': 'var(--os-surface)', '--glass': 'var(--os-surface)', '--glass-strong': 'var(--os-surface)', '--glass-line': 'var(--os-line-strong)' };

// Accessibility rules for the whole Desktop: focus rings, reduced motion (system or the
// `data-motion=reduce` setting), forced colours.
const A11Y_CSS = `
:focus-visible { outline: 2px solid var(--os-focus); outline-offset: 2px; }
.wm-window:focus-visible { outline-offset: -2px; }
.os-sr-only { position: absolute !important; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.os-skip { position: fixed; left: 8px; top: -60px; z-index: 10000; padding: 8px 12px; border-radius: var(--os-r-sm); background: var(--os-ink); color: var(--os-surface); font: 650 var(--os-text-sm) var(--os-font-sans); text-decoration: none; }
.os-skip:focus { top: 8px; }
@keyframes os-window-in { from { opacity: 0; transform: translateY(8px) scale(.985); } }
@keyframes os-window-out { to { opacity: 0; transform: translateY(6px) scale(.97); } }
@keyframes os-toast-in { from { opacity: 0; transform: translateY(8px); } }
.wm-window.os-closing { animation: os-window-out var(--os-motion-fast) var(--os-motion-ease-in) forwards; pointer-events: none; }
.os-minimize-ghost { position: fixed; z-index: var(--os-z-bar); pointer-events: none; border-radius: var(--os-r-md); background: var(--os-surface); box-shadow: var(--os-shadow-md); border: 1px solid var(--os-line-strong);
  transition: transform var(--os-motion-slow) var(--os-motion-ease), opacity var(--os-motion-slow) var(--os-motion-ease); transform-origin: top left; }
@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion=full]) *, :root:not([data-motion=full]) *::before, :root:not([data-motion=full]) *::after {
    animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; scroll-behavior: auto !important; }
}
:root[data-motion=reduce] *, :root[data-motion=reduce] *::before, :root[data-motion=reduce] *::after {
  animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; scroll-behavior: auto !important; }
@media (forced-colors: active) {
  .wm-window, .os-panel, .os-dialog, .os-toast, .sb-pop, #sidebar, .palette-box { border: 1px solid CanvasText; }
  .wm-window.focused { outline: 3px solid Highlight; outline-offset: -3px; }
  .wm-titlebar button[data-action]::before, .wm-ctl::before { forced-color-adjust: none; background: ButtonText; }
  .wm-badge::before, .os-badge::before { forced-color-adjust: none; background: CanvasText; }
  #window-tabs .wtab.active, .os-btn.primary { outline: 2px solid Highlight; }
  .app-icon { forced-color-adjust: none; }
  /* States drawn only with a fill vanish in forced colours: outline them */
  [aria-pressed=true], [aria-checked=true][role=menuitemradio], [aria-selected=true], .palette-item.selected,
  #window-tabs .wtab[aria-current=true] { outline: 2px solid Highlight; outline-offset: -2px; }
  :disabled { color: GrayText; }
}
/* 200% zoom and small screens. The palette fits a short viewport and its list scrolls. */
.palette-box { max-height: calc(100dvh - 12vh - 16px); }
.palette-box .palette-list { flex: 1 1 auto; min-height: 0; max-height: 340px; }
@media (max-height: 520px) { #cmd-palette { padding-top: 8px; } .palette-box { max-height: calc(100dvh - 16px); } }
/* A narrow window keeps its title and Close: Share (invite) and Fork show only their icon (their words
   stay for screen readers), other buttons shorten, and the badge and viewer count step aside */
.wm-titlebar { container: wm-bar / inline-size; }
.wm-titlebar > button:is([data-action=maximize], [data-action=close]) { flex-shrink: 0; }
@container wm-bar (max-width: 380px) {
  .wm-titlebar .wm-badge, .wm-titlebar .wm-viewers { display: none; }
  .wm-titlebar .wm-sync-pill { max-width: 88px; }
  .wm-titlebar button:is([data-action=invite], [data-action=fork]) { font-size: 0; gap: 0; padding: 0; width: 30px; flex-shrink: 0; }
  .wm-titlebar button[data-action]:not([data-action=invite], [data-action=fork], [data-action=minimize], [data-action=maximize], [data-action=close]) {
    min-width: 0; max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: block; }
}`;

// The primitives. Class names are `os-*`; tones come from data-tone.
const PRIMITIVES_CSS = `
.os-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--os-space-2); min-height: 32px; padding: 0 var(--os-space-3);
  border: 1px solid var(--os-line-strong); border-radius: var(--os-r-sm); background: var(--os-surface-2); color: var(--os-ink);
  font: var(--os-weight-strong) var(--os-text-sm)/1 var(--os-font-sans); cursor: pointer; text-decoration: none; white-space: nowrap;
  transition: background var(--os-motion-fast), border-color var(--os-motion-fast), color var(--os-motion-fast); }
.os-btn:hover:not(:disabled) { background: var(--os-surface-3); }
.os-btn:active:not(:disabled) { background: var(--os-press); }
.os-btn:disabled { opacity: .45; cursor: not-allowed; }
.os-btn.primary { background: var(--os-accent); border-color: transparent; color: var(--os-on-accent); }
.os-btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--os-accent) 88%, var(--os-ink)); }
.os-btn.shared { background: var(--os-shared); border-color: transparent; color: var(--os-on-shared); }
.os-btn.ghost { background: transparent; border-color: transparent; color: var(--os-muted); }
.os-btn.ghost:hover:not(:disabled) { background: var(--os-hover); color: var(--os-ink); }
.os-btn.danger { background: var(--os-danger-soft); border-color: color-mix(in srgb, var(--os-danger) 40%, transparent); color: var(--os-danger); }
.os-btn.sm { min-height: 26px; padding: 0 var(--os-space-2); font-size: var(--os-text-xs); }
.os-btn.icon { width: 32px; padding: 0; }
.os-btn.icon.sm { width: 26px; }
.os-btn svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
@media (pointer: coarse) { .os-btn { min-height: 44px; } .os-btn.icon { width: 44px; } }
.os-badge { display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 8px; border-radius: var(--os-r-pill); white-space: nowrap;
  font: var(--os-weight-strong) var(--os-text-xs)/1 var(--os-font-sans); color: var(--os-muted); background: var(--os-surface-2); border: 1px solid var(--os-line); }
.os-badge::before { content: ""; width: 7px; height: 7px; border-radius: 99px; background: currentColor; }
.os-badge.plain::before { content: none; }
${TONES.map(t => `.os-badge[data-tone=${t}] { color: var(--os-${t}); background: var(--os-${t}-soft); border-color: color-mix(in srgb, var(--os-${t}) 35%, transparent); }`).join('\n')}
.os-panel { display: flex; flex-direction: column; min-width: 0; border-radius: var(--os-r-md); background: var(--os-surface); color: var(--os-ink);
  border: 1px solid var(--os-line); box-shadow: var(--os-shadow-sm); font: var(--os-text-md)/1.45 var(--os-font-sans); }
.os-panel-head { display: flex; align-items: center; gap: var(--os-space-2); padding: var(--os-space-2) var(--os-space-3); border-bottom: 1px solid var(--os-line); }
.os-panel-head h2 { flex: 1; min-width: 0; margin: 0; font: var(--os-weight-strong) var(--os-text-md) var(--os-font-sans); }
.os-panel-body { padding: var(--os-space-3); min-height: 0; overflow: auto; }
.os-panel-foot { display: flex; justify-content: flex-end; gap: var(--os-space-2); padding: var(--os-space-2) var(--os-space-3); border-top: 1px solid var(--os-line); }
.os-dialog { width: min(28rem, calc(100vw - 32px)); max-height: calc(100dvh - 48px); padding: 0; border: 1px solid var(--os-line-strong); border-radius: var(--os-r-lg);
  background: var(--os-surface); color: var(--os-ink); box-shadow: var(--os-shadow-lg); font: var(--os-text-md)/1.5 var(--os-font-sans); }
.os-dialog[open] { animation: os-window-in var(--os-motion-base) var(--os-motion-ease); }
.os-dialog::backdrop { background: color-mix(in srgb, var(--os-wall) 55%, #000 30%); backdrop-filter: blur(4px); }
.os-dialog .os-panel { border: 0; box-shadow: none; background: transparent; }
.os-dialog .os-panel-head h2 { font-size: var(--os-text-lg); }
.os-toasts { position: fixed; z-index: var(--os-z-toast); left: 50%; bottom: calc(var(--tb-h, 0px) + 12px); transform: translateX(-50%);
  display: flex; flex-direction: column; align-items: center; gap: var(--os-space-2); pointer-events: none; width: min(26rem, calc(100vw - 24px)); }
.os-toast { pointer-events: auto; display: flex; align-items: center; gap: var(--os-space-3); width: 100%; padding: 10px 12px 10px 14px;
  border: 1px solid var(--os-line-strong); border-radius: var(--os-r-md); background: var(--os-surface); color: var(--os-ink); box-shadow: var(--os-shadow-lg);
  font: var(--os-weight-medium) var(--os-text-sm)/1.4 var(--os-font-sans); animation: os-toast-in var(--os-motion-base) var(--os-motion-ease); }
.os-toast[data-tone=danger] { border-left: 4px solid var(--os-danger); }
.os-join { position: fixed; z-index: var(--os-z-toast); right: 18px; bottom: calc(var(--tb-h, 60px) + 16px);
  display: flex; align-items: center; gap: 8px; max-width: min(250px, 80vw); padding: 7px 12px; border-radius: 99px;
  pointer-events: none; user-select: none; background: var(--os-surface); color: var(--os-ink); border: 1px solid var(--os-line);
  font: 600 13px/1.35 var(--os-font-sans); box-shadow: var(--os-shadow-lg); overflow-wrap: anywhere; }
.os-join::before { content: ""; flex: none; width: 7px; height: 7px; background: var(--os-accent); border-radius: 50%; }
.os-toast span { flex: 1; min-width: 0; }
.os-toast .os-btn { background: transparent; border-color: var(--os-line-strong); color: var(--os-ink); }
.os-kbd { display: inline-block; min-width: 1.6em; padding: 1px 6px; border-radius: var(--os-r-xs); border: 1px solid var(--os-line-strong); border-bottom-width: 2px;
  background: var(--os-surface-2); color: var(--os-ink); font: var(--os-weight-strong) var(--os-text-xs)/1.5 var(--os-font-sans); text-align: center; }
.os-dialog:has(.os-keys) { width: min(34rem, calc(100vw - 32px)); }
.os-keys-group { margin: var(--os-space-3) 0 var(--os-space-1); font: var(--os-weight-heavy) var(--os-text-xs) var(--os-font-sans); letter-spacing: .04em; text-transform: uppercase; color: var(--os-muted); }
.os-keys { display: grid; grid-template-columns: 1fr auto; gap: 6px var(--os-space-4); margin: 0; }
.os-keys dt { color: var(--os-ink); }
.os-keys dd { margin: 0; color: var(--os-muted); text-align: right; white-space: nowrap; }
.os-keys-note { margin: var(--os-space-4) 0 0; color: var(--os-muted); font-size: var(--os-text-sm); }
.pop-choice { margin: 0; padding: 0; border: 0; min-width: 0; display: grid; gap: 6px; }
.pop-choice + .pop-choice, .pop-choice + .pop-switch { margin-top: var(--os-space-2); }
.pop-choice legend { padding: 0; margin-bottom: 6px; font-weight: var(--os-weight-strong); }
.pop-seg { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 3px; border-radius: var(--os-r-sm); background: var(--os-hover); }
.pop-seg label { position: relative; display: grid; place-items: center; min-height: 28px; padding: 0 6px; border-radius: 6px; color: var(--os-muted); font-weight: var(--os-weight-strong); font-size: var(--os-text-sm); cursor: pointer; }
.pop-seg input { position: absolute; opacity: 0; inset: 0; margin: 0; cursor: pointer; }
.pop-seg label:has(input:checked) { background: var(--os-surface); color: var(--os-ink); box-shadow: var(--os-shadow-sm); }
.pop-seg label:has(input:focus-visible) { outline: 2px solid var(--os-focus); outline-offset: 1px; }
.sb-pop .pop-toggle[aria-pressed=true] { background: var(--os-accent); border-color: transparent; color: var(--os-on-accent); }
@media (forced-colors: active) { .pop-seg label:has(input:checked) { outline: 2px solid Highlight; } }`;

/** The token CSS: `--os-*` per theme, legacy aliases, more contrast, accessibility rules. */
export function tokenCss() {
  const light = { ...scale(), ...colours(PALETTE.light), ...shadows('light'), ...glass, ...legacy() };
  const dark = { ...colours(PALETTE.dark), ...shadows('dark'), ...legacy() };
  const more = (/** @type {'light' | 'dark'} */ theme) => ({ ...colours(MORE_CONTRAST[theme]), ...opaqueGlass });
  return [
    `:root, :root[data-theme=light] {\n${decl(light, '  ')}\n}`,
    `:root[data-theme=dark] {\n  color-scheme: dark;\n${decl(dark, '  ')}\n}`,
    `@media (prefers-contrast: more) {\n  :root, :root[data-theme=light] {\n${decl(more('light'), '    ')}\n  }\n  :root[data-theme=dark] {\n${decl(more('dark'), '    ')}\n  }\n}`,
    A11Y_CSS.trim(),
    PRIMITIVES_CSS.trim(),
  ].join('\n');
}

export const BEGIN_MARK = '/* os-design:begin (generated by desktop-design.mjs tokenCss) */';
export const END_MARK = '/* os-design:end */';

/** Install the design CSS once, unless the page already carries it (index.html does). */
export function installDesign(doc = document) {
  if (doc.getElementById('os-design') || [...doc.querySelectorAll('style')].some(s => s.textContent.includes(BEGIN_MARK))) return;
  const style = doc.createElement('style');
  style.id = 'os-design';
  style.textContent = tokenCss();
  doc.head.prepend(style);
}

// ───────────────────────────────────────────────────────────── primitives
/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {string | null} [className]
 * @param {unknown} [text]
 */
const make = (doc, tag, className, text) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
};

/**
 * A button. `variant`: 'secondary' (default) | 'primary' | 'shared' | 'ghost' | 'danger'.
 * An icon-only button needs `label` (its accessible name); `text` is what shows.
 * @param {string | number | null | undefined} text
 * @param {{ variant?: string, size?: string, icon?: Node | string, label?: string, title?: string, onClick?: (event: MouseEvent) => unknown, type?: 'button' | 'submit' | 'reset', disabled?: boolean, doc?: Document }} [options]
 */
export function button(text, { variant = 'secondary', size, icon, label, title, onClick, type = 'button', disabled = false, doc = document } = {}) {
  const node = make(doc, 'button', ['os-btn', variant !== 'secondary' && variant, size, icon && !text && 'icon'].filter(Boolean).join(' '));
  node.type = type;
  if (icon) node.append(icon);
  if (text) node.append(String(text));
  if (label || (!text && title)) node.setAttribute('aria-label', /** @type {string} one of them, by the test above */ (label ?? title));
  if (title) node.title = title;
  if (disabled) node.disabled = true;
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/**
 * A status badge. `tone`: one of TONES or 'neutral'. `title` explains it on hover and to screen readers.
 * @param {string | number} text
 * @param {string} [tone]
 * @param {{ title?: string, dot?: boolean, doc?: Document }} [options]
 */
export function badge(text, tone = 'neutral', { title, dot = true, doc = document } = {}) {
  const node = make(doc, 'span', 'os-badge' + (dot ? '' : ' plain'), text);
  if (tone !== 'neutral') node.dataset.tone = tone;
  if (title) { node.title = title; node.append(make(doc, 'span', 'os-sr-only', ` (${title})`)); }
  return node;
}

let panelSeq = 0;
/**
 * A titled region: `{ title, body, actions, foot }` → `<section class="os-panel">` labelled by its
 * heading. `actions` sit in the header (e.g. a close button); `foot` holds buttons at the bottom.
 * @param {{ title?: string, body?: (Node | string)[], actions?: (Node | string)[], foot?: (Node | string)[], label?: string, doc?: Document }} [options]
 */
export function panel({ title, body = [], actions = [], foot = [], label, doc = document } = {}) {
  const node = make(doc, 'section', 'os-panel');
  if (title) {
    const head = make(doc, 'header', 'os-panel-head');
    const h = make(doc, 'h2', null, title);
    h.id = `os-panel-${++panelSeq}`;
    node.setAttribute('aria-labelledby', h.id);
    head.append(h, ...actions);
    node.append(head);
  } else if (label) node.setAttribute('aria-label', label);
  const content = make(doc, 'div', 'os-panel-body');
  content.append(...[body].flat());
  node.append(content);
  if (foot.length) {
    const f = make(doc, 'footer', 'os-panel-foot');
    f.append(...foot);
    node.append(f);
  }
  return node;
}

/**
 * A modal dialog (native `<dialog>`: focus moves in, Escape closes, the page behind is inert). An action whose `onClick` answers `false` keeps it open. `closed` resolves to the
 * chosen action's value (or its text), `'close'` or `'dismiss'`; focus returns to whatever had it before.
 * @param {{ title?: string, body?: (Node | string)[], actions?: { text: string, variant?: string, value?: string, onClick?: (event: MouseEvent) => unknown }[], label?: string, doc?: Document }} [options]
 */
export function openDialog({ title, body = [], actions = [{ text: 'Close', value: 'close' }], label, doc = document } = {}) {
  const dialog = make(doc, 'dialog', 'os-dialog');
  const opener = doc.activeElement;
  const close = (/** @type {unknown} */ value) => { if (dialog.open) dialog.close(String(value ?? '')); };
  const foot = actions.map(({ text, variant, value, onClick }) => button(text, { variant, doc, onClick: event => {
    if (onClick?.(event) === false) return;
    close(value ?? text);
  } }));
  const shut = button('×', { variant: 'ghost', size: 'sm', label: 'Close', doc, onClick: () => close('close') });
  shut.classList.add('icon');
  const p = panel({ title, body, actions: [shut], foot, label, doc });
  const labelledBy = p.getAttribute('aria-labelledby');
  if (labelledBy) dialog.setAttribute('aria-labelledby', labelledBy); else if (label) dialog.setAttribute('aria-label', label);
  dialog.append(p);
  dialog.addEventListener('click', event => { if (event.target === dialog) close('dismiss'); });
  const closed = /** @type {Promise<string>} */ (new Promise(resolve => dialog.addEventListener('close', () => {
    // close() gave focus back already, and this event comes later: by now the person may have moved on
    // (a shortcut to the taskbar). Only focus that went nowhere is put back on the opener.
    const active = doc.activeElement;
    const nowhere = !active || active === doc.body || dialog.contains(active);
    dialog.remove();
    if (nowhere && opener?.isConnected) /** @type {HTMLElement} */ (opener).focus?.({ preventScroll: true });
    resolve(dialog.returnValue);
  }, { once: true })));
  (doc.fullscreenElement ?? doc.body).append(dialog);
  dialog.showModal();
  sound('open');
  return { dialog, closed, close };
}

/** @param {Document} doc @param {string} id @param {{ className: string, [attribute: string]: string }} attrs */
function region(doc, id, attrs) {
  let node = doc.getElementById(id);
  if (!node) {
    node = make(doc, 'div', attrs.className);
    node.id = id;
    for (const [k, v] of Object.entries(attrs)) if (k !== 'className') node.setAttribute(k, v);
    (doc.fullscreenElement ?? doc.body).append(node);
  }
  return node;
}

/**
 * Say `text` to screen readers without moving focus. Polite by default (waits for the user
 * to finish); `assertive` interrupts, for errors only.
 */
export function announce(/** @type {string} */ text, { assertive = false, doc = document } = {}) {
  const node = region(doc, assertive ? 'os-announce-assertive' : 'os-announce-polite',
    { className: 'os-sr-only', role: assertive ? 'alert' : 'status', 'aria-live': assertive ? 'assertive' : 'polite', 'aria-atomic': 'true' });
  // Clearing first makes a repeated message speak again.
  node.textContent = '';
  setTimeout(() => { node.textContent = String(text); }, 30);
}

const copyTimers = new WeakMap();
/**
 * Copy `text` and let `button` say "Copied ✓" for a moment. A second click while it says so still
 * goes back to the button's own words, never to "Copied ✓". Resolves true once copied.
 */
export function copyWithFeedback(/** @type {HTMLElement} */ button, /** @type {string} */ text, { clipboard = globalThis.navigator?.clipboard, ms = 1800 } = {}) {
  if (!clipboard?.writeText) return Promise.resolve(false);
  const label = button.dataset.copyLabel ??= button.textContent;
  return clipboard.writeText(text).then(() => {
    button.textContent = 'Copied ✓';
    clearTimeout(copyTimers.get(button));
    copyTimers.set(button, setTimeout(() => { button.textContent = label; }, ms));
    return true;
  }, () => false);
}

// Only one ambient notice can be visible, even during a wave of reconnects.
// Keep it out of the action stack and never add controls to the tab order.
export function joinNotice(/** @type {(string | null | undefined)[]} */ labels, doc = document) {
  if (!labels.length) return;
  const previous = doc.querySelector('.os-join');
  const count = Number(previous?.dataset.count ?? 0) + labels.length;
  previous?.remove();
  const text = count === 1 ? (labels[0] || 'Someone') + ' joined' : count + ' people joined';
  const chip = make(doc, 'div', 'os-join', text);
  chip.dataset.count = String(count);
  chip.setAttribute('aria-hidden', 'true');
  doc.body.append(chip);
  if (!reducedMotion(doc)) chip.animate([
    { opacity:0, transform:'translate(0, 6px)' },
    { opacity:1, transform:'translate(-2px, -6px)', offset:0.1 },
    { opacity:1, transform:'translate(-7px, -32px)', offset:0.68 },
    { opacity:0, transform:'translate(-2px, -72px)' },
  ], { duration:2600, fill:'forwards' });
  setTimeout(() => { if (chip.isConnected) announce(text, { doc }); }, 300);
  setTimeout(() => chip.remove(), 2600);
}

/** A button on a toast; `id` becomes its `data-action`. @typedef {{ text: string, onClick?: (event: MouseEvent) => unknown, id?: string }} ToastAction */

/**
 * A short message at the bottom of the screen. `tone`: 'neutral' | 'ok' | 'danger'.
 * `action: { text, onClick }` adds a button; `actions: [{ text, onClick, id? }]` adds several. Announced politely (danger: assertively).
 * Plays the notification or error sound when sounds are on. Returns `{ element, dismiss() }`.
 * @param {string} message
 * @param {{ tone?: string, action?: ToastAction, actions?: ToastAction[], duration?: number, doc?: Document }} [options]
 */
export function toast(message, { tone = 'neutral', action, actions = action ? [action] : [], duration = actions.length ? 8000 : 4500, doc = document } = {}) {
  const stack = region(doc, 'os-toasts', { className: 'os-toasts' });
  const node = make(doc, 'div', 'os-toast');
  node.dataset.tone = tone;
  node.append(make(doc, 'span', null, message));
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const dismiss = () => { clearTimeout(timer); node.remove(); };
  // `action` is one button; `actions` several ("Review", "Rewind"), each closing the toast.
  for (const act of actions) {
    const btn = button(act.text, { size: 'sm', doc, onClick: event => { act.onClick?.(event); dismiss(); } });
    if (act.id) btn.dataset.action = act.id;
    node.append(btn);
  }
  node.append(button('×', { variant: 'ghost', size: 'sm', label: 'Dismiss', doc, onClick: dismiss }));
  stack.append(node);
  // Keep a toast with a button until the pointer or focus leaves it.
  const arm = () => { clearTimeout(timer); timer = setTimeout(dismiss, duration); };
  node.addEventListener('pointerenter', () => clearTimeout(timer));
  node.addEventListener('focusin', () => clearTimeout(timer));
  node.addEventListener('pointerleave', arm);
  node.addEventListener('focusout', arm);
  arm();
  announce(message, { assertive: tone === 'danger', doc });
  sound(tone === 'danger' ? 'error' : 'notify');
  return { element: node, dismiss };
}

// Sounds are optional: desktop-sounds.mjs registers its player here when it loads.
/** @type {((name: string) => unknown) | null} */
let player = null;
/** Register `play(name)` for 'open' | 'notify' | 'error' (desktop-sounds.mjs does). */
export function setSoundPlayer(/** @type {((name: string) => unknown) | null | undefined} */ fn) { player = typeof fn === 'function' ? fn : null; }
/** Play a named sound if sounds are on; silent otherwise. */
export function sound(/** @type {string} */ name) { try { player?.(name); } catch {} }

/** True when motion should be reduced: the system asks for it or the Desktop setting does. */
export function reducedMotion(doc = document) {
  const setting = doc.documentElement.dataset.motion;
  if (setting === 'reduce') return true;
  if (setting === 'full') return false;
  return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}
