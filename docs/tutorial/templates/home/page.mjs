const params = new URLSearchParams(location.hash.slice(1));
const flow = params.get('access-setup');
if (flow === 'home' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(flow ?? '')) {
  const {startSetup} = await import('./first-run.mjs');
  await startSetup(flow, flow === 'home' ? 'Home' : params.get('to')?.slice(0, 100) || 'your Tendril', params.get('resume'));
} else if (params.has('connect-page') && window.opener) {
  const {connectArrival} = await import('./connect-arrival.mjs');
  await connectArrival(params);
} else {
  await import('./dashboard.mjs');
}
