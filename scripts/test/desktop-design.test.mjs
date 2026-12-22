// The Desktop's design tokens (docs/tutorial/templates/desktop/desktop-design.mjs): every text
// colour is legible on every surface in both themes and under more contrast and on the bars over
// the wallpaper (axe cannot judge text over a picture), and index.html
// carries exactly the generated token CSS. DESKTOP_DESIGN_WRITE=1 rewrites that block.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { contrastRatio } from '../../docs/tutorial/shared/ui/design.mjs';
import {
  BEGIN_MARK, END_MARK, LEGACY, MORE_CONTRAST, MORE_CONTRAST_UI_PAIRS, PALETTE, TEXT_PAIRS, UI_PAIRS, mixHex, tokenCss,
} from '../../docs/tutorial/templates/desktop/desktop-design.mjs';

const html = new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url);
const failures = (palette, pairs, min) => pairs
  .map(([fg, bg]) => ({ fg, bg, ratio: contrastRatio(palette[fg], palette[bg]) }))
  .filter(p => !(p.ratio >= min));
const palettes = theme => ({ normal: PALETTE[theme], more: { ...PALETTE[theme], ...MORE_CONTRAST[theme] } });

test('every text colour reaches 4.5:1 on every surface, in both themes, with and without more contrast', () => {
  for (const theme of ['light', 'dark']) {
    for (const [mode, palette] of Object.entries(palettes(theme))) {
      for (const [fg, bg] of TEXT_PAIRS) assert.match(palette[fg] + palette[bg], /^#[0-9a-f]{6}#[0-9a-f]{6}$/u, `${theme} ${fg}/${bg} are opaque hex`);
      assert.deepEqual(failures(palette, TEXT_PAIRS, 4.5), [], `${theme} ${mode} text`);
      assert.deepEqual(failures(palette, mode === 'more' ? MORE_CONTRAST_UI_PAIRS : UI_PAIRS, 3), [], `${theme} ${mode} focus and borders`);
    }
  }
});

test('text on the glass bars reaches 4.5:1 over any wallpaper, black to white', () => {
  const page = readFileSync(html, 'utf8');
  // How opaque the bars are is set only in the page
  for (const token of ['--glass', '--glass-strong']) {
    const opacity = Number(page.match(new RegExp(`${token}: color-mix\\(in srgb, var\\(--deck-surface\\) (\\d+)%`, 'u'))?.[1]) / 100;
    assert.ok(opacity > 0, `${token} opacity`);
    for (const theme of ['light', 'dark']) for (const wallpaper of ['#000000', '#ffffff']) for (const key of ['ink', 'muted', 'faint', 'accent']) {
      const ratio = contrastRatio(PALETTE[theme][key], mixHex(PALETTE[theme].surface, wallpaper, 1 - opacity));
      assert.ok(ratio >= 4.5, `${theme} ${key} on ${token} over ${wallpaper}: ${ratio.toFixed(2)}`);
    }
  }
});

test('index.html carries exactly the generated token CSS', () => {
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
});

test('every token the CSS reads is declared, and every alias names a token of both themes', () => {
  const css = tokenCss();
  const declared = new Set([...css.matchAll(/(--os-[a-z0-9-]+)\s*:/gu)].map(m => m[1]));
  const used = new Set([...css.matchAll(/var\((--os-[a-z0-9-]+)/gu)].map(m => m[1]));
  assert.deepEqual([...used].filter(name => !declared.has(name)), []);
  for (const token of Object.values(LEGACY)) for (const theme of ['light', 'dark']) assert.ok(PALETTE[theme][token], `${theme} ${token}`);
});
