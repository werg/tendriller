import assert from 'node:assert/strict';
import test from 'node:test';

// A process window's history bar (scrubber.ts) in a minimal DOM: hidden until asked for, shown by
// itself while an earlier step is on screen, and hiding it returns to Live.

/** The members the scrubber sets on an element; the handlers are the ones it installs. */
interface FakeElement {
  tagName: string;
  children: FakeElement[];
  parent: FakeElement | null;
  root?: boolean;
  hidden: boolean;
  attrs: Record<string, string>;
  classSet: Set<string>;
  textContent: string;
  value: string;
  focused: number;
  oninput(): void;
  onclick(): void;
  append(...kids: FakeElement[]): void;
  setAttribute(name: string, value: unknown): void;
  getAttribute(name: string): string | null;
  focus(): void;
  closest(): null;
  readonly isConnected: boolean;
  readonly classList: { toggle(name: string, on: boolean): unknown; add(name: string): unknown };
  className: string;
}

/** A stand-in node where the module types a DOM element: it has only the members above. */
const asElement = (node: object): HTMLElement => node as HTMLElement;

function fakeDocument() {
  const make = (tag: string): FakeElement => {
    const el: FakeElement = {
      tagName: tag.toUpperCase(),
      children: [],
      parent: null,
      hidden: false,
      attrs: {},
      classSet: new Set(),
      textContent: '',
      value: '',
      focused: 0,
      oninput() {},
      onclick() {},
      append(...kids) { for (const kid of kids) { kid.parent = el; el.children.push(kid); } },
      setAttribute(name, value) { el.attrs[name] = String(value); },
      getAttribute(name) { return el.attrs[name] ?? null; },
      focus() { el.focused += 1; },
      closest: () => null,
      get isConnected() { let at: FakeElement | null = el; while (at.parent) at = at.parent; return at.root === true; },
      get classList() { return { toggle: (name: string, on: boolean) => (on ? el.classSet.add(name) : el.classSet.delete(name)), add: (name: string) => el.classSet.add(name) }; },
      set className(name) { el.classSet = new Set(String(name).split(/\s+/u).filter(Boolean)); },
      get className() { return [...el.classSet].join(' '); },
    };
    return el;
  };
  return { createElement: make };
}

test('process history stays hidden until opened, shows for an earlier step, and hiding returns to Live', async () => {
  const dom = fakeDocument();
  Object.assign(globalThis, { document: dom });
  try {
    const { mountProcessScrubber } = await import('../../docs/tutorial/templates/desktop/scrubber.ts');
    const container = dom.createElement('div');
    container.root = true;
    const shown: unknown[] = [];
    const selected: (number | null)[] = [];
    const history = mountProcessScrubber(asElement(container), {
      render: proc => shown.push(proc.step),
      onSelect: step => selected.push(step?.step ?? null),
    });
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

    const opened = mountProcessScrubber(asElement(container), { render() {}, open: true });
    opened.update({ step: 2, stepHistory: [{ step: 1, stdout: 'a' }, { step: 2, stdout: 'b' }] });
    assert.equal(container.children[1].hidden, false, 'a scrubber mounted open shows its bar at once');
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('a step whose screen this device lacks says so: label and window agree on Live until the full history brings it back', async () => {
  // Regression: a step the full history did not hold showed "Step 1 of 3" while the window kept
  // the live screen, with nothing saying why
  const dom = fakeDocument();
  Object.assign(globalThis, { document: dom });
  try {
    const { mountProcessScrubber } = await import('../../docs/tutorial/templates/desktop/scrubber.ts');
    const container = dom.createElement('div');
    container.root = true;
    const shown: unknown[] = [];
    let loads = 0;
    const held = [{ step: 2, stdout: 's2' }];
    const scrubber = mountProcessScrubber(asElement(container), {
      open: true,
      render: proc => shown.push(proc.stdout),
      loadFullHistory: async () => { loads += 1; return { step: 3, stepHistory: held }; },
    });
    const [label, range] = container.children[0].children;
    // The bounded history keeps only the latest screen
    scrubber.update({ step: 3, stdout: 'live', stepHistory: [{ step: 1 }, { step: 2 }, { step: 3, stdout: 'live' }] });
    range.value = '0';
    range.oninput();
    assert.equal(label.textContent, 'Step 1 of 3 · loading, showing Live');
    assert.equal(shown.at(-1), 'live');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(loads, 1);
    assert.equal(label.textContent, 'Step 1 of 3 · not kept on this device, showing Live', 'the full history lacks it too');
    assert.equal(range.attrs['aria-valuetext'], label.textContent);
    assert.equal(shown.at(-1), 'live', 'the window shows what the label says');
    // Asking again does not load again; a step the full history holds shows as itself
    range.oninput();
    assert.equal(loads, 1);
    range.value = '1';
    range.oninput();
    assert.equal(label.textContent, 'Step 2 of 3');
    assert.equal(shown.at(-1), 's2');
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});
