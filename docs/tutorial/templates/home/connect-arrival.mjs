import {attachHomeUnlockResponder, HOME_UNLOCK_SOURCE} from '@tendriller/core/home-unlock';
import {adoptDesign, el} from '@tendriller/kit/ui/design';
import {accountGet} from './account-api.mjs';
import {openHome} from './home-session.mjs';
import {connectToHome} from './connect-to-home.mjs';

function confirmRequest(child, origin, request) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      window.removeEventListener('message', message);
      if (error) reject(error); else resolve();
    };
    const message = event => {
      const data = event.data;
      if (event.source === child && event.origin === origin && data?.source === HOME_UNLOCK_SOURCE &&
          data.type === 'connect-approved' && data.arrivalNonce === request.arrivalNonce && data.logId === request.logId) finish();
    };
    const timer = setTimeout(() => finish(Error('Open the connection from the Tendril you want to connect.')), 8000);
    window.addEventListener('message', message);
    child.postMessage({...request, type:'connect-check'}, origin);
  });
}

export async function connectArrival(params) {
  adoptDesign(document);
  const title = el('h1', 'Connect to Home');
  const status = el('p.ds-muted', {role:'status'}, 'Opening your connection request…');
  const child = window.opener;
  document.getElementById('boot')?.replaceWith(el('main.ds-card.home-first-run', title, status,
    el('button.ds-btn.secondary', {type:'button', onclick:() => window.close()}, 'Close')));
  let responder, request, origin;
  try {
    const id = params.get('connect-page'), arrivalNonce = params.get('request');
    if (!/^[a-z2-7]{12}$/u.test(id) || !/^[a-f0-9]{32}$/u.test(arrivalNonce)) throw Error('Invalid connection request.');
    const query = new URLSearchParams({id, origin:params.get('from') || ''});
    const item = await accountGet('./_tendril/account/access/target?' + query);
    origin = new URL(item.url).origin;
    request = {source:HOME_UNLOCK_SOURCE, arrivalNonce, logId:item.logId};
    await confirmRequest(child, origin, request);
    title.textContent = 'Connect ' + item.title;
    status.textContent = 'Preparing Home. Confirm the connection in your Tendril.';
    const {session} = await openHome();
    responder = attachHomeUnlockResponder({readNodes:hashes => session.observations.readNodes(hashes)});
    child.focus();
    await connectToHome({session, responder, item:{...item, origin}, logId:item.logId, child, arrivalNonce});
    status.textContent = 'Connected to Home. You can close this window.';
    child.focus();
  } catch (error) {
    status.textContent = error.message || 'This Tendril could not be connected.';
    if (request) child.postMessage({...request, type:'connect-error'}, origin);
  } finally { responder?.close(); }
}
