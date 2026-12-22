/** @param {string} path */
export function pageApiUrl(path) {
  const rawBase = window.tendril?.identity?.base
    || `${location.pathname.replace(/\/_publications\/[^/]+\/.*$/u, '/').replace(/\/?$/u, '/')}`;
  const base = new URL(rawBase, location.origin);
  return new URL(String(path).replace(/^\.?\//u, ''), base).href;
}

/** @param {string} path @param {unknown} [body] */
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

/** @param {string} path */
export async function accountGet(path) {
  const res = await fetch(pageApiUrl(path), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

/**
 * The account's name (docs/MEMBERSHIP.md "Names") as the name line reads it
 * (`mountNameLine(container, { call: accountNameCall, account: true })`): the name its devices
 * carry into pages it joins, the last one confirmed anywhere.
 * @param {string} method @param {unknown} [choice] `name.choose`'s `{ name }`
 */
export async function accountNameCall(method, choice) {
  const { confirmed, suggested } = method === 'name.choose'
    ? await accountPost('./_tendril/account/name', { name: /** @type {{ name?: string } | null | undefined} */ (choice)?.name })
    : await accountGet('./_tendril/account/name');
  return { mode: 'member', signedIn: true, name: confirmed ?? suggested ?? null, suggested, confirmed, choice: confirmed ? 'account' : null, acknowledged: confirmed !== null, alias: '' };
}
