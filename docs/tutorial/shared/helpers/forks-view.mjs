// A small page-level fork UI: make an independent copy of this page (with its current data or
// clean) and download its blueprint. It is short: a name (filled in) and Fork; the other choices
// wait under Options with the same defaults, and the blueprint under Export…. Allocation stays with the caller's authenticated page
// provider; this view never receives credentials, private keys or the copy's data. A copy may be
// listed on this page (announced); the copies listed here show below. A copy of a public page may
// follow it: while the copy is open its owner's device takes this page's later public changes.
// Merging a copy back runs from an agent workspace (`tendril page merge`).
import { createBrowserPageForkProvider } from '@tendriller/core/browser-forks';
import { openPageStorage } from './page-storage.mjs';
import { browserProfileId } from './browser-profile.mjs';
import { adoptDesign, icon, toast } from '../ui/design.mjs';
import { pageApiBase } from './page-api.mjs';
import { useStyle } from '../ui/foundation.mjs';

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, unknown>} [properties]
 * @param {...(Node | string | null | undefined)} children
 * @returns {HTMLElementTagNameMap[K]}
 */
const element = (tag, properties = {}, ...children) => {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children.filter(child => child !== null && child !== undefined));
  return node;
};
const short = (/** @type {unknown} */ value) => `${String(value).slice(0, 12)}…${String(value).slice(-6)}`;
const actionId = () => `page-branch-${crypto.randomUUID()}`;
/**
 * @param {string} label
 * @param {() => unknown} run
 * @param {{ className?: string, iconName?: string }} [options]
 */
const button = (label, run, { className = 'ds-btn secondary sm', iconName } = {}) => {
  const node = element('button', { type: 'button', className }, iconName ? icon(iconName) : null, label);
  node.addEventListener('click', run); return node;
};
const STYLE = `
.bv [hidden],.bv[hidden]{display:none!important}
.bv,.bv *{box-sizing:border-box}
.bv{display:grid;gap:1.1rem;min-width:0}
.bv .bv-h{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.bv h3{margin:0;font-size:.95rem;font-weight:650;letter-spacing:-.01em;color:var(--ds-ink);display:flex;align-items:center;gap:.4rem}
.bv section{display:grid;gap:.6rem}
.bv .lineage{display:flex;gap:.75rem;align-items:center;padding:.85rem 1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.bv .lineage .bubble{display:grid;place-items:center;width:2.5rem;height:2.5rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));color:var(--ds-accent-ink);flex:none}
.bv .lineage b{display:block}.bv .lineage span{color:var(--ds-muted);font-size:.86rem}
.bv .page-fork{display:grid;gap:.75rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.bv .page-fork .field{display:grid;gap:.3rem}.bv .page-fork .field>label{font-size:.82rem;font-weight:650;color:var(--ds-muted)}
.bv .page-fork .hint{margin:0;font-size:.82rem;color:var(--ds-muted)}
.bv .page-fork .suggest{display:flex;gap:.35rem;flex-wrap:wrap}
.bv .page-fork .actions{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
.bv .page-fork details.options{display:grid;gap:.75rem}
.bv .page-fork details.options>summary{cursor:pointer;width:max-content;max-width:100%;font-size:.86rem;font-weight:650;color:var(--ds-muted)}
.bv .page-fork details.options>summary .chosen{font-weight:500;margin-left:.4rem}
.bv .page-fork details.options[open]>summary{margin-bottom:.75rem}
.bv .page-fork details.options>.field+.field{margin-top:.75rem}
.bv .blueprint{display:grid;gap:.6rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.bv .created{margin:0;padding:.7rem .85rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 8%,var(--ds-surface));border:1px solid color-mix(in srgb,var(--ds-accent) 30%,var(--ds-line))}
.bv .created:empty{display:none}
.bv .bv-status{margin:0;font-size:.86rem;color:var(--ds-muted)}.bv .bv-status:empty{display:none}
`;
/** @typedef {import('@tendriller/core/browser-forks').BrowserForkRequest} BrowserForkRequest */
/**
 * `forks.describe`, as far as the panel shows it.
 * @typedef {{ logId: string, parentLogId: string | null, canFollow?: boolean, follows?: boolean }} PageLineage
 */
/**
 * @typedef {object} PageForksOptions
 * @property {HTMLElement} root
 * @property {Pick<import('@tendriller/core/page-session').PageSession, 'extensions'> & Partial<Pick<import('@tendriller/core/page-session').PageSession, 'status' | 'onStatus'>>} session
 * @property {(import('@tendriller/core/browser-forks').BrowserForkConfiguration | import('./boot-fetch.mjs').PageConfiguration) & { privateLog?: boolean }} [configuration]
 * @property {(request: BrowserForkRequest) => Promise<{ page_url: string }>} [onFork]
 * @property {(options: { title: string, includePrivatePrograms: boolean }) => unknown} [onBlueprintExport]
 * @property {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>} [storage]
 */
/**
 * Mount a fork panel into an empty root; returns { refresh, close }.
 * `onFork({name,mode,starter,announce,keepParentWriters,requestId})` is an authenticated page allocation
 * provider. It must retain/retry the exact requestId and return {page_url,logId}.
 * Only a proven preparation rejection may set error.canStartAnotherCopy; an
 * uncertain or restored request always remains an exact retry in this panel.
 * @param {PageForksOptions} options
 */
export function mountPageForks({ root, session, configuration, onFork, onBlueprintExport, storage }) {
  const page_url = configuration?.page_url;
  onFork ??= configuration && page_url ? createBrowserPageForkProvider({ session, configuration: { ...configuration, page_url } }) : undefined;
  storage ??= configuration ? openPageStorage({ profileId: browserProfileId(configuration.applicationId) }).storage : undefined;
  adoptDesign(document, { page: false });
  useStyle('bv-style', STYLE);
  root.classList.add('bv');
  const title = element('h2', { textContent: 'Forks', className: 'bv-h' });
  const lineageTitle = element('b', { textContent: 'This page' }), lineageSub = element('span', { textContent: 'Looking up where it came from…' });
  const followNow = button('Get the original’s changes', () => void run(async () => {
    const result = /** @type {import('@tendriller/core/log-forks').FollowRound} */ (await session.extensions.call('forks.followParent', []));
    if (closed) return;
    if (!result.following) { status.textContent = 'This device did not make the copy, so it does not follow the original. Open the copy on the device that made it.'; return; }
    toast(result.imported ? `${result.imported} change${result.imported === 1 ? '' : 's'} taken from the original` : 'Up to date with the original');
    if (result.refused) created.textContent = `${result.refused} change${result.refused === 1 ? ' was' : 's were'} refused here: their authors may not write to this copy.`;
  }), { iconName: 'refresh' });
  followNow.hidden = true;
  const lineage = element('div', { className: 'lineage' }, element('span', { className: 'bubble' }, icon('branch')), element('div', {}, lineageTitle, lineageSub), followNow);
  const status = element('p', { role: 'status', className: 'bv-status' });
  const forkForm = element('form', { className: 'page-fork' });
  const prefix = root.id || `page-forks-${crypto.randomUUID()}`;
  const baseTitle = (document.title || 'this page').replace(/\s+[·|–-]\s+.*$/, '');
  // Filled in, so Fork works at once; the person may rename it first
  const defaultName = `${baseTitle} (my copy)`.slice(0, 100);
  const name = element('input', { id: `${prefix}-name`, required: true, maxLength: 100, value: defaultName, placeholder: 'For example: “Trying a new layout”', className: 'ds-input' });
  const description = element('input', { id: `${prefix}-description`, maxLength: 240, placeholder: 'Optional description of what you built or changed…', className: 'ds-input' });
  const suggest = element('div', { className: 'suggest', ariaLabel: 'Suggested names' }, ...[`${baseTitle} (my copy)`, `${baseTitle} — experiment`, `${baseTitle} — draft`].map(text =>
    element('button', { type: 'button', className: 'ds-chip', textContent: text, onclick: () => { name.value = text; name.focus(); } })));
  const starter = element('select', { id: `${prefix}-starter`, className: 'ds-input' },
    element('option', { value: 'state', textContent: 'Copy current data' }),
    element('option', { value: 'clean', textContent: 'Start clean (keep app and source)' }));
  // Offered on a public page once its lineage says so (`forks.describe` canFollow)
  const followOption = element('option', { value: 'follow', textContent: 'Copy current data and keep following this page', hidden: true, disabled: true });
  starter.append(followOption);
  /** @type {Record<string, string>} */
  const STARTER_HELP = {
    state: 'A copy is independent: later changes here do not reach it. It copies the data you can read.',
    clean: 'A clean copy keeps the app but starts without data, and goes on independently.',
    follow: 'The copy takes this page’s later changes while you have it open. Its own changes stay in the copy.',
  };
  const starterHelp = element('p', { id: `${prefix}-starter-help`, className: 'hint', textContent: STARTER_HELP.state });
  // A command the copy takes from this page counts only if its author may write in the copy
  const keepWriters = element('input', { id: `${prefix}-keep-writers`, type: 'checkbox' });
  const keepWritersField = element('div', { className: 'field', hidden: true }, element('label', { htmlFor: keepWriters.id }, keepWriters, ' Let this page’s writers write in the copy'),
    element('p', { className: 'hint', textContent: 'Without this, the copy takes only changes by people it lets write. Only this page’s owner can choose it.' }));
  starter.addEventListener('change', () => {
    starterHelp.textContent = STARTER_HELP[starter.value] ?? STARTER_HELP.state;
    keepWritersField.hidden = starter.value !== 'follow';
  });
  starter.setAttribute('aria-describedby', starterHelp.id);
  const isPublicParent = configuration?.privateLog === false;
  const publicFork = element('input', { id: `${prefix}-public-fork`, type: 'checkbox', checked: isPublicParent });
  const publicForkField = element('div', { className: 'field' },
    element('label', { htmlFor: publicFork.id }, publicFork, ' List as a public fork on this page'),
    element('p', { className: 'hint', textContent: 'Only public forks are listed. Visitors of this page can see its name, description, and open it right away. Uncheck for a private copy.' }));
  const publicWrite = element('input', { id: `${prefix}-public-write`, type: 'checkbox', checked: true });
  const publicWriteField = element('div', { className: 'field', hidden: !publicFork.checked, style: 'margin-left:1.35rem;padding-left:.75rem;border-left:2px solid var(--ds-line)' },
    element('label', { htmlFor: publicWrite.id }, publicWrite, ' Allow anonymous shared participation'),
    element('p', { className: 'hint', textContent: 'Visitors can type, draw, and run apps live together without signing in. Uncheck for read-only + private sandbox mode.' }));
  publicFork.addEventListener('change', () => {
    publicWriteField.hidden = !publicFork.checked;
  });
  const copiesList = element('ul', { className: 'copies' });
  const copies = element('section', { hidden: true }, element('h3', {}, icon('branch'), 'Public forks listed on this page'), copiesList);
  const create = element('button', { type: 'submit', className: 'ds-btn' }, icon('branch'), 'Fork');
  const created = element('p', { role: 'status', className: 'created' });
  const retained = element('p', { hidden: true, className: 'hint', textContent: 'This request’s choices are locked. Retry this copy to finish the same page, with the original target browser profile.' });
  const restart = button('Choose a different copy', () => void run(async () => {
    if (!request || !restartAllowed) return;
    storage?.removeItem('page-fork-pending');
    request = null; retryOnly = false; restartAllowed = false;
    created.textContent = 'The previously allocated page remains. Choose the options for a new copy.';
  }));
  const restartHelp = element('div', { hidden: true }, element('p', { className: 'hint',
    textContent: 'Preparation was rejected before a package was sent. You can choose a different copy. The allocated page remains; this does not delete it.' }), restart);
  // Everything but the name, collapsed: its summary says what Fork will do
  const chosen = element('span', { className: 'chosen' });
  const describeChoices = () => {
    const data = /** @type {Record<string, string>} */ ({ state: 'current data', clean: 'starts clean', follow: 'follows this page' })[starter.value] ?? 'current data';
    chosen.textContent = `· ${data} · ${publicFork.checked ? (publicWrite.checked ? 'listed, anyone can join in' : 'listed, read-only') : 'private'}`;
  };
  const options = element('details', { className: 'options' },
    element('summary', {}, 'Options', chosen),
    element('div', { className: 'field' }, element('span', { className: 'hint', textContent: 'Other names' }), suggest),
    element('div', { className: 'field' }, element('label', { htmlFor: description.id, textContent: 'Description (optional)' }), description),
    element('div', { className: 'field' }, element('label', { htmlFor: starter.id, textContent: 'Starting data' }), starter, starterHelp),
    keepWritersField,
    publicForkField,
    publicWriteField);
  for (const control of [starter, publicFork, publicWrite]) control.addEventListener('change', describeChoices);
  describeChoices();
  // The blueprint is an export, not part of forking: Export… shows it
  const exportToggle = button('Export…', () => {
    blueprint.hidden = !blueprint.hidden;
    exportToggle.setAttribute('aria-expanded', String(!blueprint.hidden));
    if (!blueprint.hidden) blueprint.scrollIntoView?.({ block: 'nearest' });
  }, { iconName: 'download', className: 'ds-btn secondary' });
  exportToggle.setAttribute('aria-expanded', 'false');
  forkForm.append(
    element('div', { className: 'field' }, element('label', { htmlFor: name.id, textContent: 'New page name' }), name),
    element('div', { className: 'actions' }, create, ...(onFork ? [exportToggle] : [])),
    options, retained, restartHelp, created);
  if (!onFork) {
    forkForm.hidden = true;
    created.textContent = 'Your workspace can fork this page with tendril page fork SOURCE NEW-SLUG.';
  }
  const sharePrivate = element('input', { id: `${prefix}-share-private`, type: 'checkbox' });
  const blueprint = element('section', { className: 'blueprint', hidden: true, id: `${prefix}-blueprint` }, element('h3', {}, 'Portable app blueprint'),
    element('p', { className: 'hint', textContent: 'Download the app programs and empty schemas. Application rows, history, and encryption keys are excluded.' }),
    element('label', { htmlFor: sharePrivate.id }, sharePrivate, ' Include private source and configuration'),
    element('p', { className: 'hint', textContent: 'Including private programs intentionally shares their source and configuration, which can contain secrets. Review the file before sharing it.' }));
  const exportBlueprint = onBlueprintExport ?? (session.extensions?.call
    ? (/** @type {{ title: string, includePrivatePrograms: boolean }} */ options) => session.extensions.call('page.blueprint.export', [options]) : null);
  exportToggle.hidden = !exportBlueprint;
  exportToggle.setAttribute('aria-controls', blueprint.id);
  blueprint.append(button('Download blueprint', () => void run(async () => {
    if (!exportBlueprint) return;
    const value = await exportBlueprint({ title: baseTitle, includePrivatePrograms: sharePrivate.checked });
    const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
    const link = element('a', { href: url, download: `${baseTitle.replace(/[^A-Za-z0-9_-]+/gu, '-').slice(0, 80) || 'page'}-blueprint.json` });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    toast('Blueprint downloaded');
  })));
  root.replaceChildren(title, lineage,
    element('section', {}, element('h3', {}, icon('plus'), 'Make your own copy'), forkForm, ...(!onFork ? [created, element('div', {}, exportToggle)] : [])),
    blueprint, copies, status);
  let closed = false, busy = false, retryOnly = false, restartAllowed = false;
  /** @type {BrowserForkRequest | null} */
  let request = null;
  /** @type {PageLineage | null} */
  let known = null;
  try {
    request = JSON.parse(storage?.getItem('page-fork-pending') ?? 'null');
    if (request) {
      retryOnly = true;
      created.textContent = 'A fork request is retained on this device. Retry to finish that exact page.';
    }
  } catch { status.textContent = 'This browser cannot restore its retained fork request. Check local storage before starting another fork.'; }
  const setBusy = (/** @type {boolean} */ value) => {
    busy = value;
    if (request) {
      name.value = request.name; description.value = request.description ?? ''; starter.value = ['clean', 'follow'].includes(request.starter ?? '') ? /** @type {string} */ (request.starter) : 'state';
      publicFork.checked = request.announce === true && request.publicRead === true;
      publicWrite.checked = request.publicWrite !== false;
      publicWriteField.hidden = !publicFork.checked;
      keepWriters.checked = request.keepParentWriters === true; keepWritersField.hidden = request.starter !== 'follow';
      starterHelp.textContent = STARTER_HELP[starter.value] ?? STARTER_HELP.state;
      describeChoices();
    }
    for (const control of [name, description, starter, publicFork, publicWrite, keepWriters, ...suggest.querySelectorAll('button')]) control.dataset.fixed = String(Boolean(request));
    create.replaceChildren(icon('branch'), request ? 'Retry this copy' : 'Fork');
    retained.hidden = !request;
    restartHelp.hidden = !request || !restartAllowed;
    for (const control of /** @type {NodeListOf<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>} */ (root.querySelectorAll('button,input,select'))) control.disabled = value || control.dataset.fixed === 'true';
  };
  setBusy(false);
  const run = async (/** @type {() => unknown} */ task) => {
    if (busy || closed) return;
    setBusy(true); status.textContent = 'Working…';
    try { await task(); if (!closed) status.textContent = ''; }
    catch (error) { if (!closed) status.textContent = /** @type {{ message?: string }} */ (error).message ?? String(error); }
    finally { if (!closed) setBusy(false); }
  };
  forkForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!onFork || (!request && !name.value.trim())) return;
    void run(async () => {
      // A failed/uncertain reply keeps this request and its original reviewed
      // fields. Retrying cannot mint a second page from changed controls.
      const follows = starter.value === 'follow';
      const desc = description.value.trim().slice(0, 240);
      const isPublicFork = publicFork.checked;
      request ??= {
        requestId: actionId(),
        name: name.value.trim(),
        ...(desc ? { description: desc } : {}),
        mode: follows ? 'open' : 'closed',
        starter: /** @type {BrowserForkRequest['starter']} */ (starter.value),
        announce: isPublicFork,
        ...(isPublicFork ? { publicRead: true } : {}),
        ...(isPublicFork && publicWrite.checked ? { publicWrite: true } : {}),
        keepParentWriters: follows && keepWriters.checked,
      };
      const sent = request;
      storage?.setItem('page-fork-pending', JSON.stringify(sent));
      const alreadyUncertain = retryOnly;
      retryOnly = true; restartAllowed = false; setBusy(true);
      let result;
      try { result = await onFork(sent); }
      catch (error) {
        if (!alreadyUncertain && /** @type {{ canStartAnotherCopy?: unknown } | null | undefined} */ (error)?.canStartAnotherCopy === true) { retryOnly = false; restartAllowed = true; }
        throw error;
      }
      const url = new URL(result.page_url);
      if (!['https:', 'http:'].includes(url.protocol)) throw Error('The page provider returned an invalid page URL.');
      if (closed) return;
      created.replaceChildren('Your copy is ready. ', element('a', { href: url.href, textContent: 'Open your fork' }));
      toast('Your copy is ready');
      storage?.removeItem('page-fork-pending');
      request = null; retryOnly = false; restartAllowed = false;
      await refresh();
    });
  });
  /** @type {Promise<void> | null} */
  let inFlight = null;
  let copiesLoaded = false;
  /** @returns {Promise<void>} */
  async function refresh({ includeCopies = true } = {}) {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const current = /** @type {PageLineage} */ (await session.extensions.call('forks.describe', []));
      if (closed) return;
      known = current;
      // The text stays one line for scripts that read it ("Original page · …" / "Copy of …").
      lineage.dataset.text = current.parentLogId
        ? `Copy of ${short(current.parentLogId)} · ${current.follows ? 'Follows it' : 'Independent'}`
        : `Original page · ${short(current.logId)}`;
      lineageTitle.textContent = current.parentLogId ? 'A copy of another page' : 'The original page';
      lineageSub.textContent = lineage.dataset.text;
      followNow.hidden = current.follows !== true;
      followOption.hidden = followOption.disabled = current.canFollow !== true;
      if (followOption.disabled && starter.value === 'follow' && !request) { starter.value = 'state'; starterHelp.textContent = STARTER_HELP.state; keepWritersField.hidden = true; describeChoices(); }
      if (includeCopies || !copiesLoaded) await listCopies();
    })();
    try { return await inFlight; } finally { inFlight = null; }
  }
  async function listCopies() {
    if (!configuration?.page_url) return;
    const res = await fetch(new URL('_tendril/forks', pageApiBase(configuration)), { credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
    /** @typedef {{ publicRead?: unknown, origin?: unknown, name?: unknown, description?: unknown }} ListedFork */
    const listed = res?.ok ? /** @type {{ forks?: unknown } | null} */ (await res.json().catch(() => null))?.forks : null;
    if (closed || !Array.isArray(listed)) return;
    const publicCopies = /** @type {ListedFork[]} */ (listed).filter(fork => fork.publicRead === true);
    copiesLoaded = true;
    copiesList.replaceChildren(...publicCopies.map(fork => {
      let href = null;
      try { const url = new URL(String(fork.origin)); if (url.protocol === 'https:' || url.protocol === 'http:') href = url.href; } catch {}
      const titleEl = href ? element('a', { href, textContent: String(fork.name), rel: 'noopener', target: '_blank' }) : element('strong', { textContent: String(fork.name) });
      const tag = element('span', { className: 'ds-chip', textContent: 'public', style: 'margin-left:.4rem;font-size:.72rem' });
      const descEl = fork.description ? element('div', { className: 'hint', textContent: String(fork.description), style: 'margin-top:.15rem' }) : null;
      return element('li', {}, titleEl, tag, descEl);
    }));
    copies.hidden = publicCopies.length === 0;
  }
  const details = root.closest?.('details') ?? null;
  const visible = () => (!details || details.open) && !root.closest?.('[hidden]');
  const triggerRefresh = (/** @type {{ includeCopies?: boolean } | undefined} */ options = undefined) => { if (!busy && !closed && visible()) void refresh(options).catch(error => {
    if (closed) return;
    lineageSub.textContent = 'Where this page came from isn’t available right now.';
    status.textContent = `Couldn’t load this page’s lineage: ${/** @type {Error} */ (error).message}`;
  }); };
  const statusKeyOf = (/** @type {Partial<import('@tendriller/core/page-session').PageSession['status']> | undefined} */ s) => s ? `${s.phase ?? ''}|${Boolean(s.canAuthor)}|${Boolean(s.online)}` : '';
  let lastStatusKey = statusKeyOf(session.status), wasOnline = Boolean(session.status?.online);
  const stop = session.onStatus?.(next => {
    const key = statusKeyOf(next), online = Boolean(next?.online);
    const reconnected = !wasOnline && online;
    wasOnline = online;
    if (!busy && visible() && (!known || key !== lastStatusKey)) {
      lastStatusKey = key;
      void refresh({ includeCopies: reconnected || !copiesLoaded }).catch(() => {});
    }
  }) ?? (() => {});
  const onToggle = () => { if (details?.open) triggerRefresh(); };
  details?.addEventListener('toggle', onToggle);
  if (visible()) triggerRefresh();
  return { refresh, get state() { return known; }, close() { closed = true; stop(); details?.removeEventListener('toggle', onToggle); root.replaceChildren(); } };
}
