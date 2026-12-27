// Five small primitives of the Desktop: button, badge, panel, dialog and toast, plus a polite
// announcer. Their CSS and the design's tokens (`--os-*`: colours, spacing, radii, shadows, type and
// motion, for the light and dark themes) are index.html's `os-design` style.
// Vanilla DOM: text is always set as text, never parsed as HTML.

// ───────────────────────────────────────────────────────────── primitives
function make<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string | null,
  text?: unknown,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

/**
 * A button. `variant`: 'secondary' (default) | 'primary' | 'shared' | 'ghost' | 'danger'.
 * An icon-only button needs `label` (its accessible name); `text` is what shows.
 */
export function button(
  text: string | number | null | undefined,
  { variant = 'secondary', size, icon, label, title, onClick, type = 'button', disabled = false, doc = document }: {
    variant?: string;
    size?: string;
    icon?: Node | string;
    label?: string;
    title?: string;
    onClick?: (event: MouseEvent) => unknown;
    type?: 'button' | 'submit' | 'reset';
    disabled?: boolean;
    doc?: Document;
  } = {},
): HTMLButtonElement {
  const node = make(doc, 'button', ['os-btn', variant !== 'secondary' && variant, size, icon && !text && 'icon'].filter(Boolean).join(' '));
  node.type = type;
  if (icon) node.append(icon);
  if (text) node.append(String(text));
  // one of them, by the test above
  if (label || (!text && title)) node.setAttribute('aria-label', (label ?? title) as string);
  if (title) node.title = title;
  if (disabled) node.disabled = true;
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/** A status badge. `tone`: 'neutral' | 'accent' | 'shared' | 'ok' | 'warn' | 'danger' | 'info' | 'violet'. `title` explains it on hover and to screen readers. */
export function badge(
  text: string | number,
  tone = 'neutral',
  { title, dot = true, doc = document }: { title?: string; dot?: boolean; doc?: Document } = {},
): HTMLSpanElement {
  const node = make(doc, 'span', 'os-badge' + (dot ? '' : ' plain'), text);
  if (tone !== 'neutral') node.dataset.tone = tone;
  if (title) { node.title = title; node.append(make(doc, 'span', 'os-sr-only', ` (${title})`)); }
  return node;
}

let panelSeq = 0;
/**
 * A titled region: `{ title, body, actions, foot }` → `<section class="os-panel">` labelled by its
 * heading. `actions` sit in the header (e.g. a close button); `foot` holds buttons at the bottom.
 */
export function panel({ title, body = [], actions = [], foot = [], label, doc = document }: {
  title?: string;
  body?: (Node | string)[];
  actions?: (Node | string)[];
  foot?: (Node | string)[];
  label?: string;
  doc?: Document;
} = {}): HTMLElement {
  const node = make(doc, 'section', 'os-panel');
  if (title) {
    const head = make(doc, 'header', 'os-panel-head');
    const h = make(doc, 'h2', null, title);
    h.id = `os-panel-${++panelSeq}`;
    node.setAttribute('aria-labelledby', h.id);
    head.append(h, ...actions);
    node.append(head);
  } else if (label) node.setAttribute('aria-label', label);
  const content = make(doc, 'div', 'os-panel-body');
  content.append(...[body].flat());
  node.append(content);
  if (foot.length) {
    const f = make(doc, 'footer', 'os-panel-foot');
    f.append(...foot);
    node.append(f);
  }
  return node;
}

/**
 * A modal dialog (native `<dialog>`: focus moves in, Escape closes, the page behind is inert). An action whose `onClick` answers `false` keeps it open. `closed` resolves to the
 * chosen action's value (or its text), `'close'` or `'dismiss'`; focus returns to whatever had it before.
 */
export function openDialog({ title, body = [], actions = [{ text: 'Close', value: 'close' }], label, doc = document }: {
  title?: string;
  body?: (Node | string)[];
  actions?: { text: string; variant?: string; value?: string; onClick?: (event: MouseEvent) => unknown }[];
  label?: string;
  doc?: Document;
} = {}) {
  const dialog = make(doc, 'dialog', 'os-dialog');
  const opener = doc.activeElement;
  const close = (value: unknown) => { if (dialog.open) dialog.close(String(value ?? '')); };
  const foot = actions.map(({ text, variant, value, onClick }) => button(text, { variant, doc, onClick: event => {
    if (onClick?.(event) === false) return;
    close(value ?? text);
  } }));
  const shut = button('×', { variant: 'ghost', size: 'sm', label: 'Close', doc, onClick: () => close('close') });
  shut.classList.add('icon');
  const p = panel({ title, body, actions: [shut], foot, label, doc });
  const labelledBy = p.getAttribute('aria-labelledby');
  if (labelledBy) dialog.setAttribute('aria-labelledby', labelledBy); else if (label) dialog.setAttribute('aria-label', label);
  dialog.append(p);
  dialog.addEventListener('click', event => { if (event.target === dialog) close('dismiss'); });
  const closed = new Promise<string>(resolve => dialog.addEventListener('close', () => {
    // close() gave focus back already, and this event comes later: by now the person may have moved on
    // (a shortcut to the taskbar). Only focus that went nowhere is put back on the opener.
    const active = doc.activeElement;
    const nowhere = !active || active === doc.body || dialog.contains(active);
    dialog.remove();
    if (nowhere && opener?.isConnected) (opener as HTMLElement).focus?.({ preventScroll: true });
    resolve(dialog.returnValue);
  }, { once: true }));
  (doc.fullscreenElement ?? doc.body).append(dialog);
  dialog.showModal();
  sound('open');
  return { dialog, closed, close };
}

function region(doc: Document, id: string, attrs: { className: string; [attribute: string]: string }): HTMLElement {
  let node = doc.getElementById(id);
  if (!node) {
    node = make(doc, 'div', attrs.className);
    node.id = id;
    for (const [k, v] of Object.entries(attrs)) if (k !== 'className') node.setAttribute(k, v);
    (doc.fullscreenElement ?? doc.body).append(node);
  }
  return node;
}

/**
 * Say `text` to screen readers without moving focus. Polite by default (waits for the user
 * to finish); `assertive` interrupts, for errors only.
 */
export function announce(text: string, { assertive = false, doc = document } = {}): void {
  const node = region(doc, assertive ? 'os-announce-assertive' : 'os-announce-polite',
    { className: 'os-sr-only', role: assertive ? 'alert' : 'status', 'aria-live': assertive ? 'assertive' : 'polite', 'aria-atomic': 'true' });
  // Clearing first makes a repeated message speak again.
  node.textContent = '';
  setTimeout(() => { node.textContent = String(text); }, 30);
}

const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
/**
 * Copy `text` and let `button` say "Copied ✓" for a moment. A second click while it says so still
 * goes back to the button's own words, never to "Copied ✓". Resolves true once copied.
 */
export function copyWithFeedback(
  button: HTMLElement,
  text: string,
  { clipboard = globalThis.navigator?.clipboard, ms = 1800 } = {},
): Promise<boolean> {
  if (!clipboard?.writeText) return Promise.resolve(false);
  const label = button.dataset.copyLabel ??= button.textContent ?? '';
  return clipboard.writeText(text).then(() => {
    button.textContent = 'Copied ✓';
    clearTimeout(copyTimers.get(button));
    copyTimers.set(button, setTimeout(() => { button.textContent = label; }, ms));
    return true;
  }, () => false);
}

// Only one ambient notice can be visible, even during a wave of reconnects.
// Keep it out of the action stack and never add controls to the tab order.
export function joinNotice(labels: (string | null | undefined)[], doc: Document = document): void {
  if (!labels.length) return;
  const previous = doc.querySelector('.os-join');
  const count = Number(previous?.dataset.count ?? 0) + labels.length;
  previous?.remove();
  const text = count === 1 ? (labels[0] || 'Someone') + ' joined' : count + ' people joined';
  const chip = make(doc, 'div', 'os-join', text);
  chip.dataset.count = String(count);
  chip.setAttribute('aria-hidden', 'true');
  doc.body.append(chip);
  if (!reducedMotion(doc)) chip.animate([
    { opacity:0, transform:'translate(0, 6px)' },
    { opacity:1, transform:'translate(-2px, -6px)', offset:0.1 },
    { opacity:1, transform:'translate(-7px, -32px)', offset:0.68 },
    { opacity:0, transform:'translate(-2px, -72px)' },
  ], { duration:2600, fill:'forwards' });
  setTimeout(() => { if (chip.isConnected) announce(text, { doc }); }, 300);
  setTimeout(() => chip.remove(), 2600);
}

/** A button on a toast; `id` becomes its `data-action`. */
export interface ToastAction {
  text: string;
  onClick?: (event: MouseEvent) => unknown;
  id?: string;
}

/**
 * A short message at the bottom of the screen. `tone`: 'neutral' | 'ok' | 'danger'.
 * `action: { text, onClick }` adds a button; `actions: [{ text, onClick, id? }]` adds several. Announced politely (danger: assertively).
 * Plays the notification or error sound when sounds are on. Returns `{ element, dismiss() }`.
 */
export function toast(
  message: string,
  { tone = 'neutral', action, actions = action ? [action] : [], duration = actions.length ? 8000 : 4500, doc = document }: {
    tone?: string;
    action?: ToastAction;
    actions?: ToastAction[];
    duration?: number;
    doc?: Document;
  } = {},
) {
  const stack = region(doc, 'os-toasts', { className: 'os-toasts' });
  const node = make(doc, 'div', 'os-toast');
  node.dataset.tone = tone;
  node.append(make(doc, 'span', null, message));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dismiss = () => { clearTimeout(timer); node.remove(); };
  // `action` is one button; `actions` several ("Review", "Rewind"), each closing the toast.
  for (const act of actions) {
    const btn = button(act.text, { size: 'sm', doc, onClick: event => { act.onClick?.(event); dismiss(); } });
    if (act.id) btn.dataset.action = act.id;
    node.append(btn);
  }
  node.append(button('×', { variant: 'ghost', size: 'sm', label: 'Dismiss', doc, onClick: dismiss }));
  stack.append(node);
  // Keep a toast with a button until the pointer or focus leaves it.
  const arm = () => { clearTimeout(timer); timer = setTimeout(dismiss, duration); };
  node.addEventListener('pointerenter', () => clearTimeout(timer));
  node.addEventListener('focusin', () => clearTimeout(timer));
  node.addEventListener('pointerleave', arm);
  node.addEventListener('focusout', arm);
  arm();
  announce(message, { assertive: tone === 'danger', doc });
  sound(tone === 'danger' ? 'error' : 'notify');
  return { element: node, dismiss };
}

// Sounds are optional: desktop-sounds.mjs registers its player here when it loads.
let player: ((name: string) => unknown) | null = null;
/** Register `play(name)` for 'open' | 'notify' | 'error' (desktop-sounds.mjs does). */
export function setSoundPlayer(fn: ((name: string) => unknown) | null | undefined): void { player = typeof fn === 'function' ? fn : null; }
/** Play a named sound if sounds are on; silent otherwise. */
export function sound(name: string): void { try { player?.(name); } catch {} }

/** True when motion should be reduced: the system asks for it or the Desktop setting does. */
export function reducedMotion(doc: Document = document): boolean {
  const setting = doc.documentElement.dataset.motion;
  if (setting === 'reduce') return true;
  if (setting === 'full') return false;
  return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}
