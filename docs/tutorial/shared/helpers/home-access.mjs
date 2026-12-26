// Home's control over access, on the page logs (docs/design/HOME_KEYRING.md):
// - `mountCentralAccess`: Home's own central access (the host as a key courier), on or off;
// - `mountConnectedPageAccess`: who holds access to each of the account's pages, agents asking to
//   publish and read one (helpers/agent-asks-view.mjs), join requests,
//   removing devices, central access per page, whether the page follows Home's list of people,
//   acting as each page's Home keyring (`homePages.*`);
// - `mountGovernance`: roles by default, or "require N of M approvers", and the proposals waiting.
// Every view calls the Home Worker's owner methods through `session.extensions.call`.
import { branded } from './brand.mjs';
import { accessFeedback } from './access-feedback.mjs';
import { mountAgentAsks } from './agent-asks-view.mjs';
export { mountAgentAsks };

/** @import { PageSession } from '@tendriller/core/page-session' */
/** @typedef {ReturnType<typeof import('@tendriller/core/log-home').homeExtensions>['methods']} HomeMethods The Home Worker's owner methods. */
/** @typedef {Awaited<ReturnType<HomeMethods['homePages.access']>>} PageAccess */
/** @typedef {Awaited<ReturnType<HomeMethods['homeDevices.roster']>>} HomeRoster */
/** @typedef {NonNullable<PageAccess['members']>[number]} PageMember */
/** @typedef {NonNullable<PageAccess['requests']>[number]} JoinRequest */
/**
 * Central access as `homeCentral.status` and a page's `central` state it (server/src/central-access.ts).
 * @typedef {object} CentralState
 * @property {'on' | 'off' | 'unavailable'} state
 * @property {'no_log' | 'public' | 'paranoid'} [reason]
 * @property {boolean} [onLog]
 * @property {boolean} [centralOnLog] Home's own: the keyring is on its log and the host holds its keys.
 */
/**
 * What `governance.state` answers (session/log-governance.mjs).
 * @typedef {object} GovernanceState
 * @property {{ readonly need?: number | readonly [number, number], readonly threshold?: number } | null} quorum
 * @property {unknown} settings The quorum as `governance.setQuorum` takes it.
 * @property {boolean} coversAdministrators
 * @property {readonly string[]} approvers
 * @property {boolean} approver
 * @property {boolean} canManage
 * @property {readonly { readonly proposalId: string, readonly endorsements: number, readonly threshold: number, readonly mine: boolean, readonly endorsed: boolean, readonly summary: readonly string[], readonly assertions: unknown }[]} proposals
 */

/** @type {Readonly<Record<string, string>>} */
const ROLE_WORDS = { owner: 'Owner', admin: 'Administrator', 'courier': 'Key courier', writer: 'Can edit', reader: 'Can read' };
/** @type {Readonly<Record<string, string>>} */
const KEYRING_WORDS = { home: 'Your Home', central: 'Central access (host)', invite: 'Invite link', recovery: 'Home recovery code', account: 'Passkey', page: 'Passkey' };

/** @typedef {ReturnType<typeof dom>} Hyperscript */

/** @param {Document} doc */
function dom(doc) {
  /**
   * @template {string} S
   * @param {S} tag
   * @param {unknown} [props] The element's properties, or its first child when it takes none.
   * @param {...unknown} children Nodes, strings, arrays of them; null or false for nothing.
   * @returns {import('../ui/foundation.mjs').ElementFor<S>}
   */
  const create = (tag, props = {}, ...children) => {
    // `h(tag, child, …)`: no props
    if (props === null || typeof props !== 'object' || Array.isArray(props) || typeof /** @type {Node} */ (props).nodeType === 'number') { children.unshift(props); props = {}; }
    const [name, ...classes] = tag.split('.');
    const node = doc.createElement(name);
    if (classes.length) node.className = classes.join(' ');
    for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (props ?? {}))) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'onclick') node.addEventListener('click', /** @type {EventListener} */ (value));
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'style') node.style.cssText = String(value);
      else if (key in node && key !== 'role') /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (node))[key] = value;
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(/** @type {Node | string} */ (child));
    return /** @type {import('../ui/foundation.mjs').ElementFor<S>} */ (node);
  };
  return create;
}
/**
 * @param {Hyperscript} h
 * @param {string} label
 * @param {() => unknown} onclick
 */
const button = (h, label, onclick, extra = '') => h(`button.ds-btn.sm${extra}`, { type: 'button', onclick }, label);
const short = (/** @type {string} */ key) => `${String(key).slice(0, 4).toUpperCase()}…${String(key).slice(-4).toUpperCase()}`;

/**
 * Ask once, in place: resolves whether the person confirmed.
 * @param {Hyperscript} h
 * @param {Element} host
 * @param {string} message
 * @param {string} confirmLabel
 * @returns {Promise<boolean>}
 */
function confirmHere(h, host, message, confirmLabel) {
  return new Promise(resolve => {
    const box = h('div.home-confirm', { role: 'alertdialog', style: 'display:grid;gap:.45rem;padding:.6rem;border:1px solid var(--ds-line);border-radius:10px;margin:.4rem 0' },
      h('p', { style: 'margin:0' }, message));
    const done = (/** @type {boolean} */ value) => { box.remove(); resolve(value); };
    box.append(h('div', { style: 'display:flex;gap:.45rem;flex-wrap:wrap' }, button(h, confirmLabel, () => done(true), '.danger'), button(h, 'Cancel', () => done(false), '.secondary')));
    host.append(box);
    box.querySelector('button')?.focus?.();
  });
}

/** The words for central access, the same on Home and on each page. */
export const CENTRAL_ACCESS_COPY = Object.freeze({
  title: 'Central access',
  on: branded('Tendriller keeps a key to this, so any new device you sign in on opens it right away, with nothing else online. The trade-off: the host could read it.'),
  off: branded('Tendriller keeps no key for new devices here. A new device opens it with another device of yours online, a passkey, your Home or a recovery code.'),
  // Keys kept elsewhere that lead here too: Home's owns its linked pages, and an account backup opens Home
  offHome: branded('If you recover Home through your account (Automatic), Tendriller could still open Home with that backup.'),
  offPage: branded('If Tendriller keeps a key to your Home, it could still read this page through Home.'),
  paranoid: 'This requires approval for every device (paranoid mode): the host keeps no key, and central access stays off.',
  confirmOff: 'Turn central access off? The keys are replaced and the host forgets its copy. New devices will need another device of yours, a passkey, your Home or a recovery code.',
  confirmOn: branded('Turn central access on? Tendriller will keep a key so new devices you sign in on open it automatically. The host could then read it.'),
  // Home keeps the keyrings that own its linked pages, so its key opens those too
  home: branded('Because Home manages the private pages linked to it, Tendriller could also read those pages and act on them as their owner.'),
});

/**
 * Home's own central access: status and the on/off switch (`homeCentral.status|set`).
 * @param {PageSession} session
 * @param {{ root: Element, document?: Document }} options
 * @returns {{ refresh: (failure?: string | null) => Promise<void>, close: () => void }}
 */
export function mountCentralAccess(session, { root, document: doc = globalThis.document } = /** @type {{ root: Element }} */ ({})) {
  const h = dom(doc);
  const section = h('section.ds-card', { 'aria-label': 'Central access', dataset: { panel: 'central-access' } });
  const status = h('p.ds-muted', { role: 'status', style: 'margin:0' }, 'Checking central access…');
  const actions = h('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' });
  const badge = h('span.ds-badge');
  section.append(h('div.ds-section-head', h('strong', `${CENTRAL_ACCESS_COPY.title} for Home`), badge), status, actions);
  root.append(section);
  let closed = false;
  /** `failure`: what went wrong with the last change, kept on screen after the refresh. */
  async function render(/** @type {string | null} */ failure = null) {
    let state;
    try { state = /** @type {CentralState} */ (await session.extensions.call('homeCentral.status', [])); } catch (error) { status.textContent = accessFeedback(error); return; }
    if (closed) return;
    section.dataset.failed = failure ? 'true' : 'false';
    actions.replaceChildren();
    if (state.state === 'unavailable') {
      badge.textContent = 'Off';
      status.textContent = state.reason === 'paranoid' ? CENTRAL_ACCESS_COPY.paranoid : 'Central access is for private Homes.';
      return;
    }
    const on = state.state === 'on';
    badge.textContent = on ? (state.centralOnLog ? 'On' : 'Turning on…') : 'Off';
    status.textContent = failure ?? `${on ? `${CENTRAL_ACCESS_COPY.on} ${CENTRAL_ACCESS_COPY.home}` : `${CENTRAL_ACCESS_COPY.off} ${CENTRAL_ACCESS_COPY.offHome}`} It also lets this Home open your private pages on new devices.`;
    const toggle = button(h, on ? 'Turn central access off' : 'Turn central access on', async () => {
      if (!(await confirmHere(h, section, on ? CENTRAL_ACCESS_COPY.confirmOff : `${CENTRAL_ACCESS_COPY.confirmOn} ${CENTRAL_ACCESS_COPY.home}`, on ? 'Turn off' : 'Turn on'))) return;
      toggle.disabled = true;
      // On only once the host holds the keys (homeCentral.set resolves then); until then it says so
      badge.textContent = on ? 'Turning off…' : 'Turning on…';
      status.textContent = on ? 'Turning central access off…' : 'Turning central access on: saving the keys with the host…';
      let failure = null;
      try { await session.extensions.call('homeCentral.set', [!on]); }
      catch (error) { failure = `${on ? 'Could not turn central access off' : 'Could not turn central access on'}: ${accessFeedback(error)}`; }
      await render(failure);
    }, on ? '.secondary' : '');
    toggle.dataset.action = on ? 'central-off' : 'central-on';
    actions.append(toggle);
  }
  void render();
  return { refresh: render, close() { closed = true; section.remove(); } };
}

/**
 * Home's list of people could not go out: why, what to do, and on demand the pages that have not
 * taken it. Hidden while it goes out. Asks the host nothing until somebody presses a button.
 * @param {PageSession} session
 * @param {{ root: HTMLElement, pages?: () => readonly (ConnectedPage | null | undefined)[], onRecover?: (() => unknown) | null, document?: Document }} options
 *   `onRecover` opens Home with a recovery code; `pages` names the pages.
 * @returns {{ close: () => void }}
 */
export function mountHomeListNote(session, { root, pages = () => [], onRecover = null, document: doc = globalThis.document }) {
  const h = dom(doc);
  /** @typedef {import('@tendriller/core/log-home').HomeListFailure} HomeListFailure */
  const call = (/** @type {string} */ name) => session.extensions.call(name, []);
  let closed = false;
  function show(/** @type {HomeListFailure | null} */ failure) {
    if (closed) return;
    root.hidden = failure === null;
    if (failure === null) { root.replaceChildren(); return; }
    const signer = failure.code === 'VIEW_SIGNER_REQUIRED';
    const lagging = h('div', { role: 'status' });
    const press = (/** @type {string} */ text, /** @type {string} */ action, /** @type {() => Promise<void>} */ run) => {
      const node = button(h, text, async () => { node.disabled = true; try { await run(); } catch (error) { lagging.replaceChildren(accessFeedback(error)); } node.disabled = false; }, '.secondary');
      node.dataset.action = action;
      return node;
    };
    root.replaceChildren(h('strong', signer ? 'Confirm this device on another one' : 'Your pages have not heard of the latest change'),
      h('p', { style: 'margin:0' }, signer
        ? 'So far this device has only signed in, and pages take changes of Home’s people from confirmed devices alone. Open Home on a device you already use, go to Devices & access and choose “That was me” for this one.'
        : `Home could not send its list of people: ${accessFeedback(failure)} Until it can, pages keep the list they have.`),
      ...(signer ? [h('p.ds-muted', { style: 'margin:0' }, 'If you have no such device any more, use your recovery code here. If that does not help either, this Home has to be made anew: use Recover or replace Home.')] : []),
      h('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
        press('Try again', 'home-list-retry', async () => { await call('homeDelegation.publish'); show(/** @type {HomeListFailure | null} */ (await call('homeDelegation.failure'))); }),
        ...(signer && onRecover ? [press('Use my recovery code', 'home-list-recover', async () => { await onRecover(); })] : []),
        press('Which pages?', 'home-list-behind', async () => {
          const behind = /** @type {readonly { readonly pageId: string, readonly unreachable?: true }[]} */ (await call('homeDelegation.behind'));
          const named = new Map(pages().map(p => [p?.id, p]));
          lagging.replaceChildren(behind.length === 0 ? 'Every page that follows this Home has its last published list.' : h('ul', ...behind.map(({ pageId, unreachable }) => {
            const page = named.get(pageId), title = page?.title || pageId;
            return h('li', page?.url ? h('a', { href: page.url }, title) : title, unreachable ? ' · did not answer' : '');
          })));
        })), lagging);
  }
  const stop = session.extensions.subscribe?.(value => {
    const message = /** @type {{ topic?: string, failure?: HomeListFailure | null } | null} */ (value);
    if (message?.topic === 'homeList') show(message.failure ?? null);
  });
  void call('homeDelegation.failure').then(failure => show(/** @type {HomeListFailure | null} */ (failure))).catch(() => {});
  return { close() { closed = true; stop?.(); root.replaceChildren(); } };
}

/**
 * Who holds access to each of the account's pages, from Home. `pages()` lists
 * `{ id, title, url }`; a page Home manages (linked, not paranoid) can be changed here: approve or
 * decline join requests, remove devices, invite, turn central access on or off. Changes on a page
 * under a quorum become proposals.
 * @typedef {{ id?: string, title?: string, url?: string }} ConnectedPage
 * @typedef {JoinRequest & { pageId: string, pageTitle: string | undefined }} PageJoinRequest
 */
/**
 * @param {PageSession} session
 * @param {{
 *   root: Element,
 *   pages?: () => readonly (ConnectedPage | null | undefined)[],
 *   document?: Document,
 *   onApprove?: (request: PageJoinRequest) => unknown,
 *   agentName?: (accountId: string) => string | null | undefined,
 * }} options `agentName` names an agent's account. `onApprove` reviews a join request (else it is approved at once); it answers
 *   `false` when nothing was done, `{ proposed }` under a quorum.
 * @returns {{ refresh: () => void, close: () => void }}
 */
export function mountConnectedPageAccess(session, { root, pages, document: doc = globalThis.document, onApprove, agentName } = /** @type {{ root: Element }} */ ({})) {
  const h = dom(doc);
  const section = h('section.ds-card', { 'aria-label': 'Connected page access', style: 'display:grid;gap:.75rem;overflow-wrap:anywhere' });
  const list = h('div', { style: 'display:grid;gap:.6rem' });
  const kept = h('p', { role: 'status', dataset: { section: 'host-keys' }, style: 'margin:0' });
  section.append(
    h('h2', { style: 'margin:0' }, 'Access to connected pages'),
    h('p', { style: 'margin:0' }, 'Who can open each of your pages, devices waiting to join, and central access. Changes take effect on the page\'s log right away; content a removed device already downloaded cannot be recalled.'),
    kept,
    list,
    h('p.ds-muted', { style: 'margin:0;font-size:.88rem' }, 'A page is missing? Open the page once, then it appears here.'),
  );
  root.append(section);
  const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => session.extensions.call(name, args);
  const outcome = (/** @type {Element} */ body, /** @type {unknown} */ result, /** @type {string} */ done) => {
    body.textContent = /** @type {{ proposed?: unknown } | null | undefined} */ (result)?.proposed ? 'Proposed. Other approvers can endorse it in Home settings.' : done;
  };

  function pageRow(/** @type {ConnectedPage & { id: string }} */ page) {
    const details = h('details', { dataset: { page: page.id } }, h('summary', h('strong', page.title || page.id)));
    const body = h('div', { style: 'display:grid;gap:.5rem;margin-top:.5rem' });
    const feedback = h('p', { role: 'status', style: 'margin:0;font-size:.88rem' });
    const agents = h('div');
    details.append(agents, body, feedback);
    const asks = mountAgentAsks({ root: agents, title: page.title || page.id, agentName, list: () => /** @type {Promise<import('./agent-asks-view.mjs').AgentAsk[]>} */ (call('homePages.asks', page.id)),
      answer: (ask, allow) => /** @type {Promise<import('./agent-asks-view.mjs').AgentAskAnswer>} */ (call('homePages.answerAsk', page.id, ask.group, ask.member, allow)) });
    let loaded = false;
    /** `again`: a look at a page that wasn't linked, after so many milliseconds; what is shown stays meanwhile. */
    async function load(again = 0) {
      if (!again) body.replaceChildren(h('p.ds-muted', { style: 'margin:0' }, 'Loading…'));
      // A page links itself when it's opened, in another tab or on another device: seen here without asking
      const lookAgain = () => setTimeout(() => { if (details.open && details.isConnected) void load(Math.min(2 * (again || 1_500), 30_000)); }, again || 1_500);
      let access;
      // Accounts on Home are managed in Home (Devices & access): Home's list is their source of truth
      const roster = /** @type {HomeRoster | null} */ (await call('homeDevices.roster').catch(() => null));
      const throughHome = new Set((roster?.accounts ?? []).map(a => a.accountId).filter(Boolean));
      try { access = /** @type {PageAccess} */ (await call('homePages.access', page.id)); } catch (error) { if (again) lookAgain(); else body.replaceChildren(h('p', { style: 'margin:0' }, accessFeedback(error))); return; }
      const managed = access.managedByHome;
      const paranoid = access.admissionMode === 'approval';
      if (!managed && !paranoid) lookAgain();
      else if (again) void countKept();
      const nodes = [];
      if (!access.logId) { body.replaceChildren(h('p.ds-muted', { style: 'margin:0' }, 'This page has no log yet: open it once.')); return; }
      if (!managed) {
        nodes.push(h('p.ds-muted', { style: 'margin:0' }, paranoid
          ? 'This page requires approval for every device (paranoid mode). Approve and remove devices from one of its approved devices.'
          : 'This page is not linked to your Home yet. Open it once on a device that manages it; it links itself.'));
        if (page.url) nodes.push(h('a.ds-btn.secondary.sm', { href: page.url, target: '_blank', rel: 'noopener' }, 'Open the page'));
      }
      // Agents asking to publish and read one of its private areas
      if (managed) void asks.refresh();
      // Central access
      const central = /** @type {CentralState} */ (access.central ?? { state: 'unavailable' });
      const centralOn = central.state === 'on';
      const centralLine = h('div', { dataset: { section: 'central' }, style: 'display:grid;gap:.35rem' },
        h('strong', `${CENTRAL_ACCESS_COPY.title}: ${central.state === 'unavailable' ? 'not available' : centralOn ? (central.onLog ? 'on' : 'on (waiting for a device of yours to admit it)') : 'off'}`),
        h('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, central.state === 'unavailable' ? (central.reason === 'paranoid' ? CENTRAL_ACCESS_COPY.paranoid : 'Public pages have no keys to keep.') : centralOn ? CENTRAL_ACCESS_COPY.on : `${CENTRAL_ACCESS_COPY.off} ${CENTRAL_ACCESS_COPY.offPage}`));
      if (managed && central.state !== 'unavailable') {
        const toggle = button(h, centralOn ? 'Turn off' : 'Turn on', async () => {
          if (!(await confirmHere(h, centralLine, centralOn ? CENTRAL_ACCESS_COPY.confirmOff : CENTRAL_ACCESS_COPY.confirmOn, centralOn ? 'Turn off' : 'Turn on'))) return;
          toggle.disabled = true;
          try { outcome(feedback, await call('homePages.central', page.id, !centralOn), centralOn ? 'Central access is off.' : 'Central access is on.'); } catch (error) { feedback.textContent = accessFeedback(error); }
          void countKept();
          await load();
        }, '.secondary');
        toggle.dataset.action = centralOn ? 'page-central-off' : 'page-central-on';
        centralLine.append(h('div', {}, toggle));
      }
      nodes.push(centralLine);
      // Home's list of people: whether the page follows it (its log checks each cut Home signs)
      const follows = access.followsHome;
      const when = follows?.cutTimeMs ? new Date(follows.cutTimeMs).toLocaleString() : null;
      const followLine = h('div', { dataset: { section: 'follow-home', following: follows ? 'true' : 'false' }, style: 'display:grid;gap:.35rem' },
        h('strong', `Follows your Home's list: ${follows ? 'on' : 'off'}`),
        h('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, follows
          ? `People on your Home's list get their role here (up to ${follows.maxRole === 'admin' ? 'administrator' : follows.maxRole}); removing someone from Home removes them here. ${when ? `List as of ${when}` : "Using Home's signed list"}${follows.current === false ? ', an older list: the page catches up when the host or one of its devices next reaches it.' : '.'}`
          : 'Only the access this page grants itself counts here. Turn it on to let your Home\'s list give people their roles on this page.'));
      if (managed) {
        const followToggle = button(h, follows ? 'Stop following' : 'Follow Home\'s list', async () => {
          followToggle.disabled = true;
          try { outcome(feedback, await call('homePages.follow', page.id, !follows), follows ? 'The page no longer follows your Home\'s list.' : 'The page follows your Home\'s list.'); } catch (error) { feedback.textContent = accessFeedback(error); }
          await load();
        }, '.secondary');
        followToggle.dataset.action = follows ? 'page-follow-off' : 'page-follow-on';
        followLine.append(h('div', {}, followToggle));
      }
      nodes.push(followLine);
      // Join requests
      const requests = access.requests ?? [];
      if (requests.length) {
        nodes.push(h('strong', `Waiting to join (${requests.length})`));
        for (const r of requests) {
          // A listed account inherits the role Home's list gives it (and loses it with the list); an
          // account nothing on the page names asked to join and gets a role of its own when let in
          const joins = r.throughHome ? 'on your Home\'s list: gets the role Home gives it'
            : r.role ? `joins as ${ROLE_WORDS[r.role] ?? r.role}` : 'not on your Home\'s list: joins as Can edit if you let it in';
          const row = h('div', { dataset: { request: r.publicKey, throughHome: r.throughHome ? 'true' : 'false' }, style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' },
            h('span', `${r.accountId ?? 'A device'} · device ${short(r.publicKey)} · ${joins}`));
          if (managed) {
            row.append(button(h, 'Review', async () => {
              try {
                const approved = await (onApprove ?? ((/** @type {PageJoinRequest} */ request) => call('homePages.approve', page.id, request.publicKey)))({ ...r, pageId: page.id, pageTitle: page.title });
                if (approved !== false) feedback.textContent = /** @type {{ proposed?: unknown } | null | undefined} */ (approved)?.proposed ? 'Proposed. Other approvers can endorse it in Home settings.' : 'Let in.';
              } catch (error) { feedback.textContent = accessFeedback(error); }
              await load();
            }), button(h, 'Decline', async () => {
              try { await call('homePages.decline', page.id, r.publicKey); feedback.textContent = 'Declined.'; } catch (error) { feedback.textContent = accessFeedback(error); }
              await load();
            }, '.secondary'));
          }
          nodes.push(row);
        }
      }
      // Who holds access, by account
      /** @type {Map<string, PageMember[]>} */
      const byAccount = new Map();
      for (const m of access.members ?? []) {
        const key = m.keyring ? `keyring:${m.keyring}` : m.accountId ?? `device:${m.publicKey}`;
        if (!byAccount.has(key)) byAccount.set(key, []);
        /** @type {PageMember[]} */ (byAccount.get(key)).push(m);
      }
      nodes.push(h('strong', 'Who can open it'));
      for (const [key, members] of byAccount) {
        const first = members[0];
        const label = first.keyring ? KEYRING_WORDS[first.keyring] ?? 'Keyring' : first.accountId ?? 'Device without an account';
        const group = h('div', { dataset: { account: key }, style: 'padding:.5rem;border:1px solid var(--ds-line);border-radius:10px;display:grid;gap:.3rem' },
          h('span', h('strong', label), ` · ${ROLE_WORDS[first.role ?? ''] ?? first.role}`));
        for (const m of members) {
          const line = h('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;font-size:.86rem' },
            h('span.ds-muted', `Device ${short(m.publicKey)}${m.creator ? ' · created the page' : ''}${m.keyReady ? '' : ' · no key yet'}${throughHome.has(m.accountId) ? ' · managed in Home' : ''}`));
          // Home's own keyring and the page's creator stay; central access has its own switch; an
          // account on Home is removed from Home (Devices & access), which removes it here too
          if (managed && !m.creator && m.keyring !== 'home' && m.keyring !== 'central' && !throughHome.has(m.accountId)) {
            const remove = button(h, 'Remove', async () => {
              if (!(await confirmHere(h, group, `Remove this device from “${page.title || page.id}”? The page's keys are replaced so it reads nothing written after.`, 'Remove'))) return;
              remove.disabled = true;
              try { outcome(feedback, await call('homePages.remove', page.id, m.publicKey), 'Removed.'); } catch (error) { feedback.textContent = accessFeedback(error); }
              await load();
            }, '.ghost');
            remove.dataset.action = 'remove-page-device';
            line.append(remove);
          }
          group.append(line);
        }
        nodes.push(group);
      }
      body.replaceChildren(...nodes);
    }
    details.addEventListener('toggle', () => { if (details.open && !loaded) { loaded = true; void load(); } });
    return details;
  }
  function render() {
    const rows = /** @type {(ConnectedPage & { id: string })[]} */ ((pages?.() ?? []).filter(p => p?.id));
    list.replaceChildren(...(rows.length ? rows.map(pageRow) : [h('p.ds-muted', { style: 'margin:0' }, 'No pages yet.')]));
  }
  /** How many private pages the host still keeps a key to, so nobody has to open each to find out. */
  async function countKept() {
    let status;
    try { status = /** @type {Awaited<ReturnType<HomeMethods['hostKeys.status']>>} */ (await call('hostKeys.status')); } catch { kept.replaceChildren(); return; }
    const names = new Map((pages?.() ?? []).map(p => [p?.id, p?.title || p?.id]));
    const held = status.pages.map(id => names.get(id) ?? id);
    const listed = held.length > 5 ? `${held.slice(0, 5).join(', ')} and ${held.length - 5} more` : held.join(', ');
    kept.textContent = branded(!held.length ? 'Tendriller keeps no key of its own to your private pages.'
      : `Tendriller still keeps a key to ${held.length === 1 ? 'one of your private pages' : `${held.length} of your private pages`}: ${listed}.`)
      + (held.length && status.state !== 'kept' ? ' Open each of them once, or turn its Central access off here.' : '');
  }
  render();
  void countKept();
  return { refresh() { render(); void countKept(); }, close() { section.remove(); } };
}

/**
 * Governance of Home (and of any page log whose owner extensions it calls): roles by default, or
 * "require N of M approvers", and the proposals waiting for endorsement.
 * @param {PageSession} session
 * @param {{ root: Element, organization?: boolean, document?: Document }} options
 * @returns {{ refresh: () => Promise<void>, close: () => void }}
 */
export function mountGovernance(session, { root, organization = false, document: doc = globalThis.document } = /** @type {{ root: Element }} */ ({})) {
  const h = dom(doc);
  const section = h('section.ds-card', { 'aria-label': 'Approvals for access changes', dataset: { panel: 'governance' }, style: 'display:grid;gap:.6rem' });
  const status = h('p', { role: 'status', style: 'margin:0' }, 'Checking…');
  const proposals = h('div', { style: 'display:grid;gap:.5rem' });
  const form = h('details', {}, h('summary', 'Require approval from several managers'));
  const feedback = h('p', { role: 'alert', style: 'margin:0;font-size:.88rem' });
  const offer = h('div');
  section.append(h('strong', 'Approvals for access changes'), status, offer, proposals, form, feedback);
  root.append(section);
  const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => session.extensions.call(name, args);
  let closed = false;
  async function render() {
    let state, admission;
    try {
      [state, admission] = /** @type {[GovernanceState, import('@tendriller/core/log-admission').AdmissionState]} */ (await Promise.all([call('governance.state'), call('admission.state')]));
    } catch (error) { status.textContent = accessFeedback(error); return; }
    if (closed) return;
    status.textContent = state.quorum
      ? `${Array.isArray(state.quorum.need) ? `${state.quorum.need[0]}/${state.quorum.need[1]}` : (state.quorum.need ?? state.quorum.threshold)} of ${state.approvers.length} approvers must agree to change ${state.coversAdministrators ? 'owners, administrators' : 'owners'}, approval rules and key groups.${state.approver ? ' You are an approver.' : ''}`
      : organization
        ? 'Each manager (owner) acts alone. For an organization you can require several managers to approve access changes.'
        : 'Each of your owner devices changes access alone.';
    // A device that waits to be let in is confirmed under Devices and access, with its fingerprint
    const waiting = new Set((admission.pending ?? []).filter(r => r.approval).map(r => r.approval?.proposalId));
    proposals.replaceChildren(...state.proposals.filter(p => !waiting.has(p.proposalId)).map(p => {
      const row = h('div', { dataset: { proposal: p.proposalId }, style: 'padding:.5rem;border:1px solid var(--ds-line);border-radius:10px;display:grid;gap:.35rem' },
        h('span', p.summary.join('; ')), h('small.ds-muted', `${p.endorsements} of ${p.threshold} approvals`));
      const tech = h('details', {}, h('summary', 'Technical details'), h('pre', { style: 'white-space:pre-wrap;font-size:.75rem' }, JSON.stringify(p.assertions, null, 2)));
      const acts = h('div', { style: 'display:flex;gap:.45rem;flex-wrap:wrap' });
      if (state.approver && !p.endorsed) acts.append(button(h, 'Approve', async () => { try { await call('governance.endorse', p.proposalId); } catch (error) { feedback.textContent = accessFeedback(error); } await render(); }));
      if (p.mine) acts.append(button(h, 'Withdraw', async () => { try { await call('governance.withdraw', p.proposalId); } catch (error) { feedback.textContent = accessFeedback(error); } await render(); }, '.secondary'));
      row.append(acts, tech);
      return row;
    }));
    // The form: N of the chosen accounts (people, not keyrings or agents)
    const accounts = /** @type {string[]} */ ([...new Set((admission.members ?? []).filter(m => m.accountId && m.subject === 'device' && m.administrator).map(m => m.accountId))].sort());
    const picks = accounts.map(id => {
      const box = h('input', { type: 'checkbox', value: id, checked: state.quorum ? state.approvers.includes(`account:${id}`) : true });
      return { id, box, label: h('label', { style: 'display:block' }, box, ` ${id}`) };
    });
    const count = h('input.ds-input', { type: 'number', min: '1', max: String(Math.max(1, accounts.length)), value: String(state.quorum?.threshold ?? Math.min(2, Math.max(1, accounts.length))), 'aria-label': 'Approvals needed' });
    const picked = () => picks.filter(p => p.box.checked).map(p => p.id);
    const bound = () => { count.max = String(Math.max(1, picked().length)); if (Number(count.value) > Number(count.max)) count.value = count.max; };
    for (const p of picks) p.box.addEventListener('change', bound);
    bound();
    const apply = button(h, 'Require these approvals', async () => {
      const chosen = picked();
      if (chosen.length < Number(count.value)) { feedback.textContent = `Choose at least ${count.value} people, or fewer approvals. A person counts once, whatever devices they have.`; return; }
      try {
        const result = /** @type {{ proposed: unknown }} */ (await call('governance.setQuorum', { threshold: Number(count.value), roles: [], accounts: chosen }));
        feedback.textContent = result.proposed ? 'Proposed: other approvers can endorse the change here.' : 'Saved.';
      } catch (error) { feedback.textContent = accessFeedback(error); }
      await render();
    });
    const cover = state.quorum && !state.coversAdministrators ? button(h, 'Require approval for administrators too', async () => {
      try {
        const result = /** @type {{ proposed: unknown }} */ (await call('governance.setQuorum', state.settings));
        feedback.textContent = result.proposed ? 'Proposed: other approvers can endorse the change here.' : 'Saved.';
      } catch (error) { feedback.textContent = accessFeedback(error); }
      await render();
    }) : null;
    offer.replaceChildren(...(cover && (state.canManage || state.approver) ? [cover] : []));
    const lift = state.quorum ? button(h, 'Let each manager act alone', async () => {
      try {
        const result = /** @type {{ proposed: unknown }} */ (await call('governance.setQuorum', null));
        feedback.textContent = result.proposed ? 'Proposed: other approvers can endorse the change here.' : 'Saved.';
      } catch (error) { feedback.textContent = accessFeedback(error); }
      await render();
    }, '.secondary') : null;
    // One person cannot make two: say who is missing instead of offering it
    const alone = accounts.length < 2 && !state.quorum;
    form.hidden = alone;
    if (alone) offer.replaceChildren(h('p.ds-muted', { style: 'margin:0' }, accounts.length
      ? 'To require approval from several people, somebody else has to manage access here too: invite them as an administrator. Once a device of theirs is in, you can turn it on here. Your own devices and recovery codes count as one person.'
      : 'Add your managers to Home first: each signs in on Home once.'));
    form.replaceChildren(/** @type {ChildNode} */ (form.firstChild),
      h('p.ds-muted', { style: 'margin:.4rem 0' }, 'Approvers are accounts. Changes to owners, administrators, approval rules and key groups wait until enough of them approve here. Readers and writers are still let in by one administrator.'),
      accounts.length ? h('fieldset', {}, h('legend', 'Approvers'), ...picks.map(p => p.label)) : h('p.ds-muted', 'Add your managers to Home first: each signs in on Home once.'),
      h('label', { style: 'display:grid;gap:.3rem;margin:.4rem 0' }, 'Approvals needed', count),
      h('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, state.canManage || state.approver ? apply : null, (state.canManage || state.approver) ? lift : null));
  }
  void render();
  return { refresh: render, close() { closed = true; section.remove(); } };
}
