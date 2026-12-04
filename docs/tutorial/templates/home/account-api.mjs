export function pageApiUrl(path) {
  const rawBase = window.tendril?.identity?.base
    || `${location.pathname.replace(/\/_publications\/[^/]+\/.*$/u, '/').replace(/\/?$/u, '/')}`;
  const base = new URL(rawBase, location.origin);
  return new URL(String(path).replace(/^\.?\//u, ''), base).href;
}

export async function accountPost(path, body, method = 'POST') {
  const res = await fetch(pageApiUrl(path), {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

export async function accountGet(path) {
  const res = await fetch(pageApiUrl(path), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}
