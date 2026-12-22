// The DESKTOP_A11Y audit's helpers (scripts/test/browser/desktop-a11y-audit.mjs). axe-core works a text colour out
// through every layer above it, so a window still fading in or a theme still changing is read as a
// contrast nobody sees. One run failed the Notebook's title in the dark theme, where the settled
// title is 6.13:1; the audit now waits for the page to stop moving before each axe run, and says
// which colours axe read and what it waited for, so a real finding and a moving one can be told apart.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { axeFindings, contrastNote, settle } from './browser/desktop-a11y-audit.mjs';

/** A page the way `settle` sees it: a document with animations, timers and frames. */
function movingPage() {
  let frames = 0;
  const animation = (name, endTime, finishAfter) => {
    const a = { playState: 'running', pending: false, animationName: name, effect: { target: { className: 'wm-window' }, getComputedTiming: () => ({ endTime }) } };
    a.finished = finishAfter === undefined ? new Promise(() => {}) : new Promise(resolve => setTimeout(() => { a.playState = 'finished'; resolve(a); }, finishAfter));
    return a;
  };
  const opening = animation('wm-in', 200, 40);
  const spinner = animation('os-progress-spin', Infinity);
  // The target runs the page function as the browser would: serialised, with the page's globals only
  const target = { evaluate: fn => vm.runInNewContext(`(${fn})()`, {
    document: { getAnimations: () => [opening, spinner] }, performance, setTimeout, Promise, Number,
    requestAnimationFrame: callback => { frames++; setTimeout(callback, 1); },
  }) };
  return { target, opening, spinner, frames: () => frames };
}

test('the audit waits for the animations that end, leaves the ones that never end, and paints two frames before it reads', async () => {
  const page = movingPage();
  const { waited, left } = await settle(page.target);
  assert.equal(page.opening.playState, 'finished', 'a window still opening has finished before axe reads it');
  assert.deepEqual([...waited], ['wm-in on wm-window'], 'it says what it waited for'); // [...]: the page's array is from another realm
  assert.equal(left, 0, 'nothing that ends is still running');
  assert.ok(page.frames() >= 2, 'two frames are painted after the last animation');
  assert.equal(page.spinner.playState, 'running', 'a spinner is left running');
});

test('axe runs only after the page has settled, and a contrast finding says which colours axe read', async () => {
  const calls = [];
  const violation = { id: 'color-contrast', impact: 'serious', help: 'Elements must meet minimum color contrast ratio thresholds',
    nodes: [{ target: ['.wm-title'], impact: 'serious', html: '<span class="wm-title">Notebook</span>',
      checks: [{ id: 'color-contrast', data: { fgColor: '#6a7f73', bgColor: '#f3f5ef', contrastRatio: 3.8619, expectedContrastRatio: '4.5:1' } }] }] };
  // A target that records what it is asked, in order, and answers as the page would
  const target = { evaluate(fn) {
    const text = String(fn);
    if (text.includes('getAnimations')) { calls.push('settle'); return Promise.resolve({ waited: [], left: 0 }); }
    if (text.includes('axe.run')) { calls.push('axe'); return Promise.resolve([violation]); }
    return Promise.resolve(true);
  } };
  const logged = [];
  const log = console.log;
  console.log = (...line) => logged.push(line.join(' '));
  let found;
  try { found = await axeFindings(target, 'desktop (light theme)'); } finally { console.log = log; }
  assert.deepEqual(calls, ['settle', 'axe'], 'axe runs after the page has settled');
  assert.deepEqual(found.map(f => f.rule), ['color-contrast']);
  assert.deepEqual(logged, ['DESKTOP_A11Y axe serious desktop (light theme) color-contrast .wm-title · Elements must meet minimum color contrast ratio thresholds · #6a7f73 on #f3f5ef = 3.86:1, needs 4.5:1'],
    'the finding is logged with the colours axe read');
  // A finding of another rule, or a contrast result without data, adds nothing
  assert.equal(contrastNote({ checks: [{ id: 'aria-valid-attr', data: { x: 1 } }] }), '');
  assert.equal(contrastNote({ checks: [{ id: 'color-contrast' }] }), '');
  assert.equal(contrastNote({}), '');
});
