// A small DOM for the Desktop's chrome modules under Node: elements with children, attributes,
// dataset, classList, events and focus, and the selectors those modules use: '#id', '.class',
// 'tag', '[attr]', '[data-x="v"]', compounds of them ('button.wtab[data-tab-win-id]') and
// ':scope > …' for direct children.
// `doc.mutations` counts child-list changes, so a test can say a re-render moved nothing.

const camel = (name: string): string => name.replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase());

interface SelectorPart {
  attr?: string;
  value?: string;
  prefix?: string;
  word?: string;
}

function parse(selector: string): SelectorPart[] {
  return [...selector.matchAll(/(#|\.)?([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/gu)].map(([, prefix, word, attr, value]) =>
    attr ? { attr, value } : { prefix: prefix ?? '', word });
}

export interface MiniStyle {
  setProperty(k: string, v: string): void;
  removeProperty(k: string): void;
  getPropertyValue(k: string): string;
}

export interface MiniClassList {
  add(...names: string[]): void;
  remove(...names: string[]): void;
  toggle(name: string, on?: boolean): boolean;
  contains(name: string): boolean;
}

export interface MiniRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface MiniElement extends EventTarget {
  tagName: string;
  id: string;
  hidden: boolean;
  disabled: boolean;
  draggable: boolean;
  title: string;
  value: string;
  type: string;
  dataset: Record<string, string>;
  childNodes: (MiniElement | string)[];
  parentNode: MiniElement | null;
  attrs: Map<string, string>;
  classes: Set<string>;
  onclick: ((event: Event) => unknown) | null;
  onbeforetoggle: ((event: { newState: 'open' | 'closed' }) => unknown) | null;
  fragment: boolean;
  take: (() => (MiniElement | string)[]) | null;
  html: string | null;
  popoverOpen: boolean;
  focusCount: number;
  style: MiniStyle;
  classList: MiniClassList;
  className: string;
  readonly children: MiniElement[];
  readonly firstChild: MiniElement | string | null;
  readonly firstElementChild: MiniElement | null;
  readonly lastElementChild: MiniElement | null;
  readonly nextElementSibling: MiniElement | null;
  readonly isConnected: boolean;
  readonly ownerDocument: MiniDocument;
  textContent: string;
  innerHTML: string;
  append(...nodes: (MiniElement | string)[]): void;
  prepend(...nodes: (MiniElement | string)[]): void;
  insertBefore<T extends MiniElement | string>(node: T, before: MiniElement | string | null): T;
  remove(): void;
  replaceChildren(...nodes: (MiniElement | string)[]): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  contains(node: MiniElement | string | null): boolean;
  matches(selector: string): boolean;
  closest(selector: string): MiniElement | null;
  focus(): void;
  click(): void;
  select(): void;
  showPopover(): void;
  hidePopover(): void;
  getBoundingClientRect(): MiniRect;
  getClientRects(): MiniRect[];
  readonly offsetWidth: number;
  querySelectorAll(selector: string): MiniElement[];
  querySelector(selector: string): MiniElement | null;
}

export interface MiniDocument extends EventTarget {
  mutations: number;
  root: MiniElement;
  head: MiniElement;
  body: MiniElement;
  documentElement: MiniElement & { clientWidth: number };
  activeElement: MiniElement | null;
  createElement(tag: string): MiniElement;
  createDocumentFragment(): MiniElement;
  getElementById(id: string): MiniElement | null;
  querySelectorAll(selector: string): MiniElement[];
  querySelector(selector: string): MiniElement | null;
}

function matches(node: MiniElement, selector: string): boolean {
  return selector.split(',').some(one => parse(one.trim()).every(part => {
    if (part.attr) {
      const value = node.getAttribute(part.attr);
      return part.value === undefined ? value !== null : value === part.value;
    }
    if (part.prefix === '#') return node.id === part.word;
    if (part.prefix === '.') return node.classList.contains(part.word ?? '');
    return node.tagName === (part.word ?? '').toUpperCase();
  }));
}

export function miniDocument(): MiniDocument {
  const doc = new EventTarget() as MiniDocument;
  doc.mutations = 0;

  class ElementImpl extends EventTarget implements MiniElement {
    tagName: string;
    id = '';
    hidden = false;
    disabled = false;
    draggable = false;
    title = '';
    value = '';
    type = '';
    dataset: Record<string, string> = {};
    childNodes: (MiniElement | string)[] = [];
    parentNode: MiniElement | null = null;
    attrs = new Map<string, string>();
    classes = new Set<string>();
    onclick: ((event: Event) => unknown) | null = null;
    onbeforetoggle: ((event: { newState: 'open' | 'closed' }) => unknown) | null = null;
    fragment = false;
    take: (() => (MiniElement | string)[]) | null = null;
    html: string | null = null;
    popoverOpen = false;
    focusCount = 0;
    style: MiniStyle;
    classList: MiniClassList;

    constructor(tag: string) {
      super();
      this.tagName = tag.toUpperCase();
      const props = new Map<string, string>();
      this.style = {
        setProperty: (k: string, v: string) => { props.set(k, v); },
        removeProperty: (k: string) => { props.delete(k); },
        getPropertyValue: (k: string) => props.get(k) ?? '',
      };
      const classes = this.classes;
      this.classList = {
        add: (...names: string[]) => names.forEach(n => classes.add(n)),
        remove: (...names: string[]) => names.forEach(n => classes.delete(n)),
        toggle: (name: string, on = !classes.has(name)) => {
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
        contains: (name: string) => classes.has(name),
      };
    }

    get className(): string { return [...this.classes].join(' '); }
    set className(value: string) {
      this.classes.clear();
      for (const n of String(value).split(/\s+/u).filter(Boolean)) this.classes.add(n);
    }
    get children(): MiniElement[] { return this.childNodes.filter((node): node is MiniElement => node instanceof ElementImpl); }
    get firstChild(): MiniElement | string | null { return this.childNodes[0] ?? null; }
    get firstElementChild(): MiniElement | null { return this.children[0] ?? null; }
    get lastElementChild(): MiniElement | null { return this.children.at(-1) ?? null; }
    get nextElementSibling(): MiniElement | null {
      const siblings = this.parentNode?.children ?? [];
      return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    get isConnected(): boolean {
      let at: MiniElement = this;
      while (at.parentNode) at = at.parentNode;
      return at === doc.root;
    }
    get ownerDocument(): MiniDocument { return doc; }
    get textContent(): string { return this.childNodes.map(node => typeof node === 'string' ? node : node.textContent).join(''); }
    set textContent(text: string) { this.replaceChildren(String(text)); }
    get innerHTML(): string { return this.html ?? ''; }
    set innerHTML(html: string) { this.replaceChildren(); this.html = html; }

    #adopt(node: MiniElement | string): (MiniElement | string)[] {
      if (typeof node !== 'string' && node.fragment && node.take) {
        return node.take().map(child => {
          if (typeof child !== 'string') child.parentNode = this;
          return child;
        });
      }
      if (typeof node !== 'string') {
        node.remove();
        node.parentNode = this;
      }
      return [node];
    }

    append(...nodes: (MiniElement | string)[]): void {
      for (const node of nodes) this.childNodes.push(...this.#adopt(node));
      doc.mutations++;
    }
    prepend(...nodes: (MiniElement | string)[]): void {
      this.childNodes.unshift(...nodes.flatMap(node => this.#adopt(node)));
      doc.mutations++;
    }
    insertBefore<T extends MiniElement | string>(node: T, before: MiniElement | string | null): T {
      const adopted = this.#adopt(node);
      const at = before ? this.childNodes.indexOf(before) : -1;
      this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, ...adopted);
      doc.mutations++;
      return node;
    }
    remove(): void {
      if (!this.parentNode) return;
      if (doc.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
      this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
      this.parentNode = null;
      doc.mutations++;
    }
    replaceChildren(...nodes: (MiniElement | string)[]): void {
      for (const node of this.childNodes) if (typeof node !== 'string') node.remove();
      this.childNodes = [];
      this.append(...nodes);
    }
    // data-* attributes are the dataset, as in a browser
    setAttribute(name: string, value: string): void {
      if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value);
      else this.attrs.set(name, String(value));
    }
    getAttribute(name: string): string | null {
      return name.startsWith('data-') ? this.dataset[camel(name.slice(5))] ?? null : this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      if (name.startsWith('data-')) delete this.dataset[camel(name.slice(5))];
      else this.attrs.delete(name);
    }
    hasAttribute(name: string): boolean { return this.getAttribute(name) !== null; }
    contains(node: MiniElement | string | null): boolean {
      if (typeof node === 'string' || !node) return false;
      for (let at: MiniElement | null = node; at; at = at.parentNode) if (at === this) return true;
      return false;
    }
    matches(selector: string): boolean { return selector === ':popover-open' ? this.popoverOpen : matches(this, selector); }
    closest(selector: string): MiniElement | null {
      for (let at: MiniElement | null = this; at instanceof ElementImpl; at = at.parentNode) {
        if (at.matches(selector)) return at;
      }
      return null;
    }
    focus(): void { this.focusCount++; doc.activeElement = this; }
    click(): void {
      const event = new Event('click', { bubbles: true, cancelable: true });
      this.dispatchEvent(event);
      this.onclick?.(event);
    }
    select(): void {}
    showPopover(): void {
      if (this.popoverOpen) return;
      this.onbeforetoggle?.({ newState: 'open' });
      this.popoverOpen = true;
    }
    hidePopover(): void {
      if (!this.popoverOpen) return;
      this.onbeforetoggle?.({ newState: 'closed' });
      this.popoverOpen = false;
    }
    getBoundingClientRect(): MiniRect { return { left: 120, top: 0, right: 210, bottom: 28, width: 90, height: 28 }; }
    getClientRects(): MiniRect[] { return this.hidden ? [] : [this.getBoundingClientRect()]; }
    get offsetWidth(): number { return 90; }
    querySelectorAll(selector: string): MiniElement[] {
      const direct = /^:scope\s*>\s*(.+)$/u.exec(selector);
      if (direct) return this.children.filter(child => child.matches(direct[1]));
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  }

  doc.root = new ElementImpl('html');
  doc.head = new ElementImpl('head');
  doc.body = new ElementImpl('body');
  doc.root.append(doc.head, doc.body);
  doc.documentElement = Object.assign(doc.root, { clientWidth: 1200 });
  doc.activeElement = doc.body;
  doc.mutations = 0;
  doc.createElement = (tag: string) => new ElementImpl(tag);
  doc.createDocumentFragment = () => {
    const holder = new ElementImpl('fragment');
    holder.fragment = true;
    holder.take = () => {
      const nodes = holder.childNodes;
      holder.childNodes = [];
      for (const node of nodes) if (typeof node !== 'string') node.parentNode = null;
      return nodes;
    };
    return holder;
  };
  doc.getElementById = (id: string) => doc.root.querySelector('#' + id);
  doc.querySelectorAll = (selector: string) => doc.root.querySelectorAll(selector);
  doc.querySelector = (selector: string) => doc.root.querySelector(selector);
  return doc;
}

/** Run `fn(doc)` with `doc` as the global document (and window sizes); restore afterwards. */
export async function withDocument<T>(doc: MiniDocument, fn: (doc: MiniDocument) => T | Promise<T>): Promise<T> {
  const g = globalThis as unknown as { document?: unknown; innerHeight?: number; innerWidth?: number };
  const saved = { document: g.document, innerHeight: g.innerHeight, innerWidth: g.innerWidth };
  Object.assign(g, { document: doc, innerHeight: 800, innerWidth: 1200 });
  try {
    return await fn(doc);
  } finally {
    Object.assign(g, saved);
  }
}
