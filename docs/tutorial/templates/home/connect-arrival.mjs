import {answerHomeLink} from '@tendriller/core/home-link';
import {adoptDesign, el} from '@tendriller/kit/ui/design';
import {accountGet} from './account-api.mjs';
import {openHome} from './home-session.mjs';

/**
 * A page opened Home in a pop-up to connect itself to Home (`connect`) or to open itself on this
 * device (`unlock`). Home answers only the page origin it confirmed for that page log.
 */
export async function connectArrival(request) {
  adoptDesign(document);
  const connect = request.purpose === 'connect';
  const title = el('h1', connect ? 'Connect to Home' : 'Open with Home');
  const status = el('p.ds-muted', {role:'status'}, 'Opening your request…');
  document.getElementById('boot')?.replaceWith(el('main.ds-card.home-first-run', title, status,
    el('button.ds-btn.secondary', {type:'button', onclick:() => window.close()}, 'Close')));
  try {
    const {session} = await openHome();
    const call = (name, ...args) => session.extensions.call(name, args);
    if (connect) {
      // The host confirms the page is this account's, at this origin, with this log
      const item = await accountGet('./_tendril/account/access/target?' + new URLSearchParams({id:request.pageId, origin:request.origin}));
      if (item.logId !== request.logId || new URL(item.url).origin !== request.origin) throw Error('This Tendril could not be confirmed. Start again from the page.');
      title.textContent = 'Connect ' + item.title;
      status.textContent = 'Confirm the connection in your Tendril.';
      await answerHomeLink(window, request, () => call('homeLink.prepare', {logId:item.logId, origin:request.origin, pageId:request.pageId}));
      const bookmark = await session.command('connectLink', {id:request.pageId, title:item.title, url:item.url, origin:request.origin, logId:item.logId});
      const result = await bookmark.materialized();
      if (result.outcome && result.outcome !== 'accepted') throw Error(result.rejectionCode || 'Home could not save the connected page.');
      status.textContent = 'Connected to Home. You can close this window.';
    } else {
      status.textContent = 'Opening the page on this device…';
      await answerHomeLink(window, request, () => call('homeLink.secret', {logId:request.logId, origin:request.origin}));
      status.textContent = 'Opened. You can close this window.';
    }
    window.opener?.focus?.();
  } catch (error) {
    status.textContent = error.message || 'This Tendril could not be connected.';
  }
}
