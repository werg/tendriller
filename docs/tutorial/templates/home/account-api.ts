function errorMessageOf(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const err = (data as { error?: unknown }).error;
  if (!err || typeof err !== 'object') return null;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && msg ? msg : null;
}

export function pageApiUrl(path: string): string {
  const rawBase = window.tendril?.identity?.base
    || `${location.pathname.replace(/\/_publications\/[^/]+\/.*$/u, '/').replace(/\/?$/u, '/')}`;
  const base = new URL(rawBase, location.origin);
  return new URL(String(path).replace(/^\.?\//u, ''), base).href;
}

export async function accountPost<T = Record<string, unknown>>(
  path: string,
  body?: unknown,
  method = 'POST',
): Promise<T> {
  const res = await fetch(pageApiUrl(path), {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(errorMessageOf(data) || `Request failed (${res.status})`);
  return data as T;
}

export async function accountGet<T = Record<string, unknown>>(path: string): Promise<T> {
  const res = await fetch(pageApiUrl(path), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(errorMessageOf(data) || `Request failed (${res.status})`);
  return data as T;
}

interface AccountNameResponse {
  confirmed?: string | null;
  suggested?: string | null;
}

/**
 * The account's name (docs/MEMBERSHIP.md "Names") as the name line reads it
 * (`mountNameLine(container, { call: accountNameCall, account: true })`): the name its devices
 * carry into pages it joins, the last one confirmed anywhere.
 */
export async function accountNameCall(method: string, choice?: unknown) {
  const nameChoice = choice && typeof choice === 'object' ? (choice as { name?: string }).name : undefined;
  const { confirmed = null, suggested = null } = method === 'name.choose'
    ? await accountPost<AccountNameResponse>('./_tendril/account/name', { name: nameChoice })
    : await accountGet<AccountNameResponse>('./_tendril/account/name');
  return {
    mode: 'member' as const,
    signedIn: true,
    name: confirmed ?? suggested ?? null,
    suggested,
    confirmed,
    choice: confirmed ? ('account' as const) : null,
    acknowledged: confirmed !== null,
    alias: '',
  };
}
