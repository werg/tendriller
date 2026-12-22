const params = new URLSearchParams(location.hash.slice(1));
const flow = params.get('access-setup');
if (flow === 'home' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(flow ?? '')) {
  const {startSetup} = await import('./first-run.mjs');
  await startSetup(/** @type {string} */ (flow), flow === 'home' ? 'Home' : params.get('to')?.slice(0, 100) || 'your page', params.get('resume'), params.get('method'));
} else if ((params.has('connect-page') || params.has('unlock-page')) && window.opener) {
  const {homeLinkRequest} = await import('@tendriller/core/home-link');
  const request = homeLinkRequest(location.hash, window.opener);
  history.replaceState(history.state, '', location.pathname + location.search);
  const {connectArrival} = await import('./connect-arrival.mjs');
  if (request) await connectArrival(request);
  else document.getElementById('boot')?.replaceWith(Object.assign(document.createElement('p'), {textContent:'Invalid request. Start again from the page.'}));
} else {
  await import('./dashboard.mjs');
}
