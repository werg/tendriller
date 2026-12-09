import { personalHomeId } from '../home-tendrils';
import { authFormAction, usesPlainHttpLoopback } from './local-auth';
import { isAllowedPageHost } from '../hostnames';
import { pageOriginForHost, publicBase } from '../urls';
import type { Env } from '../env';
import { HttpError, readBody } from '../http';
import { escapeHtml } from '../inject';
import { listAccountPages, listSharedPages } from '../page-lifecycle';
import { sealHostConfigSecret, unsealHostConfigSecret } from '../oauth-outbound/crypto';
import { requireWritesOpen } from '../service-state';
import { provisionHomeWithSteward, resolvePersonalHome } from '../steward';
import { servicePage } from './ui';

export type AccessMode = 'separate' | 'setting-up' | 'unified';
const chooser = '/dashboard/access';
const setupLifetimeSeconds = 86400;
const resumeContext = (account: string, flow: string) => JSON.stringify(['home-setup-return/v1', account, flow]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function safeReturn(value: string | null): string {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/u.test(value)) return '/dashboard';
  const parsed = new URL(value, 'https://service.invalid');
  return parsed.pathname.startsWith('//') ? '/dashboard' : parsed.pathname + parsed.search + parsed.hash;
}

async function accessMode(env: Env, account: string) {
  return env.ACCOUNTS.prepare('SELECT access_mode FROM accounts WHERE id = ?').bind(account).first<AccessMode | null>('access_mode');
}

export function accessSetupUrl(destination: string) {
  const next = safeReturn(destination);
  return chooser + '?next=' + encodeURIComponent(next === '/' ? '/dashboard' : next);
}

// Older accounts already chose a Home before access_mode existed. Treat that
// established choice as Home access without rewriting preferences or recovery.
export async function effectiveAccessMode(env: Env, account: string, stored: AccessMode | null): Promise<AccessMode | null> {
  return stored ?? (await personalHomeId(env, account) ? 'unified' : null);
}

export async function afterSignIn(env: Env, account: string, mode: AccessMode | null, value: string) {
  const next = safeReturn(value);
  const path = new URL(next, 'https://service.invalid').pathname;
  // App access setup must not intercept billing, account recovery or other
  // service controls the person explicitly came to use.
  const humanPage = ['/', '/auth/page', '/home', '/fork', '/dashboard'].includes(path)
    || path.startsWith('/invite/');
  if (!humanPage) return next;
  const effective = await effectiveAccessMode(env, account, mode);
  if (effective === 'unified' || effective === 'separate') return next;
  return accessSetupUrl(next);
}

function redirect(location: string, cookie?: string) {
  const headers = new Headers({Location: location, 'Cache-Control':'private, no-store', Vary:'Cookie', 'Referrer-Policy':'no-referrer'});
  if (cookie) headers.set('Set-Cookie', cookie);
  return new Response(null, {status:303, headers});
}

async function choices(env: Env, next: string, pending: boolean, problem = '') {
  const target = new URL(next, publicBase(env));
  const customHost = target.pathname === '/auth/page' && target.searchParams.get('host')
    ? await isAllowedPageHost(env, target.searchParams.get('host'), target.searchParams.get('tendril') ?? '') : null;
  const form = (value: string, label: string, secondary = false) => `<form method="post" action="${chooser}">
    <input type="hidden" name="next" value="${escapeHtml(next)}"><input type="hidden" name="choice" value="${value}">
    <button class="${secondary ? 'secondary ' : ''}lg" type="submit">${label}</button></form>`;
  return servicePage('Your Tendril access', `<section class="card access-choice"><h1>${pending ? 'Finish setting up your Home' : 'How would you like to access your Tendrils?'}</h1>
    ${problem ? `<p role="alert">${escapeHtml(problem)}</p>` : ''}
    <div><p>${pending ? 'Open your Personal Home to choose how you’ll get back in on a new device.' : 'A Personal Home gives you one place to open your pages and one way to recover access to the Tendrils you connect.'}</p>
    ${form('home', pending ? 'Continue setup' : 'Use one Personal Home')}</div>
    <div class="alternative">${pending ? `<a href="${escapeHtml(next === '/dashboard' || next === '/home' ? '/dashboard/pages' : next)}">Continue without finishing setup</a>` :
    `<p>Prefer to approve devices and manage recovery for each page yourself? You can add a Home later.</p>${form('separate', 'Manage each Tendril separately', true)}`}</div></section>`, '', 200, {
      footer:'', formAction:authFormAction(env, customHost ? pageOriginForHost(env, customHost) : null), extraCss:'.access-choice{max-width:36rem;margin:clamp(1rem,7vh,5rem) auto;display:grid;gap:1.6rem;padding:clamp(1.35rem,5vw,3rem)}.access-choice h1{line-height:1.1;margin:0;text-wrap:balance}.access-choice p{margin:0 0 1rem}.alternative{border-top:1px solid var(--line);padding-top:1.4rem}.access-choice button{white-space:normal}'
    });
}

async function separateDashboard(env: Env, account: string, cursor: string | null) {
  const [owned, shared] = await Promise.all([listAccountPages(env, account, {state:'active',cursor}), listSharedPages(env, account)]);
  const pages = [...owned.pages, ...shared];
  return servicePage('Your Tendrils', `<section class="card stack"><h1>Your Tendrils</h1>
    ${pages.length ? `<ul class="list">${pages.map(p => `<li class="list-item"><a href="/auth/page?tendril=${encodeURIComponent(p.id)}&amp;bare=1">${escapeHtml(p.name || p.slug || p.id)}</a></li>`).join('')}</ul>` : '<p>Pages you own or join will appear here. Open a Tendril link to get started.</p>'}
    ${owned.next_cursor ? `<a href="/dashboard/pages?cursor=${encodeURIComponent(owned.next_cursor)}">More pages</a>` : ''}
    <div class="actions"><a class="button secondary" href="${chooser}">Set up Personal Home</a><a href="/dashboard/billing">Account &amp; billing</a></div></section>`);
}

export async function accountLanding(env: Env, account: string): Promise<string> {
  const mode = await effectiveAccessMode(env, account, await accessMode(env, account));
  if (mode === 'separate') return '/dashboard/pages';
  const home = await resolvePersonalHome(env, account);
  return home ?? (mode === 'unified' ? '/dashboard/recovery' : chooser);
}

export async function accessPage(req: Request, env: Env, account: string, url: URL, checkOrigin: () => void) {
  const local = usesPlainHttpLoopback(env);
  const cookiePrefix = local ? 'home_setup_local_' : '__Host-home-setup-';
  const cookieFlags = 'Path=/; HttpOnly; SameSite=Lax' + (local ? '' : '; Secure');
  if (url.pathname === '/dashboard/pages' && req.method === 'GET') return separateDashboard(env, account, url.searchParams.get('cursor'));
  if (url.pathname === chooser + '/finish' && req.method === 'GET') {
    const flow = url.searchParams.get('flow') || '';
    if (!uuid.test(flow)) return redirect('/dashboard');
    const name = cookiePrefix + flow;
    const raw = req.headers.get('Cookie')?.split(/;\s*/u).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
    let next: string | null = null;
    const resume = url.searchParams.get('resume');
    if (resume?.startsWith('enc:v1:') && resume.length <= 6000) {
      try {
        const [path, expiresAt] = JSON.parse(await unsealHostConfigSecret(env, resume, resumeContext(account, flow)));
        if (typeof path === 'string' && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) next = safeReturn(path);
      } catch { /* An unreadable or expired resume link falls back to the flow's service cookie. */ }
    }
    if (next === null && raw) {
      try {
        const [owner, path] = JSON.parse(decodeURIComponent(raw));
        if (owner === account && typeof path === 'string') next = safeReturn(path);
      } catch { /* An expired or invalid continuation returns to the dashboard. */ }
    }
    return redirect(next ?? '/dashboard', name + '=; ' + cookieFlags + '; Max-Age=0');
  }
  if (url.pathname !== chooser) throw new HttpError(404, 'not_found');
  const mode = await effectiveAccessMode(env, account, await accessMode(env, account));
  if (req.method === 'GET') {
    if (mode === 'unified') return redirect(url.searchParams.has('next')
      ? safeReturn(url.searchParams.get('next')) : await accountLanding(env, account));
    return choices(env, safeReturn(url.searchParams.get('next')), mode === 'setting-up');
  }
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  checkOrigin();
  await requireWritesOpen(env);
  const form = new URLSearchParams(new TextDecoder().decode(await readBody(req, 8192)));
  const next = safeReturn(form.get('next'));
  if (form.get('choice') === 'separate') {
    await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'separate' WHERE id = ? AND access_mode IS NULL").bind(account).run();
    return redirect(next);
  }
  if (form.get('choice') !== 'home') throw new HttpError(400, 'invalid_access_choice');
  if (mode === 'unified') return redirect(next);
  const saved = encodeURIComponent(JSON.stringify([account, next]));
  if (saved.length > 3800) throw new HttpError(400, 'return_link_too_long');
  if (mode !== 'setting-up') {
    const changed = await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'setting-up' WHERE id = ? AND access_mode IS ?").bind(account, mode).run();
    if (!changed.meta.changes) return redirect(chooser + '?next=' + encodeURIComponent(next));
  }
  let home = await resolvePersonalHome(env, account);
  if (!home) {
    const now = Date.now(), lease = now + 120_000;
    const lock = await env.ACCOUNTS.prepare('UPDATE accounts SET home_setup_lease = ? WHERE id = ? AND (home_setup_lease IS NULL OR home_setup_lease < ?)').bind(lease, account, now).run();
    if (!lock.meta.changes) return choices(env, next, true, 'Your Home is being prepared in another tab. Continue setup in a moment.');
    try {
      home = (await provisionHomeWithSteward(env, {accountId:account})).open_url;
    } catch (error) {
      return choices(env, next, true, error instanceof HttpError ? error.message : 'Your Home could not be prepared. Please try again.');
    } finally {
      await env.ACCOUNTS.prepare('UPDATE accounts SET home_setup_lease = NULL WHERE id = ? AND home_setup_lease = ?').bind(account, lease).run();
    }
  }
  if (home.startsWith('/dashboard/recovery')) return redirect(home);
  const flow = crypto.randomUUID();
  const destination = new URL(home, url);
  if (['/home', '/dashboard', '/'].includes(next)) {
    destination.hash = 'access-setup=home';
    return redirect(destination.href);
  }
  const requested = new URL(next, url);
  let label = requested.pathname.startsWith('/invite/') ? 'your invitation' : 'Home';
  if (requested.pathname === '/auth/page') {
    const name = await env.ACCOUNTS.prepare(`SELECT t.name FROM tendrils t JOIN accounts a ON a.id = ?
      WHERE t.id = ? AND (t.owner_account = a.id OR (t.owner_account IS NULL AND lower(t.intended_owner) = lower(a.email)))`)
      .bind(account, requested.searchParams.get('tendril')).first<string>('name');
    label = name || 'your Tendril';
  } else if (requested.pathname === '/fork') label = 'your Tendril';
  const fragment = new URLSearchParams({'access-setup':flow, to:label.slice(0, 100)});
  // A cross-site trip to Home can lose the temporary service cookie. Pass only an
  // encrypted, short-lived continuation; the target may include a private link key.
  // Keep the cookie for currently published Home bundles that don't forward resume.
  if (env.OAUTH_CONFIG_KEY || env.HOST_ATTESTATION_KEY) {
    const resume = await sealHostConfigSecret(env, JSON.stringify([next, Date.now() + setupLifetimeSeconds * 1000]), resumeContext(account, flow));
    if (resume.startsWith('enc:v1:')) fragment.set('resume', resume);
  }
  destination.hash = fragment.toString();
  return redirect(destination.href, `${cookiePrefix}${flow}=${saved}; ${cookieFlags}; Max-Age=${setupLifetimeSeconds}`);
}
