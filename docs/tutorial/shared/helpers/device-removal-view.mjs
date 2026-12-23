// Home's part of "Devices and access" that removes one of the person's own devices from Home and all
// their pages: how far it is, the pages that still have it with why and what to do, whose the entries
// are that nobody could match, and what is left to do elsewhere. After coming back with a recovery code
// it asks for the lost device first. The work and its record are Home's (`homeRemoval.*`,
// session/log-home-removal.mjs); this only calls them and shows what they say.
import { accessFeedback } from './access-feedback.mjs';
import { el, toast } from '../ui/design.mjs';

/** @typedef {import('@tendriller/core/log-home').RemovalView} RemovalView */
/** @typedef {import('@tendriller/core/log-home').RemovalPage} RemovalPage */
/** @typedef {import('@tendriller/core/log-admission').AdmissionState} AdmissionState */
/** @typedef {{ readonly removals: readonly RemovalView[], readonly cameBack: boolean }} RemovalState */

const POLL_MS = 700;
const short = (/** @type {string} */ key) => `${key.slice(0, 8)}…${key.slice(-4)}`;
const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What the button asks before it starts. */
export const removalQuestion = (/** @type {string} */ name) => `Remove ${name} from Home and all your pages? This browser is signed out everywhere. Pages of other people are listed; ask there, or remove the device yourself. Invitations it made that nobody used yet stop working. What it already downloaded cannot be recalled.`;

/** Why a page still has the device, and what to do about it. */
export function removalReason(/** @type {Pick<RemovalPage, 'reason' | 'message'>} */ { reason, message }) {
  switch (reason) {
    case 'approves': return 'This page approves each device by itself. Open it and remove the device there.';
    case 'quorum': return 'Somebody else has to confirm the removal there first.';
    case 'unclear': return 'It is not clear which of your devices there it is.';
    case 'unreachable': return 'The page did not answer.';
    case 'unlinked': return 'Your Home can no longer manage this page. Open it on another device of yours and remove the device there.';
    case 'made-here': return 'This page takes its first device out only from another device it approved for you. Open it on that one and remove the device there.';
    case 'new-here': return 'This device is new in your Home. Open Home once on another device of yours, or come back here with your recovery code, then try again.';
    case 'home-first': return 'It has to leave Home first.';
    default: return `The page refused to remove it${message ? `: ${message}` : ''}.`;
  }
}

/**
 * @param {{ root: HTMLElement, session: { readonly extensions: { call(name: string, args?: readonly unknown[]): PromiseLike<unknown> } }, onHomeRecovery?: ((how?: { readonly newCode?: boolean }) => unknown) | null }} options
 */
export function mountDeviceRemovals({ root, session, onHomeRecovery = null }) {
  /** @type {RemovalState} */
  let state = { removals: [], cameBack: false };
  /** @type {AdmissionState | null} */
  let admission = null;
  /** Finished here, with what is left to do elsewhere. @type {RemovalView[]} */
  let finished = [];
  let closed = false, later = false, failed = '', working = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => Promise.resolve(session.extensions.call(name, args));

  async function refresh() {
    if (closed) return;
    try { state = /** @type {RemovalState} */ (await call('homeRemoval.state')); } catch { return; } // This device does not hold Home's directory: nothing to show
    render();
    clearTimeout(timer);
    // Home's worker, on this device: no request
    if (!closed && (working > 0 || state.removals.some(r => r.running))) timer = setTimeout(() => void refresh(), POLL_MS);
  }
  /** Do something with a removal, and show how far it is meanwhile. */
  async function act(/** @type {string} */ name, /** @type {unknown[]} */ ...args) {
    working += 1; failed = '';
    const running = call(name, ...args);
    void refresh();
    try {
      const outcome = /** @type {RemovalView} */ (await running);
      if (outcome.done) finished = [...finished.filter(r => r.device !== outcome.device), outcome];
      return outcome;
    } catch (error) { failed = accessFeedback(error); toast(failed, { tone: 'danger' }); return null; } finally { working -= 1; await refresh(); }
  }

  const link = (/** @type {{ url: string | null, title: string | null, pageId?: string, id?: string }} */ page) => {
    const name = page.title || page.pageId || page.id || 'Page';
    return page.url ? el('a', { href: page.url, target: '_blank', rel: 'noopener' }, name) : el('span', name);
  };
  const press = (/** @type {string} */ text, /** @type {() => unknown} */ onclick, /** @type {string} */ action, tone = 'secondary') => el(`button.ds-btn.${tone}.sm`, { type: 'button', dataset: { action }, disabled: working > 0, onclick: () => void onclick() }, text);

  /** One question for all entries of one browser, or for one that no browser is known for. */
  function questions(/** @type {RemovalView} */ removal) {
    /** @type {Map<string, { keys: string[], since: number | null, pages: RemovalPage[] }>} */
    const asked = new Map();
    for (const page of removal.pages) for (const e of page.unclear ?? []) {
      const at = asked.get(e.browser ?? e.publicKey) ?? { keys: [], since: e.notedAtMs, pages: [] };
      asked.set(e.browser ?? e.publicKey, { keys: [...at.keys, e.publicKey], since: at.since ?? e.notedAtMs, pages: [...at.pages, page] });
    }
    return [...asked].map(([id, { keys, since, pages }]) => el('li', { dataset: { kind: 'unclear', key: id } },
      el('span', 'On ', ...pages.flatMap((page, i) => (i ? [', ', link(page)] : [link(page)])), `: is device ${short(keys[0])}${since ? `, there since ${new Date(since).toLocaleDateString()},` : ''} also ${removal.label || 'the removed one'}?`),
      press('Yes, remove it', () => act('homeRemoval.sort', removal.device, { gone: keys }), 'removal-gone'),
      press('No, I still use it', () => act('homeRemoval.sort', removal.device, { mine: keys }), 'removal-mine')));
  }
  const others = (/** @type {RemovalView} */ removal) => (removal.others.length === 0 ? null : el('details', el('summary', `${plural(removal.others.length, 'page')} of other people`),
    el('p.ds-muted', 'That browser is signed out there too. Its key stays on the page until you remove the device there, or ask an owner to.'),
    el('ul', ...removal.others.map(page => el('li', link(page))))));

  function underWay(/** @type {RemovalView} */ removal) {
    const name = removal.label || `device ${short(removal.device)}`, running = removal.running || working > 0;
    const open = removal.pages.filter(p => p.state === 'open'), done = removal.pages.filter(p => p.state === 'done').length;
    const asks = questions(removal), rest = open.filter(p => p.reason !== 'unclear');
    const homeOpen = removal.home.state === 'open';
    return el('div.card', { dataset: { kind: 'removal', key: removal.device } },
      el('b', running ? `Removing ${name}…` : `${name} still has access`),
      el('p.dv-status', { role: 'status' }, running ? `${done} of ${plural(removal.pages.length, 'page')} done. You can leave Home open and go on.`
        : 'It is signed out. What is listed below still has it on its list, and only leaving that list is for good.'),
      removal.everyBrowser ? el('p.dv-status', 'It was not known which browser this device is, so every other browser of yours was signed out.') : null,
      homeOpen && !running ? el('p', 'Your Home still has it: ', removalReason(removal.home)) : null,
      !running && (rest.length || asks.length) ? el('div', el('b', 'Still has access to'), el('ul',
        ...rest.map(page => el('li', { dataset: { page: page.pageId, reason: page.reason } }, el('span', link(page), ` · ${removalReason(page)}`),
          press('Try again', () => act('homeRemoval.continue', removal.device, page.pageId), 'removal-retry'))), ...asks)) : null,
      !running ? el('div.row', press('Try all again', () => act('homeRemoval.continue', removal.device), 'removal-continue', 'primary')) : null,
      others(removal));
  }
  function ended(/** @type {RemovalView} */ removal) {
    const name = removal.label || `device ${short(removal.device)}`, stays = removal.pages.filter(p => (p.left ?? 0) > 0).length, invites = removal.pages.reduce((n, p) => n + (p.invites ?? 0), 0);
    return el('div.card', { dataset: { kind: 'removed', key: removal.device } }, el('b', `${name} is removed from Home and ${plural(removal.pages.length, 'page')}`),
      stays ? el('p.dv-status', `On ${plural(stays, 'page')} other devices of yours keep their access. Open a page’s Devices and access to see them.`) : null,
      invites ? el('p.dv-status', `${plural(invites, 'invitation')} it made no longer work${invites === 1 ? 's' : ''}.`) : null,
      el('p.dv-status', 'If you signed in to Google or GitHub on it, sign it out there too: with that account it could sign in here again.'),
      others(removal),
      onHomeRecovery ? el('p', 'If your recovery code was kept on it, make a new one.') : null,
      el('div.row', onHomeRecovery ? press('Make a new recovery code', () => onHomeRecovery({ newCode: true }), 'removal-new-code') : null,
        press('Done', () => { finished = finished.filter(r => r !== removal); render(); }, 'removal-dismiss')));
  }
  /** Back with a recovery code: until the lost device is out, it can do on Home whatever this one can. */
  function lostDevice() {
    const me = admission?.members.find(m => m.self), mine = (admission?.members ?? []).filter(m => !m.self && m.subject === 'device' && m.accountId !== null && m.accountId === me?.accountId);
    if (!state.cameBack || !mine.length || state.removals.length) return null;
    const settle = press('Nothing was lost', async () => { await call('homeRemoval.settled').catch(() => {}); await refresh(); }, 'lost-none');
    if (later) return el('div.card', { dataset: { kind: 'lost-later' } }, el('p', 'A device you lost can still do everything you can, until you remove it.'),
      el('div.row', press('Remove the lost device', () => { later = false; render(); }, 'lost-now'), settle));
    return el('div.card', { dataset: { kind: 'lost' } }, el('b', 'Remove the lost device'),
      el('p', 'You came back with your recovery code. If a device was lost or stolen, remove it before anything else: until then it can do everything you can.'),
      el('ul', ...mine.map(m => el('li', el('span', `${m.label} · key ${short(m.publicKey)}`), press('Remove from Home and all pages', () => act('homeRemoval.start', m.publicKey, m.label), 'lost-remove', 'primary')))),
      el('div.row', press('Later', () => { later = true; render(); }, 'lost-later'), settle));
  }
  function render() {
    if (closed) return;
    const parts = [lostDevice(), ...state.removals.map(underWay), ...finished.map(ended)].filter(part => part !== null);
    root.replaceChildren(...parts);
    root.hidden = parts.length === 0;
  }
  void refresh();
  return {
    /** Start removing a device; answers how it stands, or null when it could not start. @param {string} device @param {string} label */
    start: (device, label) => act('homeRemoval.start', device, label),
    /** Home's list of devices changed. @param {AdmissionState} value */
    update(value) {
      const first = admission === null;
      admission = value;
      if (first || state.cameBack) render();
    },
    close() { closed = true; clearTimeout(timer); root.replaceChildren(); },
  };
}
