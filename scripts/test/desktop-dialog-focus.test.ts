// Where focus goes when a dialog closes (desktop-design.ts openDialog). dialog.close() gives focus
// back at once; the `close` event comes later, when the person may have moved on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openDialog } from '../../docs/tutorial/templates/desktop/desktop-design.ts';

interface FakeNode {
  tagName: string;
  parent: FakeNode | null;
  children: FakeNode[];
  listeners: Record<string, ((event: { target: FakeNode }) => void)[]>;
  attributes: Record<string, string>;
  dataset: Record<string, string>;
  style: Record<string, string>;
  open: boolean;
  returnValue: string;
  text?: string;
  classList: { add(): void; remove(): void; toggle(): void };
  readonly isConnected: boolean;
  append(...nodes: unknown[]): void;
  remove(): void;
  contains(node: FakeNode | null): boolean;
  setAttribute(name: string, value: unknown): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: (event: { target: FakeNode }) => void): void;
  fire(type: string): void;
  focus(): void;
  showModal(): void;
  close(value: string): void;
}

interface FakeDocument {
  activeElement: FakeNode | null;
  fullscreenElement: FakeNode | null;
  body: FakeNode;
  createElement(tag: string): FakeNode;
  createTextNode(text: string): FakeNode;
}

/** A document with as much DOM as openDialog uses. */
function fakeDocument(): FakeDocument {
  const doc = { activeElement: null as FakeNode | null, fullscreenElement: null as FakeNode | null } as FakeDocument;
  class Node implements FakeNode {
    tagName: string;
    parent: FakeNode | null = null;
    children: FakeNode[] = [];
    listeners: Record<string, ((event: { target: FakeNode }) => void)[]> = {};
    attributes: Record<string, string> = {};
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    open = false;
    returnValue = '';
    classList = { add() {}, remove() {}, toggle() {} };
    constructor(tag: string) {
      this.tagName = tag;
    }
    get isConnected(): boolean { return this === doc.body || Boolean(this.parent?.isConnected); }
    append(...nodes: unknown[]): void {
      for (const node of nodes) if (node instanceof Node) { node.parent = this; this.children.push(node); }
    }
    remove(): void {
      if (this.contains(doc.activeElement)) doc.activeElement = doc.body;
      if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    contains(node: FakeNode | null): boolean {
      for (let at = node; at; at = at.parent) if (at === this) return true;
      return false;
    }
    setAttribute(name: string, value: unknown): void { this.attributes[name] = String(value); }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
    addEventListener(type: string, listener: (event: { target: FakeNode }) => void): void { (this.listeners[type] ??= []).push(listener); }
    fire(type: string): void { for (const listener of this.listeners[type] ?? []) listener({ target: this }); }
    focus(): void { doc.activeElement = this; }
    showModal(): void { this.open = true; doc.activeElement = this; }
    close(value: string): void { this.open = false; this.returnValue = value; }
  }
  doc.createElement = (tag: string) => new Node(tag);
  doc.createTextNode = (text: string) => Object.assign(new Node('#text'), { text });
  doc.body = new Node('body');
  return doc;
}

test('a closed dialog gives focus back to its opener only when focus went nowhere', async () => {
  type MoveTarget = { doc: FakeDocument; dialog: HTMLDialogElement; terminal: FakeNode; taskbar: FakeNode };
  const run = async (moveTo: (ctx: MoveTarget) => void): Promise<string> => {
    const doc = fakeDocument();
    const terminal = doc.createElement('textarea');
    const taskbar = doc.createElement('button');
    doc.body.append(terminal, taskbar);
    terminal.focus();
    const { dialog, closed, close } = openDialog({ title: 'Keyboard shortcuts', doc: doc as unknown as Document });
    assert.equal(doc.activeElement, dialog as unknown as FakeNode, 'the dialog has focus while open');
    close('close');
    moveTo({ doc, dialog, terminal, taskbar }); // between close() and its event
    (dialog as HTMLDialogElement & { fire(type: string): void }).fire('close');
    assert.equal(await closed, 'close');
    assert.equal(dialog.isConnected, false);
    return doc.activeElement === terminal ? 'terminal' : doc.activeElement === taskbar ? 'taskbar' : 'elsewhere';
  };
  assert.equal(await run(({ taskbar }) => taskbar.focus()), 'taskbar', 'the person went to the taskbar: focus stays there');
  assert.equal(await run(({ doc }) => { doc.activeElement = doc.body; }), 'terminal', 'focus on nothing goes back to the opener');
  assert.equal(await run(({ dialog }) => dialog.focus()), 'terminal', 'focus left in the dialog goes back to the opener');
});
