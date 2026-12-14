// A shared app window a peer opens loads its app only for those who open it or are part of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mountObservedWindow, mountWhenShown, observedSummary, partOfWindow } from '../../docs/tutorial/templates/desktop/observed-window.mjs';

const fakeDocument = () => {
  const node = tag => ({ tag, children: [], dataset: {}, textContent: '', remove() { this.removed = true; },
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; } });
  return { createElement: node };
};
const win = { id: 'gui-1', kind: 'gui', appName: 'chess', title: 'Chess', owner: 'ada',
  points: [{ id: 'p1', author: 'ada', label: 'e4', time: 0, action: { summary: 'Moved e4', verdict: 'attested' } }] };

test('only the window\'s opener, a seated player, or a visitor who chose it is part of a shared app window', () => {
  assert.equal(partOfWindow(win, { me: ['bob'] }), false, 'a peer\'s window is not part of this visitor');
  assert.equal(partOfWindow(win, { me: ['ada'] }), true, 'the device that opened it');
  assert.equal(partOfWindow(win, { me: ['bob'], opened: new Set(['gui-1']) }), true, 'a visitor who opened it here');
  const game = { ...win, owner: 'ada', seats: [{ author: 'ada' }, { author: 'bob-key' }, null] };
  assert.equal(partOfWindow(game, { me: ['bob', 'bob-key'] }), true, 'a seated player\'s window is live');
  assert.equal(partOfWindow(game, { me: ['carol'] }), false, 'a spectator is not');
  assert.equal(partOfWindow({ ...win, pkg: {} }, { me: ['bob'] }), true, 'a package window keeps its own rules');
  assert.equal(partOfWindow({ ...win, isLocal: true }, { me: [] }), true);
  assert.deepEqual(observedSummary(win, { who: x => x }).slice(0, 1), ['Latest: Moved e4']);
  assert.match(observedSummary(win, { who: x => x })[1], /^Signed by ada .* not replayed here$/u);
  assert.deepEqual(observedSummary({ ...win, points: [], seats: [{ author: 'ada' }, null] }, { who: x => x }), ['1 of 2 seats taken', 'Opened by ada']);
});

test('an observed window loads its app on Open or once the visitor is part of it, and not before', () => {
  globalThis.document = fakeDocument();
  try {
    let mounts = 0;
    const calls = [];
    const live = () => { mounts++; return { update: w => calls.push(['update', w.id]), visibility: v => calls.push(['visibility', v]), destroy: () => calls.push(['destroy']) }; };
    const body = document.createElement('div');
    const opened = new Set();
    const isPart = w => partOfWindow(w, { me: ['bob'], opened });
    const view = mountObservedWindow(body, win, { live, isPart, open: () => { opened.add(win.id); view.start(); } });
    view.update(win);
    view.visibility(false);
    view.update({ ...win, points: [...win.points, { id: 'p2', author: 'ada', label: 'e5', action: { summary: 'Moved e5' } }] });
    assert.equal(mounts, 0, 'new steps from the peer render as text; the app does not load');
    assert.equal(view.live, false);
    body.children[0].children[2].onclick();
    assert.equal(mounts, 1, 'Open loads the app');
    assert.deepEqual(calls, [['visibility', false]], 'in the stage state it has now');
    view.update(win);
    assert.deepEqual(calls.at(-1), ['update', 'gui-1'], 'and the app takes the window from then on');
    const seated = mountObservedWindow(document.createElement('div'), win, { live, isPart });
    seated.update({ ...win, seats: [{ author: 'bob' }] });
    assert.equal(mounts, 2, 'taking a seat makes the window live');
    view.destroy();
    assert.deepEqual(calls.at(-1), ['destroy']);
  } finally { delete globalThis.document; }
});

test('a process window nobody shows is not mounted; it mounts on first show with the latest window', () => {
  const calls = [];
  const view = mountWhenShown(() => { calls.push('mount'); return { update: w => calls.push(['update', w?.pid]), visibility: v => calls.push(['visibility', v]) }; });
  view.visibility(false);
  view.update({ pid: 'a' });
  view.update({ pid: 'b' });
  assert.deepEqual(calls, [], 'hidden: nothing mounts or renders');
  view.visibility(true);
  assert.deepEqual(calls, ['mount', ['update', 'b'], ['visibility', true]]);
  view.update({ pid: 'c' });
  assert.deepEqual(calls.at(-1), ['update', 'c']);
  const opened = mountWhenShown(() => ({ openPath: path => path.toUpperCase() }));
  assert.equal(opened.openPath('x'), 'X', 'opening a path mounts it');
  // A scene or the tour runs a command in a terminal that may not be shown yet (the fork scene's
  // `terminal.note(...)` then `terminal.runCommand(...)`): both mount it and reach the shell
  const ran = [];
  const shell = mountWhenShown(() => ({ note: text => ran.push(['note', text]), runCommand: cmd => ran.push(['run', cmd]) }));
  shell.note('hint');
  shell.runCommand('python report.py');
  assert.deepEqual(ran, [['note', 'hint'], ['run', 'python report.py']]);
});
