// @tendriller/kit/ui/foundation — the one token system every kit module and template styles itself with.
//
// Every visual decision lives here as a `--ds-*` custom property: surfaces, ink, lines, accent,
// status tones, chart series, radii, shadows, type and motion. Modules never define colours of
// their own; they register their component CSS with `useStyle(id, css)`, which installs the tokens
// first (once per document or shadow root). Pages opt into the page look (background, font,
// accent from `<meta name="theme-color">`) with `adoptTokens()`; `adoptDesign()` in design.mjs
// calls it.
//
// Token reference (all themed light/dark, auto or pinned with `data-theme` on <html>):
//   surfaces   --ds-paper (page) --ds-surface (cards) --ds-surface-2 (wells, hovers) --ds-surface-3 (tracks)
//   text       --ds-ink --ds-muted --ds-faint
//   lines      --ds-line --ds-line-strong
//   accent     --ds-accent --ds-on-accent --ds-accent-soft (tinted fill) --ds-accent-ink (text on the tint) --ds-ring
//   status     --ds-{ok,warn,danger,info} and their --ds-*-soft fills
//   charts     --ds-series-1 … --ds-series-8 (fixed order, CVD-validated)
//   shape      --ds-r-xs --ds-r-sm --ds-r --ds-r-lg --ds-tap --ds-shadow-sm --ds-shadow --ds-shadow-lg
//   type       --ds-font --ds-mono --ds-ease

/** The card surfaces accents are made legible against (light, dark). */
export const SURFACES = Object.freeze({ light: '#ffffff', dark: '#16181d' });
/** The accent used when a page names none. */
export const DEFAULT_ACCENT = '#4f46e5';

const DARK = `--ds-paper:#0d0e11;--ds-surface:#16181d;--ds-surface-2:#1d2026;--ds-surface-3:#272a31;
--ds-ink:#eceef3;--ds-muted:#a3a9b6;--ds-faint:#8d93a0;--ds-line:#262931;--ds-line-strong:#363a44;
--ds-accent:var(--ds-accent-d);--ds-on-accent:var(--ds-on-accent-d);--ds-accent-hover:color-mix(in srgb,var(--ds-accent) 86%,#fff);
--ds-accent-soft:color-mix(in srgb,var(--ds-accent) 16%,var(--ds-surface));--ds-accent-ink:color-mix(in srgb,var(--ds-accent) 82%,#fff);
--ds-ok:#4cd49c;--ds-ok-soft:rgba(76,212,156,.12);--ds-warn:#f6bd55;--ds-warn-soft:rgba(246,189,85,.12);
--ds-danger:#ff8086;--ds-danger-soft:rgba(255,128,134,.12);--ds-info:#86b4ff;--ds-info-soft:rgba(134,180,255,.12);
--ds-series-1:#338ced;--ds-series-2:#e76624;--ds-series-3:#00a888;--ds-series-4:#d28e05;--ds-series-5:#e24d8b;--ds-series-6:#0aac23;--ds-series-7:#9887ef;--ds-series-8:#eb6263;
--ds-shadow-sm:0 1px 2px rgba(0,0,0,.4);--ds-shadow:0 1px 2px rgba(0,0,0,.35),0 10px 30px -12px rgba(0,0,0,.6);--ds-shadow-lg:0 2px 6px rgba(0,0,0,.4),0 28px 64px -16px rgba(0,0,0,.75);
--ds-backdrop:rgba(4,5,8,.66);--ds-glass:color-mix(in srgb,var(--ds-paper) 78%,transparent)`;

const TOKENS = `
:root,:host{--ds-font:"Inter var","InterVariable",Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--ds-mono:"JetBrains Mono",ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
--ds-paper:#f6f7f9;--ds-surface:#ffffff;--ds-surface-2:#f1f2f5;--ds-surface-3:#e6e8ed;
--ds-ink:#0f1117;--ds-muted:#5b6170;--ds-faint:#6a7080;--ds-line:#e4e6eb;--ds-line-strong:#d0d4dc;
--ds-accent-l:#4f46e5;--ds-on-accent-l:#fff;--ds-accent-d:#8680ed;--ds-on-accent-d:#0d0e11;
--ds-accent:var(--ds-accent-l);--ds-on-accent:var(--ds-on-accent-l);--ds-accent-hover:color-mix(in srgb,var(--ds-accent) 88%,#000);
--ds-accent-soft:color-mix(in srgb,var(--ds-accent) 9%,var(--ds-surface));--ds-accent-ink:color-mix(in srgb,var(--ds-accent) 88%,#000);
--ds-ring:color-mix(in srgb,var(--ds-accent) 30%,transparent);--ds-warn-line:color-mix(in srgb,var(--ds-warn) 40%,transparent);
--ds-ok:#0b7a4b;--ds-ok-soft:#e5f6ee;--ds-warn:#985700;--ds-warn-soft:#fdf2df;--ds-danger:#c3242c;--ds-danger-soft:#fdeced;--ds-info:#1c5dc0;--ds-info-soft:#e8f0fe;
--ds-series-1:#257de0;--ds-series-2:#f47230;--ds-series-3:#00b894;--ds-series-4:#f2a600;--ds-series-5:#ee7fac;--ds-series-6:#008a17;--ds-series-7:#6a4ce2;--ds-series-8:#ec4647;
--ds-shadow-sm:0 1px 2px rgba(16,24,40,.06);--ds-shadow:0 1px 2px rgba(16,24,40,.05),0 8px 24px -12px rgba(16,24,40,.14);--ds-shadow-lg:0 2px 6px rgba(16,24,40,.06),0 24px 56px -16px rgba(16,24,40,.28);
--ds-backdrop:rgba(15,17,23,.36);--ds-glass:color-mix(in srgb,var(--ds-paper) 80%,transparent);
--ds-r-xs:6px;--ds-r-sm:8px;--ds-r:12px;--ds-r-lg:16px;--ds-tap:2.375rem;--ds-ease:cubic-bezier(.2,.8,.2,1)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark],:root[data-theme=dark] :host{color-scheme:dark;${DARK}}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]),:root:not([data-theme=light]) :host{color-scheme:dark;${DARK}}}
@media(pointer:coarse),(max-width:640px){:root,:host{--ds-tap:44px}}
.ds-root{background:var(--ds-paper)}
.ds-root body{margin:0;min-height:100vh;background:var(--ds-paper);color:var(--ds-ink);font:15px/1.55 var(--ds-font);font-feature-settings:"cv11","ss01","ss03";-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;accent-color:var(--ds-accent)}
.ds-root *,.ds-root *::before,.ds-root *::after{box-sizing:border-box}
.ds-root [hidden]{display:none!important}
.ds-root a{color:var(--ds-accent);text-underline-offset:3px;text-decoration-thickness:1px}
.ds-root :focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px}
.ds-root h1,.ds-root h2,.ds-root h3{font-weight:650;letter-spacing:-.022em;line-height:1.2;text-wrap:balance}
.ds-root ::selection{background:color-mix(in srgb,var(--ds-accent) 22%,transparent)}
.ds-sr{position:absolute!important;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media(prefers-reduced-motion:reduce){.ds-root *,.ds-root *::before,.ds-root *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
`;
/** The token and base stylesheet (light/dark custom properties, page base, reduced motion). */
export const TOKENS_STYLE = TOKENS;

/**
 * Install `css` once under `id` in `root` (a Document or a ShadowRoot), after the tokens.
 * Every kit module calls this when it mounts; pages never paste module CSS themselves.
 */
export function useStyle(id, css, root = globalThis.document) {
  if (!root) return;
  const host = root.head ?? root;
  const has = name => (root.getElementById ? root.getElementById(name) : root.querySelector?.(`#${name}`));
  if (!has('ds-tokens')) {
    const tokens = (root.ownerDocument ?? root).createElement('style');
    tokens.id = 'ds-tokens'; tokens.textContent = TOKENS;
    host.prepend(tokens);
  }
  if (!id || !css || has(id)) return;
  const style = (root.ownerDocument ?? root).createElement('style');
  style.id = id; style.textContent = css;
  host.append(style);
}

// ───────────────────────────────────────────────────────────── colour
const rgbOf = hex => {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map(c => c + c).join('') : m[1];
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
};
const hexOf = rgb => '#' + rgb.map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
const lum = rgb => rgb.map(v => v / 255).map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4))
  .reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
/** WCAG contrast ratio between two hex colours. */
export function contrastRatio(a, b) {
  const [x, y] = [lum(rgbOf(a)), lum(rgbOf(b))];
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
const hslOf = hex => {
  const [r, g, b] = rgbOf(hex).map(v => v / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0; if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const l = (max + min) / 2;
  return [(h * 60 + 360) % 360, d ? d / (1 - Math.abs(2 * l - 1)) : 0, l];
};
const hexOfHsl = (h, s, l) => {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [p, q, w] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return hexOf([p + m, q + m, w + m].map(v => v * 255));
};
// Keep the hue; move lightness toward `dir` (-1 darker, +1 lighter) until it reads at 4.5:1 on `against`.
const legibleOn = (hex, against, dir) => {
  const [h, s0, l0] = hslOf(hex), s = dir > 0 && s0 > .08 ? Math.min(1, Math.max(s0, .5)) : s0;
  let l = Math.min(.99, Math.max(.01, l0));
  while (l > 0 && l < 1 && contrastRatio(hexOfHsl(h, s, l), against) < 4.5) l += dir * .01;
  // A little headroom on dark surfaces, so the accent reads as lit rather than merely legible.
  if (dir > 0) l = Math.min(.92, l + .03);
  return hexOfHsl(h, s, Math.min(.94, Math.max(0, l)));
};
const onColor = bg => (contrastRatio(bg, '#ffffff') >= contrastRatio(bg, '#0d0e11') ? '#ffffff' : '#0d0e11');

/** Light/dark accent variants (each ≥ 4.5:1 on its card surface) and their on-accent text colours. */
export function accentPalette(accent) {
  if (!rgbOf(accent)) return null;
  const light = legibleOn(accent, SURFACES.light, -1), dark = legibleOn(accent, SURFACES.dark, 1);
  return { light, onLight: onColor(light), dark, onDark: onColor(dark) };
}

/**
 * Make the document a design page: tokens, `.ds-root` (background, font), accent from `accent`
 * or the page's first `<meta name="theme-color">`, and optional `theme` ('auto' | 'light' | 'dark').
 * `page: false` provides only the tokens and accent, for a page that draws its own chrome.
 * Returns `{ setAccent(hex), setTheme(theme), theme, destroy() }`.
 */
export function adoptTokens(doc = document, { accent, theme, page = true } = {}) {
  const root = doc.documentElement;
  useStyle(null, null, doc);
  // `page: false` keeps a page's own base styles (a full-screen desktop, a canvas app) and only
  // provides the tokens and accent that kit components inside it use.
  if (page) root.classList.add('ds-root');
  const setAccent = value => {
    const p = accentPalette(value);
    if (!p) return;
    for (const [k, v] of [['accent-l', p.light], ['on-accent-l', p.onLight], ['accent-d', p.dark], ['on-accent-d', p.onDark]]) root.style.setProperty('--ds-' + k, v);
  };
  setAccent(accent ?? doc.querySelector('meta[name=theme-color]')?.content);
  const setTheme = value => {
    if (value === 'light' || value === 'dark') root.dataset.theme = value; else delete root.dataset.theme;
  };
  if (theme) setTheme(theme);
  return {
    setAccent, setTheme,
    get theme() { return root.dataset.theme ?? 'auto'; },
    destroy() { root.classList.remove('ds-root'); doc.getElementById('ds-tokens')?.remove(); },
  };
}

// ───────────────────────────────────────────────────────────── DOM
const isChild = v => v == null || v === false || typeof v !== 'object' || v instanceof Node || Array.isArray(v);
const append = (node, children) => {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === true) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
};

/**
 * Hyperscript: `el('button.ds-btn.secondary', { onclick, 'aria-label': 'Close' }, icon('close'), 'Close')`.
 * Strings become text nodes (never HTML). Props: `class`, `text`, `style` (string|object),
 * `dataset`, `on*` listeners, `aria-*`/other attributes, and DOM properties (`value`, `hidden`…).
 */
export function el(spec, props, ...children) {
  if (isChild(props)) { children.unshift(props); props = null; }
  const [tag, ...classes] = String(spec).split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false && !(key in node)) continue;
    if (key === 'class' || key === 'className') node.className = [node.className, value].filter(Boolean).join(' ');
    else if (key === 'text') node.textContent = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key.includes('-') || key === 'role' || key === 'for' || key === 'style' || !(key in node)) node.setAttribute(key, value === true ? '' : value);
    else node[key] = value;
  }
  return append(node, children);
}
