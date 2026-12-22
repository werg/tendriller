/**
 * The name line: "You'll appear here as Ada Lovelace · Edit · Stay anonymous".
 *
 * It tells a person, editably, how others will see them on this page (session/log-names.mjs):
 * their chosen name, or "Anonymous · 3f2a" (a short alias of their device key). Edit opens an
 * inline field (Enter saves, Escape cancels); saving updates their name everywhere, or with "Only
 * on this page" just here. "Stay anonymous" is one click. It never blocks: pages put it on join
 * screens (an invite, waiting for approval, a guest's first write) and beside the person's own
 * entry in the members list. It uses the design system (ui/design.mjs) only.
 *
 * `mountNameLine(container, { call, onChange, keep, invite })`: `call(name, ...args)` reaches the
 * page owner's methods (`name.state`, `name.choose`). With `keep` (where nothing else asks: Home's
 * setup, a guest's composer; a member's first-connect bar is the runtime's), a line not answered yet also
 * offers "Keep" (it accepts the shown name). A visitor without an account is anonymous and offered
 * no name, except on an invite screen (`invite`), where the name it types rides with its join
 * (kept on this device). With `account` it is the account's own name (Home's Profile row and
 * setup): no "Only on this page", no "Stay anonymous" (each page offers that). Returns
 * `{ refresh(), state, close() }`.
 */
import { MAX_NAME, validName } from './member-names.mjs';
import { useStyle } from '../ui/foundation.mjs';

// Layout only, in the design system's tokens: the line keeps the height of the field that
// replaces it, so editing moves nothing below it
const STYLE = '.nl{min-height:var(--ds-tap);gap:.15rem .35rem}.nl[hidden]{display:none}.nl .nl-lead{color:var(--ds-muted)}.nl .ds-input{flex:1 1 11rem;width:auto;min-width:8rem}.nl .nl-form{flex:1 1 100%}.nl label{display:inline-flex;gap:.4rem;align-items:center;font-size:.84rem;color:var(--ds-muted)}';

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, unknown>} [props]
 * @param {...(Node | string | null | undefined)} children
 */
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
};
const textButton = (/** @type {string} */ text, /** @type {string} */ action, /** @type {() => void} */ onClick) => {
  const b = el('button', { type: 'button', className: 'ds-btn ghost sm', textContent: text });
  b.dataset.action = action;
  b.addEventListener('click', onClick);
  return b;
};

/**
 * What the line shows of `name.state` (session/log-names.mjs `PageNameState`).
 * @typedef {object} NameState
 * @property {'member' | 'guest' | 'visitor' | 'agent'} [mode]
 * @property {boolean} [acknowledged]
 * @property {boolean} [signedIn]
 * @property {string | null} [name]
 * @property {string | null} [suggested]
 * @property {string | null} [alias]
 * @property {'account' | 'page' | 'anonymous' | null} [choice]
 */
/**
 * What the line says for a state (also the runtime notice's words).
 * @param {NameState | null | undefined} state
 */
export function nameLineText(state) {
  const settled = state?.mode === 'member' && state.acknowledged;
  const lead = settled ? 'You appear here as' : 'You’ll appear here as';
  return state?.name ? { lead, name: state.name, anonymous: false } : { lead, name: `Anonymous${state?.alias ? ` · ${state.alias}` : ''}`, anonymous: true };
}

/**
 * @param {Element} container
 * @param {{
 *   call: (name: string, ...args: unknown[]) => unknown,
 *   onChange?: (state: NameState) => unknown,
 *   keep?: boolean,
 *   invite?: boolean,
 *   account?: boolean,
 * }} options
 * @returns {{ refresh: () => Promise<NameState | null>, readonly state: NameState | null, close: () => void }}
 */
export function mountNameLine(container, { call, onChange = () => {}, keep = false, invite = false, account = false } = /** @type {{ call: (name: string, ...args: unknown[]) => unknown }} */ ({})) {
  useStyle('nl-style', STYLE);
  const root = el('div', { className: 'nl ds-toolbar' });
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Your name on this page');
  const live = el('span', { className: 'ds-sr' });
  live.setAttribute('aria-live', 'polite');
  container.append(root, live);
  /** @type {NameState | null} */
  let state = null;
  let editing = false, closed = false, error = '', busy = false;
  const choose = async (/** @type {{ choice: 'account' | 'page' | 'anonymous', name?: string | null }} */ choice) => {
    if (busy) return;
    busy = true; error = '';
    try {
      state = /** @type {NameState} */ (await call('name.choose', choice));
      editing = false;
      live.textContent = state.name ? `You appear here as ${state.name}.` : 'You appear here anonymously.';
      onChange(state);
    } catch (e) {
      error = String(/** @type {{ message?: unknown } | null | undefined} */ (e)?.message ?? e).replace(/^[A-Z_]+:\s*/u, '') || 'That did not work. Try again.';
    } finally { busy = false; }
    render(!editing);
  };
  const canName = () => state?.signedIn || state?.mode === 'member' || invite;
  const editor = () => {
    const input = el('input', { type: 'text', className: 'ds-input', value: state?.name ?? state?.suggested ?? '', maxLength: MAX_NAME, autocomplete: 'name', spellcheck: false, placeholder: 'Your name' });
    input.setAttribute('aria-label', 'Your name');
    /** @type {Node[]} */
    const parts = [input];
    // Signed in: everywhere by default, or this page only. Without an account it is this page's only
    const only = el('input', { type: 'checkbox', className: 'ds-check', checked: state?.choice === 'page' });
    if (state?.signedIn && !account) parts.push(el('label', {}, only, 'Only on this page'));
    const form = el('form', { className: 'ds-toolbar nl-form' }, ...parts,
      el('button', { type: 'submit', className: 'ds-btn sm', textContent: 'Save' }),
      textButton('Cancel', 'cancel', () => cancel()));
    const submit = () => {
      const name = input.value.trim();
      if (!validName(name)) { error = `Use 1 to ${MAX_NAME} characters.`; renderError(); input.focus(); return; }
      void choose({ choice: account || (state?.signedIn && !only.checked) ? 'account' : 'page', name });
    };
    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    form.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } });
    queueMicrotask(() => { input.focus(); input.select(); });
    return form;
  };
  const cancel = () => { editing = false; error = ''; render(true); };
  const errorNode = () => error ? el('p', { className: 'ds-error', role: 'alert', textContent: error }) : null;
  const renderError = () => { root.querySelector('.ds-error')?.remove(); const node = errorNode(); if (node) root.append(node); };
  /** @returns {void} */
  function render(focusEdit = false) {
    if (closed) return;
    if (!state || state.mode === 'agent') { root.hidden = true; return; }
    root.hidden = false;
    root.dataset.choice = state.choice ?? 'none';
    if (editing) { root.replaceChildren(editor()); renderError(); return; }
    const { lead: pageLead, name, anonymous } = nameLineText(state);
    const lead = account ? (state.name ? 'Pages you join show you as' : 'No name yet') : pageLead;
    const parts = [account && !state.name
      ? el('span', { className: 'nl-lead', textContent: lead })
      : el('span', {}, el('span', { className: 'nl-lead', textContent: `${lead} ` }), el('span', { className: 'nl-name', textContent: name }))];
    const edit = canName() ? textButton(anonymous ? 'Add your name' : 'Edit', 'edit', () => { editing = true; error = ''; render(); }) : null;
    if (edit) parts.push(edit);
    if (!anonymous && !account) parts.push(textButton(state.mode === 'guest' ? 'Post anonymously' : 'Stay anonymous', 'anonymous', () => void choose({ choice: 'anonymous' })));
    if (keep && !state.acknowledged) {
      // The one primary action, as the runtime's first-connect bar shows it
      const kept = textButton(anonymous ? 'OK' : 'Keep', 'keep', () => void choose(anonymous ? { choice: 'anonymous' } : /** @type {NameState} */ (state).signedIn ? { choice: 'account', name: /** @type {NameState} */ (state).name } : { choice: 'page', name: /** @type {NameState} */ (state).name }));
      kept.className = 'ds-btn sm';
      parts.push(kept);
    }
    root.replaceChildren(...parts);
    renderError();
    if (focusEdit) edit?.focus();
  }
  const refresh = async () => {
    try { state = /** @type {NameState} */ (await call('name.state')); } catch { state = null; }
    if (!editing) render();
    return state;
  };
  void refresh();
  return {
    refresh,
    get state() { return state; },
    close() { closed = true; root.remove(); live.remove(); },
  };
}
