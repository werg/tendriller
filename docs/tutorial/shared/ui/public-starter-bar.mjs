// Try-Before-You-Fork bar, Ephemeral 24h "Keep" banner, and In-Browser Source Inspector.
// Works on any public read-only starter (`openRead && !openWrite`), any live public page,
// and any hosted ephemeral fork (`configuration.expiresAt`).
import { branded } from '../helpers/brand.mjs';
import { createBrowserPageForkProvider } from '@tendriller/core/browser-forks';
import { createSourceRepo } from '@tendriller/core/source';
import { pageApiBase } from '../helpers/page-api.mjs';
import { useStyle } from './foundation.mjs';

const escapeHtml = value => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

function formatRemaining(expiresAt) {
  const ms = Math.max(0, Number(expiresAt) - Date.now());
  const hours = Math.floor(ms / 3_600_000);
  const mins = Math.max(1, Math.floor((ms % 3_600_000) / 60_000));
  return hours >= 1 ? `${hours}h ${mins}m left` : `${mins}m left`;
}

/**
 * Mounts the starter / ephemeral-fork / source-inspector bar into `container`.
 *
 * - On an ephemeral hosted fork (`configuration.expiresAt`): shows countdown + "Keep this Tendril" button
 *   (the page lifecycle's `keep` action: the page becomes resident in the slot it already holds).
 * - On a public read-only starter (`openRead && !openWrite`): offers instant "Try locally" (real local in-memory fork),
 *   "Try with my agent (24h)" (real hosted ephemeral fork), "Fork to my Tendriller" (starter: state / clean),
 *   and "Inspect source" (in-browser viewer over the page's verified Git source repository).
 * - On a public open-write page: offers a clean "Fork my own copy" + "Inspect source" action.
 * - On a public page with a source repository: also "Use this app", a new private page that builds on
 *   this one instead of copying it (`_tendril/use`; a `config` in this page's address goes with it).
 * @param {{ container?: any, session?: any, configuration?: PageConfiguration, openRead?: boolean, openWrite?: boolean, onStartLocalSandbox?: any, hasLocalSandboxEdits?: (...args: any[]) => any, onFork?: any, serviceOrigin?: any, pageId?: any }} [options]
 */
export function mountPublicStarterBar({
  container = document.body,
  session,
  configuration = /** @type {PageConfiguration} */ ({}),
  openRead = false,
  openWrite = false,
  onStartLocalSandbox = null,
  hasLocalSandboxEdits = () => false,
  onFork = null,
  serviceOrigin = configuration.serviceOrigin ?? '',
  pageId = configuration.pageId ?? '',
} = {}) {
  let expiresAt = Number.isFinite(configuration.expiresAt) ? configuration.expiresAt : null;
  const isEphemeral = expiresAt !== null && expiresAt > 0;
  const pageEndpoint = configuration.page_url ? new URL('_tendril/', pageApiBase(configuration)) : null;
  const forkPage = pageEndpoint && session?.extensions?.call ? createBrowserPageForkProvider({ session, configuration: /** @type {import('@tendriller/core/browser-forks').BrowserForkConfiguration} */ (configuration) }) : null;
  if (!openRead && !isEphemeral) return { unmount() {} };
  // The page log's content reads source blobs from the device or the log service, which the
  // repository verifies against their Git SHAs
  const repo = session?.content ? createSourceRepo(session) : null;

  useStyle(null, null);
  const host = document.createElement('aside');
  host.className = 'tendril-starter-bar';
  host.setAttribute('aria-label', isEphemeral ? branded('Temporary Tendril controls') : branded('Public Tendril starter controls'));
  host.style.cssText = [
    'position:sticky', 'top:0', 'z-index:999', 'display:flex', 'flex-wrap:wrap', 'align-items:center',
    'justify-content:space-between', 'gap:8px', 'padding:8px 14px', 'font:13px/1.4 var(--ds-font)',
    'background:var(--ds-surface)', 'color:var(--ds-ink)', 'border-bottom:1px solid var(--ds-line)',
  ].join(';');

  const btnStyle = (primary = false) => [
    'cursor:pointer', 'border-radius:var(--ds-r-sm)', 'padding:5px 11px', 'font:560 12.5px/1.3 var(--ds-font)',
    primary ? 'background:var(--ds-accent);color:var(--ds-on-accent);border:none' : 'background:var(--ds-surface-2);color:var(--ds-ink);border:1px solid var(--ds-line-strong)',
  ].join(';');

  let sandboxActive = false;
  let drawer = null;
  let dialog = null;
  let onKeydown = null;
  let countdownTimer = null;

  const closeOverlays = () => {
    if (onKeydown) { document.removeEventListener('keydown', onKeydown); onKeydown = null; }
    drawer?.remove(); drawer = null;
    dialog?.remove(); dialog = null;
  };
  const bindEscape = () => {
    if (onKeydown) document.removeEventListener('keydown', onKeydown);
    onKeydown = event => { if (event.key === 'Escape') { closeOverlays(); event.preventDefault(); } };
    document.addEventListener('keydown', onKeydown);
  };

  async function openSourceInspector() {
    closeOverlays();
    let listed = null;
    try { listed = repo ? await repo.tree(undefined, { limit: 2000 }) : null; } catch { listed = null; }
    drawer = document.createElement('section');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-label', branded('Tendril source inspector'));
    drawer.style.cssText = [
      'position:fixed', 'inset:16px', 'z-index:2147483000', 'background:var(--ds-surface)', 'color:var(--ds-ink)',
      'border:1px solid var(--ds-line)', 'border-radius:var(--ds-r-lg)', 'display:grid', 'grid-template-rows:auto 1fr',
      'overflow:hidden', 'box-shadow:var(--ds-shadow-lg)', 'font:13px/1.5 var(--ds-mono)',
    ].join(';');
    const files = listed?.files ?? [];
    const narrow = typeof window !== 'undefined' && window.innerWidth < 640;
    drawer.innerHTML = `
      <header style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid var(--ds-line);font-family:var(--ds-font)">
        <div><strong>Self-Hosted Source</strong> ${listed?.commitSha ? `<span style="opacity:.7">commit ${escapeHtml(listed.commitSha.slice(0, 10))} · ${files.length}${listed.cursor ? '+' : ''} files</span>` : '<span style="opacity:.7">No source commits yet</span>'}</div>
        <button type="button" data-close style="${btnStyle(false)}">Close</button>
      </header>
      <div style="display:grid;${narrow ? 'grid-template-rows:minmax(100px,36%) 1fr' : 'grid-template-columns:minmax(150px,220px) 1fr'};min-height:0">
        <nav data-list style="overflow:auto;${narrow ? 'border-bottom:1px solid var(--ds-line)' : 'border-right:1px solid var(--ds-line)'};padding:8px"></nav>
        <pre data-code style="margin:0;padding:14px;overflow:auto;white-space:pre-wrap;word-break:break-word">Select a file to inspect.</pre>
      </div>
    `;
    drawer.querySelector('[data-close]').addEventListener('click', closeOverlays);
    bindEscape();
    const nav = drawer.querySelector('[data-list]');
    const pre = drawer.querySelector('[data-code]');
    const decoder = new TextDecoder();
    for (const file of files) {
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = `${file.path} (${file.bytes} B)`;
      item.style.cssText = 'display:block;width:100%;text-align:left;background:transparent;color:var(--ds-muted);border:none;padding:5px 6px;border-radius:4px;cursor:pointer;font:12px/1.4 var(--ds-mono)';
      item.addEventListener('click', async () => {
        pre.textContent = 'Loading...';
        try {
          pre.textContent = decoder.decode((await repo.read(listed.commitSha, file.path)).bytes);
        } catch (err) {
          pre.textContent = `Could not read ${file.path}: ${err.message}`;
        }
      });
      nav.appendChild(item);
    }
    document.body.appendChild(drawer);
  }

  async function dispatchPublicFork({ name, starter, lifetime, keepLocalEdits }) {
    if (typeof onFork === 'function') {
      return onFork({ name, starter, lifetime, keepLocalEdits });
    }
    if (forkPage) {
      return forkPage({ requestId: crypto.randomUUID(), name: name || branded('My Tendril'),
        mode: 'closed', announce: false, keepParentWriters: false, starter, lifetime });
    }
    const base = serviceOrigin || window.location.origin;
    const url = new URL('/fork', base);
    if (pageId) url.searchParams.set('from', pageId);
    if (lifetime === 'ephemeral') url.searchParams.set('lifetime', 'ephemeral');
    if (name) url.searchParams.set('name', name);
    window.open(url.toString(), '_blank', 'noopener');
  }

  function openForkDialog({ ephemeralDefault = false } = {}) {
    closeOverlays();
    const hasEdits = Boolean(onFork && sandboxActive && hasLocalSandboxEdits());
    const canTransferState = Boolean(forkPage || onFork);
    dialog = document.createElement('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', ephemeralDefault ? 'Try in a temporary fork' : branded('Fork this Tendril'));
    dialog.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483000', 'background:rgba(2,6,23,0.65)', 'display:grid',
      'place-items:center', 'padding:16px', 'font:14px/1.5 var(--ds-font)',
    ].join(';');
    dialog.addEventListener('click', event => { if (event.target === dialog) closeOverlays(); });
    bindEscape();
    dialog.innerHTML = `
      <form style="background:var(--ds-surface);color:var(--ds-ink);border:1px solid var(--ds-line);border-radius:12px;max-width:460px;width:100%;padding:18px;display:grid;gap:12px">
        <h2 style="margin:0;font-size:17px">${ephemeralDefault ? branded('Try in your own 24h Tendril') : branded('Fork to my Tendriller')}</h2>
        <p style="margin:0;font-size:13px;color:var(--ds-muted)">${canTransferState ? branded('Create your own Tendril from this page.') : branded('Copy the published app into a new Tendril.')}</p>
        <label style="display:grid;gap:4px;font-size:13px">
          <span>Name</span>
          <input name="name" value="${escapeHtml(document.title || branded('My Tendril'))}" maxlength="80" style="padding:7px 9px;border-radius:var(--ds-r-sm);border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);font:inherit">
        </label>
        ${canTransferState ? `<fieldset style="border:1px solid var(--ds-line);border-radius:8px;padding:10px;display:grid;gap:6px;font-size:13px">
          <legend style="padding:0 6px;color:var(--ds-faint)">Starting state</legend>
          <label><input type="radio" name="starter" value="state" checked> <strong>Start with sample data</strong> — copy current starter data &amp; source</label>
          <label><input type="radio" name="starter" value="clean"> <strong>Clean start</strong> — keep the source and reducer bindings, reset application state</label>
        </fieldset>` : ''}
        <p data-error role="status" hidden></p>
        <label data-ephemeral-wrap style="font-size:13px"><input type="checkbox" name="ephemeral" ${ephemeralDefault ? 'checked' : ''}> Temporary 24h tryout (auto-expires unless you click Keep) <span data-ephemeral-note style="color:var(--ds-faint)"></span></label>
        ${hasEdits ? '<label style="font-size:13px"><input type="checkbox" name="keepLocalEdits" checked> Keep the changes I just tried in this tab</label>' : ''}
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
          <button type="button" data-cancel style="${btnStyle(false)}">Cancel</button>
          <button type="submit" style="${btnStyle(true)}">${ephemeralDefault ? 'Start 24h Tryout' : branded('Fork Tendril')}</button>
        </div>
      </form>
    `;
    dialog.querySelector('[data-cancel]').addEventListener('click', closeOverlays);
    dialog.querySelector('form').addEventListener('submit', async event => {
      event.preventDefault();
      const fd = new FormData(event.currentTarget);
      const form = event.currentTarget;
      const button = form.querySelector('[type=submit]');
      button.disabled = true;
      try {
        const starter = String(fd.get('starter') ?? 'state');
        await dispatchPublicFork({
          name: String(fd.get('name') ?? '').trim(),
          starter,
          lifetime: fd.get('ephemeral') !== null ? 'ephemeral' : 'ad_hoc',
          keepLocalEdits: fd.get('keepLocalEdits') !== null,
        });
        closeOverlays();
      } catch (error) {
        const status = form.querySelector('[data-error]');
        status.hidden = false;
        status.textContent = error.message;
        if (error.code === 'account_sign_in_required' && pageId && serviceOrigin) {
          const signIn = document.createElement('a');
          signIn.href = new URL(`/auth/page?tendril=${encodeURIComponent(pageId)}&bare=1`, serviceOrigin).href;
          signIn.textContent = 'Sign in';
          status.append(' ', signIn);
        }
        button.disabled = false;
      }
    });
    document.body.appendChild(dialog);
  }

  function render() {
    if (expiresAt !== null) {
      host.innerHTML = `
        <span><strong>Temporary Tryout Fork</strong> · ${escapeHtml(formatRemaining(expiresAt))} · Private &amp; agent-ready</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" data-inspect style="${btnStyle(false)}">Inspect source</button>
          <button type="button" data-keep style="${btnStyle(true)}">${branded('Keep this Tendril')}</button>
        </div>
      `;
      host.querySelector('[data-inspect]')?.addEventListener('click', openSourceInspector);
      host.querySelector('[data-keep]')?.addEventListener('click', async e => {
        const btn = /** @type {HTMLButtonElement} */ (e.currentTarget);
        btn.disabled = true;
        btn.textContent = 'Keeping...';
        try {
          const keepUrl = pageEndpoint
            ? new URL('lifecycle/keep', pageEndpoint)
            : new URL('_tendril/lifecycle/keep', window.tendril?.identity?.base ?? location.href);
          const res = await fetch(keepUrl, { method: 'POST', credentials: 'same-origin' });
          if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `HTTP ${res.status}`);
          host.innerHTML = branded('<span><strong>Kept!</strong> This Tendril is now permanent in your account.</span>');
          setTimeout(() => host.remove(), 4000);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = `Retry Keep (${err.message})`;
        }
      });
      return;
    }

    const label = openWrite
      ? branded('Public shared Tendril · Everyone here collaborates live')
      : sandboxActive
        ? 'Trying locally · Edits stay in this browser tab until you fork'
        : branded('Public starter Tendril · Try it or fork your own private copy');

    host.innerHTML = `
      <span>${escapeHtml(label)}</span>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        ${!openWrite && !sandboxActive && onStartLocalSandbox ? `<button type="button" data-try-local style="${btnStyle(false)}">Try locally</button>` : ''}
        ${!openWrite ? `<button type="button" data-try-hosted style="${btnStyle(false)}">Try with agent (24h)</button>` : ''}
        <button type="button" data-inspect style="${btnStyle(false)}">Inspect source</button>
        <button type="button" data-use hidden style="${btnStyle(false)}">Use this app</button>
        <button type="button" data-fork style="${btnStyle(true)}">${openWrite ? 'Fork my own copy' : branded('Fork to my Tendriller')}</button>
      </div>
    `;
    host.querySelector('[data-try-local]')?.addEventListener('click', async () => {
      await onStartLocalSandbox?.();
      sandboxActive = true;
      render();
    });
    host.querySelector('[data-try-hosted]')?.addEventListener('click', () => openForkDialog({ ephemeralDefault: true }));
    host.querySelector('[data-inspect]')?.addEventListener('click', openSourceInspector);
    const use = host.querySelector('[data-use]');
    use?.addEventListener('click', () => {
      const url = new URL('use', /** @type {URL} */ (pageEndpoint)), config = new URLSearchParams(location.search).get('config');
      if (config) url.searchParams.set('config', config);
      window.open(url.href, '_blank', 'noopener');
    });
    // Only a page with source can be built on
    if (use && pageEndpoint && repo) void repo.isInitialized().then(ready => { use.hidden = !ready; }, () => {});
    host.querySelector('[data-fork]')?.addEventListener('click', () => openForkDialog({ ephemeralDefault: false }));
  }

  render();
  if (expiresAt !== null) {
    countdownTimer = setInterval(() => {
      if (expiresAt === null) { clearInterval(countdownTimer); countdownTimer = null; return; }
      const span = host.querySelector('span');
      if (span && span.textContent?.includes('Temporary Tryout Fork')) {
        span.innerHTML = `<strong>Temporary Tryout Fork</strong> · ${escapeHtml(formatRemaining(expiresAt))} · Private &amp; agent-ready`;
      }
    }, 60_000);
  }
  if (isEphemeral && pageEndpoint) {
    void fetch(new URL('lifecycle', pageEndpoint), { credentials: 'same-origin', cache: 'no-store' }).then(async response => {
      if (!response.ok) return;
      const current = await response.json();
      if (current.expiresAt === null) { expiresAt = null; if (openRead) render(); else host.remove(); }
    }).catch(() => {});
  }
  if (container.firstChild) container.insertBefore(host, container.firstChild);
  else container.appendChild(host);

  return {
    unmount() {
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
      closeOverlays();
      host.remove();
    },
  };
}
