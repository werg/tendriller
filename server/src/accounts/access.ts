import { brand, branded } from "../brand";
import { parseJson } from "../../../contract/json.ts";
import { recentAccountPages, starterAgentPrompt } from './home-start';
import { authFormAction, usesPlainHttpLoopback } from './local-auth';
import { isAllowedPageHost } from '../hostnames';
import { pageOriginForHost, publicBase } from '../urls';
import type { Env } from '../env';
import { HttpError, readBody } from '../http';
import { escapeHtml } from '../escape';
import { listAccountPages, listSharedPages } from '../page-lifecycle';
import { sealHostConfigSecret, unsealHostConfigSecret } from '../oauth-outbound/crypto';
import { requireWritesOpen } from '../service-state';
import { provisionHomeWithSteward, resolvePersonalHome } from '../steward';
import { icon, servicePage } from './ui';

export type AccessMode = 'separate' | 'setting-up' | 'unified';
type SetupMethod = 'hosted' | 'private' | 'contacts';
const chooser = '/dashboard/access';
const setupLifetimeSeconds = 86400;
const resumeContext = (account: string, flow: string) => JSON.stringify(['home-setup-return/v1', account, flow]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function parseSetupMethod(value: string | null): SetupMethod | null {
  return value === 'hosted' || value === 'private' || value === 'contacts' ? value : null;
}

/** Whether this destination is the person's Home rather than a page they came for. */
const opensHome = (next: string): boolean => ['/home', '/dashboard', '/'].includes(next);

async function destinationLabel(env: Env, account: string, next: string): Promise<string | null> {
  if (opensHome(next)) return null;
  const requested = new URL(next, 'https://service.invalid');
  if (requested.pathname.startsWith('/invite/')) return 'your invitation';
  if (requested.pathname === '/auth/page') {
    const name = await env.ACCOUNTS.prepare(`SELECT t.name FROM tendrils t JOIN accounts a ON a.id = ?
      WHERE t.id = ? AND (t.owner_account = a.id OR (t.owner_account IS NULL AND lower(t.intended_owner) = lower(a.email)))`)
      .bind(account, requested.searchParams.get('tendril')).first<string>('name');
    return name || branded('your Tendril');
  }
  if (requested.pathname === '/fork') return branded('your Tendril');
  return null;
}

export function safeReturn(value: string | null): string {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/u.test(value)) return '/dashboard';
  const parsed = new URL(value, 'https://service.invalid');
  return parsed.pathname.startsWith('//') ? '/dashboard' : parsed.pathname + parsed.search + parsed.hash;
}

async function accessMode(env: Env, account: string) {
  return env.ACCOUNTS.prepare('SELECT access_mode FROM accounts WHERE id = ?').bind(account).first<AccessMode | null>('access_mode');
}

/**
 * Whether the account chose how its Home unlocks and went to its page before Home was made
 * (`openPageFirst`). Home finishes its setup with that choice the next time it opens.
 */
async function homeLater(env: Env, account: string): Promise<boolean> {
  return await env.ACCOUNTS.prepare("SELECT 1 FROM accounts WHERE id = ? AND access_mode = 'setting-up' AND home_later = 'hosted'")
    .bind(account).first() !== null;
}

/** Home's address: where a choice made before it existed waits, with the setup that finishes it. */
function finishingSetup(home: string): string {
  if (home.startsWith('/dashboard/recovery')) return home;
  return `${home.split('#')[0]}#${new URLSearchParams({ 'access-setup': 'home', method: 'hosted' })}`;
}

/** The person's Home as `/home` opens it, or null without one. */
export async function openHome(env: Env, account: string): Promise<string | null> {
  const [home, later] = await Promise.all([resolvePersonalHome(env, account), homeLater(env, account)]);
  return home && later ? finishingSetup(home) : home;
}

/** Make the account's Home, one tab at a time. Answers its address, or why there is none yet. */
async function prepareHome(env: Env, account: string): Promise<{ readonly home: string } | { readonly problem: string; readonly busy?: true }> {
  const existing = await resolvePersonalHome(env, account);
  if (existing) return { home: existing };
  // Opening Home gets here too, not only the choice's form
  await requireWritesOpen(env);
  const now = Date.now(), lease = now + 120_000;
  const lock = await env.ACCOUNTS.prepare('UPDATE accounts SET home_setup_lease = ? WHERE id = ? AND (home_setup_lease IS NULL OR home_setup_lease < ?)').bind(lease, account, now).run();
  if (!lock.meta.changes) return { problem: 'Your Home is being prepared in another tab. Continue setup in a moment.', busy: true };
  try {
    // Another request may have made it between that look and this lease
    const made = await resolvePersonalHome(env, account);
    if (made) return { home: made };
    return { home: (await provisionHomeWithSteward(env, {accountId:account, skipExistingCheck:true})).open_url };
  } catch (error) {
    return { problem: error instanceof HttpError ? error.message : 'Your Home could not be prepared. Please try again.' };
  } finally {
    await env.ACCOUNTS.prepare('UPDATE accounts SET home_setup_lease = NULL WHERE id = ? AND home_setup_lease = ?').bind(account, lease).run();
  }
}

/**
 * Save the choice Automatic and let the person go on to their page: the service keeps a key to a
 * private page unless its owner said no, so the page opens without Home. Not for an account whose
 * pages the service keeps no key to, or whose Home may not leave its recovery copy here: there Home
 * has to be made first. Answers whether the choice was saved.
 */
async function openPageFirst(env: Env, account: string, mode: AccessMode | null): Promise<boolean> {
  if (!env.OAUTH_CONFIG_KEY && !env.HOST_ATTESTATION_KEY) return false;
  const saved = await env.ACCOUNTS.prepare(`UPDATE accounts SET access_mode = 'setting-up', home_later = 'hosted'
    WHERE id = ? AND access_mode IS ? AND host_keys = 'kept' AND default_paranoid = 0`).bind(account, mode).run();
  return saved.meta.changes > 0;
}

export function accessSetupUrl(destination: string) {
  const next = safeReturn(destination);
  return chooser + '?next=' + encodeURIComponent(next === '/' ? '/dashboard' : next);
}

export async function afterSignIn(env: Env, account: string, mode: AccessMode | null, value: string) {
  const next = safeReturn(value);
  const path = new URL(next, 'https://service.invalid').pathname;
  // App access setup must not intercept billing, account recovery or other
  // service controls the person explicitly came to use.
  const humanPage = ['/', '/auth/page', '/home', '/fork', '/dashboard'].includes(path)
    || path.startsWith('/invite/');
  if (!humanPage) return next;
  if (mode === 'unified' || mode === 'separate') return next;
  // Chosen already: Home finishes by itself when it opens
  if (mode === 'setting-up' && await homeLater(env, account)) return next;
  return accessSetupUrl(next);
}

function redirect(location: string, cookie?: string) {
  const headers = new Headers({Location: location, 'Cache-Control':'private, no-store', Vary:'Cookie', 'Referrer-Policy':'no-referrer'});
  if (cookie) headers.set('Set-Cookie', cookie);
  return new Response(null, {status:303, headers});
}

const ACCESS_CSS = `
.access-stage{max-width:31rem;margin:clamp(1.25rem,8vh,5rem) auto;display:grid;gap:1.5rem;padding:clamp(1.5rem,5vw,2.5rem);border-radius:1.35rem;border:1px solid var(--line);background:var(--surface);box-shadow:var(--shadow)}
.access-head{display:grid;gap:.55rem}
.access-eyebrow{display:inline-flex;align-items:center;gap:.4rem;width:fit-content;padding:.22rem .65rem;border-radius:999px;font-size:.74rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--green);background:var(--green-soft)}
.access-head h1{font-size:clamp(1.45rem,3.6vw,1.85rem);line-height:1.15;letter-spacing:-.02em;margin:0;text-wrap:balance}
.access-lead{margin:0;color:var(--muted);font-size:.96rem;line-height:1.5}
.access-alert{margin:0;padding:.75rem .95rem;border-radius:.8rem;background:var(--danger-soft);border:1px solid var(--danger-border);color:var(--danger);font-size:.92rem}
.access-start{padding:1.2rem;border:1px solid var(--line);border-radius:1rem;background:var(--surface-2);overflow-wrap:anywhere}
.access-start h2{margin:0;font-size:1.1rem}
.access-start p{color:var(--muted);font-size:.92rem}
.access-stage [hidden]{display:none}
.access-list{display:grid;gap:.75rem}
.access-form{margin:0}
.access-stage button.access-opt{display:grid;grid-template-columns:2.4rem minmax(0,1fr) auto;align-items:center;gap:.9rem;width:100%;padding:1rem 1.05rem;text-align:left;font:inherit;font-weight:400;white-space:normal;color:var(--ink);background:var(--surface-2);border:1px solid var(--line);border-radius:1rem;cursor:pointer;box-shadow:none;transition:border-color .16s ease,background .16s ease,transform .14s ease,box-shadow .16s ease}
.access-stage button.access-opt:hover{border-color:var(--green);background:color-mix(in srgb,var(--green) 8%,var(--surface-2));transform:translateY(-1px);box-shadow:var(--shadow-sm)}
.access-stage button.access-opt:focus-visible{outline:2px solid var(--green);outline-offset:2px}
.access-stage button.access-opt.primary{border-color:color-mix(in srgb,var(--green) 50%,var(--line));background:color-mix(in srgb,var(--green) 9%,var(--surface))}
.access-stage button.access-opt.primary:hover{border-color:var(--green);background:color-mix(in srgb,var(--green) 14%,var(--surface))}
.access-stage button.access-opt.compact{padding:.85rem .95rem;background:transparent}
.access-stage button.access-opt.compact:hover{background:color-mix(in srgb,var(--green) 7%,var(--surface-2))}
.access-stage button.access-opt[disabled]{opacity:.68;cursor:progress;transform:none}
.access-ico{display:grid;place-items:center;width:2.4rem;height:2.4rem;border-radius:.75rem;background:var(--surface);border:1px solid var(--line);color:var(--muted);flex-shrink:0}
button.access-opt.primary .access-ico{background:var(--green-soft);border-color:color-mix(in srgb,var(--green) 35%,transparent);color:var(--green)}
.access-ico .icon{width:1.15rem;height:1.15rem}
.access-copy{display:grid;gap:.24rem;min-width:0}
.access-title{display:flex;align-items:center;flex-wrap:wrap;gap:.45rem;font-weight:660;font-size:.99rem;line-height:1.25;color:var(--ink)}
.access-badge{padding:.12rem .54rem;border-radius:999px;font-size:.71rem;font-weight:680;color:var(--on-accent,#fff);background:var(--green);letter-spacing:.01em}
.access-desc{color:var(--muted);font-size:.87rem;line-height:1.45;white-space:normal;overflow-wrap:anywhere}
@keyframes access-spin{to{transform:rotate(360deg)}}
.access-opt[aria-busy=true] .access-arrow{width:1.05rem;height:1.05rem;border-radius:50%;border:2px solid var(--line);border-top-color:var(--green);animation:access-spin .8s linear infinite}
.access-opt[aria-busy=true] .access-arrow svg{display:none}
@media(prefers-reduced-motion:reduce){.access-opt[aria-busy=true] .access-arrow{animation:none}}
.access-arrow{color:var(--faint);transition:transform .16s ease,color .16s ease;display:grid;place-items:center;flex-shrink:0}
.access-arrow .icon{width:1.05rem;height:1.05rem;transform:rotate(-90deg)}
button.access-opt:hover .access-arrow{color:var(--green);transform:translateX(2px)}
.access-more{border-top:1px solid var(--line);padding-top:1rem}
.access-more summary{display:flex;align-items:center;justify-content:space-between;gap:.5rem;list-style:none;cursor:pointer;color:var(--muted);font-size:.9rem;font-weight:580;padding:.2rem 0;user-select:none}
.access-more summary::-webkit-details-marker{display:none}
.access-more summary:hover{color:var(--ink)}
.access-more summary .icon{width:1rem;height:1rem;flex-shrink:0;transition:transform .18s ease}
.access-more[open] summary .icon{transform:rotate(180deg)}
.access-more-body{display:grid;gap:.7rem;margin-top:.85rem}
.access-notes{margin:.35rem 0 0;padding:1rem 1.05rem;border-radius:.9rem;background:var(--surface-2);border:1px solid var(--line);display:grid;gap:.75rem;font-size:.84rem;line-height:1.52;color:var(--muted)}
.access-notes h2{margin:0;font-size:.76rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--ink)}
.access-notes p{margin:0}
.access-notes strong{color:var(--ink);font-weight:630}
.access-skip{justify-self:start;font-size:.88rem;color:var(--muted);text-decoration:none;padding:.25rem 0}
.access-skip:hover{color:var(--ink);text-decoration:underline}
`;

const ACCESS_SCRIPT = `<script>(()=>{
  const start=document.querySelector('.access-start');
  const heading=document.querySelector('.access-head h1'), lead=document.querySelector('.access-lead');
  const originalHeading=heading.textContent;
  const copy=start?.querySelector('button');
  copy?.addEventListener('click',async ()=>{
    try { await navigator.clipboard.writeText(copy.dataset.prompt); copy.textContent='Copied'; }
    catch { copy.replaceWith(document.createTextNode(copy.dataset.prompt)); }
  });
  const buttons=document.querySelectorAll('.access-opt');
  let pending=false;
  document.querySelectorAll('.access-form').forEach(form=>form.addEventListener('submit',event=>{
    if(pending){event.preventDefault();return;}
    pending=true;
    const btn=form.querySelector('.access-opt'), desc=btn.querySelector('.access-desc');
    desc.dataset.original=desc.textContent;
    btn.setAttribute('aria-busy','true');
    if(start && form.querySelector('[name=method]')?.value==='hosted'){
      heading.textContent='Opening Personal Home';
      lead.hidden=true;
      start.hidden=false;
      document.querySelector('.access-more').hidden=true;
      buttons.forEach(other=>{if(other!==btn)other.form.hidden=true;});
    }
    desc.textContent=btn.dataset.busy;
    buttons.forEach(other=>{if(other!==btn)other.disabled=true;});
  }));
  window.addEventListener('pageshow',()=>{
    if(!pending)return;
    pending=false;
    if(start){
      heading.textContent=originalHeading;
      lead.hidden=false;
      start.hidden=true;
      document.querySelector('.access-more').hidden=false;
      buttons.forEach(btn=>{btn.form.hidden=false;});
    }
    buttons.forEach(btn=>{
      btn.disabled=false;
      btn.removeAttribute('aria-busy');
      const desc=btn.querySelector('.access-desc');
      if(desc.dataset.original)desc.textContent=desc.dataset.original;
    });
  });
})();</script>`;

async function choices(env: Env, account: string, next: string, pending: boolean, problem = '') {
  const target = new URL(next, publicBase(env));
  const customHost = target.pathname === '/auth/page' && target.searchParams.get('host')
    ? await isAllowedPageHost(env, target.searchParams.get('host'), target.searchParams.get('tendril') ?? '') : null;
  const label = await destinationLabel(env, account, next);
  const heading = pending
    ? 'Finish setting up access'
    : label
      ? `Opening ${label}`
      : 'Choose how your devices unlock';
  const optionCard = (opts: {
    id: string; choice: 'home' | 'separate'; method?: SetupMethod; ico: string; title: string;
    desc: string; badge?: string; primary?: boolean; compact?: boolean; busy: string;
  }) => `<form class="access-form" method="post" action="${chooser}">
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <input type="hidden" name="choice" value="${opts.choice}">
    ${opts.method ? `<input type="hidden" name="method" value="${opts.method}">` : ''}
    <button class="access-opt${opts.primary ? ' primary' : ''}${opts.compact ? ' compact' : ''}" type="submit" aria-label="${escapeHtml(opts.title)}" aria-describedby="${opts.id}" data-busy="${escapeHtml(opts.busy)}">
      <span class="access-ico" aria-hidden="true">${icon(opts.ico)}</span>
      <span class="access-copy">
        <span class="access-title">${escapeHtml(opts.title)}${opts.badge ? `<span class="access-badge">${escapeHtml(opts.badge)}</span>` : ''}</span>
        <span class="access-desc" aria-live="polite" id="${opts.id}">${escapeHtml(opts.desc)}</span>
      </span>
      <span class="access-arrow" aria-hidden="true">${icon('chevron')}</span>
    </button></form>`;
  // Have useful actions in the document before the first provisioning POST.
  // Never wait on a page's log or a cross-page summary for these links.
  let start = '';
  if (!pending && opensHome(next)) {
    const pages = await recentAccountPages(env, account, null).catch(() => null);
    if (pages) start = pages.length
      ? `<section class="access-start" hidden><h2>Recent pages</h2><ul class="list">${pages.map(p =>
          `<li class="list-item"><a target="_blank" rel="noopener" href="/auth/page?tendril=${encodeURIComponent(p.id)}&amp;bare=1">${escapeHtml(p.name)}</a></li>`).join('')}</ul></section>`
      : `<section class="access-start" hidden><h2>Build your first page</h2>
          <p>Give this prompt to your coding agent to start building an app.</p>
          <button type="button" class="secondary" data-prompt="${escapeHtml(starterAgentPrompt(publicBase(env)))}">Copy starter prompt</button></section>`;
  }
  const skipTarget = next === '/dashboard' || next === '/home' ? '/dashboard/pages' : next;
  return servicePage('Set up access', `<section class="access-stage">
    <div class="access-head">
      <h1>${escapeHtml(heading)}</h1>
      <p class="access-lead">Choose how your pages unlock across devices.</p>
    </div>
    ${problem ? `<p class="access-alert" role="alert">${escapeHtml(problem)}</p>` : ''}
    <div class="access-list">
      ${optionCard({
        id: 'opt-hosted', choice: 'home', method: 'hosted', ico: 'sparkles',
        title: 'Automatic', badge: 'Recommended', primary: true,
        desc: 'Your pages unlock whenever you sign in on a device.',
        busy: opensHome(next) ? 'Preparing your Personal Home…' : 'Opening your page…',
      })}
      ${optionCard({
        id: 'opt-private', choice: 'home', method: 'private', ico: 'shield',
        title: 'Only I hold the key',
        desc: 'Unlock new devices with a passkey or recovery code.',
        busy: 'Setting up your private key…',
      })}
    </div>
    ${start}
    <details class="access-more">
      <summary><span>More options &amp; how this works</span>${icon('chevron')}</summary>
      <div class="access-more-body">
        ${optionCard({
          id: 'opt-contacts', choice: 'home', method: 'contacts', ico: 'users', compact: true,
          title: 'Trusted contacts',
          desc: 'Let people you trust help you back in if you lose your devices.',
          busy: 'Opening trusted contacts…',
        })}
        ${pending
          ? `<a class="access-skip" href="${escapeHtml(skipTarget)}">Skip for now and continue${label ? ` to ${escapeHtml(label)}` : ''}</a>`
          : optionCard({
              id: 'opt-separate', choice: 'separate', ico: 'layers', compact: true,
              title: 'Manage each page separately',
              desc: 'Skip the shared keyring. Your devices still open each page when you sign in.',
              busy: 'Opening…',
            })}
        <div class="access-notes">
          <h2>How this works</h2>
          <p><strong>What gets set up:</strong> Choosing one of the options above creates your Personal Home — a private keyring and page list that keeps your pages unlocked across your phone and computer without entering codes for each page. You can change your choice anytime in settings.</p>
          <p><strong>Automatic:</strong> ${brand().name} stores an encrypted backup of your keyring and unlocks it automatically whenever you sign in. It’s the smoothest choice, though it means the service itself could theoretically open that backup. If you came for a page, it opens first, and your Home is made the first time you open it. Until then ${brand().name} opens your private pages on your new devices with the key it keeps to each of them.</p>
          <p><strong>Only I hold the key:</strong> The key that recovers your Home stays with you, in a synced passkey (such as Face ID, Touch ID, or a password manager) or a written recovery code. ${brand().name} keeps no key to your Home or your private pages, and cannot help if you lose your devices and your key. A new device opens them through your Home. Only approval for each device rules out that a device is let in as you.</p>
          <p><strong>Trusted contacts:</strong> Pick two or three people you trust who use ${brand().name}. Together they can approve a new device after a 24-hour waiting period during which any of your devices can cancel. They never see your data. ${brand().name} holds their parts of the recovery key only encrypted to them. It could open the parts of a contact whose own Home it keeps a key to.</p>
          <p><strong>Manage each page separately:</strong> Skips Personal Home altogether. ${brand().name} keeps a key to each private page, so that your new devices open it when you sign in, and could therefore read it. A page that requires approval for each new device (under Devices and access) has no such key. You can turn on Personal Home later in settings.</p>
        </div>
      </div>
    </details>
  </section>`, ACCESS_SCRIPT, 200, {
    nav: '', footer: '', formAction: authFormAction(env, customHost ? pageOriginForHost(env, customHost) : null), extraCss: ACCESS_CSS,
  });
}

async function separateDashboard(env: Env, account: string, cursor: string | null) {
  const [owned, shared] = await Promise.all([listAccountPages(env, account, {state:'active',cursor}), listSharedPages(env, account)]);
  const pages = [...owned.pages, ...shared];
  return servicePage(branded('Your Tendrils'), `<section class="card stack"><h1>${branded('Your Tendrils')}</h1>
    ${pages.length ? `<ul class="list">${pages.map(p => `<li class="list-item"><a href="/auth/page?tendril=${encodeURIComponent(p.id)}&amp;bare=1">${escapeHtml(p.name || p.slug || p.id)}</a></li>`).join('')}</ul>` : '<p>Pages you own or join will appear here. Open a Tendril link to get started.</p>'}
    ${owned.next_cursor ? `<a href="/dashboard/pages?cursor=${encodeURIComponent(owned.next_cursor)}">More pages</a>` : ''}
    <div class="actions"><a class="button secondary" href="${chooser}">Set up Personal Home</a><a href="/dashboard/billing">Account &amp; billing</a></div></section>`);
}

/** How long somebody who opens Home waits while another request makes it. */
const HOME_WAIT_MS = 20_000;

export async function accountLanding(env: Env, account: string): Promise<string> {
  const mode = await accessMode(env, account);
  if (mode === 'separate') return '/dashboard/pages';
  const home = await openHome(env, account);
  if (home) return home;
  if (mode === 'unified') return '/dashboard/recovery';
  if (!await homeLater(env, account)) return chooser;
  // Chosen already, so nobody is asked again: a Home that is being made right now (after the choice,
  // or by another tab) is waited for
  for (const until = Date.now() + HOME_WAIT_MS; ;) {
    const made = await prepareHome(env, account);
    if ('home' in made) return finishingSetup(made.home);
    if (!made.busy || Date.now() >= until) return chooser;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

export async function accessPage(req: Request, env: Env, account: string, url: URL, checkOrigin: () => void, context?: Pick<ExecutionContext, 'waitUntil'>) {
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
        const parsed = parseJson(await unsealHostConfigSecret(env, resume, resumeContext(account, flow)));
        const [path, expiresAt] = Array.isArray(parsed) ? parsed : [];
        if (typeof path === 'string' && typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) next = safeReturn(path);
      } catch { /* An unreadable or expired resume link falls back to the flow's service cookie. */ }
    }
    if (next === null && raw) {
      try {
        const parsed = parseJson(decodeURIComponent(raw));
        const [owner, path] = Array.isArray(parsed) ? parsed : [];
        if (owner === account && typeof path === 'string') next = safeReturn(path);
      } catch { /* An expired or invalid continuation returns to the dashboard. */ }
    }
    return redirect(next ?? '/dashboard', name + '=; ' + cookieFlags + '; Max-Age=0');
  }
  if (url.pathname !== chooser) throw new HttpError(404, 'not_found');
  const mode = await accessMode(env, account);
  if (req.method === 'GET') {
    if (mode === 'unified') return redirect(url.searchParams.has('next')
      ? safeReturn(url.searchParams.get('next')) : await accountLanding(env, account));
    return choices(env, account, safeReturn(url.searchParams.get('next')), mode === 'setting-up');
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
  const method = parseSetupMethod(form.get('method'));
  if (mode === 'unified') return redirect(next);
  const toHome = opensHome(next);
  // The page first, where it opens without Home. Home is allocated meanwhile, and set up when it opens
  if (method === 'hosted' && !toHome && await openPageFirst(env, account, mode)) {
    context?.waitUntil(prepareHome(env, account).catch(error => console.error('home not prepared ahead', account, error)));
    return redirect(next);
  }
  const saved = encodeURIComponent(JSON.stringify([account, next]));
  if (saved.length > 3800) throw new HttpError(400, 'return_link_too_long');
  if (mode !== 'setting-up') {
    const changed = await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'setting-up' WHERE id = ? AND access_mode IS ?").bind(account, mode).run();
    if (!changed.meta.changes) return redirect(chooser + '?next=' + encodeURIComponent(next));
  } else await env.ACCOUNTS.prepare("UPDATE accounts SET home_later = NULL WHERE id = ? AND home_later IS NOT NULL").bind(account).run();
  const made = await prepareHome(env, account);
  if ('problem' in made) return choices(env, account, next, true, made.problem);
  const { home } = made;
  if (home.startsWith('/dashboard/recovery')) return redirect(home);
  const flow = crypto.randomUUID();
  const destination = new URL(home, url);
  if (toHome) {
    const homeFragment = new URLSearchParams({'access-setup': 'home'});
    if (method) homeFragment.set('method', method);
    destination.hash = homeFragment.toString();
    return redirect(destination.href);
  }
  const label = (await destinationLabel(env, account, next)) ?? 'Home';
  const fragment = new URLSearchParams({'access-setup':flow, to:label.slice(0, 100)});
  if (method) fragment.set('method', method);
  // A cross-site trip to Home can lose the temporary service cookie. Pass only an
  // encrypted, short-lived continuation; the target may include a private link key.
  // The service cookie is kept for Personal Homes bootstrapped before 6b4b6f83 (2026-12-05): a Home
  // runs the bundle published into its own log, and those first-run pages don't forward resume
  // until their owner takes a Home update. Drop the cookie (and the cookie read above) once no
  // Personal Home's published bundle predates 6b4b6f83.
  if (env.OAUTH_CONFIG_KEY || env.HOST_ATTESTATION_KEY) {
    fragment.set('resume', await sealHostConfigSecret(env, JSON.stringify([next, Date.now() + setupLifetimeSeconds * 1000]), resumeContext(account, flow)));
  }
  destination.hash = fragment.toString();
  return redirect(destination.href, `${cookiePrefix}${flow}=${saved}; ${cookieFlags}; Max-Age=${setupLifetimeSeconds}`);
}
