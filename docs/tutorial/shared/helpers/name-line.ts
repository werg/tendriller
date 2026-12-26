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
import { MAX_NAME, validName } from './member-names.ts';
import { useStyle } from '../ui/foundation.ts';

// Layout only, in the design system's tokens: the line keeps the height of the field that
// replaces it, so editing moves nothing below it
const STYLE = '.nl{min-height:var(--ds-tap);gap:.15rem .35rem}.nl[hidden]{display:none}.nl .nl-lead{color:var(--ds-muted)}.nl .ds-input{flex:1 1 11rem;width:auto;min-width:8rem}.nl .nl-form{flex:1 1 100%}.nl label{display:inline-flex;gap:.4rem;align-items:center;font-size:.84rem;color:var(--ds-muted)}';

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child): child is Node | string => child !== null && child !== undefined));
  return node;
};

const textButton = (text: string, action: string, onClick: () => void): HTMLButtonElement => {
  const b = el('button', { type: 'button', className: 'ds-btn ghost sm', textContent: text });
  b.dataset.action = action;
  b.addEventListener('click', onClick);
  return b;
};

/** What the line shows of `name.state` (session/log-names.mjs `PageNameState`). */
export interface NameState {
  mode?: 'member' | 'guest' | 'visitor' | 'agent';
  acknowledged?: boolean;
  signedIn?: boolean;
  name?: string | null;
  suggested?: string | null;
  alias?: string | null;
  choice?: 'account' | 'page' | 'anonymous' | null;
}

export interface NameLineText {
  lead: string;
  name: string;
  anonymous: boolean;
}

export interface MountNameLineOptions {
  call: (name: string, ...args: unknown[]) => unknown;
  onChange?: (state: NameState) => unknown;
  keep?: boolean;
  invite?: boolean;
  account?: boolean;
}

export interface NameLineHandle {
  refresh: () => Promise<NameState | null>;
  readonly state: NameState | null;
  close: () => void;
}

/** What the line says for a state (also the runtime notice's words). */
export function nameLineText(state: NameState | null | undefined): NameLineText {
  const settled = state?.mode === 'member' && state.acknowledged;
  const lead = settled ? 'You appear here as' : 'You’ll appear here as';
  return state?.name ? { lead, name: state.name, anonymous: false } : { lead, name: `Anonymous${state?.alias ? ` · ${state.alias}` : ''}`, anonymous: true };
}

export function mountNameLine(
  container: Element,
  { call, onChange = () => {}, keep = false, invite = false, account = false }: MountNameLineOptions,
): NameLineHandle {
  useStyle('nl-style', STYLE);
  const root = el('div', { className: 'nl ds-toolbar' });
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Your name on this page');
  const live = el('span', { className: 'ds-sr' });
  live.setAttribute('aria-live', 'polite');
  container.append(root, live);
  let state: NameState | null = null;
  let editing = false, closed = false, error = '', busy = false;
  const choose = async (choice: { choice: 'account' | 'page' | 'anonymous'; name?: string | null }): Promise<void> => {
    if (busy) return;
    busy = true; error = '';
    try {
      state = (await call('name.choose', choice)) as NameState;
      editing = false;
      live.textContent = state.name ? `You appear here as ${state.name}.` : 'You appear here anonymously.';
      onChange(state);
    } catch (e) {
      error = String((e as { message?: unknown } | null | undefined)?.message ?? e).replace(/^[A-Z_]+:\s*/u, '') || 'That did not work. Try again.';
    } finally { busy = false; }
    render(!editing);
  };
  const canName = (): boolean => Boolean(state?.signedIn || state?.mode === 'member' || invite);
  const editor = (): HTMLFormElement => {
    const input = el('input', { type: 'text', className: 'ds-input', value: state?.name ?? state?.suggested ?? '', maxLength: MAX_NAME, autocomplete: 'name', spellcheck: false, placeholder: 'Your name' });
    input.setAttribute('aria-label', 'Your name');
    const parts: Node[] = [input];
    // Signed in: everywhere by default, or this page only. Without an account it is this page's only
    const only = el('input', { type: 'checkbox', className: 'ds-check', checked: state?.choice === 'page' });
    if (state?.signedIn && !account) parts.push(el('label', {}, only, 'Only on this page'));
    const form = el('form', { className: 'ds-toolbar nl-form' }, ...parts,
      el('button', { type: 'submit', className: 'ds-btn sm', textContent: 'Save' }),
      textButton('Cancel', 'cancel', () => cancel()));
    const submit = (): void => {
      const name = input.value.trim();
      if (!validName(name)) { error = `Use 1 to ${MAX_NAME} characters.`; renderError(); input.focus(); return; }
      void choose({ choice: account || (state?.signedIn && !only.checked) ? 'account' : 'page', name });
    };
    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    form.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } });
    queueMicrotask(() => { input.focus(); input.select(); });
    return form;
  };
  const cancel = (): void => { editing = false; error = ''; render(true); };
  const errorNode = (): HTMLParagraphElement | null => error ? el('p', { className: 'ds-error', role: 'alert', textContent: error }) : null;
  const renderError = (): void => { root.querySelector('.ds-error')?.remove(); const node = errorNode(); if (node) root.append(node); };
  function render(focusEdit = false): void {
    if (closed) return;
    if (!state || state.mode === 'agent') { root.hidden = true; return; }
    root.hidden = false;
    root.dataset.choice = state.choice ?? 'none';
    if (editing) { root.replaceChildren(editor()); renderError(); return; }
    const current = state;
    const { lead: pageLead, name, anonymous } = nameLineText(current);
    const lead = account ? (current.name ? 'Pages you join show you as' : 'No name yet') : pageLead;
    const parts: HTMLElement[] = [account && !current.name
      ? el('span', { className: 'nl-lead', textContent: lead })
      : el('span', {}, el('span', { className: 'nl-lead', textContent: `${lead} ` }), el('span', { className: 'nl-name', textContent: name }))];
    const edit = canName() ? textButton(anonymous ? 'Add your name' : 'Edit', 'edit', () => { editing = true; error = ''; render(); }) : null;
    if (edit) parts.push(edit);
    if (!anonymous && !account) parts.push(textButton(current.mode === 'guest' ? 'Post anonymously' : 'Stay anonymous', 'anonymous', () => void choose({ choice: 'anonymous' })));
    if (keep && !current.acknowledged) {
      // The one primary action, as the runtime's first-connect bar shows it
      const kept = textButton(anonymous ? 'OK' : 'Keep', 'keep', () => void choose(anonymous ? { choice: 'anonymous' } : current.signedIn ? { choice: 'account', name: current.name } : { choice: 'page', name: current.name }));
      kept.className = 'ds-btn sm';
      parts.push(kept);
    }
    root.replaceChildren(...parts);
    renderError();
    if (focusEdit) edit?.focus();
  }
  const refresh = async (): Promise<NameState | null> => {
    try { state = (await call('name.state')) as NameState; } catch { state = null; }
    if (!editing) render();
    return state;
  };
  void refresh();
  return {
    refresh,
    get state(): NameState | null { return state; },
    close(): void { closed = true; root.remove(); live.remove(); },
  };
}
