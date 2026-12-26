const params = new URLSearchParams(location.hash.slice(1));
const flow = params.get('access-setup');
if (flow === 'home' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(flow ?? '')) {
  const { startSetup } = await import('./first-run.ts');
  await startSetup(
    flow as string,
    flow === 'home' ? 'Home' : params.get('to')?.slice(0, 100) || 'your page',
    params.get('resume'),
    params.get('method'),
  );
} else if ((params.has('connect-page') || params.has('unlock-page')) && window.opener) {
  const { homeLinkRequest } = await import('@tendriller/core/home-link');
  const request = homeLinkRequest(location.hash, window.opener);
  history.replaceState(history.state, '', location.pathname + location.search);
  const { connectArrival } = await import('./connect-arrival.ts');
  if (request) await connectArrival(request);
  else document.getElementById('boot')?.replaceWith(Object.assign(document.createElement('p'), { textContent: 'Invalid request. Start again from the page.' }));
} else if (params.has('signin-with-home') && window.opener) {
  const { homeSignInRequest } = await import('@tendriller/core/home-signin');
  const request = homeSignInRequest(location.hash, window.opener);
  history.replaceState(history.state, '', location.pathname + location.search);
  const { signinArrival } = await import('./signin-arrival.ts');
  if (request) await signinArrival(request);
  else document.getElementById('boot')?.replaceWith(Object.assign(document.createElement('p'), { textContent: 'Invalid sign-in request. Start again from the site.' }));
} else if (params.has('link-namlu-roll') && window.opener) {
  const rollLogId = params.get('link-namlu-roll')?.trim() ?? '';
  const reqId = params.get('request')?.trim() ?? '';
  const from = params.get('from')?.trim() ?? '';
  history.replaceState(history.state, '', location.pathname + location.search);
  let origin: string | null = null;
  try {
    const u = new URL(from);
    if (u.origin === from && (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')))) {
      origin = u.origin;
    }
  } catch {}
  const { linkRollArrival } = await import('./signin-arrival.ts');
  if (rollLogId && reqId && origin) await linkRollArrival({ rollLogId, request: reqId, origin, opener: window.opener });
  else document.getElementById('boot')?.replaceWith(Object.assign(document.createElement('p'), { textContent: 'Invalid link request. Start again from your account page.' }));
} else {
  await import('./dashboard.ts');
}

export {};
