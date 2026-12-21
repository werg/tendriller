import assert from 'node:assert/strict';
import test from 'node:test';

// A process window's history bar (scrubber.mjs) in a minimal DOM: hidden until asked for, shown by
// itself while an earlier step is on screen, and hiding it returns to Live.
function fakeDocument() {
  const make = tag => {
    const el = {
      tagName: tag.toUpperCase(), children: [], parent: null, hidden: false, attrs: {}, classSet: new Set(),
      textContent: '', value: '', focused: 0,
      append(...kids) { for (const kid of kids) { kid.parent = el; el.children.push(kid); } },
      setAttribute(name, value) { el.attrs[name] = String(value); },
      getAttribute(name) { return el.attrs[name] ?? null; },
      focus() { el.focused += 1; },
      closest: () => null,
      get isConnected() { let at = el; while (at.parent) at = at.parent; return at.root === true; },
      get classList() { return { toggle: (name, on) => (on ? el.classSet.add(name) : el.classSet.delete(name)), add: name => el.classSet.add(name) }; },
      set className(name) { el.classSet = new Set(String(name).split(/\s+/u).filter(Boolean)); },
      get className() { return [...el.classSet].join(' '); },
    };
    return el;
  };
  return { createElement: make };
}

test('process history stays hidden until opened, shows for an earlier step, and hiding returns to Live', async () => {
  globalThis.document = fakeDocument();
  try {
    const { mountProcessScrubber } = await import('../../docs/tutorial/templates/desktop/scrubber.mjs');
    const container = document.createElement('div');
    container.root = true;
    const shown = [], selected = [];
    const history = mountProcessScrubber(container, { render: proc => shown.push(proc.step), onSelect: step => selected.push(step?.step ?? null) });
    const [bar] = container.children;
    const [, range, live, close] = bar.children;
    assert.equal(history.available, false);

    history.update({ step: 1, stepHistory: [{ step: 1, stdout: 'a' }] });
    assert.equal(bar.hidden, true);
    assert.equal(history.available, false, 'one step has no history to show');

    history.update({ step: 3, stepHistory: [1, 2, 3].map(step => ({ step, stdout: `s${step}` })) });
    assert.equal(history.available, true);
    assert.equal(bar.hidden, true, 'history stays hidden until the person asks for it');
    assert.equal(history.open, false);

    history.setOpen(true);
    assert.equal(bar.hidden, false);
    assert.equal(history.open, true);
    assert.equal(range.focused, 1, 'opening history focuses its slider');
    assert.equal(bar.children[0].textContent, 'Live · Step 3');
    assert.equal(live.hidden, true);

    range.value = '0';
    range.oninput();
    assert.equal(history.historical, true);
    assert.equal(bar.children[0].textContent, 'Step 1 of 3');
    // Regression: a screen reader heard the slider's index ("0") rather than the step it shows
    assert.equal(range.attrs['aria-valuetext'], 'Step 1 of 3');
    assert.equal(selected.at(-1), 1, 'Fork step follows the selected step');
    assert.equal(shown.at(-1), 1);

    // New steps arrive while the earlier step shows: it stays on screen and the bar stays up
    history.update({ step: 4, stepHistory: [1, 2, 3, 4].map(step => ({ step, stdout: `s${step}` })) });
    assert.equal(history.historical, true);
    assert.equal(bar.hidden, false);

    close.onclick();
    assert.equal(history.historical, false, 'hiding history returns to Live first');
    assert.equal(bar.hidden, true);
    assert.equal(selected.at(-1), null);
    assert.equal(shown.at(-1), 4);
    assert.equal(close.attrs['aria-label'], 'Hide history');

    const opened = mountProcessScrubber(container, { render() {}, open: true });
    opened.update({ step: 2, stepHistory: [{ step: 1, stdout: 'a' }, { step: 2, stdout: 'b' }] });
    assert.equal(container.children[1].hidden, false, 'a scrubber mounted open shows its bar at once');
  } finally {
    delete globalThis.document;
  }
});
