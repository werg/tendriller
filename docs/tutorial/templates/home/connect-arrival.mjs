import { branded } from '@tendriller/kit/helpers/brand';
import {answerHomeLink} from '@tendriller/core/home-link';
import {adoptDesign, el} from '@tendriller/kit/ui/design';
import {observeAdmission, waitingApprovalWords} from '@tendriller/kit/connection';
import {accountGet} from './account-api.mjs';
import {openHome} from './home-session.mjs';

/** @typedef {Awaited<ReturnType<typeof openHome>>} OpenHome */
/** @typedef {OpenHome['session']} HomeSession */
/** @typedef {Parameters<Parameters<typeof observeAdmission>[1]>[0]} AdmissionState */
/** @typedef {NonNullable<ReturnType<typeof import('@tendriller/core/home-link').homeLinkRequest>>} HomeLinkRequest */

/** Home's admission on this device once it is known (the first state past opening). @param {HomeSession} session @returns {Promise<AdmissionState>} */
function admission(session) {
  return new Promise((resolve, reject) => {
    let stop = /** @type {(() => void) | undefined} */ (undefined);
    stop = observeAdmission(session, state => {
      if (!state?.phase) return;
      queueMicrotask(() => stop?.());
      resolve(state);
    }, reject);
  });
}

/**
 * Open Home itself on this device if it is new here: with the account's recovery copy at once,
 * else with the owner's passkey or recovery code. Returns when this device holds Home's keys.
 * @param {HomeSession} session @param {OpenHome['configuration']} configuration @param {HTMLElement} status
 */
async function holdHome(session, configuration, status) {
  let state = await admission(session);
  if (state.phase === 'waiting-approval') { const { title, detail } = waitingApprovalWords(state.approval); throw Error(`${title}. ${detail}`); }
  if (state.phase === 'admitted' && !state.waitingForKeys) return;
  status.textContent = 'Opening your Home on this device…';
  const {openHomeRecoveryDialog} = await import('@tendriller/kit/helpers/home-recovery');
  const opened = await openHomeRecoveryDialog({mode:'inbox', configuration, session, logId:state.logId});
  if (opened === false) throw Error('Open your Home on this device to continue.');
  state = /** @type {AdmissionState} */ (await session.extensions?.call('admission.state', []));
  if (state.waitingForKeys) throw Error('Home is still opening on this device. Try again in a moment.');
}

/**
 * Keep the connected page in Home's list, and say "You can close this window" only once the host
 * holds it: a write still waiting on this device would stay behind with the closed window until
 * Home opens here again.
 * @param {HomeSession} session @param {HomeLinkRequest} request @param {{ title: string, url: string, logId: string }} item @param {HTMLElement} status
 */
export async function saveHomeConnection(session, request, item, status) {
  status.textContent = 'Saving the connection in your Home…';
  const bookmark = await session.command('connectLink', {id:request.pageId, title:item.title, url:item.url, origin:request.origin, logId:item.logId});
  const result = await bookmark.materialized();
  if (result?.outcome && result.outcome !== 'accepted') throw Error(result.rejectionCode || 'Home could not save the connected page.');
  // Hand it to the host now; it becomes final once Home's devices anchor it, window closed or not
  await session.sync?.();
  status.textContent = 'Connected to Home. You can close this window.';
}

/**
 * A page opened Home in a pop-up to connect itself to Home (`connect`) or to open itself on this
 * device (`unlock`). Home answers only the page origin it confirmed for that page log.
 * @param {HomeLinkRequest} request
 */
export async function connectArrival(request) {
  adoptDesign(document);
  const connect = request.purpose === 'connect';
  const title = el('h1', connect ? 'Connect to Home' : 'Open with Home');
  const status = el('p.ds-muted', {role:'status'}, 'Opening your request…');
  document.getElementById('boot')?.replaceWith(el('main.ds-card.home-first-run', title, status,
    el('button.ds-btn.secondary', {type:'button', onclick:() => window.close()}, 'Close')));
  try {
    const {session, configuration} = await openHome();
    await holdHome(session, configuration, status);
    const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => {
      if (!session.extensions) throw Error('Home could not open on this device.');
      return session.extensions.call(name, args);
    };
    if (connect) {
      // The host confirms the page is this account's, at this origin, with this log
      const item = await accountGet('./_tendril/account/access/target?' + new URLSearchParams({id:request.pageId, origin:request.origin}));
      if (item.logId !== request.logId || new URL(item.url).origin !== request.origin) throw Error(branded('This Tendril could not be confirmed. Start again from the page.'));
      title.textContent = 'Connect ' + item.title;
      status.textContent = branded('Confirm the connection in your Tendril.');
      await answerHomeLink(window, request, () => /** @type {Promise<{ secret: string }>} */ (call('homeLink.prepare', {logId:item.logId, origin:request.origin, pageId:request.pageId})));
      await saveHomeConnection(session, request, item, status);
    } else {
      status.textContent = 'Opening the page on this device…';
      await answerHomeLink(window, request, /** @returns {Promise<{ secret: string }>} */ async () => {
        try { return /** @type {{ secret: string }} */ (await call('homeLink.secret', {logId:request.logId, origin:request.origin})); } catch (unlinked) {
          // Linked while Home was closed: the page keeps its secret sealed to Home's inbox key.
          // The host confirms the page is this account's, at this origin, with this log.
          const item = await accountGet('./_tendril/account/access/target?' + new URLSearchParams({id:request.pageId, origin:request.origin})).catch(() => null);
          if (!item || item.logId !== request.logId || new URL(item.url).origin !== request.origin) throw unlinked;
          const response = await fetch(new URL('_tendril/log/home-seal', item.url), {credentials:'omit', cache:'no-store'}).catch(() => null);
          const seal = response?.ok ? (await response.json()).seal : null;
          if (!seal) throw unlinked;
          return /** @type {Promise<{ secret: string }>} */ (call('homeLink.secret', {logId:request.logId, origin:request.origin, pageId:request.pageId, seal}));
        }
      });
      status.textContent = 'Opened. You can close this window.';
    }
    window.opener?.focus?.();
  } catch (error) {
    status.textContent = /** @type {{ message?: string }} */ (error).message || branded('This Tendril could not be connected.');
  }
}
