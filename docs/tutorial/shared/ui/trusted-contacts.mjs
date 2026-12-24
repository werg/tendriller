// Recovery with trusted contacts: the panels Home shows (docs/design/HOME_KEYRING.md "Trusted contacts").
//
// - `mountTrustedContacts`: the owner's contacts (invite, accept state, any M of N on Home's log,
//   turn off), recovery requests on this Home with **Cancel recovery**, and the people this account
//   helps (invitations to accept, their requests to approve after comparing the code).
// - `mountRecoveryRequest`: on a device that lost access, ask the contacts, show the six-digit code,
//   who to ask and when the request is ready, then finish by itself once enough approved. The
//   request lives on Home's log, so a reload resumes it.
// - `recoveryRequestNotices`: a pending request as a notice on any live device, with Cancel.
// - `mountPageRecovery`: the same for any page whose guardians its administrator set
//   (`tendril admission recovery-setup`): the contacts, requests with Cancel, or this device's request.
//
// `call(name, ...args)` calls the page owner (`session.extensions.call(name, args)`): Home's
// `homeGuardians.*` / `homeGuardian.*` (session/log-home-guardians.mjs) and the page owner's
// `recovery.*` (session/log-recovery.mjs).
import { branded } from '../helpers/brand.mjs';
import { adoptDesign, badge, confirmInPlace, copyButton, el, icon, toast, whatsThis } from './design.mjs';
import { useStyle } from './foundation.mjs';

/**
 * `session.extensions.call`; each route answers its own shape.
 * @typedef {(name: string, ...args: unknown[]) => unknown} PageCall
 */
/** A pending recovery request, as far as these panels read it. @typedef {{ principalHex?: string, publicKey?: string, label?: string | null, matchCode?: string, readyAtMs: number, shares: number, threshold: number, self?: boolean }} RecoveryRequest */
/** @typedef {{ threshold: number, delayMs: number, contacts: readonly { label?: string }[] }} Guardians */
/** What `recovery.status` answers, as far as it is read here. @typedef {{ guardians: Guardians | null, requests?: readonly RecoveryRequest[], self: { member: boolean, request: RecoveryRequest | null } }} RecoveryStatus */
/** A Home this account helps. @typedef {{ homeId: string, owner: string | null, error?: unknown, listed?: boolean, requests?: readonly { device: string, label: string | null, matchCode: string, readyAtMs: number, shares: number, threshold: number, answered: boolean }[] }} GuardedHomeView */
/**
 * What `homeGuardians.status` answers, as far as it is read here.
 * @typedef {object} TrustedContactsState
 * @property {{ id: string, label: string, email: string | null, state: 'invited' | 'accepted', publicKeyHex?: string, onLog?: boolean }[]} contacts
 * @property {{ id: string, from: string | null }[]} incoming
 * @property {GuardedHomeView[]} guarding
 * @property {RecoveryStatus | null} [recovery]
 */

const STYLE = `
.tc{display:grid;gap:1rem;min-width:0}
.tc h4{margin:0;font-size:.95rem;font-weight:650;letter-spacing:-.01em;color:var(--ds-ink)}
.tc ul{list-style:none;margin:0;padding:0;display:grid;gap:.4rem}
.tc .person{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;padding:.55rem .75rem;border-radius:12px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.tc .person .who{flex:1;min-width:10rem;overflow-wrap:anywhere}.tc .person small{display:block;color:var(--ds-muted)}
.tc .card{display:grid;gap:.6rem;padding:.9rem 1rem;border-radius:14px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.tc .card p{margin:0;font-size:.9rem}
.tc .ask{border-color:color-mix(in srgb,var(--ds-warn) 45%,var(--ds-line));background:color-mix(in srgb,var(--ds-warn) 8%,var(--ds-surface))}
.tc .code{font:700 1.6rem/1 var(--ds-mono);letter-spacing:.18em;padding:.5rem .8rem;border-radius:12px;background:var(--ds-surface-2);justify-self:start}
.tc .row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
.tc .hint{margin:0;font-size:.84rem;color:var(--ds-muted)}
`;

function styled(/** @type {Element} */ container) {
  adoptDesign(document, { page: false });
  useStyle('tc-style', STYLE);
  container.classList.add('tc');
}

/**
 * "in 23 h", "in 40 min", or null once `atMs` has passed.
 * @param {number} atMs
 * @param {number} [now]
 */
export function readyIn(atMs, now = Date.now()) {
  const left = atMs - now;
  if (left <= 0) return null;
  if (left >= 90 * 60_000) return `in ${Math.round(left / 3_600_000)} h`;
  return `in ${Math.max(1, Math.round(left / 60_000))} min`;
}
/**
 * "Ana", "Ana and Ben", "Ana, Ben and Chris".
 * @param {readonly (string | null | undefined)[]} names
 */
export function namesList(names) {
  const list = names.filter(Boolean);
  return list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}
const days = (/** @type {number} */ ms) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000 === 1 ? 'a day' : `${ms / 86_400_000} days`}` : `${Math.round(ms / 3_600_000)} hours`);
/** The trade-off, as the setup and settings say it. */
export const tradeOff = (/** @type {number} */ threshold, delayMs = 86_400_000) =>
  `Any ${threshold} of your contacts together can restore your Home after ${days(delayMs)}'s wait, during which any of your devices can cancel. They never see your data.`;

const failed = (/** @type {string} */ what, /** @type {unknown} */ error) => toast(`${what}: ${/** @type {Error | null | undefined} */ (error)?.message ?? error}`, { tone: 'danger' });
async function busy(/** @type {HTMLButtonElement} */ button, /** @type {() => unknown} */ work) {
  button.disabled = true;
  try { await work(); } finally { button.disabled = false; }
}

/**
 * A pending recovery request on this Home, as a live device sees it: the code, when it is ready, and Cancel.
 * @param {RecoveryRequest} request
 * @param {PageCall} call
 * @param {(() => unknown) | undefined} onChange
 */
function requestCard(request, call, onChange) {
  const cancel = el('button.ds-btn.danger.sm', { type: 'button', dataset: { action: 'cancel-recovery' } }, icon('x'), el('span', 'Cancel recovery'));
  cancel.addEventListener('click', () => busy(cancel, async () => {
    if (!(await confirmInPlace(cancel, { message: 'Not you? Cancelling stops this device from getting in.', confirmLabel: 'Cancel recovery', cancelLabel: 'Keep it' }))) return;
    try { await call('recovery.cancel', request.principalHex); toast('Recovery cancelled.'); onChange?.(); } catch (error) { failed('Couldn’t cancel', error); }
  }));
  const when = readyIn(request.readyAtMs);
  return el('div.card.ask', { dataset: { recoveryRequest: /** @type {string} */ (request.principalHex) } },
    el('p', el('strong', `${request.label || 'A device'} is asking your trusted contacts to get into your Home`)),
    ...(request.matchCode ? [el('div.code', { 'aria-label': `Match code ${request.matchCode}` }, request.matchCode)] : []),
    el('p.hint', `${request.shares} of ${request.threshold} contacts approved. ${when ? `It can complete ${when}.` : 'It can complete once enough approve.'} If this isn’t you, cancel it now.`),
    el('div.row', cancel));
}

/**
 * Notices for pending recovery requests of other devices (from `admission.state().recovery`), for any live device of the owner.
 * @param {{ requests?: readonly RecoveryRequest[] } | null | undefined} recovery
 * @param {PageCall} call
 * @param {{ onChange?: () => unknown }} [options]
 */
export function recoveryRequestNotices(recovery, call, { onChange } = {}) {
  return (recovery?.requests ?? []).filter(r => !r.self).map(r => requestCard({ ...r, principalHex: r.principalHex ?? r.publicKey }, call, onChange));
}

/**
 * A Home this account helps: its pending requests, with the code to compare, when it can be approved, Approve and Not now.
 * @param {GuardedHomeView} home
 * @param {PageCall} call
 * @param {() => unknown} rerender
 */
function guardedHome(home, call, rerender) {
  const owner = home.owner || 'Someone';
  const leave = el('button.ds-btn.ghost.sm', { type: 'button' }, 'Stop helping');
  leave.addEventListener('click', () => busy(leave, async () => {
    if (!(await confirmInPlace(leave, { message: `${owner} will have to choose someone else.`, confirmLabel: 'Stop helping', cancelLabel: 'Keep helping' }))) return;
    try { await call('homeGuardian.leave', home.homeId); toast(`You no longer help ${owner}.`); rerender(); } catch (error) { failed('Couldn’t stop helping', error); }
  }));
  const status = home.error ? badge('Unreachable', 'warn') : home.listed ? badge('Named on their Home', 'ok') : badge('Not chosen yet', 'neutral');
  const asks = (home.requests ?? []).filter(r => !r.answered && !dismissed.has(`${home.homeId}:${r.device}`)).map(r => {
    const when = readyIn(r.readyAtMs);
    const approve = el('button.ds-btn.sm', { type: 'button', disabled: Boolean(when), dataset: { action: 'approve-recovery' } }, icon('check'), el('span', 'The codes match: approve'));
    const later = el('button.ds-btn.secondary.sm', { type: 'button' }, 'Not now');
    approve.addEventListener('click', () => busy(approve, async () => {
      try { await call('homeGuardian.approve', home.homeId, r.device); toast(`Approved. ${owner} gets back in once enough contacts approve.`); rerender(); } catch (error) { failed('Couldn’t approve', error); }
    }));
    later.addEventListener('click', () => { dismissed.add(`${home.homeId}:${r.device}`); rerender(); });
    return el('div.card.ask', { dataset: { guardianRequest: r.device } },
      el('p', el('strong', `${owner} asks for your help getting back into their Home`), r.label ? ` (${r.label})` : ''),
      el('div.code', { 'aria-label': `Match code ${r.matchCode}` }, r.matchCode),
      el('p.hint', `Call or meet ${owner} and approve only if they read you this exact code. ${when ? `You can approve ${when}: the wait gives their own devices time to cancel.` : ''} ${r.shares} of ${r.threshold} approved so far.`),
      el('div.row', approve, later));
  });
  const answered = (home.requests ?? []).filter(r => r.answered).map(() => el('p.hint', `You approved ${owner}’s request. Waiting for the other contacts.`));
  return el('li', el('div.person', icon('shield'), el('span.who', owner, el('small', 'Their Home')), status, leave), ...asks, ...answered);
}
/** @type {Set<string>} */ const dismissed = new Set();

/**
 * The trusted-contacts section of Home's settings: the owner's contacts and invitations, any M of
 * N on Home's log, pending requests with Cancel, and the people this account helps.
 * @param {Element} container
 * @param {PageCall} call
 * @param {{ onChange?: () => unknown }} [options]
 * @returns {Promise<void>}
 */
export async function mountTrustedContacts(container, call, { onChange } = {}) {
  styled(container);
  const rerender = () => { void mountTrustedContacts(container, call, { onChange }); onChange?.(); };
  /** @type {TrustedContactsState} */ let state;
  try { state = /** @type {TrustedContactsState} */ (await call('homeGuardians.status')); } catch (error) {
    container.replaceChildren(el('p.hint', /** @type {{ code?: string } | null | undefined} */ (error)?.code === 'HOME_GUARDIANS_UNAVAILABLE' ? branded('Trusted contacts need your Home on a Tendriller host.') : 'Trusted contacts are available once Home finishes syncing.'));
    return;
  }
  const g = state.recovery?.guardians ?? null;
  const accepted = state.contacts.filter(c => c.state === 'accepted' && c.publicKeyHex);
  const nodes = [];

  // Requests on this Home first: a request that is not the owner's must be noticed
  for (const r of state.recovery?.requests ?? []) if (!r.self) nodes.push(requestCard(r, call, rerender));

  nodes.push(el('p.hint', g
    ? `${g.threshold} of ${g.contacts.length} contacts can restore your Home. ${tradeOff(g.threshold, g.delayMs)}`
    : branded('Choose people you trust who also use Tendriller. If you lose every device and passkey, enough of them together can let a new device of yours in. '),
  g ? null : whatsThis('Each contact keeps one locked piece of a spare key on their own Home. Fewer pieces than you choose reveal nothing, and no contact can read your data.', { title: 'How trusted contacts work' })));

  // Contacts and invitations
  const people = el('ul', { 'aria-label': 'Your trusted contacts' }, state.contacts.map(c => {
    const remove = el('button.ds-btn.ghost.sm', { type: 'button', 'aria-label': `Remove ${c.label || c.email || 'contact'}` }, icon('x'));
    remove.addEventListener('click', () => busy(remove, async () => {
      if (!(await confirmInPlace(remove, { message: c.onLog ? 'They stay able to help until you update your contacts.' : 'Withdraw this invitation?', confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
      try { await call('homeGuardians.remove', c.id); rerender(); } catch (error) { failed('Couldn’t remove', error); }
    }));
    const tone = c.onLog ? badge('Can help', 'ok') : c.state === 'accepted' ? badge('Agreed', 'ok') : badge('Invited', 'neutral');
    return el('li.person', { dataset: { contact: c.id } }, icon('user'), el('span.who', c.label || c.email || 'Anyone with the link', el('small', c.email && c.label ? c.email : c.state === 'invited' ? 'Waiting for them to accept in their Home' : '')), tone, remove);
  }));
  if (state.contacts.length) nodes.push(el('h4', 'Your contacts'), people);

  // Invite
  const name = el('input.ds-input', { type: 'text', placeholder: 'Name (Ana)', maxLength: 64, 'aria-label': 'Contact name' });
  const email = el('input.ds-input', { type: 'email', placeholder: 'Their email (optional)', 'aria-label': 'Contact email' });
  const invite = el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'invite-contact' } }, icon('plus'), el('span', 'Invite'));
  invite.addEventListener('click', () => busy(invite, async () => {
    try {
      const to = email.value.trim();
      const made = /** @type {{ link: string }} */ (await call('homeGuardians.invite', { email: to || null, label: name.value.trim() }));
      await mountTrustedContacts(container, call, { onChange });
      container.append(el('div.card', { dataset: { inviteLink: '' } },
        el('p', to ? `${to} sees the invitation in their Home. You can also send them this link:` : 'Send this link to the person. It works once, for 30 days:'),
        el('div.row', el('code', { style: 'overflow-wrap:anywhere' }, made.link), copyButton(made.link, { label: 'Copy link' }))));
    } catch (error) { failed('Couldn’t invite', error); }
  }));
  nodes.push(el('h4', 'Invite someone'), el('div.row', name, email, invite));

  // Any M of the accepted contacts
  if (accepted.length) {
    const threshold = el('select.ds-input', { 'aria-label': 'How many must help', style: 'width:auto' },
      accepted.map((_, i) => el('option', { value: String(i + 1) }, `${i + 1} of ${accepted.length}`)));
    threshold.value = String(Math.min(g?.threshold ?? 2, accepted.length));
    const explain = el('p.hint', tradeOff(Number(threshold.value)));
    threshold.addEventListener('change', () => { explain.textContent = tradeOff(Number(threshold.value)); });
    const changed = !g || g.threshold !== Number(threshold.value) || accepted.some(c => !c.onLog) || g.contacts.length !== accepted.length;
    const save = el('button.ds-btn.sm', { type: 'button', dataset: { action: 'set-contacts' } }, icon('shield'), el('span', g ? 'Update contacts' : 'Turn on'));
    save.addEventListener('click', () => busy(save, async () => {
      try {
        const set = /** @type {{ proposed?: unknown } | null | undefined} */ (await call('homeGuardians.setup', { threshold: Number(threshold.value) }));
        toast(set?.proposed ? 'Proposed: another approver must agree.' : 'Your trusted contacts can now help you back in.');
        rerender();
      } catch (error) { failed('Couldn’t save your contacts', error); }
    }));
    const actions = [el('span.hint', 'Needed to restore your Home:'), threshold, g && !changed ? badge('Saved', 'ok') : save];
    if (g) {
      const off = el('button.ds-btn.ghost.sm', { type: 'button' }, 'Turn off');
      off.addEventListener('click', () => busy(off, async () => {
        if (!(await confirmInPlace(off, { message: 'Your contacts will no longer be able to help.', confirmLabel: 'Turn off', cancelLabel: 'Keep' }))) return;
        try { await call('homeGuardians.clear'); toast('Trusted contacts turned off.'); rerender(); } catch (error) { failed('Couldn’t turn off', error); }
      }));
      actions.push(off);
    }
    nodes.push(el('div.row', ...actions), explain);
  } else if (state.contacts.length) {
    nodes.push(el('p.hint', 'Once someone accepts in their own Home, choose how many must help.'));
  }

  // The people this account helps
  const incoming = state.incoming.map(i => {
    const accept = el('button.ds-btn.sm', { type: 'button', dataset: { action: 'accept-contact' } }, icon('check'), el('span', 'Accept'));
    const decline = el('button.ds-btn.ghost.sm', { type: 'button' }, 'Decline');
    accept.addEventListener('click', () => busy(accept, async () => {
      try { await call('homeGuardian.accept', { id: i.id }); toast(`You can now help ${i.from || 'them'} get back in.`); rerender(); } catch (error) { failed('Couldn’t accept', error); }
    }));
    decline.addEventListener('click', () => busy(decline, async () => {
      try { await call('homeGuardian.decline', i.id); rerender(); } catch (error) { failed('Couldn’t decline', error); }
    }));
    return el('li.person', icon('user'), el('span.who', `${i.from || 'Someone'} asks you to be a trusted contact`,
      el('small', 'If they lose every device, you and their other contacts can let a new one in. You never see their data.')), accept, decline);
  });
  const guarding = state.guarding.map(home => guardedHome(home, call, rerender));
  if (incoming.length || guarding.length) nodes.push(el('h4', 'People you help'), el('ul', ...incoming, ...guarding));
  container.replaceChildren(...nodes);
}

/**
 * On a device that lost access: ask the trusted contacts, show the code and when the request is
 * ready, and finish by itself once enough contacts approved (polling every `pollMs`; the request
 * is on Home's log, so mounting again after a reload resumes it). Resolves `onRecovered(result)`.
 * @param {Element} container
 * @param {PageCall} call
 * @param {{ onRecovered?: (result: unknown) => unknown, pollMs?: number, label?: string }} [options]
 * @returns {{ refresh(): Promise<void>, stop(): void }}
 */
export function mountRecoveryRequest(container, call, { onRecovered, pollMs = 30_000, label = defaultLabel() } = {}) {
  styled(container);
  /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;
  let finishing = false, stopped = false;
  const stop = () => { stopped = true; clearTimeout(timer); };
  const schedule = () => { if (!stopped) timer = setTimeout(render, pollMs); };
  async function render() {
    clearTimeout(timer);
    /** @type {RecoveryStatus} */ let status;
    try { status = /** @type {RecoveryStatus} */ (await call('recovery.status')); } catch (error) {
      container.replaceChildren(el('p.hint', `Trusted contacts can’t be reached right now (${/** @type {Error | null | undefined} */ (error)?.message ?? error}). Retrying…`));
      return schedule();
    }
    const g = status.guardians;
    if (!g) { container.replaceChildren(el('p.hint', 'Your Home has no trusted contacts. Use another recovery method.')); return; }
    const names = namesList(g.contacts.map(c => c.label || 'a contact'));
    const mine = status.self.request;
    if (!mine) {
      const ask = el('button.ds-btn', { type: 'button', dataset: { action: 'request-recovery' } }, icon('shield'), el('span', 'Recover with trusted contacts'));
      ask.addEventListener('click', () => busy(ask, async () => {
        try { await call('recovery.request', { label }); await render(); } catch (error) { failed('Couldn’t ask your contacts', error); }
      }));
      container.replaceChildren(el('div.card',
        el('p', `Ask ${g.threshold} of ${names} to let this device into your Home.`),
        el('p.hint', `They can approve after ${days(g.delayMs)}, while your other devices can still cancel. They never see your data.`), ask));
      return;
    }
    const when = readyIn(mine.readyAtMs);
    const enough = mine.shares >= mine.threshold;
    const cancel = el('button.ds-btn.ghost.sm', { type: 'button' }, 'Cancel request');
    cancel.addEventListener('click', () => busy(cancel, async () => {
      try { await call('recovery.cancel'); await render(); } catch (error) { failed('Couldn’t cancel', error); }
    }));
    container.replaceChildren(el('div.card.ask', { dataset: { recoveryWaiting: '' } },
      el('p', el('strong', 'Read this code to your contacts:')),
      el('div.code', { 'aria-label': `Match code ${mine.matchCode}` }, mine.matchCode),
      el('p', `${when ? `Ready ${when}; ` : ''}ask ${g.threshold} of ${names} to approve.`),
      el('p.hint', `${mine.shares} of ${mine.threshold} approved. This page finishes by itself; you can close it and come back.`),
      el('div.row', cancel)));
    if (enough && !when && !finishing) {
      finishing = true;
      try {
        const result = await call('recovery.complete');
        stop();
        toast('Welcome back: this device has your Home again.');
        onRecovered?.(result);
        return;
      } catch (error) { finishing = false; failed('Couldn’t finish yet', error); }
    }
    schedule();
  }
  void render();
  return { refresh: render, stop };
}

function defaultLabel() {
  const ua = globalThis.navigator?.userAgent ?? '';
  const os = /iPhone|iPad/u.test(ua) ? 'iPhone or iPad' : /Android/u.test(ua) ? 'Android device' : /Mac/u.test(ua) ? 'Mac' : /Windows/u.test(ua) ? 'Windows PC' : /Linux/u.test(ua) ? 'Linux computer' : 'New device';
  return `${os} (${new Date().toLocaleDateString()})`.slice(0, 64);
}

/**
 * Recovery with trusted contacts on any page: who can help, other devices' requests with Cancel,
 * and, on a device that is not a member yet or already asked, its request (`mountRecoveryRequest`).
 * @param {Element} container
 * @param {PageCall} call
 * @param {{ onRecovered?: (result: unknown) => unknown }} [options]
 */
export async function mountPageRecovery(container, call, { onRecovered } = {}) {
  styled(container);
  /** @type {RecoveryStatus} */ let status;
  try { status = /** @type {RecoveryStatus} */ (await call('recovery.status')); } catch {
    container.replaceChildren(el('p.hint', 'Trusted contacts are available once this page finishes syncing.'));
    return;
  }
  const g = status.guardians;
  if (!g) { container.replaceChildren(el('p.hint', 'No trusted contacts yet. An administrator sets them up with tendril admission recovery-setup.')); return; }
  if (!status.self.member || status.self.request) { mountRecoveryRequest(container, call, { onRecovered }); return; }
  const rerender = () => void mountPageRecovery(container, call, { onRecovered });
  container.replaceChildren(
    ...recoveryRequestNotices(status, call, { onChange: rerender }),
    el('p.hint', `${g.threshold} of ${namesList(g.contacts.map(c => c.label || 'a contact'))} can let a new device in. ${tradeOff(g.threshold, g.delayMs)}`),
  );
}
