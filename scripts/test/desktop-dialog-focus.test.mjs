// Where focus goes when a dialog closes (desktop-design.mjs openDialog). dialog.close() gives focus
// back at once; the `close` event comes later, when the person may have moved on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openDialog } from '../../docs/tutorial/templates/desktop/desktop-design.mjs';

/** A document with as much DOM as openDialog uses.

 * any: a deliberately partial document. @returns {any} */
function fakeDocument() {
  const doc = { activeElement: null, fullscreenElement: null };
  class Node {
    constructor(tag) {
      this.tagName = tag; this.parent = null; this.children = []; this.listeners = {}; this.attributes = {};
      this.dataset = {}; this.style = {}; this.open = false; this.returnValue = '';
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    get isConnected() { return this === doc.body || Boolean(this.parent?.isConnected); }
    append(...nodes) { for (const node of nodes) if (node instanceof Node) { node.parent = this; this.children.push(node); } }
    remove() {
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
      if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    contains(node) { for (let at = node; at; at = at.parent) if (at === this) return true; return false; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
    fire(type) { for (const listener of this.listeners[type] ?? []) listener({ target: this }); }
    focus() { doc.activeElement = this; }
    showModal() { this.open = true; doc.activeElement = this; }
    close(value) { this.open = false; this.returnValue = value; }
  }
  doc.createElement = tag => new Node(tag);
  doc.createTextNode = text => Object.assign(new Node('#text'), { text });
  doc.body = new Node('body');
  return doc;
}

test('a closed dialog gives focus back to its opener only when focus went nowhere', async () => {
  const run = async (moveTo) => {
    const doc = fakeDocument();
    const terminal = doc.createElement('textarea'), taskbar = doc.createElement('button');
    doc.body.append(terminal, taskbar);
    terminal.focus();
    const { dialog, closed, close } = openDialog({ title: 'Keyboard shortcuts', doc });
    assert.equal(doc.activeElement, dialog, 'the dialog has focus while open');
    close('close');
    moveTo({ doc, dialog, terminal, taskbar }); // between close() and its event
    /** @type {HTMLDialogElement & { fire(type: string): void }} the fake */ (dialog).fire('close');
    assert.equal(await closed, 'close');
    assert.equal(dialog.isConnected, false);
    return doc.activeElement === terminal ? 'terminal' : doc.activeElement === taskbar ? 'taskbar' : 'elsewhere';
  };
  assert.equal(await run(({ taskbar }) => taskbar.focus()), 'taskbar', 'the person went to the taskbar: focus stays there');
  assert.equal(await run(({ doc }) => { doc.activeElement = doc.body; }), 'terminal', 'focus on nothing goes back to the opener');
  assert.equal(await run(({ dialog }) => dialog.focus()), 'terminal', 'focus left in the dialog goes back to the opener');
});
