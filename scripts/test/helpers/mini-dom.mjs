// A small DOM for the Desktop's chrome modules under Node: elements with children, attributes,
// dataset, classList, events and focus, and the selectors those modules use: '#id', '.class',
// 'tag', '[attr]', '[data-x="v"]', compounds of them ('button.wtab[data-tab-win-id]') and
// ':scope > …' for direct children.
// `doc.mutations` counts child-list changes, so a test can say a re-render moved nothing.

const camel = (/** @type {string} */ name) => name.replace(/-([a-z])/gu, (_, c) => c.toUpperCase());

function parse(selector) {
  return [...selector.matchAll(/(#|\.)?([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/gu)].map(([, prefix, word, attr, value]) =>
    attr ? { attr, value } : { prefix: prefix ?? '', word });
}

function matches(node, selector) {
  return selector.split(',').some(one => parse(one.trim()).every(part => {
    if (part.attr) {
      const value = node.getAttribute(part.attr);
      return part.value === undefined ? value !== null : value === part.value;
    }
    if (part.prefix === '#') return node.id === part.word;
    if (part.prefix === '.') return node.classList.contains(part.word);
    return node.tagName === part.word.toUpperCase();
  }));
}

export function miniDocument() {
  /**
   * @typedef {EventTarget & {
   *   mutations: number, root: Element, head: Element, body: Element, documentElement: Element & { clientWidth: number },
   *   activeElement: Element | null, createElement(tag: string): Element, createDocumentFragment(): Element,
   *   getElementById(id: string): Element | null, querySelectorAll(selector: string): Element[], querySelector(selector: string): Element | null,
   * }} MiniDocument
   */
  const doc = /** @type {MiniDocument} */ (new EventTarget());
  doc.mutations = 0;
  class Element extends EventTarget {
    constructor(/** @type {string} */ tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.hidden = false;
      this.disabled = false;
      this.draggable = false;
      this.title = '';
      this.value = '';
      this.type = '';
      this.dataset = /** @type {Record<string, string>} */ ({});
      /** @type {(Element | string)[]} */
      this.childNodes = [];
      /** @type {Element | null} */
      this.parentNode = null;
      /** @type {Map<string, string>} */
      this.attrs = new Map();
      /** @type {Set<string>} */
      this.classes = new Set();
      /** @type {((event: Event) => unknown) | null} */
      this.onclick = null;
      /** @type {((event: { newState: 'open' | 'closed' }) => unknown) | null} */
      this.onbeforetoggle = null;
      /** A fragment's flag and its hand-over of its children. @type {boolean} */
      this.fragment = false;
      /** @type {(() => (Element | string)[]) | null} */
      this.take = null;
      /** @type {string | null} what innerHTML was given */
      this.html = null;
      this.popoverOpen = false;
      this.focusCount = 0;
      const props = new Map();
      this.style = { setProperty: (/** @type {string} */ k, /** @type {string} */ v) => props.set(k, v), removeProperty: k => props.delete(k), getPropertyValue: k => props.get(k) ?? '' };
      const classes = this.classes;
      this.classList = {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (name, on = !classes.has(name)) => { if (on) classes.add(name); else classes.delete(name); return on; },
        contains: name => classes.has(name),
      };
    }
    get className() { return [...this.classes].join(' '); }
    set className(value) { this.classes.clear(); for (const n of String(value).split(/\s+/u).filter(Boolean)) this.classes.add(n); }
    get children() { return this.childNodes.filter(node => node instanceof Element); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get firstElementChild() { return this.children[0] ?? null; }
    get lastElementChild() { return this.children.at(-1) ?? null; }
    get nextElementSibling() {
      const siblings = this.parentNode?.children ?? [];
      return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    get isConnected() { let /** @type {Element} */ at = this; while (at.parentNode) at = at.parentNode; return at === doc.root; }
    get ownerDocument() { return doc; }
    get textContent() { return this.childNodes.map(node => typeof node === 'string' ? node : node.textContent).join(''); }
    set textContent(text) { this.replaceChildren(String(text)); }
    set innerHTML(html) { this.replaceChildren(); this.html = html; }
    #adopt(node) {
      if (node?.fragment) return node.take().map(child => { if (typeof child !== 'string') child.parentNode = this; return child; });
      if (typeof node !== 'string') { node.remove(); node.parentNode = this; }
      return [node];
    }
    append(...nodes) { for (const node of nodes) this.childNodes.push(...this.#adopt(node)); doc.mutations++; }
    prepend(...nodes) { this.childNodes.unshift(...nodes.flatMap(node => this.#adopt(node))); doc.mutations++; }
    insertBefore(node, before) {
      const adopted = this.#adopt(node);
      const at = before ? this.childNodes.indexOf(before) : -1;
      this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, ...adopted);
      doc.mutations++;
      return node;
    }
    remove() {
      if (!this.parentNode) return;
      if (doc.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
      this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
      this.parentNode = null;
      doc.mutations++;
    }
    replaceChildren(...nodes) {
      for (const node of this.childNodes) if (typeof node !== 'string') node.remove();
      this.childNodes = [];
      this.append(...nodes);
    }
    // data-* attributes are the dataset, as in a browser
    setAttribute(name, value) { if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value); else this.attrs.set(name, String(value)); }
    getAttribute(name) { return name.startsWith('data-') ? this.dataset[camel(name.slice(5))] ?? null : this.attrs.get(name) ?? null; }
    removeAttribute(name) { if (name.startsWith('data-')) delete this.dataset[camel(name.slice(5))]; else this.attrs.delete(name); }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    contains(node) { for (let /** @type {Element | null} */ at = node; at; at = at.parentNode) if (at === this) return true; return false; }
    matches(selector) { return selector === ':popover-open' ? this.popoverOpen : matches(this, selector); }
    closest(selector) { for (let /** @type {Element | null} */ at = this; at instanceof Element; at = at.parentNode) if (at.matches(selector)) return at; return null; }
    focus() { this.focusCount++; doc.activeElement = this; }
    click() { const event = new Event('click', { bubbles: true, cancelable: true }); this.dispatchEvent(event); this.onclick?.(event); }
    select() {}
    showPopover() { if (this.popoverOpen) return; this.onbeforetoggle?.({ newState: 'open' }); this.popoverOpen = true; }
    hidePopover() { if (!this.popoverOpen) return; this.onbeforetoggle?.({ newState: 'closed' }); this.popoverOpen = false; }
    getBoundingClientRect() { return { left: 120, top: 0, right: 210, bottom: 28, width: 90, height: 28 }; }
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
    get offsetWidth() { return 90; }
    querySelectorAll(selector) {
      const direct = /^:scope\s*>\s*(.+)$/u.exec(selector);
      if (direct) return this.children.filter(child => child.matches(direct[1]));
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }
  doc.root = new Element('html');
  doc.head = new Element('head');
  doc.body = new Element('body');
  doc.root.append(doc.head, doc.body);
  doc.documentElement = Object.assign(doc.root, { clientWidth: 1200 });
  doc.activeElement = doc.body;
  doc.mutations = 0;
  doc.createElement = tag => new Element(tag);
  doc.createDocumentFragment = () => {
    const holder = new Element('fragment');
    holder.fragment = true;
    holder.take = () => { const nodes = holder.childNodes; holder.childNodes = []; for (const node of nodes) if (typeof node !== 'string') node.parentNode = null; return nodes; };
    return holder;
  };
  doc.getElementById = id => doc.root.querySelector('#' + id);
  doc.querySelectorAll = selector => doc.root.querySelectorAll(selector);
  doc.querySelector = selector => doc.root.querySelector(selector);
  return doc;
}

/** Run `fn(doc)` with `doc` as the global document (and window sizes); restore afterwards. */
export async function withDocument(doc, fn) {
  const saved = { document: globalThis.document, innerHeight: globalThis.innerHeight, innerWidth: globalThis.innerWidth };
  Object.assign(globalThis, { document: doc, innerHeight: 800, innerWidth: 1200 });
  try { return await fn(doc); }
  finally { Object.assign(globalThis, saved); }
}
