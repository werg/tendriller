// The Desktop's design tokens (docs/tutorial/templates/desktop/desktop-design.mjs): every text
// colour is legible on every surface in both themes and under more contrast, and index.html
// carries exactly the generated token CSS. DESKTOP_DESIGN_WRITE=1 rewrites that block.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { contrastRatio } from '../../docs/tutorial/shared/ui/design.mjs';
import {
  BEGIN_MARK, END_MARK, KIT_SHAPE, LEGACY, MORE_CONTRAST, MORE_CONTRAST_UI_PAIRS, PALETTE, TEXT_PAIRS, TONES, UI_PAIRS, mixHex, tokenCss,
} from '../../docs/tutorial/templates/desktop/desktop-design.mjs';

const html = new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url);
const failures = (palette, pairs, min) => pairs
  .map(([fg, bg]) => ({ fg, bg, ratio: contrastRatio(palette[fg], palette[bg]) }))
  .filter(p => !(p.ratio >= min));
const palettes = theme => ({ normal: PALETTE[theme], more: { ...PALETTE[theme], ...MORE_CONTRAST[theme] } });

test('every text colour reaches 4.5:1 on every surface, in both themes, with and without more contrast', () => {
  assert.equal(TEXT_PAIRS.length, 41, 'text on surfaces, tones, badges, buttons and toasts');
  for (const theme of ['light', 'dark']) {
    for (const [mode, palette] of Object.entries(palettes(theme))) {
      for (const [fg, bg] of TEXT_PAIRS) assert.match(palette[fg] + palette[bg], /^#[0-9a-f]{6}#[0-9a-f]{6}$/u, `${theme} ${fg}/${bg} are opaque hex`);
      assert.deepEqual(failures(palette, TEXT_PAIRS, 4.5), [], `${theme} ${mode} text`);
      assert.deepEqual(failures(palette, mode === 'more' ? MORE_CONTRAST_UI_PAIRS : UI_PAIRS, 3), [], `${theme} ${mode} focus and borders`);
    }
  }
  // Concrete values, so a palette change shows up in review.
  assert.equal(contrastRatio(PALETTE.light.ink, PALETTE.light.surface).toFixed(2), '12.66');
  assert.equal(contrastRatio(PALETTE.dark.muted, PALETTE.dark['surface-3']).toFixed(2), '6.30');
  assert.equal(PALETTE.light['accent-soft'], '#d9efe1');
  assert.equal(PALETTE.dark['accent-soft'], mixHex(PALETTE.dark.surface, PALETTE.dark.accent, .16));
});

test('the check rejects a text colour that is a shade too faint', () => {
  // The nearest rejected palette: the faint text moved a quarter of the way to the surface.
  const faded = { ...PALETTE.light, faint: mixHex(PALETTE.light.faint, PALETTE.light.surface, .25) };
  const bad = failures(faded, TEXT_PAIRS, 4.5);
  assert.ok(bad.length > 0);
  assert.ok(bad.every(p => p.fg === 'faint'));
  assert.ok(bad.some(p => p.bg === 'surface-3'));
  // And a dark badge tone on its tint with the tint mixed too strong.
  const strong = { ...PALETTE.dark, 'danger-soft': mixHex(PALETTE.dark.surface, PALETTE.dark.danger, .6) };
  assert.deepEqual(failures(strong, [['danger', 'danger-soft']], 4.5).map(p => p.bg), ['danger-soft']);
});

test('index.html carries exactly the generated token CSS, and no aliased token keeps an old literal', () => {
  let page = readFileSync(html, 'utf8');
  const block = `${BEGIN_MARK}\n${tokenCss()}\n`;
  const range = () => [page.indexOf(BEGIN_MARK), page.indexOf(END_MARK)];
  let [start, end] = range();
  assert.ok(start > 0 && end > start, 'index.html has the os-design markers');
  if (process.env.DESKTOP_DESIGN_WRITE === '1' && page.slice(start, end) !== block) {
    page = page.slice(0, start) + block + page.slice(end);
    writeFileSync(html, page);
    [start, end] = range();
  }
  assert.ok(page.slice(start, end) === block, 'regenerate with DESKTOP_DESIGN_WRITE=1 node --test scripts/test/desktop-design.test.mjs');
  // The design block comes after the page's own styles, so the aliases win.
  assert.ok(page.lastIndexOf('--deck-surface', start) < start);
  const outside = page.slice(0, start) + page.slice(end);
  for (const name of Object.keys(LEGACY)) {
    assert.doesNotMatch(outside, new RegExp(`${name}\\s*:\\s*(?:#|rgba?\\()`, 'u'), `${name} is defined only by the design block`);
  }
});

test('every token the CSS reads is declared, and every alias names a token of both themes', () => {
  const css = tokenCss();
  const declared = new Set([...css.matchAll(/(--os-[a-z0-9-]+)\s*:/gu)].map(m => m[1]));
  const used = new Set([...css.matchAll(/var\((--os-[a-z0-9-]+)/gu)].map(m => m[1]));
  assert.deepEqual([...used].filter(name => !declared.has(name)), []);
  for (const token of Object.values(LEGACY)) for (const theme of ['light', 'dark']) assert.ok(PALETTE[theme][token], `${theme} ${token}`);
  for (const tone of TONES) assert.match(css, new RegExp(`\\.os-badge\\[data-tone=${tone}\\]`, 'u'));
  // Motion: off under the system preference unless the Desktop setting asks for full motion, and off with the setting.
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n {2}:root:not\(\[data-motion=full\]\) \*/u);
  assert.match(css, /:root\[data-motion=reduce\] \*/u);
  assert.match(css, /@media \(forced-colors: active\)/u);
  assert.match(css, /@media \(prefers-contrast: more\)/u);
});

test('200% zoom and forced colours: the palette fits, narrow title bars keep Close, fill-only states get an outline', () => {
  const css = tokenCss();
  assert.match(css, /\.palette-box \{ max-height: calc\(100dvh - 12vh - 16px\); \}/u);
  assert.match(css, /\.wm-titlebar \{ container: wm-bar \/ inline-size; \}/u);
  assert.match(css, /@container wm-bar \(max-width: 380px\)/u);
  // Only buttons with an icon lose their words; the others shorten
  assert.match(css, /\.wm-titlebar button:is\(\[data-action=invite\], \[data-action=fork\]\) \{ font-size: 0;/u);
  assert.doesNotMatch(css, /button\[data-action\]:not\(\.wm-sync-pill\) \{ font-size: 0/u);
  const forced = css.slice(css.indexOf('@media (forced-colors: active)'));
  assert.match(forced, /\[aria-pressed=true\][^{]*\{ outline: 2px solid Highlight;/u);
});

// The see-through bars and panels sit over the wallpaper, any colour after blurring. Their tint is
// `--glass*` (the surface at N% over the image); every text colour must reach 4.5:1 over the
// darkest and the lightest wallpaper pixel, in both themes.
test('text on the glass bars reaches 4.5:1 over any wallpaper, in both themes', () => {
  const html = readFileSync(new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  const glass = name => Number(new RegExp(`${name}: color-mix\\(in srgb, var\\(--deck-surface\\) (\\d+)%, transparent\\)`, 'u').exec(html)?.[1]);
  const worst = (opacity, keys) => Math.min(...['light', 'dark'].flatMap(theme => ['#000000', '#ffffff'].flatMap(pixel =>
    keys.map(key => contrastRatio(PALETTE[theme][key], mixHex(PALETTE[theme].surface, pixel, 1 - opacity / 100))))));
  const text = ['ink', 'muted', 'faint', 'accent'];
  for (const name of ['--glass', '--glass-strong']) {
    assert.ok(glass(name) > 0, `${name} is a surface tint`);
    assert.ok(worst(glass(name), text) >= 4.5, `${name} at ${glass(name)}%: ${worst(glass(name), text).toFixed(2)}:1`);
  }
  assert.equal(worst(88, text).toFixed(2), '4.52');
  // The old 70% tint let muted text fall to 2.97:1 over a white patch in the dark theme
  assert.ok(worst(70, text) < 4.5);
  assert.equal(worst(70, ['muted']).toFixed(2), '2.97');
});

// A window's title on its title bar, from the page's own CSS (index.html). DESKTOP_A11Y's axe-core run
// reported the Notebook's unfocused title (color-contrast, serious). An unfocused window was dimmed
// with `opacity: .62`: 3.86:1 on --deck-surface-2 in the light theme, 6.13:1 in the dark theme (the
// rendered pixels in the run's screenshots measure 3.90 and 6.11). A colour from the tested text pairs
// holds in every state below, and does not depend on what is painted behind each layer.
test('a window title keeps 4.5:1 on its title bar in every state: focused or not, in both themes, with and without more contrast', () => {
  const css = readFileSync(html, 'utf8');
  const rules = pattern => [...css.matchAll(pattern)].map(([, selector, body]) => ({ selector: selector.trim(),
    declarations: Object.fromEntries([...body.matchAll(/([a-z-]+)\s*:\s*([^;]+);?/gu)].map(([, name, value]) => [name, value.trim()])) }));
  const everyRule = /^\s*([^{}\n@]+)\{([^}]*)\}/gmu;
  const rule = (selector, having = 'background') => rules(everyRule).find(r => r.selector === selector && having in r.declarations);
  /** The token a `var(--name)` stands for: the Desktop's own aliases, or the page's alias of one. */
  const token = name => {
    assert.ok(name, 'a title colour is a var() of a Desktop token');
    return LEGACY[name] ?? token(new RegExp(`${name}:\\s*var\\((--[a-z0-9-]+)\\)`, 'u').exec(css)?.[1]);
  };
  const variable = value => /var\((--[a-z0-9-]+)\)/u.exec(value ?? '')?.[1];

  const bar = rule('.wm-titlebar');
  const [from, to] = /linear-gradient\(var\((--[a-z0-9-]+)\),\s*var\((--[a-z0-9-]+)\)\)/u.exec(bar.declarations.background).slice(1);
  const unfocusedBar = token(variable(rule('.wm-window:not(.focused) .wm-titlebar').declarations.background));
  const focusedTitle = token(variable(rules(/^\s*(html, body) \{([^}]*)\}/gmu)[0].declarations.color));
  // Every rule that colours or dims an unfocused window's title, wherever it is listed
  const dimming = rules(/^\s*([^{}\n]*\.wm-window:not\(\.focused\)[^{}\n]*\.wm-title(?![a-z-])[^{}\n]*)\{([^}]*)\}/gmu);
  assert.equal(dimming.length, 1, 'one rule says how an unfocused title looks');
  const [{ declarations: dim }] = dimming;
  assert.equal(dim.opacity, undefined, 'an unfocused title is not dimmed with opacity');
  assert.doesNotMatch(css, /\.wm-title(?![a-z-])[^{}]*\{[^}]*opacity/u, 'no rule dims a window title with opacity');

  const table = {};
  for (const theme of ['light', 'dark']) {
    for (const [mode, palette] of Object.entries(palettes(theme))) {
      const ratio = (fg, bg) => contrastRatio(fg, bg);
      // Focused: the title colour on the bar's gradient, from one end to the other and halfway
      const surfaces = [palette[token(from)], palette[token(to)], mixHex(palette[token(from)], palette[token(to)], .5)];
      const focused = Math.min(...surfaces.map(surface => ratio(palette[focusedTitle], surface)));
      // Unfocused: the colour the rule gives, on the plain bar
      const unfocused = ratio(palette[token(variable(dim.color))], palette[unfocusedBar]);
      table[`${theme} ${mode}`] = { focused: focused.toFixed(2), unfocused: unfocused.toFixed(2) };
      assert.ok(focused >= 4.5, `a focused window's title keeps 4.5:1 on its title bar (${theme}, ${mode}: ${focused.toFixed(2)})`);
      assert.ok(unfocused >= 4.5, `an unfocused window's title keeps 4.5:1 on its title bar (${theme}, ${mode}: ${unfocused.toFixed(2)})`);
    }
  }
  assert.deepEqual(table, {
    'light normal': { focused: '11.73', unfocused: '5.95' }, 'light more': { focused: '15.65', unfocused: '11.27' },
    'dark normal': { focused: '13.84', unfocused: '7.30' }, 'dark more': { focused: '15.90', unfocused: '12.60' },
  });
  // The Welcome window's title (the same class on another bar) is the plain ink on its surface, a tested pair
  assert.equal(token(variable(rule('.welcome-bar .wm-title', 'color').declarations.color)), 'ink', 'the Welcome title is the plain ink');
  assert.equal(token(variable(rule('.welcome-bar').declarations.background)), 'surface', 'the Welcome bar is the plain surface');
  assert.ok(TEXT_PAIRS.some(([fg, bg]) => fg === 'ink' && bg === 'surface') && TEXT_PAIRS.some(([fg, bg]) => fg === 'muted' && bg === 'surface-2'),
    'the title colours are tested text pairs');
  // The nearest rejected rule: the old dimming. Ink at 62% over the bar is 3.86:1 in the light theme, so axe cannot pass it
  const old = theme => contrastRatio(mixHex(PALETTE[theme]['surface-2'], PALETTE[theme].ink, .62), PALETTE[theme]['surface-2']);
  assert.equal(old('light').toFixed(2), '3.86');
  assert.equal(old('dark').toFixed(2), '6.13');
  assert.ok(old('light') < 4.5, 'opacity .62 leaves the light theme\'s unfocused title under 4.5:1');
});

test('the kit\'s --ds-* tokens take the Desktop\'s in both themes, so kit panels in a window match the chrome', () => {
  const css = tokenCss();
  const block = selector => css.slice(css.indexOf(selector + ' {'), css.indexOf('}', css.indexOf(selector + ' {')));
  for (const selector of [':root, :root[data-theme=light]', ':root[data-theme=dark]']) {
    const vars = block(selector);
    for (const [name, token] of Object.entries({ ...LEGACY, ...KIT_SHAPE }).filter(([name]) => name.startsWith('--ds-')))
      assert.ok(vars.includes(`${name}: var(--os-${token});`), `${selector} ${name}`);
  }
  // Glass is the tint that keeps text at 4.5:1 over any wallpaper, and kit text on its accent tint is a tested pair
  assert.equal(KIT_SHAPE['--ds-glass'], 'glass-strong');
  assert.match(css, /--os-glass-strong: color-mix\(in srgb, var\(--os-surface\) 88%, transparent\);/u);
  assert.ok(TEXT_PAIRS.some(([fg, bg]) => fg === LEGACY['--ds-accent-ink'] && bg === LEGACY['--ds-accent-soft']));
});
