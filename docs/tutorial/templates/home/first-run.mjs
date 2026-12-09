import {adoptDesign, el} from '@tendriller/kit/ui/design';
import {observeAdmission} from '@tendriller/kit/connection';
import {accountGet, accountNameCall, accountPost} from './account-api.mjs';
import {mountNameLine} from '@tendriller/kit/helpers/name-line';

export async function startSetup(flow, destination, resume = null) {
  adoptDesign(document);
  const continueLabel = 'Continue to ' + destination;
  const leaveLink = el('a.ds-btn.secondary', continueLabel);
  const finish = new URL('/dashboard/access/finish', document.querySelector('meta[name="tendriller-service-origin"]').content);
  finish.searchParams.set('flow', flow);
  if (flow !== 'home' && resume?.startsWith('enc:v1:') && resume.length <= 6000) finish.searchParams.set('resume', resume);
  const homeUrl = new URL(location.href);
  homeUrl.hash = '';
  leaveLink.href = flow === 'home' ? homeUrl.href : finish.href;
  let left = false, setupFailed = false, stopAdmission;
  leaveLink.onclick = event => { event.preventDefault(); void leave().catch(failed); };
  const status = el('p.ds-muted', {role:'status'}, 'Opening your Home on this device…');
  const controls = el('div.home-bounce-actions');
  // How pages you join will show you; change it here or later (not required)
  const name = el('div.home-first-run-name');
  const card = el('main.ds-card.home-first-run', el('h1', 'Set up your Personal Home'), status, name, controls, leaveLink);
  document.getElementById('boot')?.replaceWith(card);
  mountNameLine(name, {call: accountNameCall, account: true, keep: true});
  async function leave() {
    if (left) return;
    left = true;
    stopAdmission?.();
    if (flow !== 'home') { location.replace(finish.href); return; }
    history.replaceState(history.state, '', homeUrl);
    try { await import('./dashboard.mjs'); }
    catch (error) { left = false; throw error; }
    card.remove();
  }
  function failed(error) {
    if (left || setupFailed) return;
    setupFailed = true;
    stopAdmission?.();
    status.textContent = error.message || 'Home could not open.';
    controls.replaceChildren(el('button.ds-btn', {type:'button', onclick:() => location.reload()}, 'Try again'));
  }
  try {
    const options = accountGet('./_tendril/account/access/setup');
    const recovery = import('@tendriller/kit/helpers/home-recovery');
    const owner = import('./home-session.mjs').then(({openHome}) => openHome());
    // Start the local owner while a new account chooses its recovery method.
    // Key operations and passkey ceremonies still await the admitted Home device.
    const device = owner.then(({session, configuration}) => new Promise((resolve, reject) => {
      if (left || setupFailed) return resolve(null);
      const done = () => queueMicrotask(() => stopAdmission?.());
      stopAdmission = observeAdmission(session, state => {
        if (state?.phase === 'admitted' && state.administrator) {
          done();
          resolve({session, configuration, logId:state.logId, enabled:state.homeRecoveryEnabled});
        } else if (state) {
          status.textContent = state.phase === 'removed' ? 'This device was removed from Home.' : 'This device needs access to manage your Home.';
          controls.replaceChildren();
          if (state.homeRecoveryEnabled && state.phase !== 'removed') controls.append(el('button.ds-btn', {type:'button',
            onclick:async () => (await recovery).openHomeRecoveryDialog({mode:'open', configuration, session, logId:state.logId})}, 'Recover Home'));
        }
      }, error => { done(); reject(error); });
    }));
    device.catch(failed);
    const [methods, {openHomeRecoveryDialog}] = await Promise.all([options, recovery]);
    if (left || setupFailed) return;
    if (methods.accessMode === 'setting-up') {
      const current = methods.initializing ? {} : await device;
      if (left || setupFailed) return;
      await openHomeRecoveryDialog({mode:'setup', methods, continueLabel, ...current, getDevice:() => device,
        configuration:current.configuration || {serviceOrigin:finish.origin},
        onComplete:method => accountPost('./_tendril/account/access/complete', {method}),
      });
      // Publish Home's inbox key before leaving, so the page the visitor came for links to Home on
      // its own. Best effort and bounded: the destination never waits long on it.
      status.textContent = 'Finishing setup…';
      await Promise.race([
        device.then(admitted => admitted?.session.extensions.call('homeInbox.ensure', [])).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 8000)),
      ]);
    }
    await leave();
  } catch (error) { failed(error); }
}
