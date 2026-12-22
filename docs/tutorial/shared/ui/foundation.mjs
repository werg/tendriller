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

/** @typedef {import('../helpers/page-element.mjs').PageElement} PageElement */

/**
 * What may follow the props of `el()`: nodes, text, nothing, and arrays of these.
 * @typedef {Node | string | number | boolean | null | undefined | readonly unknown[]} Child
 */
/**
 * The props of `el()`: `on*` listeners are typed by their event; every other key is an attribute or a
 * DOM property.
 * @typedef {{ [K in keyof HTMLElementEventMap as `on${K}`]?: (event: HTMLElementEventMap[K]) => unknown } & { [key: string]: unknown }} ElProps
 */
/**
 * The element an `el()` spec names: its tag before the first class, a div when it starts with a class.
 * @template {string} S
 * @typedef {(S extends `${infer T}.${string}` ? T : S) extends infer Tag
 *   ? Tag extends '' ? HTMLDivElement : Tag extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[Tag] : PageElement
 *   : never} ElementFor
 */

/** The card surfaces accents are made legible against (light, dark). */
export const SURFACES = Object.freeze({ light: '#ffffff', dark: '#17191c' });
/** The accent used when a page names none. */
export const DEFAULT_ACCENT = '#0f6b63';

const DARK = `--ds-paper:#101113;--ds-surface:#17191c;--ds-surface-2:#1f2227;--ds-surface-3:#2a2e35;
--ds-ink:#f1f1ef;--ds-muted:#a4a8b0;--ds-faint:#90959f;--ds-line:#272a30;--ds-line-strong:#393e47;
--ds-accent:var(--ds-accent-d);--ds-on-accent:var(--ds-on-accent-d);--ds-accent-hover:color-mix(in srgb,var(--ds-accent) 86%,#fff);
--ds-accent-soft:color-mix(in srgb,var(--ds-accent) 16%,var(--ds-surface));--ds-accent-ink:color-mix(in srgb,var(--ds-accent) 85%,#fff);
--ds-ok:#52d8a0;--ds-ok-soft:rgba(82,216,160,.13);--ds-warn:#f6be58;--ds-warn-soft:rgba(246,190,88,.13);
--ds-danger:#ff8288;--ds-danger-soft:rgba(255,130,136,.13);--ds-info:#84b6ff;--ds-info-soft:rgba(132,182,255,.13);
--ds-series-1:#338ced;--ds-series-2:#e76624;--ds-series-3:#00a888;--ds-series-4:#d28e05;--ds-series-5:#e24d8b;--ds-series-6:#0aac23;--ds-series-7:#9887ef;--ds-series-8:#eb6263;
--ds-sheen:inset 0 1px 0 rgba(255,255,255,.045);
--ds-shadow-sm:0 1px 2px rgba(0,0,0,.42);--ds-shadow:0 2px 5px rgba(0,0,0,.38),0 12px 30px -12px rgba(0,0,0,.62);--ds-shadow-lg:0 4px 10px rgba(0,0,0,.44),0 28px 64px -16px rgba(0,0,0,.78);
--ds-backdrop:rgba(5,6,8,.68);--ds-glass:color-mix(in srgb,var(--ds-paper) 80%,transparent)`;

const TOKENS = `
:root,:host{--ds-font:"Inter var","InterVariable",Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--ds-mono:"JetBrains Mono",ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
--ds-paper:#f7f7f5;--ds-surface:#ffffff;--ds-surface-2:#f1f0ec;--ds-surface-3:#e6e4de;
--ds-ink:#141517;--ds-muted:#555961;--ds-faint:#666a72;--ds-line:#e5e4df;--ds-line-strong:#cfcdc6;
--ds-accent-l:#0f6b63;--ds-on-accent-l:#fff;--ds-accent-d:#4fd1c5;--ds-on-accent-d:#0b1414;
--ds-accent:var(--ds-accent-l);--ds-on-accent:var(--ds-on-accent-l);--ds-accent-hover:color-mix(in srgb,var(--ds-accent) 87%,#000);
--ds-accent-soft:color-mix(in srgb,var(--ds-accent) 10%,var(--ds-surface));--ds-accent-ink:color-mix(in srgb,var(--ds-accent) 90%,#000);
--ds-ring:color-mix(in srgb,var(--ds-accent) 30%,transparent);--ds-warn-line:color-mix(in srgb,var(--ds-warn) 40%,transparent);
--ds-ok:#0d7a50;--ds-ok-soft:#e6f6ee;--ds-warn:#925000;--ds-warn-soft:#fef3dc;--ds-danger:#be222a;--ds-danger-soft:#fdecee;--ds-info:#1a59bc;--ds-info-soft:#e9f1fe;
--ds-series-1:#257de0;--ds-series-2:#f47230;--ds-series-3:#00b894;--ds-series-4:#f2a600;--ds-series-5:#ee7fac;--ds-series-6:#008a17;--ds-series-7:#6a4ce2;--ds-series-8:#ec4647;
--ds-sheen:inset 0 1px 0 rgba(255,255,255,.75);
--ds-shadow-sm:0 1px 2px rgba(20,21,23,.055),0 1px 1px rgba(20,21,23,.03);--ds-shadow:0 2px 4px rgba(20,21,23,.045),0 10px 26px -12px rgba(20,21,23,.14);--ds-shadow-lg:0 4px 10px rgba(20,21,23,.06),0 26px 56px -16px rgba(20,21,23,.26);
--ds-backdrop:rgba(20,21,23,.38);--ds-glass:color-mix(in srgb,var(--ds-paper) 82%,transparent);
--ds-r-xs:7px;--ds-r-sm:10px;--ds-r:14px;--ds-r-lg:18px;--ds-tap:2.375rem;--ds-ease:cubic-bezier(.2,.8,.2,1)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark],:root[data-theme=dark] :host{color-scheme:dark;${DARK}}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]),:root:not([data-theme=light]) :host{color-scheme:dark;${DARK}}}
@media(pointer:coarse),(max-width:640px){:root,:host{--ds-tap:44px}}
.ds-root{background:var(--ds-paper)}
.ds-root body{margin:0;min-height:100vh;background:radial-gradient(980px 420px at 50% -10%,color-mix(in srgb,var(--ds-accent) 5.5%,transparent),transparent 70%),var(--ds-paper);color:var(--ds-ink);font:15px/1.55 var(--ds-font);font-feature-settings:"cv11","ss01","ss03";-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;accent-color:var(--ds-accent)}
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
 * @param {string | null} id
 * @param {string | null} css
 * @param {Document | ShadowRoot} [root]
 */
export function useStyle(id, css, root = globalThis.document) {
  if (!root) return;
  const host = /** @type {Partial<Document>} */ (root).head ?? root;
  const has = (/** @type {string} */ name) => (root.getElementById ? root.getElementById(name) : /** @type {ParentNode} */ (root).querySelector?.(`#${name}`));
  if (!has('ds-tokens')) {
    const tokens = /** @type {Document} */ (root.ownerDocument ?? root).createElement('style');
    tokens.id = 'ds-tokens'; tokens.textContent = TOKENS;
    host.prepend(tokens);
  }
  if (!id || !css || has(id)) return;
  const style = /** @type {Document} */ (root.ownerDocument ?? root).createElement('style');
  style.id = id; style.textContent = css;
  host.append(style);
}

// ───────────────────────────────────────────────────────────── colour
const rgbOf = (/** @type {unknown} */ hex) => {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map(c => c + c).join('') : m[1];
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
};
const hexOf = (/** @type {number[]} */ rgb) => '#' + rgb.map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
const lum = (/** @type {number[]} */ rgb) => rgb.map(v => v / 255).map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4))
  .reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
/**
 * WCAG contrast ratio between two hex colours.
 * @param {string} a
 * @param {string} b
 */
export function contrastRatio(a, b) {
  const [x, y] = [lum(/** @type {number[]} */ (rgbOf(a))), lum(/** @type {number[]} */ (rgbOf(b)))]; // hex by contract
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
const hslOf = (/** @type {string} */ hex) => {
  const [r, g, b] = /** @type {number[]} */ (rgbOf(hex)).map(v => v / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0; if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const l = (max + min) / 2;
  return [(h * 60 + 360) % 360, d ? d / (1 - Math.abs(2 * l - 1)) : 0, l];
};
const hexOfHsl = (/** @type {number} */ h, /** @type {number} */ s, /** @type {number} */ l) => {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [p, q, w] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return hexOf([p + m, q + m, w + m].map(v => v * 255));
};
// Keep the hue; move lightness toward `dir` (-1 darker, +1 lighter) until it reads at 4.5:1 on `against`.
const legibleOn = (/** @type {string} */ hex, /** @type {string} */ against, /** @type {number} */ dir) => {
  const [h, s0, l0] = hslOf(hex), s = dir > 0 && s0 > .08 ? Math.min(1, Math.max(s0, .5)) : s0;
  let l = Math.min(.99, Math.max(.01, l0));
  while (l > 0 && l < 1 && contrastRatio(hexOfHsl(h, s, l), against) < 4.5) l += dir * .01;
  // A little headroom on dark surfaces, so the accent reads as lit rather than merely legible.
  if (dir > 0) l = Math.min(.92, l + .03);
  return hexOfHsl(h, s, Math.min(.94, Math.max(0, l)));
};
const onColor = (/** @type {string} */ bg) => (contrastRatio(bg, '#ffffff') >= contrastRatio(bg, '#0b1414') ? '#ffffff' : '#0b1414');

/**
 * Light/dark accent variants (each ≥ 4.5:1 on its card surface) and their on-accent text colours;
 * null when `accent` is not a hex colour.
 * @param {string | null | undefined} accent
 */
export function accentPalette(accent) {
  if (!accent || !rgbOf(accent)) return null;
  const light = legibleOn(accent, SURFACES.light, -1), dark = legibleOn(accent, SURFACES.dark, 1);
  return { light, onLight: onColor(light), dark, onDark: onColor(dark) };
}

/**
 * Make the document a design page: tokens, `.ds-root` (background, font), accent from `accent`
 * or the page's first `<meta name="theme-color">`, and optional `theme` ('auto' | 'light' | 'dark').
 * `page: false` provides only the tokens and accent, for a page that draws its own chrome.
 * Returns `{ setAccent(hex), setTheme(theme), theme, destroy() }`.
 * @param {Document} [doc]
 * @param {{ accent?: string | null, theme?: 'auto' | 'light' | 'dark', page?: boolean }} [options]
 */
export function adoptTokens(doc = document, { accent, theme, page = true } = {}) {
  const root = doc.documentElement;
  useStyle(null, null, doc);
  // `page: false` keeps a page's own base styles (a full-screen desktop, a canvas app) and only
  // provides the tokens and accent that kit components inside it use.
  if (page) root.classList.add('ds-root');
  const setAccent = (/** @type {string | null | undefined} */ value) => {
    const p = accentPalette(value);
    if (!p) return;
    for (const [k, v] of [['accent-l', p.light], ['on-accent-l', p.onLight], ['accent-d', p.dark], ['on-accent-d', p.onDark]]) root.style.setProperty('--ds-' + k, v);
  };
  setAccent(accent ?? doc.querySelector('meta[name=theme-color]')?.getAttribute('content'));
  const setTheme = (/** @type {string} */ value) => {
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
const isChild = /** @returns {v is Child} */ (/** @type {unknown} */ v) => v == null || v === false || typeof v !== 'object' || v instanceof Node || Array.isArray(v);
/**
 * @template {Element} N
 * @param {N} node
 * @param {readonly unknown[]} children
 */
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
 * @template {string} S
 * @param {S} spec
 * @param {ElProps | Child} [props]
 * @param {...Child} children
 * @returns {ElementFor<S>}
 */
export function el(spec, props, ...children) {
  if (isChild(props)) { children.unshift(props); props = null; }
  const [tag, ...classes] = String(spec).split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');
  // `node` is whatever the tag names; its properties are set by name below.
  const fields = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (node));
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false && !(key in node)) continue;
    if (key === 'class' || key === 'className') node.className = [node.className, value].filter(Boolean).join(' ');
    else if (key === 'text') node.textContent = /** @type {string} */ (value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), /** @type {EventListener} */ (value));
    else if (key.includes('-') || key === 'role' || key === 'for' || key === 'style' || !(key in node)) node.setAttribute(key, value === true ? '' : /** @type {string} */ (value)); // stringified by the DOM
    else fields[key] = value;
  }
  return /** @type {ElementFor<S>} */ (/** @type {unknown} */ (append(node, children)));
}
