import { accessFeedback } from '@tendriller/kit/helpers/access-feedback';
import { mountHomeAuthority } from '@tendriller/kit/helpers/home-authority';
import { configureHomeAuthority, approveHomeDevice } from '@tendriller/kit/helpers/home-setup';
import { mountTeamDeviceGrantHelper } from '@tendriller/kit/helpers/team-access';
import { attachHomeSharingResponder, prepareHomeBridge } from '@tendriller/core/home-sharing';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createSourceRepo } from '@tendriller/core/source';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { openHomeRecoveryDialog } from '@tendriller/kit/helpers/home-recovery';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { mountPageBranches } from '@tendriller/kit/helpers/branches-view';
import { mountDiagnosticsPanel } from '@tendriller/kit/helpers/diagnostics-panel';
import { attachHomeUnlockResponder } from '@tendriller/kit/helpers/home-unlock';
import { mountRecoveryPanel } from '@tendriller/kit/ui/recovery-panel';
import { mountBootRollbackPrompt, mountRollbackControl, mountUpstreamUpdateBanner } from '@tendriller/kit/helpers/upstream-upgrade';
import {
  adoptDesign, mountAppShell, mountSheet, mountCollection, mountFieldEditor, localSuggestions,
  badge, copyButton, confirmInPlace, toast, whatsThis, el, icon,
} from '@tendriller/kit/ui/design';

// The fragment carries only a continuation ID. The original claim stays on the service origin.
const setupFragment = /^#access-setup=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.exec(location.hash);
let setupFlow = setupFragment?.[1];
try {
  if (setupFlow) sessionStorage.setItem('home-setup-flow', setupFlow);
  else setupFlow = sessionStorage.getItem('home-setup-flow');
} catch { /* The fragment also works when session storage is disabled. */ }
let setupPrompted = false;
adoptDesign(document);

let session = null;
let responder = null;
let configuration = null;
let pageStorage = null;
let scopeParam = 'account';
let admissionState = null;
let cachedLinks = [];
let cachedFolders = [];
let cachedTemplates = [];
let enrolledChildren = [];
let stewardState = null;
let accountOverview = null;
let teamOverview = null;
let billingData = null;
let domainsData = null;
let connectionsData = null;
let mergedPages = [];
let activeTab = 'pages';
let activePagesCursor = null;
let archivedPagesCursor = null;
let upstreamBanner = null;
let rollbackControl = null;

// Eagerly mounted Devices & Access and Native Authority hosts so #invite=, #admit=, and
// controller governance stay neatly inside systemSheet instead of appending raw cards to body.
const eagerDevicesHost = el('div');
const eagerAuthorityHost = el('div');
let eagerDevicesHandle = null;
let latestDiagnosticsStatus = null;
let activeDiagnosticsHandle = null;

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1073741824) return `${(v / 1048576).toFixed(1)} MB`;
  return `${(v / 1073741824).toFixed(2)} GB`;
}

function fmtHours(ms) {
  const h = (Number(ms) || 0) / 3_600_000;
  return h < 1 ? `${Math.round((Number(ms) || 0) / 60_000)}m` : `${h.toFixed(1)}h`;
}

function fmtDollars(cents) {
  return `$${((Number(cents) || 0) / 100).toFixed(2)}`;
}

function isSemanticPageSubdomain(subdomain, tendrilId) {
  if (typeof subdomain !== 'string' || typeof tendrilId !== 'string' || !/^[a-z2-7]{12}$/u.test(tendrilId)) return false;
  const suffix = `-${tendrilId.slice(0, 4)}`;
  return subdomain.endsWith(suffix) && subdomain.length >= suffix.length + 2;
}

function isSubdomainPaused(accountPage) {
  const s = accountPage?.summary;
  if (!s?.subdomain) return false;
  if (typeof s.subdomain_paused === 'boolean') return s.subdomain_paused;
  if (s.subdomain_semantic === true || isSemanticPageSubdomain(s.subdomain, accountPage?.id)) return false;
  return accountOverview?.account?.subdomainAllowed === false;
}

function effectivePageUrl(accountPage, fallbackUrl = '') {
  const s = accountPage?.summary;
  if (!s) return fallbackUrl;
  if (isSubdomainPaused(accountPage)) {
    return s.fallback_bare_url || s.fallback_page_url || s.bare_url || s.page_url || fallbackUrl;
  }
  return s.bare_url || s.page_url || fallbackUrl;
}

function effectiveOpenUrl(accountPage, fallbackUrl = '') {
  const s = accountPage?.summary;
  if (!s) return fallbackUrl;
  if (isSubdomainPaused(accountPage)) {
    return s.fallback_page_url || s.fallback_bare_url || s.open_url || s.bare_url || fallbackUrl;
  }
  return s.open_url || s.bare_url || s.page_url || fallbackUrl;
}

function openPageDirect(item) {
  const dest = item.openUrl || item.url;
  if (!dest || dest === '#') {
    pageSheet.open(item.id);
    return;
  }
  if (responder && item.log_id) {
    responder.openPage(item.url, { logId: item.log_id });
  } else if (responder) {
    responder.openPage(dest);
  } else {
    window.open(dest, '_blank', 'noopener');
  }
}

function serviceOriginUrl() {
  const raw = String(accountOverview?.serviceOrigin || configuration?.serviceOrigin || '').trim().replace(/\/+$/u, '');
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch { return ''; }
}

const AVATAR_PALETTE = [
  ['#1f8c5e', '#145c3f'], ['#e07a45', '#b4542a'], ['#3a7bd5', '#24569e'], ['#8b5cf6', '#6334c9'],
  ['#d4a017', '#9c7208'], ['#d6456b', '#a12a4b'], ['#0f9fa6', '#0a6f74'], ['#5b6b2f', '#3c4a1a'],
];
function pageCardFallback(item) {
  if (item.isCurrentHome) return icon('home');
  const seed = String(item.id || item.title || 'T');
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const [a, b] = AVATAR_PALETTE[h % AVATAR_PALETTE.length];
  const letter = ([...String(item.title || 'T').trim()][0] || 'T').toUpperCase();
  return el('span.home-avatar', { style: `--av1:${a};--av2:${b}` }, letter);
}
// Account icon URLs are service-root capabilities. Resolve them against the service,
// since Home runs on its own page origin; never interpret an image URL as an emoji.
function pageCardIcon(item) {
  if (item.isCurrentHome) return icon('home');
  const raw = item.accountPage?.summary?.icon_url;
  if (!raw) return pageCardFallback(item);
  const baseOrigin = serviceOriginUrl();
  let url;
  try { url = new URL(raw, baseOrigin || undefined); } catch { return pageCardFallback(item); }
  if (!['https:', 'http:'].includes(url.protocol)) return pageCardFallback(item);
  return el('img.home-avatar-img', {
    src: url.href,
    alt: '',
    width: 32,
    height: 32,
    loading: 'lazy',
    referrerpolicy: 'no-referrer',
    onerror: event => event.currentTarget.replaceWith(pageCardFallback(item)),
  });
}

const addButton = el('button.ds-btn.sm', {
  type: 'button',
  onclick: () => addSheet.open('new'),
}, icon('plus'), el('span', 'Build or link'));

const personalHomeLink = el('a.ds-btn.secondary.sm', {
  href: '#',
  hidden: true,
}, icon('chevron'), el('span', 'Personal Home'));

const siteHomeLink = el('a.home-site-pill', {
  href: '#',
  hidden: true,
  target: '_blank',
  rel: 'noopener',
  dataset: { action: 'tendriller-homepage' },
}, el('span', 'Tendriller.dev'), icon('external'));

// Light / dark theme toggle matching server/src/accounts/ui.ts
const themeMq = window.matchMedia?.('(prefers-color-scheme: dark)');
const effectiveTheme = () => {
  const t = document.documentElement.dataset.theme;
  return t === 'dark' || t === 'light' ? t : (themeMq?.matches ? 'dark' : 'light');
};
const themeToggleBtn = el('button.home-theme-toggle', {
  type: 'button',
  'aria-label': 'Toggle color theme',
  title: 'Switch light / dark theme',
  onclick: () => {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('tendriller-theme', next); } catch {}
    syncThemeToggle();
  },
});
function syncThemeToggle() {
  const dark = effectiveTheme() === 'dark';
  themeToggleBtn.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
  themeToggleBtn.setAttribute('title', dark ? 'Switch to light mode' : 'Switch to dark mode');
  themeToggleBtn.setAttribute('aria-pressed', String(dark));
  themeToggleBtn.replaceChildren(icon(dark ? 'sun' : 'moon'));
}
syncThemeToggle();
themeMq?.addEventListener?.('change', () => { if (!document.documentElement.dataset.theme) syncThemeToggle(); });

function buildShellMenu(origin) {
  const items = [
    { section: 'This Home' },
    { label: 'Devices & access', hint: 'Invite people, add your phone, passkeys', icon: 'devices', run: () => systemSheet.open('devices') },
    { label: 'Page forks & lineage', hint: 'Fork or inspect branch history', icon: 'branch', run: () => systemSheet.open('branches') },
  ];
  if (origin) {
    items.push(
      '-',
      { section: 'Tendriller' },
      { label: 'Tendriller homepage', hint: 'About Tendriller & overview', icon: 'external', href: `${origin}/` },
      { label: 'Pricing & plans', hint: 'Compare Free, Pro & Team', icon: 'sliders', href: `${origin}/pricing` },
      { label: 'Platform guides', hint: 'Connect Claude, Codex & more', icon: 'sparkles', href: `${origin}/agents` },
      { label: 'Service status', icon: 'pulse', href: `${origin}/status` },
    );
  }
  items.push(
    '-',
    { section: 'Behind the scenes' },
    { label: 'Diagnostics', icon: 'pulse', run: () => systemSheet.open('diagnostics') },
  );
  return items;
}

const shell = mountAppShell(document.body, {
  icon: 'home',
  title: document.title || 'My Home',
  subtitle: 'Connecting…',
  actions: [siteHomeLink, personalHomeLink, themeToggleBtn, addButton],
  menu: buildShellMenu(''),
});

const systemTitles = { devices: 'Devices & access', authority: 'Access to connected pages', branches: 'Page forks & lineage', diagnostics: 'Diagnostics' };
const systemSheet = mountSheet({
  path: '/system',
  title: id => systemTitles[id] || 'Home settings',
  render(id, body) {
    if (!session) {
      body.append(el('p.ds-muted', 'Connecting to your Home… try again in a moment.'));
      return;
    }
    if (id === 'devices') {
      body.append(eagerAuthorityHost, eagerDevicesHost);
      return () => {
        if (eagerDevicesHost.parentNode === body) body.removeChild(eagerDevicesHost);
        if (eagerAuthorityHost.parentNode === body) body.removeChild(eagerAuthorityHost);
      };
    }
    if (id === 'authority') {
      body.append(eagerAuthorityHost);
      return () => {
        if (eagerAuthorityHost.parentNode === body) body.removeChild(eagerAuthorityHost);
      };
    }
    if (id === 'branches') {
      const handle = mountPageBranches({ root: body, session, pageUrl: configuration?.page_url || location.href, configuration });
      return () => handle?.close?.();
    }
    if (id === 'diagnostics') {
      const handle = mountDiagnosticsPanel(body);
      activeDiagnosticsHandle = handle;
      if (latestDiagnosticsStatus) handle.update(latestDiagnosticsStatus);
      return () => {
        if (activeDiagnosticsHandle === handle) activeDiagnosticsHandle = null;
        handle?.close?.();
      };
    }
  },
});

function pageApiUrl(path) {
  const rawBase = window.tendril?.identity?.base
    || `${location.pathname.replace(/\/_publications\/[^/]+\/.*$/u, '/').replace(/\/?$/u, '/')}`;
  const base = new URL(rawBase, location.origin);
  return new URL(String(path).replace(/^\.?\//u, ''), base).href;
}

async function accountPost(path, body, method = 'POST') {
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

async function accountGet(path) {
  const res = await fetch(pageApiUrl(path), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

const pageSheet = mountSheet({
  path: '/page',
  title: id => mergedPages.find(l => l.id === id)?.title ?? 'Page details',
  render(id, body, sheet) {
    const item = mergedPages.find(l => l.id === id);
    if (!item) {
      body.append(el('p.ds-muted', 'This page is no longer in your Home directory.'));
      return;
    }
    const stack = el('div.sheet-stack');

    // Ephemeral 24h tryout warning & 1-click Keep
    if (item.accountPage?.lifetime === 'ephemeral' && !item.isCurrentHome) {
      const expText = item.accountPage.expires_at
        ? `Expires ${new Date(item.accountPage.expires_at).toLocaleString()}`
        : 'Expires after 24 hours unless kept';
      const keepBtn = el('button.ds-btn.sm', {
        type: 'button',
        onclick: async () => {
          keepBtn.disabled = true;
          try {
            await accountPost('./_tendril/account/pages/bulk', { action: 'keep', ids: [item.accountPage.id] });
            toast(`Kept “${item.title}” permanently`);
            await refreshAccountOverview();
            pageSheet.close();
          } catch (err) {
            toast(err?.message || 'Could not keep page', { tone: 'danger' });
            keepBtn.disabled = false;
          }
        },
      }, icon('check'), el('span', 'Keep this page'));
      stack.append(el('div.sheet-kv',
        el('small', '24-hour tryout'),
        el('p', { style: 'margin:0;font-size:.9rem' }, `${expText}. Keep it to make it permanent.`),
        keepBtn,
      ));
    }

    stack.append(
      el('div.sheet-kv', el('small', 'Folder'), el('strong', item.folder || 'General')),
      el('div.sheet-kv', el('small', 'Address'), el('div.home-code-row', el('code', item.url || 'Unavailable'), item.url ? copyButton(item.url) : null)),
    );

    if (item.notes) {
      stack.append(el('div.sheet-kv', el('small', 'Private notes'), el('p', { style: 'margin:0;white-space:pre-wrap' }, item.notes)));
    }

    // Edit title / folder / private notes (creates or updates encrypted home_links row)
    if (session && admissionState?.phase === 'admitted') {
      const editDetails = el('details.home-disclosure', el('summary', item.encryptedLink ? 'Edit title, folder, or private notes' : 'Organize with folder & private notes'));
      const editWrap = el('div', { style: 'margin-top:.5rem' });
      mountFieldEditor(editWrap, {
        submitLabel: 'Save changes',
        initial: {
          title: item.title || '',
          folder: item.folder || 'General',
          notes: item.notes || '',
        },
        fields: [
          { name: 'title', label: 'Title', required: true },
          {
            name: 'folder', label: 'Folder', placeholder: 'General',
            suggest: [localSuggestions(() => cachedFolders.length ? cachedFolders : ['General', 'Projects', 'Personal'])],
          },
          { name: 'notes', label: 'Private notes', type: 'multiline', help: 'Encrypted inside your Home; never visible to the host.' },
        ],
        async onSubmit(values) {
          const linkId = item.encryptedLink?.id || item.accountPage?.id || item.id;
          await session.command('upsertLink', {
            id: linkId,
            slug: item.slug || '',
            title: String(values.title).trim(),
            url: item.url,
            origin: item.origin,
            ...(item.log_id ? { logId: item.log_id } : {}),
            folder: String(values.folder || 'General').trim() || 'General',
            notes: String(values.notes || '').trim(),
          });
          toast('Saved to your encrypted Home directory');
          await renderDirectory();
          pageSheet.close();
        },
      });
      editDetails.append(editWrap);
      stack.append(el('div.sheet-kv', editDetails));
    }

    if (item.accountPage) {
      const s = item.accountPage.summary;
      const visLabel = s?.visibility === 'public-write' ? 'Public · Open write'
        : s?.visibility === 'public-read' ? 'Public · Read-only'
        : 'Private · E2EE';
      const metaBits = [
        visLabel,
        s?.version ? `v${s.version}` : 'Not published yet',
        s ? `${s.agents ?? 0} ${s.agents === 1 ? 'agent' : 'agents'}` : null,
        s?.bytes ? fmtBytes(s.bytes) : null,
        item.accountPage.pinned ? 'Pinned' : null,
      ].filter(Boolean);
      stack.append(el('div.sheet-kv', el('small', 'Page status'), el('strong', metaBits.join(' · ') || 'Active')));
      if (s?.guests_waiting > 0) {
        stack.append(el('div.sheet-kv',
          el('small', 'Pending requests'),
          el('p', { style: 'margin:0' }, `${s.guests_waiting} ${s.guests_waiting === 1 ? 'person is' : 'people are'} waiting for approval.`),
          el('a.ds-btn.secondary.sm', { href: `${item.url.replace(/\/?$/, '/')}_tendril/manage#pending-guests`, target: '_blank', rel: 'noopener' }, 'Review pending requests'),
        ));
      }
    }

    // Instant unlock across devices
    stack.append(
      el('div.sheet-kv',
        el('small', 'Instant unlock on new devices'),
        badge(item.log_id ? 'Ready on new devices' : 'Not set up yet', item.log_id ? 'ok' : 'neutral'),
      ),
    );
    const candidateLogId = item.log_id || item.accountPage?.summary?.log_id || item.accountPage?.summary?.application?.id || '';
    if (!item.isCurrentHome) {
      const canBrowserEnroll = Boolean(admissionState?.administrator) && /^[0-9a-f]{64}$/u.test(candidateLogId) && Boolean(responder?.enrollPage);
      if (canBrowserEnroll) {
        const enrollLabel = item.log_id ? 'Renew instant unlock' : 'Enable instant unlock';
        const enrollBtn = connectPageButton(item, candidateLogId, enrollLabel);
        stack.append(el('div.sheet-kv',
          el('small', 'Unlock from your devices'),
          el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Opens this page for administrator approval. It will share encrypted keys with Home and accept devices explicitly authorized by Home.'),
          enrollBtn,
        ));
      }
    }

    if (item.accountPage && !item.isCurrentHome) {
      const pid = item.accountPage.id;

      // Per-page Agent grants
      const allAgents = accountOverview?.agents ?? [];
      if (allAgents.length) {
        const currentGrants = new Set(item.accountPage.grants ?? accountOverview?.grants?.[pid] ?? []);
        const agentChecks = el('div.home-check-grid', allAgents.map(ag => {
          const cb = el('input', {
            type: 'checkbox',
            checked: currentGrants.has(ag.id),
            onchange: async () => {
              cb.disabled = true;
              try {
                await accountPost(`./_tendril/account/t/${pid}/agents`, { agent: ag.id, granted: cb.checked });
                toast(cb.checked ? `Granted @${ag.handle} access to “${item.title}”` : `Removed @${ag.handle} from “${item.title}”`);
                await refreshAccountOverview();
              } catch (err) {
                cb.checked = !cb.checked;
                toast(err?.message || 'Could not update agent access', { tone: 'danger' });
              } finally { cb.disabled = false; }
            },
          });
          return el('label.home-check-row',
            el('span', el('strong', `@${ag.handle}`), ag.bio ? el('small.ds-muted', { style: 'display:block' }, ag.bio) : null),
            cb,
          );
        }));
        stack.append(el('div.sheet-kv', el('small', 'Connected agents for this page'), agentChecks));
      }

      // Named subdomain editor
      const subAllowed = accountOverview?.account?.subdomainAllowed;
      const curSub = item.accountPage.summary?.subdomain || '';
      const baseDom = accountOverview?.pageBaseDomain || 'tendriller.site';
      const subInput = el('input.ds-input', {
        type: 'text',
        value: curSub,
        placeholder: 'my-app-name',
        'aria-label': 'Named subdomain',
        disabled: !subAllowed,
      });
      const subStatus = el('small.ds-muted');
      const saveSubBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        disabled: !subAllowed,
        onclick: async () => {
          saveSubBtn.disabled = true;
          try {
            const val = subInput.value.trim() || null;
            const res = await accountPost(`./_tendril/account/t/${pid}/subdomain`, { subdomain: val });
            toast(res.subdomain ? `Subdomain set to ${res.subdomain}.${baseDom}` : 'Named subdomain removed');
            await refreshAccountOverview();
            if (domainsData) void refreshDomainsData();
            pageSheet.close();
          } catch (err) {
            subStatus.textContent = err?.message || 'Could not update subdomain';
          } finally { saveSubBtn.disabled = false; }
        },
      }, 'Save');
      const clearSubBtn = curSub ? el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          clearSubBtn.disabled = true;
          try {
            await accountPost(`./_tendril/account/t/${pid}/subdomain`, { subdomain: null });
            toast('Named subdomain removed');
            await refreshAccountOverview();
            pageSheet.close();
          } catch (err) {
            toast(err?.message || 'Could not remove subdomain', { tone: 'danger' });
            clearSubBtn.disabled = false;
          }
        },
      }, 'Remove') : null;
      stack.append(el('div.sheet-kv',
        el('small', `Named subdomain (.${baseDom})`),
        subAllowed
          ? el('div.home-inline-form', subInput, saveSubBtn, clearSubBtn)
          : el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Named subdomains are included on Pro & Team plans. Upgrade in the Account tab.'),
        subStatus,
      ));

      // Manage actions: Pin, Fork, Archive, Settings, Appeal (if held), Delete
      const manageRow = el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' });
      const pinBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          const action = item.accountPage.pinned ? 'unpin' : 'pin';
          await accountPost('./_tendril/account/pages/bulk', { action, ids: [pid] });
          toast(action === 'pin' ? 'Pinned page' : 'Unpinned page');
          await refreshAccountOverview();
          pageSheet.close();
        },
      }, item.accountPage.pinned ? 'Unpin' : 'Pin');

      const forkBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          forkBtn.disabled = true;
          try {
            const created = await accountPost(`./_tendril/account/t/${pid}/fork`, { name: `${item.title} (Copy)` });
            toast(`Forked “${item.title}”`);
            await refreshAccountOverview();
            if (created.open_url || created.page_url) window.open(created.open_url || created.page_url, '_blank', 'noopener');
            pageSheet.close();
          } catch (err) {
            toast(err?.message || 'Could not fork page', { tone: 'danger' });
            forkBtn.disabled = false;
          }
        },
      }, icon('branch'), el('span', 'Fork'));

      const archiveBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          await accountPost('./_tendril/account/pages/bulk', { action: 'archive', ids: [pid] });
          toast(`Archived “${item.title}”`);
          await refreshAccountOverview();
          pageSheet.close();
        },
      }, 'Archive');

      const settingsLink = item.url ? el('a.ds-btn.ghost.sm', { href: `${item.url.replace(/\/?$/, '/')}_tendril/manage`, target: '_blank', rel: 'noopener' }, icon('settings'), el('span', 'Settings')) : null;
      const originForAppeal = serviceOriginUrl();
      const appealLink = item.accountPage.summary?.held && originForAppeal
        ? el('a.ds-btn.danger.sm', { href: `${originForAppeal}/appeal?tendril=${encodeURIComponent(pid)}`, target: '_blank', rel: 'noopener' }, 'Appeal hold')
        : null;
      const inlineDelBtn = el('button.ds-btn.danger.sm', {
        type: 'button',
        dataset: { action: 'delete-page' },
        onclick: async () => {
          if (!(await confirmInPlace(inlineDelBtn, { message: `Delete “${item.title}” permanently from the host? Your devices keep their local copy.`, confirmLabel: 'Delete permanently', cancelLabel: 'Keep' }))) return;
          inlineDelBtn.disabled = true;
          try {
            await accountPost(`./_tendril/account/t/${pid}/delete`, {});
            if (item.encryptedLink) {
              await session.command('removeLink', { id: item.encryptedLink.id }).catch(() => {});
            }
            pageSheet.close();
            toast(`Deleted “${item.title}”`);
            await Promise.all([refreshAccountOverview(), renderDirectory()]);
          } catch (err) {
            toast(err?.message || 'Could not delete page', { tone: 'danger' });
            inlineDelBtn.disabled = false;
          }
        },
      }, icon('trash'), el('span', 'Delete page'));
      manageRow.append(pinBtn, forkBtn, archiveBtn, settingsLink, appealLink, inlineDelBtn);
      stack.append(el('div.sheet-kv', el('small', 'Manage page'), manageRow));

      // Share & create guest/display invite link directly from Home
      const inviteLabelIn = el('input.ds-input', { type: 'text', placeholder: 'Label (e.g. Alex, Kitchen tablet)', 'aria-label': 'Invite label' });
      const inviteEmailIn = el('input.ds-input', { type: 'email', placeholder: 'Restrict to email (optional)', 'aria-label': 'Restrict invite to email' });
      const inviteRoleSel = el('select.ds-input', { 'aria-label': 'Invite role' },
        el('option', { value: 'guest' }, 'Guest (interactive)'),
        el('option', { value: 'display' }, 'Display (read-only screen)'),
      );
      const inviteOut = el('div.home-code-row', { hidden: true });
      const inviteBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        dataset: { action: 'create-page-invite' },
        onclick: async () => {
          inviteBtn.disabled = true;
          try {
            const res = await accountPost(`./_tendril/account/t/${pid}/invite`, {
              role: inviteRoleSel.value,
              ...(inviteLabelIn.value.trim() ? { label: inviteLabelIn.value.trim() } : {}),
              ...(inviteEmailIn.value.trim() ? { email: inviteEmailIn.value.trim() } : {}),
            });
            const link = res.open_url || res.url || '';
            inviteOut.hidden = false;
            inviteOut.replaceChildren(
              el('code', link || 'Invite created'),
              link ? copyButton(link, { label: 'Copy invite' }) : null,
            );
            inviteLabelIn.value = '';
            inviteEmailIn.value = '';
            toast('Share invite link created');
          } catch (err) {
            toast(err?.message || 'Could not create invite link', { tone: 'danger' });
          } finally { inviteBtn.disabled = false; }
        },
      }, icon('link'), el('span', 'Create invite link'));
      stack.append(el('div.sheet-kv',
        el('details.home-disclosure',
          el('summary', 'Share & invite someone'),
          el('div', { style: 'display:grid;gap:.55rem;margin-top:.5rem' },
            el('div.home-inline-form', inviteLabelIn, inviteRoleSel),
            inviteEmailIn,
            el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, inviteBtn),
            inviteOut,
          ),
        ),
      ));

      const adminTeams = (accountOverview?.teams ?? []).filter(t => t.role === 'owner' || t.role === 'admin');
      if (adminTeams.length > 0 && !item.isCurrentHome) {
        const teamSel = el('select.ds-input', { 'aria-label': 'Target team', style: 'min-height:2.1rem;padding:.25rem 2rem .25rem .65rem;font-size:.86rem' },
          ...adminTeams.map(t => el('option', { value: t.slug }, `${t.name} (/@${t.slug})`)),
        );
        const routePathIn = el('input.ds-input', { type: 'text', placeholder: 'Optional path (e.g. roadmap)', maxlength: 120, 'aria-label': 'Team directory path' });
        const transferBtn = el('button.ds-btn.secondary.sm', {
          type: 'button',
          dataset: { action: 'transfer-page-team' },
          onclick: async () => {
            transferBtn.disabled = true;
            try {
              const res = await accountPost(`./_tendril/account/t/${encodeURIComponent(item.id)}/transfer-team`, {
                teamSlug: teamSel.value,
                path: routePathIn.value.trim() || undefined,
              });
              toast(res?.route?.directory_url ? `Moved to ${res.route.directory_url}` : `Transferred to @${teamSel.value}`);
              await refreshAccountOverview();
            } catch (err) {
              toast(err?.message || 'Could not transfer page', { tone: 'danger' });
            } finally { transferBtn.disabled = false; }
          },
        }, 'Transfer to team');
        stack.append(el('div.sheet-kv',
          el('details.home-disclosure',
            el('summary', 'Move to team'),
            el('div', { style: 'display:grid;gap:.55rem;margin-top:.5rem' },
              el('p.ds-muted', { style: 'margin:0;font-size:.84rem' }, 'Transfer governance from your personal email to a team so all team admins can manage this page and mount it under /@team/path.'),
              el('div.home-inline-form', teamSel, routePathIn),
              el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, transferBtn),
            ),
          ),
        ));
      }

      // Per-page Activity log (loaded on expand)
      const actBody = el('div.ds-muted', { style: 'font-size:.85rem' }, 'Open to load recent host activity…');
      const actDetails = el('details.home-disclosure', {
        ontoggle: async () => {
          if (!actDetails.open || actDetails.dataset.loaded === '1') return;
          actDetails.dataset.loaded = '1';
          actBody.textContent = 'Loading…';
          try {
            const data = await accountGet(`./_tendril/account/t/${pid}/activity`);
            const events = data?.events ?? [];
            if (!events.length) {
              actBody.textContent = 'No recent activity recorded.';
              return;
            }
            actBody.replaceChildren(...events.slice(0, 15).map(ev =>
              el('div', { style: 'padding:.35rem 0;border-bottom:1px solid var(--ds-line)' },
                el('strong', { style: 'display:block;font-size:.85rem' }, ev.summary || ev.kind),
                el('small.ds-muted', new Date(ev.ts).toLocaleString()),
              ),
            ));
          } catch (err) {
            actBody.textContent = err?.message || 'Could not load activity.';
          }
        },
      }, el('summary', 'Recent page activity'), actBody);
      stack.append(el('div.sheet-kv', actDetails));
    }

    body.append(stack);

    const openBtn = el('button.ds-btn', {
      type: 'button',
      onclick: () => openPageDirect(item),
    }, icon('external'), el('span', item.log_id ? 'Open (instant unlock)' : 'Open page'));
    sheet.footer.append(openBtn);

    if (item.encryptedLink) {
      const removeBtn = el('button.ds-btn.danger.secondary', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(removeBtn, { message: `Remove “${item.title}” from your Home directory?`, confirmLabel: 'Unlink', cancelLabel: 'Keep' }))) return;
          await session.command('removeLink', { id: item.encryptedLink.id });
          pageSheet.close();
          toast(`Unlinked “${item.title}”`);
          await renderDirectory();
        },
      }, 'Unlink');
      sheet.footer.append(removeBtn);
    }

    if (item.accountPage && !item.isCurrentHome) {
      const delBtn = el('button.ds-btn.danger.secondary', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(delBtn, { message: `Delete “${item.title}” permanently from the host? Your devices keep their local copy.`, confirmLabel: 'Delete', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/t/${item.accountPage.id}/delete`, {});
          if (item.encryptedLink) {
            await session.command('removeLink', { id: item.encryptedLink.id }).catch(() => {});
          }
          pageSheet.close();
          toast(`Deleted “${item.title}”`);
          await Promise.all([refreshAccountOverview(), renderDirectory()]);
        },
      }, 'Delete');
      sheet.footer.append(delBtn);
    }
  },
});

const templateSheet = mountSheet({
  path: '/template',
  title: name => cachedTemplates.find(t => t.name === name)?.title ?? name,
  render(name, body) {
    const tpl = cachedTemplates.find(t => t.name === name);
    if (!tpl) {
      body.append(el('p.ds-muted', 'Template not found in this library.'));
      return;
    }
    const installCmd = `tendril template install ${tpl.name} --from ${scopeParam}`;
    const stack = el('div.sheet-stack');
    stack.append(
      el('p', { style: 'margin:0' }, tpl.description || 'Self-hosted template stored in your Home’s encrypted source repository.'),
      el('div.sheet-kv',
        el('small', 'Install in any workspace or repo'),
        el('div.home-code-row', el('code', installCmd), copyButton(installCmd, { label: 'Copy command' })),
      ),
      el('div.sheet-kv', el('small', 'Version'), el('strong', `v${tpl.version}`)),
    );
    if (tpl.choose?.length) {
      stack.append(el('div.sheet-kv',
        el('small', 'Good for'),
        el('ul', { style: 'margin:0;padding-left:1.2rem' }, tpl.choose.map(c => el('li', c))),
      ));
    }
    body.append(stack);
  },
});

// Unified "+" sheet: Build with an AI agent (starter prompt), Import blueprint, or Link an existing URL
const addSheet = mountSheet({
  path: '/add',
  title: () => 'Build or link a page',
  render(_id, body) {
    const origin = accountOverview?.serviceOrigin || configuration?.serviceOrigin || '';
    const promptText = accountOverview?.starterPrompt
      || `Read ${origin || 'https://tendriller.dev'}/agent.md and build me an app on Tendriller.`;
    const stack = el('div.sheet-stack');

    // 1. Starter prompt for an AI agent
    const joinOut = el('div.home-code-row', { hidden: true });
    const inviteAgentBtn = scopeParam === 'account' ? el('button.ds-btn.secondary.sm', {
      type: 'button',
      onclick: async () => {
        inviteAgentBtn.disabled = true;
        try {
          const issued = await accountPost('./_tendril/account/agents/join', {});
          joinOut.hidden = false;
          joinOut.replaceChildren(el('pre', issued.blurb || issued.code || ''), copyButton(issued.blurb || issued.code || '', { label: 'Copy invite' }));
          toast('Agent invitation ready');
        } catch (err) {
          toast(err?.message || 'Could not create agent invite', { tone: 'danger' });
        } finally { inviteAgentBtn.disabled = false; }
      },
    }, icon('plus'), el('span', 'Create agent join code')) : null;

    stack.append(el('div.sheet-kv',
      el('small', 'Build a new app with an AI agent'),
      el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Paste this starter prompt into Claude Code, Codex, Antigravity, or any coding agent to create a new Tendril app.'),
      el('div.home-code-row', el('pre', promptText), copyButton(promptText, { label: 'Copy prompt' })),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
        inviteAgentBtn,
        origin ? el('a.ds-btn.ghost.sm', { href: `${origin}/agents`, target: '_blank', rel: 'noopener' }, 'Platform guides') : null,
        el('a.ds-btn.ghost.sm', { href: 'https://cookbooks.tendriller.dev/', target: '_blank', rel: 'noopener' }, 'Explore cookbooks'),
      ),
      joinOut,
    ));

    // 2. Link an existing Tendril URL
    const linkSection = el('div.sheet-kv', el('small', 'Link an existing page URL'));
    const editor = mountFieldEditor(linkSection, {
      submitLabel: 'Save to Home',
      fields: [
        { name: 'title', label: 'Page title', required: true, placeholder: 'Q4 Roadmap' },
        { name: 'url', label: 'Page URL', required: true, placeholder: 'https://roadmap-1a2b.tendriller.site/' },
        {
          name: 'folder', label: 'Folder', placeholder: 'General',
          suggest: [localSuggestions(() => cachedFolders.length ? cachedFolders : ['General', 'Projects', 'Personal'])],
        },
        { name: 'notes', label: 'Private notes', type: 'multiline', help: 'Encrypted inside your Home; invisible to the host.' },
      ],
      async onSubmit(values) {
        let parsed;
        try { parsed = new URL(String(values.url).trim()); } catch { throw new Error('Enter a valid https:// page URL.'); }
        const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
          throw new Error('Enter a valid https:// page URL.');
        }
        const originVal = parsed.origin;
        const id = `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        await session.command('upsertLink', {
          id,
          title: String(values.title).trim(),
          url: parsed.href,
          origin: originVal,
          folder: String(values.folder || 'General').trim() || 'General',
          notes: String(values.notes || '').trim(),
        });
        addSheet.close();
        toast(`Linked “${String(values.title).trim()}”`);
        await renderDirectory();
      },
    });
    stack.append(linkSection);

    // 3. Import portable app template / blueprint JSON
    if (scopeParam === 'account') {
      const bpName = el('input.ds-input', { type: 'text', placeholder: 'Page name (optional)' });
      const bpVis = el('select.ds-input', { 'aria-label': 'Visibility' },
        el('option', { value: 'private' }, 'Private · E2EE (Recommended)'),
        el('option', { value: 'public-read' }, 'Public · Read-only'),
        el('option', { value: 'public-write' }, 'Public · Open write'),
      );
      const bpJson = el('textarea.ds-input', { rows: 4, placeholder: '{"format":"tendriller-page-blueprint/v1",...}' });
      const bpBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          let parsed;
          try { parsed = JSON.parse(bpJson.value.trim()); }
          catch { toast('Paste valid blueprint JSON first.', { tone: 'danger' }); return; }
          bpBtn.disabled = true;
          try {
            const created = await accountPost('./_tendril/account/pages/from-blueprint', {
              blueprint: parsed,
              ...(bpName.value.trim() ? { name: bpName.value.trim() } : {}),
              visibility: bpVis.value,
            });
            toast('Created page from blueprint');
            await refreshAccountOverview();
            addSheet.close();
            if (created.open_url || created.page_url) window.open(created.open_url || created.page_url, '_blank', 'noopener');
          } catch (err) {
            toast(err?.message || 'Could not import blueprint', { tone: 'danger' });
            bpBtn.disabled = false;
          }
        },
      }, icon('sparkles'), el('span', 'Import app template'));
      stack.append(el('div.sheet-kv',
        el('details.home-disclosure',
          el('summary', 'Import a portable app template (.json)'),
          el('div', { style: 'display:grid;gap:.55rem;margin-top:.5rem' },
            el('div.home-inline-form', bpName, bpVis),
            bpJson,
            bpBtn,
          ),
        ),
      ));
    }

    body.append(stack);
    return () => editor?.destroy?.();
  },
});

// Pill sub-navigation bar matching Tendriller Dashboard (.subnav)
const navBar = el('nav.home-nav', { 'aria-label': 'Home sections' });
const tabList = el('div.home-tablist', { role: 'tablist', 'aria-label': 'Home sections' });
const tabButtons = {};
const pagesTabCount = el('span.home-tab-count', { hidden: true }, '0');
for (const [id, label, ic] of [
  ['pages', 'Pages', 'home'],
  ['templates', 'Templates', 'layers'],
  ['unlock', 'Device access', 'devices'],
  ['team', 'Team & members', 'users'],
  ['account', 'Account & billing', 'sliders'],
]) {
  const btn = el('button.home-tab', {
    type: 'button',
    role: 'tab',
    'aria-selected': String(id === activeTab),
    hidden: id === 'account' || id === 'team',
    onclick: () => switchTab(id),
  }, icon(ic), el('span', label), id === 'pages' ? pagesTabCount : null);
  tabButtons[id] = btn;
  tabList.append(btn);
}
const navHomeLink = el('a.home-nav-link', {
  href: '#',
  hidden: true,
  target: '_blank',
  rel: 'noopener',
  dataset: { action: 'nav-tendriller-home' },
}, el('span', 'Tendriller.dev'), icon('external'));
const scopeBadge = badge('Personal Home', 'accent');
const navEnd = el('div.home-nav-end', navHomeLink, scopeBadge);
navBar.append(tabList, navEnd);

const setupSlot = el('div.home-bounce-card');
const recoveryBannerSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Admission and recovery status' });
const stewardBannerSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Cloud Steward status' });
const upstreamBannerSlot = el('div');
const noticesBannerSlot = el('div.home-card-stack');
const heroSlot = el('div');
const pagesWrap = el('div.home-card-stack');
const extraPagesSlot = el('div.home-card-stack');
const templatesWrap = el('div.home-card-stack', { hidden: true });
const unlockWrap = el('div.home-card-stack', { hidden: true });
const teamWrap = el('div.home-card-stack', { hidden: true });
const accountWrap = el('div.home-card-stack', { hidden: true });
const homeFooter = el('footer.home-footer');
pagesWrap.append(heroSlot);
shell.main.append(navBar, setupSlot, recoveryBannerSlot, stewardBannerSlot, upstreamBannerSlot, noticesBannerSlot, pagesWrap, templatesWrap, unlockWrap, teamWrap, accountWrap, homeFooter);

function refreshSiteChrome() {
  const origin = serviceOriginUrl();
  if (origin) {
    const homeHref = `${origin}/`;
    siteHomeLink.href = homeHref;
    siteHomeLink.hidden = false;
    navHomeLink.href = homeHref;
    navHomeLink.hidden = false;
    shell.setMenu(buildShellMenu(origin));
    homeFooter.replaceChildren(
      el('a.home-footer-brand', { href: homeHref, target: '_blank', rel: 'noopener' }, icon('leaf'), el('span', 'Tendriller')),
      el('span.home-footer-links',
        el('a', { href: homeHref, target: '_blank', rel: 'noopener' }, 'About'),
        el('a', { href: `${origin}/pricing`, target: '_blank', rel: 'noopener' }, 'Pricing'),
        el('a', { href: `${origin}/agents`, target: '_blank', rel: 'noopener' }, 'Platforms'),
        el('a', { href: `${origin}/docs/BUILD_AN_APP.md`, target: '_blank', rel: 'noopener' }, 'Agent instructions'),
        el('a', { href: `${origin}/self-host`, target: '_blank', rel: 'noopener' }, 'Self-host'),
        el('a', { href: `${origin}/status`, target: '_blank', rel: 'noopener' }, 'Status'),
        el('a', { href: `${origin}/terms`, target: '_blank', rel: 'noopener' }, 'Terms'),
        el('a', { href: `${origin}/privacy`, target: '_blank', rel: 'noopener' }, 'Privacy'),
        el('a', { href: `${origin}/dashboard/recovery`, target: '_blank', rel: 'noopener' }, 'Recovery'),
      ),
    );
  } else {
    siteHomeLink.hidden = true;
    navHomeLink.hidden = true;
    homeFooter.replaceChildren(
      el('span.home-footer-brand', icon('leaf'), el('span', 'Tendriller')),
      el('span.home-footer-links',
        el('span', 'End-to-end encrypted Home'),
      ),
    );
  }
}

function renderHero() {
  const acct = accountOverview?.account ?? null;
  const limits = acct?.limits ?? {};
  const usage = acct?.usage ?? {};
  const origin = serviceOriginUrl();

  const rawEmail = String(acct?.email || '').trim();
  const firstRaw = rawEmail ? rawEmail.split('@')[0].split(/[._+-]/)[0] : '';
  const firstName = firstRaw ? firstRaw.charAt(0).toUpperCase() + firstRaw.slice(1) : '';
  const isTeamHome = scopeParam.startsWith('team:');
  const teamSlug = teamOverview?.team?.slug || configuration?.params?.teamSlug || (isTeamHome ? scopeParam.slice('team:'.length) : '');
  const heading = scopeParam === 'account'
    ? (firstName ? `Welcome back, ${firstName}` : (configuration?.params?.title || 'My Home'))
    : (teamOverview?.team?.name || configuration?.params?.title || (isTeamHome ? `@${teamSlug}` : `${scopeParam} Home`));
  const eyebrowText = acct
    ? `Personal Home · ${acct.planName} plan`
    : isTeamHome
      ? `Team Home · /@${teamSlug}`
      : (scopeParam === 'account' ? 'Personal Home · End-to-end encrypted' : `${scopeParam} · Organization Home`);
  const leadText = acct
    ? 'Your private app directory, templates, verified device sharing, and account controls — synced end-to-end across your devices.'
    : isTeamHome
      ? (teamOverview?.team?.description || 'A shared Home for your team’s pages, people, and access.')
      : 'Your encrypted app directory, self-hosted templates, and verified device sharing.';

  const outdatedPages = (accountOverview?.pages ?? []).filter(p => p?.summary?.upstream?.hasUpdate && !p?.summary?.upstream?.paranoid);
  const actions = el('div.home-hero-actions',
    el('button.ds-btn.cta', { type: 'button', onclick: () => addSheet.open('new') }, icon('plus'), el('span', 'New page')),
  );
  if (outdatedPages.length > 0) {
    actions.append(
      el('button.home-hero-btn-sec', {
        type: 'button',
        dataset: { action: 'open-updates-sheet' },
        onclick: () => updatesSheet.open('all'),
      }, icon('sparkles'), el('span', `Updates (${outdatedPages.length})`)),
    );
  }
  if (acct) {
    actions.append(
      el('button.home-hero-btn-sec', { type: 'button', onclick: () => switchTab('account') }, icon('sliders'), el('span', 'Manage plan')),
    );
  } else if (teamOverview?.team) {
    actions.append(
      el('button.home-hero-btn-sec', { type: 'button', onclick: () => switchTab('team') }, icon('users'), el('span', 'Members & routes')),
    );
  } else {
    actions.append(
      el('button.home-hero-btn-sec', { type: 'button', onclick: () => switchTab('unlock') }, icon('devices'), el('span', 'Device access')),
    );
  }

  const statTile = ({ value, cap = '', label, hint = '', ratio = null, onClick = null }) => {
    const pct = ratio == null ? null : Math.min(100, Math.round(ratio * 100));
    const barCls = ratio != null && ratio >= 0.95 ? 'danger' : ratio != null && ratio >= 0.8 ? 'warn' : '';
    const tag = onClick ? 'button.home-stat' : 'div.home-stat';
    const props = onClick ? { type: 'button', onclick: onClick } : {};
    return el(tag, props,
      el('span.home-stat-val', el('span', value), cap ? el('small', cap) : null),
      el('span.home-stat-label', el('span', label), hint ? el('span', hint) : null),
      pct != null ? el(`span.home-stat-bar${barCls ? `.${barCls}` : ''}`, el('i', { style: `width:${pct}%` })) : null,
    );
  };

  const stats = el('div.home-stats');
  if (acct) {
    const activeUsed = usage.active_pages ?? accountOverview.pagesTotal ?? mergedPages.length;
    const activeCap = limits.activePages ?? null;
    const storageUsed = usage.storageBytes ?? usage.storage_bytes ?? 0;
    const storageCap = limits.storageBytes ?? null;
    const agentsUsed = usage.agents ?? accountOverview.agents?.length ?? 0;
    const agentsCap = limits.agents ?? null;
    const unlockCount = enrolledChildren.length;
    stats.append(
      statTile({
        value: String(activeUsed),
        cap: activeCap != null ? `/ ${activeCap}` : '',
        label: activeUsed === 1 ? 'Active page' : 'Active pages',
        ratio: activeCap ? activeUsed / activeCap : null,
      }),
      statTile({
        value: fmtBytes(storageUsed),
        cap: storageCap != null ? `/ ${fmtBytes(storageCap)}` : '',
        label: 'Host storage',
        ratio: storageCap ? storageUsed / storageCap : null,
        onClick: () => switchTab('account'),
      }),
      statTile({
        value: String(agentsUsed),
        cap: agentsCap != null ? `/ ${agentsCap}` : '',
        label: agentsUsed === 1 ? 'Agent' : 'Agents',
        hint: 'Manage →',
        onClick: () => switchTab('account'),
      }),
      statTile({
        value: String(unlockCount),
        label: 'Instant unlock',
        hint: 'Devices →',
        onClick: () => switchTab('unlock'),
      }),
      statTile({
        value: acct.unlimitedHost ? 'Self-hosted' : (acct.planName || 'Free'),
        label: 'Current plan',
        hint: 'Billing →',
        onClick: () => switchTab('account'),
      }),
    );
  } else if (teamOverview?.team) {
    const memberCount = (teamOverview.members ?? []).length;
    const routeCount = (teamOverview.routes ?? []).length;
    stats.append(
      statTile({ value: String(mergedPages.length), label: mergedPages.length === 1 ? 'Team page' : 'Team pages' }),
      statTile({ value: String(memberCount), label: memberCount === 1 ? 'Member' : 'Members', hint: 'Manage →', onClick: () => switchTab('team') }),
      statTile({ value: String(routeCount), label: routeCount === 1 ? '/@ route' : '/@ routes', hint: 'Directory →', onClick: () => switchTab('team') }),
      statTile({ value: String(enrolledChildren.length), label: 'Instant unlock ready', onClick: () => switchTab('unlock') }),
    );
  } else {
    stats.append(
      statTile({ value: String(mergedPages.length), label: mergedPages.length === 1 ? 'Linked page' : 'Linked pages' }),
      statTile({ value: String(enrolledChildren.length), label: 'Instant unlock ready', onClick: () => switchTab('unlock') }),
      statTile({ value: scopeParam === 'account' ? 'Personal' : (isTeamHome ? 'Team' : 'Org'), label: 'Encrypted Home', onClick: () => switchTab('unlock') }),
    );
  }

  heroSlot.replaceChildren(
    el('section.home-hero', { 'aria-label': 'Home overview' },
      el('div.home-hero-row',
        el('div.home-hero-copy',
          el('div.home-hero-eyebrow', icon('sparkles'), el('span', eyebrowText)),
          el('h2', heading),
          el('p.home-hero-lead', leadText),
        ),
        actions,
      ),
      stats,
    ),
  );
}
refreshSiteChrome();
renderHero();

function switchTab(next) {
  activeTab = next;
  for (const [id, btn] of Object.entries(tabButtons)) btn.setAttribute('aria-selected', String(id === next));
  pagesWrap.hidden = next !== 'pages';
  templatesWrap.hidden = next !== 'templates';
  unlockWrap.hidden = next !== 'unlock';
  teamWrap.hidden = next !== 'team';
  accountWrap.hidden = next !== 'account';
  if (next === 'templates') void renderTemplates();
  if (next === 'unlock') void refreshTrustedContacts();
  if (next === 'team' && scopeParam.startsWith('team:')) void refreshTeamOverview();
  if (next === 'account') {
    if (!billingData) void refreshBillingData();
    if (!domainsData) void refreshDomainsData();
    if (!connectionsData) void refreshConnectionsData();
  }
}

function pageCardBadge(item) {
  const s = item.accountPage?.summary;
  if (item.isCurrentHome) return { text: 'This Home', tone: 'accent' };
  if (s?.held) return { text: 'Held', tone: 'danger' };
  if (item.accountPage?.lifetime === 'ephemeral') return { text: '24h Tryout', tone: 'warn' };
  if (s?.guests_waiting > 0) return { text: `${s.guests_waiting} waiting`, tone: 'warn' };
  if (item.log_id) return { text: 'Instant unlock', tone: 'ok' };
  if (item.accountPage && !s) return { text: 'Unavailable', tone: 'warn' };
  if (s?.visibility === 'public-write') return { text: 'Public · Open write', tone: 'info' };
  if (s?.visibility === 'public-read') return { text: 'Public · Read-only', tone: 'info' };
  if (item.accountPage) return { text: 'Private', tone: 'neutral' };
  return null;
}

function pageCardTags(item) {
  const tags = [item.folder || 'General'];
  if (item.accountPage?.pinned) tags.push('Pinned');
  const s = item.accountPage?.summary;
  if (accountOverview?.account?.defaultParanoid && s && s.paranoid === false && !item.isCurrentHome) {
    tags.push('Not paranoid');
  }
  if (isSubdomainPaused(item.accountPage)) {
    tags.push('Subdomain paused');
  }
  if (s?.upstream?.hasUpdate && !s?.upstream?.paranoid) {
    tags.push('Update available');
  }
  return tags;
}

const linksCollection = mountCollection(pagesWrap, {
  items: null,
  href: item => item.openUrl || item.url || pageSheet.href(item.id),
  onOpen: (item, ev) => {
    ev.preventDefault();
    if (item.isCurrentHome) {
      pageSheet.open(item.id);
      return;
    }
    openPageDirect(item);
  },
  toCard: item => ({
    title: item.title,
    subtitle: item.notes || item.url || 'Temporarily unreachable',
    icon: pageCardIcon(item),
    tags: pageCardTags(item),
    at: item.updated_at ? new Date(item.updated_at) : null,
    badge: pageCardBadge(item),
    action: {
      icon: 'more',
      label: `Manage ${item.title}`,
      ariaLabel: `Manage ${item.title}`,
      dataset: { action: 'manage-page' },
      run: () => pageSheet.open(item.id),
    },
  }),
  filters: [
    { id: 'all', label: 'All' },
    { id: 'pinned', label: 'Pinned', test: item => Boolean(item.accountPage?.pinned) },
    { id: 'updates', label: 'Updates', test: item => Boolean(item.accountPage?.summary?.upstream?.hasUpdate && !item.accountPage?.summary?.upstream?.paranoid) },
    { id: 'unlock', label: 'Instant unlock', test: item => Boolean(item.log_id) },
    { id: 'tryouts', label: '24h Tryouts', test: item => item.accountPage?.lifetime === 'ephemeral' },
  ],
  search: { placeholder: 'Search pages, folders, or notes…', fields: item => [item.title, item.folder, item.notes, item.url, item.accountPage?.summary?.subdomain].filter(Boolean) },
  sorts: [
    { id: 'recent', label: 'Recently updated', compare: (a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0) },
    { id: 'title', label: 'Title A–Z', compare: (a, b) => String(a.title).localeCompare(String(b.title)) },
    { id: 'largest', label: 'Largest', compare: (a, b) => (b.accountPage?.summary?.bytes ?? 0) - (a.accountPage?.summary?.bytes ?? 0) },
  ],
  noun: ['page', 'pages'],
  empty: {
    icon: 'home',
    title: 'No pages here yet',
    body: 'Copy a starter prompt for your AI agent to build your first app, or bookmark any Tendril URL here.',
    action: { label: 'Build or link a page', icon: 'plus', run: () => addSheet.open('new') },
  },
});
pagesWrap.append(extraPagesSlot);

const publishHint = el('code', 'tendril template publish <name> --to account');
const copyPublishBtn = copyButton(() => publishHint.textContent, { label: 'Copy command' });
const templatesCollection = mountCollection(templatesWrap, {
  items: null,
  href: tpl => templateSheet.href(tpl.name),
  toCard: tpl => ({
    title: tpl.title || tpl.name,
    subtitle: tpl.description || 'Self-hosted template',
    icon: tpl.icon || '🧩',
    tags: tpl.tags ?? [],
    badge: { text: `v${tpl.version}`, tone: 'accent' },
  }),
  search: { placeholder: 'Search templates in this library…', fields: tpl => [tpl.name, tpl.title, tpl.description].filter(Boolean) },
  noun: ['template', 'templates'],
  empty: {
    icon: '🧩',
    title: 'No templates published here yet',
    body: 'Publish any template from your workspace into this Home to share it across machines and teammates.',
  },
});
templatesWrap.prepend(el('section.ds-card',
  el('div.ds-section-head',
    el('strong', 'Template Library'),
    whatsThis('Templates stored here live in your Home’s encrypted repository and install with one command.'),
  ),
  el('details.home-disclosure',
    el('summary', 'Publish a template from the CLI'),
    el('div.home-code-row', publishHint, copyPublishBtn),
  ),
));

const stewardCardSlot = el('div');
const bridgeStatusSlot = el('span', badge('Checking…', 'neutral'));
const rollbackControlSlot = el('div');
const trustedContactsSlot = el('section.ds-card', el('div.ds-section-head', el('strong', 'Trusted Backup Contacts')));

const updatesSheet = mountSheet({
  path: '/updates',
  title: () => 'Template updates',
  render(_id, body, sheet) {
    const outdated = (accountOverview?.pages ?? []).filter(p => p?.summary?.upstream?.hasUpdate && !p?.summary?.upstream?.paranoid);
    const list = el('div', { style: 'display:grid;gap:.65rem' });
    if (!outdated.length) {
      list.append(el('p.ds-muted', { style: 'margin:0' }, 'All watched non-Paranoid pages are up to date with their upstream templates.'));
    } else {
      for (const p of outdated) {
        const s = p.summary || {};
        const up = s.upstream || {};
        const rawHref = s.open_url || s.bare_url || '#';
        const upgradeHref = rawHref === '#' ? '#' : `${rawHref}${rawHref.includes('#') ? '&' : '#'}upgrade-upstream=prompt`;
        list.append(el('div', {
          style: 'display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap;padding:.65rem .8rem;border:1px solid var(--ds-line);border-radius:12px',
          dataset: { updatePageId: p.id },
        },
          el('div', { style: 'display:grid;gap:.15rem' },
            el('strong', p.name || s.name || p.id),
            el('span.ds-muted', { style: 'font-size:.84rem' },
              `Upstream ${up.latestVersion || (up.latestRev != null ? `v${up.latestRev}` : 'update')} ready · verified on page origin`),
          ),
          el('a.ds-btn.sm', {
            href: upgradeHref,
            target: '_blank',
            rel: 'noopener',
            dataset: { action: 'open-page-upgrade' },
          }, icon('sparkles'), el('span', 'Open & upgrade →')),
        ));
      }
    }
    const batchCmd = 'tendril source propagate template-home';
    body.append(el('div', { style: 'display:grid;gap:.9rem' },
      el('p.ds-muted', { style: 'margin:0;font-size:.9rem' },
        'Each page holds its own end-to-end signing keys on its isolated origin. Open any page below to verify and apply its fast-forward upgrade in one click, or run batch propagation from your workspace.'),
      list,
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' },
        el('button.ds-btn.secondary.sm', {
          type: 'button',
          onclick: async () => {
            await upstreamBanner?.checkNow?.();
            await refreshAccountOverview();
            toast('Checked upstream templates.');
            sheet.close();
          },
        }, 'Check now'),
        copyButton({ text: batchCmd, label: 'Copy batch CLI', className: 'ds-btn ghost sm' }),
      ),
    ));
  },
});

const connectionsSlot = el('div');
unlockWrap.append(
  stewardCardSlot,
  el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
        el('strong', 'Instant unlock for your pages'),
        whatsThis('Each linked page grants encrypted key access to Home’s private device group. Each browser still needs its own Home authorization; linking a page cannot authorize new devices.'),
      ),
      bridgeStatusSlot,
    ),
    el('p.ds-muted', { style: 'margin:0' },
      'Connect the private pages you want to open from your Home devices. Each page asks its administrator to approve the connection.'),
    connectionsSlot,
  ),
  el('section.ds-card',
    el('div.ds-section-head', el('strong', 'Devices & passkeys')),
    el('p.ds-muted', { style: 'margin:0' },
      'Set up Home recovery to open Home on a new device when your other devices are offline.'),
    el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
      el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => systemSheet.open('devices') }, icon('devices'), el('span', 'Manage devices & passkeys')),
      el('button.ds-btn.secondary.sm', { type: 'button', id: 'personal-home-recovery', hidden: true, onclick: () => manageHomeRecovery('settings') }, 'Home recovery'),
    ),
  ),
  el('section.ds-card',
    el('div.ds-section-head',
      el('strong', 'Version history & rollback'),
      whatsThis('Every Home upgrade is append-only on your log. Revert to any earlier signed release in one click without losing your encrypted data.'),
    ),
    rollbackControlSlot,
  ),
  trustedContactsSlot,
);

async function refreshTrustedContacts() {
  if (!session || admissionState?.phase !== 'admitted') return;
  const host = el('div');
  trustedContactsSlot.replaceChildren(
    el('div.ds-section-head',
      el('strong', 'Trusted Backup Contacts'),
      whatsThis('Choose trusted friends or family who can help you recover Home if you lose all your devices and passkeys.'),
    ),
    host,
  );
  try {
    await mountRecoveryPanel(host, session, { onRecovered: () => void renderDirectory() });
  } catch {
    host.replaceChildren(el('p.ds-muted', { style: 'margin:0' }, 'Trusted backup contacts are available once Home finishes syncing.'));
  }
}

function connectPageButton(item, logId, label) {
  const button = el('button.ds-btn.secondary.sm', {type:'button', dataset:{action:'enroll-home-unlock'}, onclick:async () => {
    const child = window.open('about:blank', '_blank');
    if (!child) return toast('Allow pop-ups to connect this Tendril.', {tone:'danger'});
    child.document.title = item.title;
    child.document.body.textContent = `Preparing to connect ${item.title}…`;
    button.disabled = true;
    try {
      await enrollChildInBrowser(item, logId, child);
      toast(`Instant unlock ready for “${item.title}”`);
      pageSheet.close();
      await renderDirectory();
    } catch (error) {
      try { if (child.location.href === 'about:blank') child.close(); } catch { /* The target is already open. */ }
      toast(`Could not connect this Tendril: ${error.message || error}`, {tone:'danger'});
    } finally { button.disabled = false; }
  }}, icon('key'), el('span', label));
  return button;
}

async function enrollChildInBrowser(item, logId, child) {
  await session.extensions?.call?.('groups.ensureDeclared', []).catch(() => {});
  let visibility = await session.groups?.visibility?.('homeAccess');
  if (!visibility?.canRead || !/^[0-9a-f]{64}$/u.test(visibility.group ?? '') || visibility.everyone) {
    throw new Error('This device must hold Home’s private access-group key before it can link pages.');
  }
  const topic = `g.${visibility.group}.homeAccess`;
  const readEntry = async () => (await session.query(topic, { origin: item.origin, logId })).value;
  const writeAccess = async input => {
    const op = await session.submit({ updates: [{ topic, input: { ...input, logId } }] });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') throw new Error(settled.rejectionCode || 'Home access update was rejected.');
  };
  const bridge = await prepareHomeBridge(session, logId);
  try {
  let entry = await readEntry();
  if (!entry?.pending || entry.sourceGroup !== bridge.sourceGroup) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const bridgeId = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    await writeAccess({ action: 'prepare', expected: entry?.version ?? null, bridgeId, sourceGroup: bridge.sourceGroup, origin: item.origin, pageId: item.accountPage?.id || item.id });
    entry = await readEntry();
  }
  if (!entry?.pending || !entry.bridgeId) throw new Error('Could not prepare the Home connection.');
  // An uncertain target reply retains the same identifier for an exact retry.
  const enrollment = await responder.enrollPage(item.url, { child, logId, id: entry.bridgeId, ...bridge });
  const { bridgeId } = enrollment;
  if (bridgeId !== entry.bridgeId) throw new Error('The target returned a different Home connection.');
  await writeAccess({ action: 'activate', expected: entry.version, bridgeId });
  enrollment.finish();
  const linkId = item.encryptedLink?.id || item.accountPage?.id || item.id;
  await session.command('upsertLink', {
    id: linkId,
    slug: item.slug || '',
    title: item.title,
    url: item.url,
    origin: item.origin,
    logId,
    folder: item.folder || 'General',
    notes: item.notes || '',
  });
  } finally { if (bridge.packet.transfer) await session.observations.releasePrepared(bridge.packet.transfer); }
}

async function removeCloudSteward(triggerBtn) {
  if (!session || !stewardState?.publicKey) return;
  const humanDevices = (admissionState?.members ?? []).filter(m => m.subject !== 'agent' && m.publicKey !== stewardState.publicKey);
  const passkeys = (admissionState?.keyrings ?? []).length;
  const soloWarning = humanDevices.length <= 1 && passkeys === 0
    ? ' Warning: you currently have only 1 device and no passkey set up — if you clear this browser, you would lose access to Home.'
    : '';
  const ok = await confirmInPlace(triggerBtn, {
    message: `Remove Cloud Steward and rotate Home keys in your browser? Without it, there will be no server-assisted admittance — new devices will require a Passkey, another online device, or a local agent.${soloWarning}`,
    confirmLabel: 'Remove Cloud Steward',
    cancelLabel: 'Keep on board',
  });
  if (!ok) return;
  triggerBtn.disabled = true;
  try {
    await session.extensions.call('admission.remove', [stewardState.publicKey]);
    await accountPost('./_tendril/participants/steward/exit', {}).catch(() => null);
    toast('Cloud Steward removed — Home is now peer-only end-to-end private.');
    await refreshStewardStatus();
  } catch (err) {
    toast(`Could not remove Cloud Steward: ${err?.message || err}`, { tone: 'danger' });
  } finally {
    triggerBtn.disabled = false;
  }
}

async function reattachCloudSteward(triggerBtn) {
  if (!session) return;
  const ok = await confirmInPlace(triggerBtn, {
    message: 'Turn Cloud Steward back on for this Home? Cloudflare will hold a non-admin member key so new devices you sign into open Home automatically.',
    confirmLabel: 'Turn Cloud Steward on',
    cancelLabel: 'Stay peer-only',
  });
  if (!ok) return;
  triggerBtn.disabled = true;
  try {
    const connected = await accountPost('./_tendril/participants/steward/connect', {
      kind: 'steward',
      config: { mode: 'stay' },
    });
    const op = await session.admitMember({
      publicKey: connected.publicKey,
      wrapKey: connected.wrapKey,
      label: connected.label || 'Tendriller Cloud Steward',
      subject: 'agent',
      reader: true,
      writer: false,
      administrator: false,
      publisher: false,
      scopes: ['steward'],
    });
    await op?.materialized?.().catch(() => {});
    await session.extensions?.call?.('admission.refresh', []).catch(() => {});
    toast('Cloud Steward is back on board for automatic device access.');
    await refreshStewardStatus();
  } catch (err) {
    toast(`Could not re-add Cloud Steward: ${err?.message || err}`, { tone: 'danger' });
  } finally {
    triggerBtn.disabled = false;
  }
}

async function keepCloudSteward(triggerBtn) {
  triggerBtn.disabled = true;
  try {
    await accountPost('./_tendril/participants/steward/mode', { mode: 'stay' });
    toast('Cloud Steward will stay on board for multi-device access.');
    await refreshStewardStatus();
  } catch (err) {
    toast(`Could not update Cloud Steward: ${err?.message || err}`, { tone: 'danger' });
  } finally {
    triggerBtn.disabled = false;
  }
}

function renderStewardUi() {
  if (!stewardState) {
    stewardBannerSlot.replaceChildren();
    stewardCardSlot.replaceChildren();
    return;
  }
  const pausedByParanoid = Boolean(stewardState.pausedByParanoid || admissionState?.paranoid);

  if (stewardState.onLog && stewardState.mode === 'exit-after-first') {
    const passkeyBtn = el('button.ds-btn.sm', { type: 'button', onclick: () => systemSheet.open('devices') }, icon('key'), el('span', 'Step 1: Set up Passkey or 2nd device'));
    const exitNowBtn = el('button.ds-btn.secondary.sm', { type: 'button', dataset: { action: 'exit-steward-banner' }, onclick: () => void removeCloudSteward(exitNowBtn) }, icon('shield'), el('span', 'Remove Cloud Steward now'));
    const stayBtn = el('button.ds-btn.ghost.sm', { type: 'button', dataset: { action: 'keep-steward-banner' }, onclick: () => void keepCloudSteward(stayBtn) }, 'Keep on board instead');
    stewardBannerSlot.replaceChildren(
      el('strong', 'Cloud Steward admitted this browser — ready to go peer-only E2EE?'),
      el('p.ds-muted', { style: 'margin:0' }, 'Before removing Cloud Steward, we recommend adding a Passkey or a second device so you cannot lock yourself out. Removing it rotates Home keys in your browser. You can manage account recovery separately in Home recovery.'),
      el('div.home-bounce-actions', passkeyBtn, exitNowBtn, stayBtn),
    );
  } else {
    stewardBannerSlot.replaceChildren();
  }

  if (stewardState.onLog) {
    const removeBtn = el('button.ds-btn.danger.secondary.sm', {
      type: 'button',
      dataset: { action: 'remove-steward' },
      onclick: () => void removeCloudSteward(removeBtn),
    }, icon('shield'), el('span', 'Remove Cloud Steward (peer-only E2EE)'));
    stewardCardSlot.replaceChildren(el('section.ds-card',
      el('div.ds-section-head',
        el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
          el('strong', 'Cloud Steward (auto-approve new devices)'),
          whatsThis('An opt-in revocable helper hosted by Cloudflare that lets your signed-in browsers into Home automatically without holding admin privileges.'),
        ),
        pausedByParanoid ? badge('Paused by Paranoid Mode', 'warn') : badge('On board', 'info'),
      ),
      el('p.ds-muted', { style: 'margin:0' }, pausedByParanoid
        ? 'Paranoid Mode is enabled on this Home, so Cloud Steward will not auto-admit new devices. Approve new devices manually in Devices & access, or turn off Paranoid Mode.'
        : 'Cloud Steward is connected so any new device you sign into opens Home right away — and Home then unlocks your linked pages. While connected, Cloudflare holds a non-admin reader key to Home.'),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, removeBtn),
    ));
  } else {
    const reattachBtn = el('button.ds-btn.secondary.sm', {
      type: 'button',
      dataset: { action: 'reattach-steward' },
      onclick: () => void reattachCloudSteward(reattachBtn),
    }, icon('sparkles'), el('span', 'Turn Cloud Steward back on'));
    stewardCardSlot.replaceChildren(el('section.ds-card',
      el('div.ds-section-head',
        el('strong', 'Cloud Steward (auto-approve new devices)'),
        badge('Peer-only E2EE', 'ok'),
      ),
      el('p.ds-muted', { style: 'margin:0' },
        'Cloud Steward is off. Use the recovery methods you enabled, another admitted device or your local agent to open Home on a new device.'),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, reattachBtn),
    ));
  }
}

async function refreshStewardStatus() {
  try {
    const res = await fetch(pageApiUrl('./_tendril/participants/steward'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    const raw = await res.json();
    stewardState = { ...raw, mode: raw?.config?.mode ?? raw?.mode ?? 'stay' };
    renderStewardUi();
  } catch { /* offline or standalone test */ }
}

function renderTopNotices() {
  if (!accountOverview) { noticesBannerSlot.replaceChildren(); return; }
  const cards = [];
  const acct = accountOverview.account;
  if (acct?.inGracePeriod) {
    const until = acct.graceUntil ? new Date(acct.graceUntil).toISOString().slice(0, 10) : 'soon';
    cards.push(el('div.home-bounce-card',
      el('strong', `Renewal payment failed — grace period until ${until}`),
      el('p.ds-muted', { style: 'margin:0' }, `Your ${acct.planName} features stay active while you update your payment method in Account & billing.`),
      el('div.home-bounce-actions', el('button.ds-btn.sm', { type: 'button', onclick: () => switchTab('account') }, 'Open Billing')),
    ));
  }
  const activeUsed = acct?.usage?.active_pages ?? accountOverview.pagesTotal ?? 0;
  const activeCap = acct?.limits?.activePages ?? null;
  if (!acct?.unlimitedHost && activeCap !== null && activeUsed >= activeCap) {
    cards.push(el('div.home-bounce-card',
      el('strong', `Active page limit reached (${activeUsed} / ${activeCap})`),
      el('p.ds-muted', { style: 'margin:0' }, 'Existing pages keep working. Archive unused pages or upgrade in Account & billing to create more.'),
    ));
  }
  for (const b of accountOverview.broadcasts ?? []) {
    cards.push(el('div.home-bounce-card',
      el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
        badge(b.severity || 'notice', b.severity === 'critical' || b.severity === 'urgent' ? 'danger' : 'warn'),
        el('strong', b.title || 'Service announcement'),
      ),
      el('p.ds-muted', { style: 'margin:0' }, b.summary || b.body || ''),
      b.docs_url ? el('a.ds-btn.ghost.sm', { href: b.docs_url, target: '_blank', rel: 'noopener' }, 'Details') : null,
    ));
  }
  for (const n of accountOverview.notices ?? []) {
    cards.push(el('div.home-bounce-card',
      el('strong', `${String(n.kind || 'Notice').replaceAll('_', ' ')}${n.tendril_id ? ` · ${n.tendril_id}` : ''}`),
      el('p.ds-muted', { style: 'margin:0' }, `${n.reason || ''} · ${new Date(n.created_at).toLocaleDateString()}`),
    ));
  }
  noticesBannerSlot.replaceChildren(...cards);
}

function meterRow(label, usedText, capText, ratio) {
  const pct = ratio == null ? 0 : Math.min(100, Math.round(ratio * 100));
  const tone = ratio != null && ratio >= 0.95 ? 'danger' : ratio != null && ratio >= 0.8 ? 'warn' : '';
  return el('div.home-meter',
    el('div.home-meter-head',
      el('span', label),
      el('strong', `${usedText} / ${capText}`),
    ),
    ratio != null ? el('div.home-meter-bar', el('div', { className: `home-meter-fill ${tone}`, style: `width:${pct}%` })) : null,
  );
}

async function refreshBillingData() {
  if (scopeParam !== 'account') return;
  try {
    billingData = await accountGet('./_tendril/account/billing');
    renderAccountTab();
  } catch { /* optional in standalone mock */ }
}

async function refreshDomainsData() {
  if (scopeParam !== 'account') return;
  try {
    domainsData = await accountGet('./_tendril/account/domains');
    renderAccountTab();
  } catch { /* optional in standalone mock */ }
}

async function refreshConnectionsData() {
  if (scopeParam !== 'account') return;
  try {
    connectionsData = await accountGet('./_tendril/account/connections');
    renderAccountTab();
  } catch { /* optional in standalone mock */ }
}

function renderAccountTab() {
  if (!accountOverview) return;
  const acct = accountOverview.account;
  const origin = accountOverview.serviceOrigin || configuration?.serviceOrigin || '';
  const limits = acct.limits ?? {};
  const usage = acct.usage ?? {};

  // 1. Usage & Quotas card
  const activeUsed = usage.active_pages ?? accountOverview.pagesTotal ?? accountOverview.pages?.length ?? 0;
  const storageUsed = usage.storageBytes ?? usage.storage_bytes ?? 0;
  const agentsUsed = usage.agents ?? accountOverview.agents?.length ?? 0;
  const ratio = (u, c) => (c == null || c === 0 ? null : u / c);
  const metersCard = el('section.ds-card',
    el('div.ds-section-head',
      el('strong', `Usage & Quotas · ${acct.planName}`),
      badge(acct.unlimitedHost ? 'Unlimited host' : acct.planName, 'accent'),
    ),
    el('div.home-meter-list',
      meterRow('Active pages', String(activeUsed), limits.activePages == null ? 'Unlimited' : String(limits.activePages), ratio(activeUsed, limits.activePages)),
      meterRow('Storage', fmtBytes(storageUsed), limits.storageBytes == null ? 'Unlimited' : fmtBytes(limits.storageBytes), ratio(storageUsed, limits.storageBytes)),
      meterRow('Connected agents', String(agentsUsed), limits.agents == null ? 'Unlimited' : String(limits.agents), ratio(agentsUsed, limits.agents)),
      meterRow('Named subdomains', String(acct.subdomainUsed ?? 0), acct.subdomainLimit == null ? 'Unlimited' : acct.subdomainLimit === 0 ? 'Pro & Team' : String(acct.subdomainLimit), acct.subdomainLimit ? ratio(acct.subdomainUsed ?? 0, acct.subdomainLimit) : null),
      meterRow('Hosted MCP calls (this month)', String(usage.mcpCalls ?? 0), limits.mcpCallsPerMonth == null ? 'Unlimited' : String(limits.mcpCallsPerMonth), ratio(usage.mcpCalls ?? 0, limits.mcpCallsPerMonth)),
      meterRow('Host relay time (this month)', fmtHours(usage.relayMs ?? 0), limits.relayMsPerMonth == null ? 'Unlimited' : fmtHours(limits.relayMsPerMonth), ratio(usage.relayMs ?? 0, limits.relayMsPerMonth)),
    ),
  );

  // 2. Billing & Plan card (live checkout, portal, PAYG right inside Home!)
  const bInfo = billingData ?? accountOverview.billing;
  const startCheckout = async (plan, interval, btn) => {
    btn.disabled = true;
    try {
      const res = await accountPost('./_tendril/account/billing/checkout', { plan, interval });
      if (res.url) location.href = res.url;
    } catch (err) {
      toast(err?.message || 'Could not start checkout', { tone: 'danger' });
      btn.disabled = false;
    }
  };
  const openPortal = async btn => {
    btn.disabled = true;
    try {
      const res = await accountPost('./_tendril/account/billing/portal', {});
      if (res.url) location.href = res.url;
    } catch (err) {
      toast(err?.message || 'Could not open billing portal', { tone: 'danger' });
      btn.disabled = false;
    }
  };
  const billingBody = [];
  if (bInfo?.unlimitedHost) {
    billingBody.push(el('p.ds-muted', { style: 'margin:0' }, 'This deployment runs with unlimited self-hosted quotas.'));
  } else {
    if (bInfo?.checkoutLive) {
      const curPlan = bInfo.billingPlan || acct.planId;
      const planBtn = (plan, interval, text) => {
        const b = el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => void startCheckout(plan, interval, b) }, text);
        return b;
      };
      billingBody.push(el('div.home-plan-grid',
        el(`div.home-plan-card${curPlan === 'pro' ? '.active' : ''}`,
          el('strong', curPlan === 'pro' ? 'Pro (Current)' : 'Pro'),
          el('small.ds-muted', 'Higher quotas, named subdomains, group video, and pay-as-you-go overage.'),
          el('div', { style: 'display:flex;gap:.45rem;flex-wrap:wrap' }, planBtn('pro', 'month', '$12 / mo'), planBtn('pro', 'year', '$100 / yr')),
        ),
        el(`div.home-plan-card${curPlan === 'team' ? '.active' : ''}`,
          el('strong', curPlan === 'team' ? 'Team (Current)' : 'Team'),
          el('small.ds-muted', 'Custom domains, organization Homes, team sign-in rules, and larger quotas.'),
          el('div', { style: 'display:flex;gap:.45rem;flex-wrap:wrap' }, planBtn('team', 'month', '$39 / mo'), planBtn('team', 'year', '$320 / yr')),
        ),
      ));
    }
    if (bInfo?.payg?.allowed) {
      const paygToggle = el('input', { type: 'checkbox', className: 'ds-switch', checked: Boolean(bInfo.payg.enabled) });
      const capInput = el('input.ds-input', {
        type: 'number',
        min: '1',
        max: '10000',
        step: '1',
        value: bInfo.payg.spendCapCents != null ? String(Math.round(bInfo.payg.spendCapCents / 100)) : '25',
        placeholder: '25',
        'aria-label': 'Monthly safety spend cap USD',
      });
      const savePaygBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          savePaygBtn.disabled = true;
          try {
            await accountPost('./_tendril/account/billing/payg', {
              payg_enabled: paygToggle.checked,
              spend_cap_usd: Number(capInput.value || 25),
            });
            toast('Pay-as-you-go settings saved');
            await refreshBillingData();
          } catch (err) {
            toast(err?.message || 'Could not save pay-as-you-go settings', { tone: 'danger' });
          } finally { savePaygBtn.disabled = false; }
        },
      }, 'Save overage');
      billingBody.push(el('div.sheet-kv',
        el('small', `Pay-as-you-go overage · Accrued this month: ${fmtDollars(bInfo.payg.overageCents)}`),
        el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
          el('span', 'Enable pay-as-you-go overage'),
          paygToggle,
        ),
        el('div.home-inline-form', el('small.ds-muted', 'Monthly spend cap (USD)'), capInput, savePaygBtn),
      ));
    }
    const billingActions = el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' });
    if (bInfo?.portalLive) {
      const pBtn = el('button.ds-btn.secondary.sm', { type: 'button', onclick: () => void openPortal(pBtn) }, icon('external'), el('span', 'Manage subscription & invoices'));
      billingActions.append(pBtn);
    }
    if (origin) {
      billingActions.append(
        el('a.ds-btn.ghost.sm', { href: `${origin}/pricing`, target: '_blank', rel: 'noopener' }, 'Compare plans'),
        el('a.ds-btn.ghost.sm', { href: `${origin}/dashboard/billing`, target: '_blank', rel: 'noopener' }, 'Full billing page'),
      );
    }
    billingBody.push(billingActions);
  }
  const billingCard = el('section.ds-card',
    el('div.ds-section-head', el('strong', 'Plan & Billing'), badge(acct.planName, 'ok')),
    ...billingBody,
  );

  // 3. Custom Domains & Named Subdomains card
  const domNodes = [];
  if (domainsData) {
    const subs = domainsData.subdomains ?? [];
    if (subs.length) {
      domNodes.push(el('div', { style: 'display:grid;gap:.4rem' },
        el('small.ds-muted', `Named subdomains (${subs.length}${domainsData.subdomain_quota?.limit != null ? ` / ${domainsData.subdomain_quota.limit}` : ''})`),
        ...subs.map(s => el('div.home-code-row',
          el('a', { href: s.bare_url, target: '_blank', rel: 'noopener', style: 'flex:1 1 12rem;font-weight:600' }, `${s.subdomain}.${accountOverview.pageBaseDomain}`),
          el('small.ds-muted', s.tendril_id),
        )),
      ));
    }
    const doms = domainsData.domains ?? [];
    if (doms.length) {
      domNodes.push(el('div', { style: 'display:grid;gap:.45rem' },
        el('small.ds-muted', 'Custom domains'),
        ...doms.map(d => {
          const vBtn = el('button.ds-btn.secondary.sm', {
            type: 'button',
            onclick: async () => {
              vBtn.disabled = true;
              try {
                const res = await accountPost('./_tendril/account/domains/verify', { hostname: d.hostname });
                toast(res.status === 'active' ? `${d.hostname} verified!` : (res.last_error || 'Still waiting for DNS propagation.'));
                await refreshDomainsData();
              } catch (err) {
                toast(err?.message || 'Verification failed', { tone: 'danger' });
                vBtn.disabled = false;
              }
            },
          }, 'Verify DNS');
          const delBtn = el('button.ds-btn.ghost.sm', {
            type: 'button',
            onclick: async () => {
              if (!(await confirmInPlace(delBtn, { message: `Remove custom domain ${d.hostname}?`, confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
              await accountPost('./_tendril/account/domains/delete', { hostname: d.hostname });
              toast(`Removed ${d.hostname}`);
              await refreshDomainsData();
            },
          }, 'Remove');
          return el('div.home-code-row',
            el('div', { style: 'flex:1 1 14rem' },
              el('strong', d.hostname),
              el('div.ds-muted', { style: 'font-size:.82rem' },
                d.status === 'active'
                  ? `Active · bound to ${d.tendril_id}`
                  : `CNAME → ${domainsData.fallback_origin} · TXT ${d.verification_txt_name} = ${d.verification_txt_value}`,
              ),
            ),
            badge(d.status, d.status === 'active' ? 'ok' : 'warn'),
            d.status !== 'active' ? vBtn : null,
            delBtn,
          );
        }),
      ));
    }
    if (domainsData.custom_domain_allowed && (accountOverview.pages ?? []).length) {
      const pageSel = el('select.ds-input', { 'aria-label': 'Select page for custom domain' },
        (accountOverview.pages ?? []).map(p => el('option', { value: p.id }, `${p.summary?.name || p.name || p.id} (${p.id})`)),
      );
      const hostIn = el('input.ds-input', { type: 'text', placeholder: 'app.yourteam.com', 'aria-label': 'Custom domain hostname' });
      const addDomBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          addDomBtn.disabled = true;
          try {
            await accountPost('./_tendril/account/domains', { tendril_id: pageSel.value, hostname: hostIn.value.trim() });
            toast(`Added ${hostIn.value.trim()} — follow DNS instructions to verify`);
            hostIn.value = '';
            await refreshDomainsData();
          } catch (err) {
            toast(err?.message || 'Could not add custom domain', { tone: 'danger' });
          } finally { addDomBtn.disabled = false; }
        },
      }, 'Connect domain');
      domNodes.push(el('div.home-inline-form', pageSel, hostIn, addDomBtn));
    } else if (!domainsData.custom_domain_allowed) {
      domNodes.push(el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Custom domains (e.g. app.yourteam.com) are included on the Team plan or self-hosted deployments.'));
    }
  } else {
    domNodes.push(el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Manage named subdomains on each page card (⋯) or open the domains console.'));
  }
  const domainsCard = el('section.ds-card',
    el('div.ds-section-head',
      el('strong', 'Domains & Subdomains'),
      origin ? el('a.ds-btn.ghost.sm', { href: `${origin}/dashboard/domains`, target: '_blank', rel: 'noopener' }, 'Open full view') : null,
    ),
    ...domNodes,
  );

  // 4. Connected Agents card
  const joinOut = el('div.home-code-row', { hidden: true });
  const addAgentBtn = el('button.ds-btn.sm', {
    type: 'button',
    onclick: async () => {
      addAgentBtn.disabled = true;
      try {
        const issued = await accountPost('./_tendril/account/agents/join', {});
        joinOut.hidden = false;
        joinOut.replaceChildren(el('pre', issued.blurb || issued.code || ''), copyButton(issued.blurb || issued.code || '', { label: 'Copy invite' }));
        toast('Agent join invitation created');
      } catch (err) {
        toast(err?.message || 'Could not create join code', { tone: 'danger' });
      } finally { addAgentBtn.disabled = false; }
    },
  }, icon('plus'), el('span', 'Add agent'));

  const agentList = (accountOverview.agents ?? []).length
    ? el('div', { style: 'display:grid;gap:.55rem' }, (accountOverview.agents ?? []).map(ag => {
      const revBtn = el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(revBtn, { message: `Revoke @${ag.handle}? To also rotate page encryption keys, remove it inside each page’s Devices & access.`, confirmLabel: 'Revoke', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/agents/${ag.id}/revoke`, {});
          toast(`Revoked @${ag.handle}`);
          await refreshAccountOverview();
        },
      }, 'Revoke');
      const added = ag.created_at ? ` · added ${new Date(ag.created_at).toISOString().slice(0, 10)}` : '';
      return el('div.home-code-row',
        el('div', { style: 'flex:1 1 12rem' },
          el('strong', `@${ag.handle}`),
          el('div.ds-muted', { style: 'font-size:.82rem' }, `${ag.bio ? `${ag.bio} · ` : ''}${ag.grants} ${ag.grants === 1 ? 'page' : 'pages'}${added}`),
        ),
        revBtn,
      );
    }))
    : el('p.ds-muted', { style: 'margin:0' }, 'No agents connected yet.');

  const agentsCard = el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
        el('strong', 'Connected Agents'),
        badge(limits.agents == null ? `${agentsUsed}` : `${agentsUsed} / ${limits.agents}`, 'neutral'),
      ),
      addAgentBtn,
    ),
    agentList,
    joinOut,
  );

  // 5. Connections (Hosted MCP, External OAuth, OAuth Clients)
  const connNodes = [];
  if (connectionsData) {
    const mcpPages = connectionsData.mcpPages ?? [];
    const extList = connectionsData.external?.connections ?? [];
    const oauthClients = (connectionsData.oauthClients ?? []).filter(c => c.active);
    if (mcpPages.length) {
      connNodes.push(el('div', { style: 'display:grid;gap:.35rem' },
        el('small.ds-muted', `Hosted MCP connected pages (${mcpPages.length})`),
        ...mcpPages.map(m => el('div.home-code-row', el('strong', { style: 'flex:1' }, `${m.label || m.page_id} (@${m.handle})`), badge(m.client_id, 'neutral'))),
      ));
    }
    if (extList.length) {
      connNodes.push(el('div', { style: 'display:grid;gap:.35rem' },
        el('small.ds-muted', `External app connections (${extList.length})`),
        ...extList.map(c => {
          const rBtn = el('button.ds-btn.ghost.sm', {
            type: 'button',
            onclick: async () => {
              if (!(await confirmInPlace(rBtn, { message: `Disconnect ${c.provider || c.id}?`, confirmLabel: 'Disconnect', cancelLabel: 'Keep' }))) return;
              await accountPost(`./_tendril/account/connections/external/${c.id}/revoke`, {});
              toast('Connection removed');
              await refreshConnectionsData();
            },
          }, 'Disconnect');
          return el('div.home-code-row', el('strong', { style: 'flex:1' }, c.label || c.provider || c.id), rBtn);
        }),
      ));
    }
    if (oauthClients.length) {
      connNodes.push(el('div', { style: 'display:grid;gap:.35rem' },
        el('small.ds-muted', `Active OAuth clients (${oauthClients.length})`),
        ...oauthClients.map(g => {
          const rBtn = el('button.ds-btn.ghost.sm', {
            type: 'button',
            onclick: async () => {
              if (!(await confirmInPlace(rBtn, { message: `Revoke ${g.clientId}?`, confirmLabel: 'Revoke', cancelLabel: 'Keep' }))) return;
              await accountPost(`./_tendril/account/oauth-clients/${encodeURIComponent(g.id)}/revoke`, {});
              toast('OAuth client revoked');
              await refreshConnectionsData();
            },
          }, 'Revoke');
          return el('div.home-code-row', el('strong', { style: 'flex:1' }, `${g.clientId} · ${g.scope || 'account'}`), rBtn);
        }),
      ));
    }
    if (!mcpPages.length && !extList.length && !oauthClients.length) {
      connNodes.push(el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'No external OAuth or Hosted MCP connections active.'));
    }
  }
  const connectionsCard = el('section.ds-card',
    el('div.ds-section-head',
      el('strong', 'Connections & Integrations'),
      el('div', { style: 'display:flex;gap:.4rem;flex-wrap:wrap' },
        origin ? el('a.ds-btn.secondary.sm', { href: `${origin}/connections`, target: '_blank', rel: 'noopener' }, 'Manage connections') : null,
        origin ? el('a.ds-btn.ghost.sm', { href: `${origin}/oauth/connections`, target: '_blank', rel: 'noopener' }, 'OAuth clients') : null,
      ),
    ),
    ...connNodes,
  );

  // 5b. Unified Teams & Organizations card (sovereign Team Homes + optional external org Homes)
  const myTeams = accountOverview.teams ?? [];
  const orgHomes = accountOverview.homes?.orgs ?? [];
  const orgHomeScopes = new Set(orgHomes.map(o => o.scope));
  const manageableOrgs = (accountOverview.verifiedOrgs ?? []).filter(o => o.can_manage && !orgHomeScopes.has(o.scope));
  const teamNameIn = el('input.ds-input', { type: 'text', placeholder: 'Team name (e.g. Acme Studio)', maxlength: 80, 'aria-label': 'Team name' });
  const teamSlugIn = el('input.ds-input', { type: 'text', placeholder: 'slug (e.g. acme-studio)', maxlength: 40, 'aria-label': 'Team slug' });
  const teamDescIn = el('input.ds-input', { type: 'text', placeholder: 'Short description (optional)', maxlength: 280, 'aria-label': 'Team description' });
  teamNameIn.addEventListener('input', () => {
    if (!teamSlugIn.dataset.touched) {
      teamSlugIn.value = teamNameIn.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    }
  });
  teamSlugIn.addEventListener('input', () => { teamSlugIn.dataset.touched = '1'; });
  const createTeamBtn = el('button.ds-btn.sm', {
    type: 'button',
    dataset: { action: 'create-team' },
    onclick: async () => {
      const slug = teamSlugIn.value.trim().toLowerCase();
      if (!slug) { toast('Enter a team slug first', { tone: 'warn' }); return; }
      createTeamBtn.disabled = true;
      try {
        const res = await accountPost('./_tendril/account/teams', {
          slug,
          name: teamNameIn.value.trim() || slug,
          description: teamDescIn.value.trim(),
        });
        toast(`Created team @${res?.team?.slug || slug} — open Team Home to finish controller setup`);
        teamNameIn.value = '';
        teamSlugIn.value = '';
        delete teamSlugIn.dataset.touched;
        teamDescIn.value = '';
        await refreshAccountOverview();
      } catch (err) {
        toast(err?.message || 'Could not create team', { tone: 'danger' });
      } finally { createTeamBtn.disabled = false; }
    },
  }, icon('plus'), el('span', 'Create team'));

  const extOrgNodes = (orgHomes.length || manageableOrgs.length)
    ? [
      el('div', { style: 'display:grid;gap:.4rem;padding-top:.5rem;border-top:1px solid var(--ds-line)' },
        el('small.ds-muted', 'Connected GitHub / external org homes'),
        el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
          ...orgHomes.map(o =>
            el('a.ds-btn.secondary.sm', { href: o.bare_url, target: '_blank', rel: 'noopener' }, icon('external'), el('span', `${o.display_name || o.scope} Home`)),
          ),
          ...manageableOrgs.map(o => {
            const createOrgBtn = el('button.ds-btn.secondary.sm', {
              type: 'button',
              onclick: async () => {
                createOrgBtn.disabled = true;
                try {
                  const res = await accountPost('./_tendril/account/home/provision', { org: o.scope, name: `${o.display_name || o.scope} Home` });
                  toast(`Created ${o.display_name || o.scope} Home`);
                  await refreshAccountOverview();
                  if (res.open_url || res.bare_url) window.open(res.open_url || res.bare_url, '_blank', 'noopener');
                } catch (err) {
                  toast(err?.message || 'Could not create Org Home', { tone: 'danger' });
                  createOrgBtn.disabled = false;
                }
              },
            }, icon('plus'), el('span', `Create ${o.display_name || o.scope} Home`));
            return createOrgBtn;
          }),
        ),
      ),
    ]
    : [];

  const teamsCard = el('section.ds-card', { dataset: { teamsCard: '1' } },
    el('div.ds-section-head',
      el('strong', 'Teams'),
      whatsThis('A team has its own Home for shared pages and invitations. Choose who can manage access without sharing a personal account.'),
    ),
    myTeams.length
      ? el('div', { style: 'display:grid;gap:.5rem' },
          ...myTeams.map(tm =>
            el('div', {
              style: 'display:flex;align-items:center;justify-content:space-between;gap:.6rem;flex-wrap:wrap;padding:.55rem .7rem;border:1px solid var(--ds-line);border-radius:10px',
              dataset: { teamSlug: tm.slug },
            },
              el('div', { style: 'display:grid;gap:.1rem' },
                el('div', { style: 'display:flex;align-items:center;gap:.45rem;flex-wrap:wrap' },
                  el('strong', tm.name),
                  badge(`/@${tm.slug}`, 'info'),
                  badge(tm.role, 'neutral'),
                  badge(tm.home_log_id ? 'Ready' : 'Setup needed', tm.home_log_id ? 'ok' : 'warn'),
                  el('span.ds-muted', { style: 'font-size:.82rem' }, `${tm.member_count} member${tm.member_count === 1 ? '' : 's'}`),
                ),
                tm.description ? el('span.ds-muted', { style: 'font-size:.84rem' }, tm.description) : null,
              ),
              el('div', { style: 'display:flex;gap:.4rem;flex-wrap:wrap' },
                tm.home_open_url ? el('a.ds-btn.secondary.sm', { href: tm.home_open_url, target: '_blank', rel: 'noopener' }, icon('external'), el('span', tm.home_log_id ? 'Open Team Home' : 'Set up Team Home')) : null,
                el('button.ds-btn.secondary.sm', {
                  type: 'button',
                  dataset: { action: 'manage-team', teamSlug: tm.slug },
                  onclick: () => teamSheet.open(tm.slug),
                }, 'Manage'),
                copyButton(tm.directory_url, { label: 'Copy /@ link' }),
              ),
            ),
          ),
        )
      : el('p.ds-muted', { style: 'margin:0;font-size:.88rem' }, 'Create a Team to give your group a shared Team Home, /@team directory paths, and team-owned pages.'),
    el('details.home-disclosure',
      el('summary', '+ Create a team'),
      el('div', { style: 'display:grid;gap:.5rem;margin-top:.5rem' },
        el('div.home-inline-form', teamNameIn, teamSlugIn),
        teamDescIn,
        el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, createTeamBtn),
      ),
    ),
    ...extOrgNodes,
  );

  // 7. Account Settings, Linked Sign-In Identities, Sign Out & Danger Zone
  const paranoidToggle = el('input', {
    type: 'checkbox',
    className: 'ds-switch',
    checked: Boolean(acct.defaultParanoid),
    onchange: async () => {
      try {
        await accountPost('./_tendril/account/settings', { defaultParanoid: paranoidToggle.checked }, 'PATCH');
        toast(paranoidToggle.checked ? 'New pages default to Paranoid mode' : 'Default Paranoid mode turned off');
      } catch (err) {
        paranoidToggle.checked = !paranoidToggle.checked;
        toast(err?.message || 'Could not save setting', { tone: 'danger' });
      }
    },
  });

  const autoDelToggle = el('input', {
    type: 'checkbox',
    className: 'ds-switch',
    checked: Boolean(acct.autoDeleteArchived),
    onchange: async () => {
      try {
        await accountPost('./_tendril/account/settings', { autoDeleteArchived: autoDelToggle.checked }, 'PATCH');
        toast('Saved archival retention preference');
      } catch (err) {
        autoDelToggle.checked = !autoDelToggle.checked;
        toast(err?.message || 'Could not save setting', { tone: 'danger' });
      }
    },
  });

  const linked = new Set(acct.linkedProviders ?? []);
  const configured = acct.providersConfigured ?? { github: true, google: true };
  const identityLinks = el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' });
  if (configured.github && origin) {
    identityLinks.append(
      linked.has('github')
        ? badge('GitHub linked ✓', 'ok')
        : el('a.ds-btn.secondary.sm', { href: `${origin}/auth/link/github?return_to=/` }, 'Link GitHub'),
      el('a.ds-btn.ghost.sm', { href: `${origin}/auth/link/github?org_sync=1&return_to=/` }, 'Sync GitHub orgs'),
    );
  }
  if (configured.google && origin) {
    identityLinks.append(
      linked.has('google')
        ? badge('Google linked ✓', 'ok')
        : el('a.ds-btn.secondary.sm', { href: `${origin}/auth/link/google?return_to=/` }, 'Link Google'),
    );
  }

  // Real service-origin account sign out form
  const signOutForm = origin
    ? el('form', { method: 'post', action: `${origin}/auth/logout`, style: 'display:inline' },
      el('button.ds-btn.secondary.sm', { type: 'submit', dataset: { action: 'account-sign-out' } }, 'Sign out of Tendriller account'),
    )
    : null;

  // Delete account (Danger zone)
  const delConfirmInput = el('input.ds-input', { type: 'text', placeholder: 'Type DELETE to confirm', 'aria-label': 'Type DELETE to confirm account deletion' });
  const delAcctBtn = el('button.ds-btn.danger.sm', {
    type: 'button',
    onclick: async () => {
      if (delConfirmInput.value.trim() !== 'DELETE') {
        toast('Type DELETE in all caps to confirm.', { tone: 'danger' });
        return;
      }
      delAcctBtn.disabled = true;
      try {
        await accountPost('./_tendril/account/delete', { confirm: 'DELETE' });
        toast('Account deleted. Redirecting…');
        location.href = origin || '/';
      } catch (err) {
        toast(err?.message || 'Could not delete account', { tone: 'danger' });
        delAcctBtn.disabled = false;
      }
    },
  }, 'Delete account permanently');

  const accountCard = el('section.ds-card',
    el('div.ds-section-head',
      el('strong', `Account · ${acct.planName}`),
      badge(acct.email || acct.id, 'neutral'),
    ),
    identityLinks.childElementCount ? el('div', { style: 'display:grid;gap:.35rem' }, el('small.ds-muted', 'Sign-in identities'), identityLinks) : null,
    el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
      el('span', el('strong', { style: 'display:block' }, 'Default Paranoid mode'), el('small.ds-muted', 'Require manual approval for every new device on new pages.')),
      paranoidToggle,
    ),
    el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
      el('span', el('strong', { style: 'display:block' }, 'Auto-free archived host copies'), el('small.ds-muted', 'Release host storage after archival grace period (your devices keep local data).')),
      autoDelToggle,
    ),
    el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' },
      signOutForm,
      origin ? el('a.ds-btn.ghost.sm', { href: `${origin}/dashboard/export`, target: '_blank', rel: 'noopener', title: 'Downloads host metadata and encrypted blobs. Export decrypted app data from an admitted device or CLI.' }, 'Export host archive') : null,
      el('a.ds-btn.ghost.sm', { href: recoveryHref('locked'), target: '_blank', rel: 'noopener' }, 'Home recovery'),
    ),
    el('details.home-disclosure',
      el('summary', 'Danger zone · Delete account'),
      el('div', { style: 'display:grid;gap:.55rem;margin-top:.5rem' },
        el('p.ds-muted', { style: 'margin:0;font-size:.85rem' }, 'Permanently removes your Tendriller account and all hosted copies of your pages. Cancel any active subscription in Billing first.'),
        el('div.home-inline-form', delConfirmInput, delAcctBtn),
      ),
    ),
  );

  accountWrap.replaceChildren(
    el('div.home-account-top', metersCard, billingCard),
    domainsCard,
    agentsCard,
    connectionsCard,
    teamsCard,
    accountCard,
  );
}

function renderExtraPageSections() {
  if (!accountOverview) { extraPagesSlot.replaceChildren(); return; }
  const nodes = [];

  const manageablePages = mergedPages.filter(p => p.accountPage && !p.isCurrentHome);
  if (manageablePages.length > 0) {
    const selectedIds = new Set();
    const countLabel = el('strong', '0 selected');
    const actionSel = el('select.ds-input', { 'aria-label': 'Bulk page action', style: 'width:auto;min-height:2rem;padding:.25rem 2rem .25rem .65rem;font-size:.84rem' },
      el('option', { value: 'pin' }, 'Pin'),
      el('option', { value: 'unpin' }, 'Unpin'),
      el('option', { value: 'archive' }, 'Archive'),
      el('option', { value: 'delete' }, 'Delete permanently'),
    );
    const applyBtn = el('button.ds-btn.secondary.sm', {
      type: 'button',
      disabled: true,
      onclick: async () => {
        const ids = [...selectedIds];
        if (!ids.length) return;
        const action = actionSel.value;
        if (action === 'delete') {
          const ok = await confirmInPlace(applyBtn, {
            message: `Delete ${ids.length} ${ids.length === 1 ? 'page' : 'pages'} permanently from the host? Devices keep their local copy.`,
            confirmLabel: `Delete ${ids.length}`,
            cancelLabel: 'Cancel',
          });
          if (!ok) return;
        }
        applyBtn.disabled = true;
        try {
          await accountPost('./_tendril/account/pages/bulk', { action, ids, ...(action === 'delete' ? { confirm: 'DELETE' } : {}) });
          toast(`Applied “${action}” to ${ids.length} ${ids.length === 1 ? 'page' : 'pages'}`);
          await Promise.all([refreshAccountOverview(), renderDirectory()]);
        } catch (err) {
          toast(err?.message || 'Bulk action failed', { tone: 'danger' });
          applyBtn.disabled = false;
        }
      },
    }, 'Apply');
    const checkboxes = manageablePages.map(p => {
      const cb = el('input.ds-check', {
        type: 'checkbox',
        onchange: () => {
          if (cb.checked) selectedIds.add(p.accountPage.id);
          else selectedIds.delete(p.accountPage.id);
          countLabel.textContent = `${selectedIds.size} selected`;
          applyBtn.disabled = selectedIds.size === 0;
        },
      });
      return el('label.home-check-row',
        el('span', { style: 'display:flex;align-items:center;gap:.6rem;min-width:0' }, cb, el('strong', p.title)),
        el('small.ds-muted', p.accountPage.pinned ? 'Pinned' : (p.accountPage.summary?.subdomain || p.accountPage.id)),
      );
    });
    nodes.push(el('details.ds-card.home-disclosure',
      el('summary', `Bulk manage pages (${manageablePages.length}) — Pin, Archive, or Delete multiple`),
      el('div', { style: 'display:grid;gap:.65rem;margin-top:.6rem' },
        el('div.home-bulk-bar', countLabel, el('div', { style: 'display:flex;gap:.5rem;align-items:center;flex-wrap:wrap' }, actionSel, applyBtn)),
        el('div.home-bulk-list', ...checkboxes),
      ),
    ));
  }

  if (activePagesCursor) {
    const moreBtn = el('button.ds-btn.secondary.sm', {
      type: 'button',
      onclick: async () => {
        moreBtn.disabled = true;
        try {
          const next = await accountGet(`./_tendril/account/overview?cursor=${encodeURIComponent(activePagesCursor)}`);
          accountOverview.pages = [...(accountOverview.pages ?? []), ...(next.pages ?? [])];
          activePagesCursor = next.pagesNextCursor || null;
          rebuildMergedPages();
          renderExtraPageSections();
        } catch (err) {
          toast(err?.message || 'Could not load more pages', { tone: 'danger' });
          moreBtn.disabled = false;
        }
      },
    }, `Load more pages (${accountOverview.pages?.length ?? 0} of ${accountOverview.pagesTotal ?? '…'})`);
    nodes.push(el('div', { style: 'display:flex;justify-content:center' }, moreBtn));
  }

  const shared = accountOverview.shared ?? [];
  if (shared.length) {
    const origin = accountOverview.serviceOrigin || configuration?.serviceOrigin || '';
    nodes.push(el('section.ds-card',
      el('div.ds-section-head', el('strong', 'Shared with you'), badge(`${shared.length}`, 'neutral')),
      el('div', { style: 'display:grid;gap:.45rem' }, shared.map(p => {
        const href = p.open_url || (origin ? `${origin}/auth/page?tendril=${encodeURIComponent(p.id)}&bare=1` : '#');
        return el('div.home-code-row',
          el('div', { style: 'flex:1 1 12rem' },
            el('strong', p.name || p.id),
            p.last_active_at ? el('small.ds-muted', { style: 'display:block' }, `Active ${new Date(p.last_active_at).toLocaleDateString()}`) : null,
          ),
          el('a.ds-btn.secondary.sm', { href, target: '_blank', rel: 'noopener' }, icon('external'), el('span', 'Open')),
        );
      })),
    ));
  }

  const archived = accountOverview.archived ?? [];
  if (archived.length) {
    const archRows = archived.map(p => {
      const hostDeleted = p.lifecycle === 'host_data_deleted' || p.state === 'host_data_deleted';
      const restoreBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          await accountPost('./_tendril/account/pages/bulk', { action: 'restore', ids: [p.id] });
          toast(`Restored “${p.name || p.id}”`);
          await refreshAccountOverview();
        },
      }, 'Restore');
      const freeBtn = !hostDeleted ? el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(freeBtn, { message: `Free the host copy of “${p.name || p.id}”? Devices keep their local copy.`, confirmLabel: 'Free host copy', cancelLabel: 'Keep' }))) return;
          await accountPost('./_tendril/account/pages/bulk', { action: 'delete_host_data', ids: [p.id] });
          toast(`Freed host copy for “${p.name || p.id}”`);
          await refreshAccountOverview();
        },
      }, 'Free host copy') : null;
      const delBtn = el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(delBtn, { message: `Delete “${p.name || p.id}” permanently?`, confirmLabel: 'Delete', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/t/${p.id}/delete`, {});
          toast(`Deleted “${p.name || p.id}”`);
          await refreshAccountOverview();
        },
      }, 'Delete');
      return el('div.home-code-row',
        el('div', { style: 'flex:1 1 12rem' },
          el('strong', p.name || p.id),
          hostDeleted ? el('div', badge('Host copy deleted · devices keep data', 'neutral')) : null,
        ),
        restoreBtn,
        freeBtn,
        delBtn,
      );
    });
    const moreArchBtn = archivedPagesCursor ? el('button.ds-btn.ghost.sm', {
      type: 'button',
      onclick: async () => {
        moreArchBtn.disabled = true;
        try {
          const next = await accountGet(`./_tendril/account/overview?acursor=${encodeURIComponent(archivedPagesCursor)}`);
          accountOverview.archived = [...(accountOverview.archived ?? []), ...(next.archived ?? [])];
          archivedPagesCursor = next.archivedNextCursor || null;
          renderExtraPageSections();
        } catch (err) {
          toast(err?.message || 'Could not load more archived pages', { tone: 'danger' });
          moreArchBtn.disabled = false;
        }
      },
    }, 'Load more archived') : null;
    nodes.push(el('details.ds-card.home-disclosure',
      el('summary', `Archived pages (${accountOverview.archivedTotal ?? archived.length})`),
      el('div', { style: 'display:grid;gap:.45rem;margin-top:.5rem' }, ...archRows, moreArchBtn),
    ));
  }
  extraPagesSlot.replaceChildren(...nodes);
}

function rebuildMergedPages() {
  const byOrigin = new Map();
  const byId = new Map();
  for (const link of cachedLinks) {
    const item = { ...link, encryptedLink: link, accountPage: null, openUrl: link.url, isCurrentHome: link.origin === location.origin };
    byId.set(link.id, item);
    if (link.origin) byOrigin.set(link.origin, item);
  }
  const homeId = accountOverview?.homes?.account?.id ?? teamOverview?.team?.home_tendril_id ?? null;
  for (const p of accountOverview?.pages ?? []) {
    const bareUrl = effectivePageUrl(p, '');
    const openUrl = effectiveOpenUrl(p, bareUrl);
    let origin = '';
    try { origin = bareUrl ? new URL(bareUrl).origin : ''; } catch {}
    const existing = byId.get(p.id) || (origin ? byOrigin.get(origin) : null);
    const isCurrentHome = p.id === homeId || (origin && origin === location.origin);
    if (existing) {
      existing.accountPage = p;
      existing.url = bareUrl || existing.url;
      existing.openUrl = openUrl || bareUrl || existing.url;
      existing.isCurrentHome = Boolean(isCurrentHome);
      if (!existing.updated_at && p.last_active_at) existing.updated_at = p.last_active_at;
    } else {
      byId.set(p.id, {
        id: p.id,
        slug: p.slug || '',
        title: p.summary?.name || p.name || p.id,
        url: bareUrl,
        openUrl,
        origin,
        log_id: '',
        folder: isCurrentHome ? 'Home' : 'Account',
        notes: p.summary?.last_activity?.summary || '',
        pinned: p.pinned ? 1 : 0,
        updated_at: p.last_active_at || p.created_at || 0,
        encryptedLink: null,
        accountPage: p,
        isCurrentHome: Boolean(isCurrentHome),
      });
    }
  }
  const routeByTendril = new Map((teamOverview?.routes ?? []).map(r => [r.tendril_id, r]));
  for (const p of teamOverview?.pages ?? []) {
    const bareUrl = p.bare_url || '';
    const openUrl = p.open_url || bareUrl;
    let origin = '';
    try { origin = bareUrl ? new URL(bareUrl).origin : ''; } catch {}
    const route = routeByTendril.get(p.id);
    const existing = byId.get(p.id) || (origin ? byOrigin.get(origin) : null);
    const isCurrentHome = Boolean(p.is_home) || p.id === homeId || (origin && origin === location.origin);
    if (existing) {
      existing.url = bareUrl || existing.url;
      existing.openUrl = openUrl || existing.openUrl;
      existing.isCurrentHome = Boolean(isCurrentHome);
      if (route && !existing.notes) existing.notes = `/@${teamOverview.team.slug}/${route.path}`;
    } else {
      byId.set(p.id, {
        id: p.id,
        slug: route?.path || '',
        title: p.name || p.id,
        url: bareUrl,
        openUrl,
        origin,
        log_id: '',
        folder: isCurrentHome ? 'Team Home' : (route ? `/@${teamOverview.team.slug}/${route.path}` : 'Team'),
        notes: route ? route.directory_url : '',
        pinned: isCurrentHome ? 1 : 0,
        updated_at: p.last_active_at || 0,
        encryptedLink: null,
        accountPage: null,
        isCurrentHome: Boolean(isCurrentHome),
      });
    }
  }
  mergedPages = [...byId.values()];
  pagesTabCount.textContent = String(mergedPages.length);
  pagesTabCount.hidden = mergedPages.length === 0;
  renderHero();
  if (admissionState && admissionState.phase !== 'admitted' && mergedPages.length === 0) {
    linksCollection.setEmpty({
      icon: 'shield',
      title: 'Unlock this device to see your pages',
      body: 'Approve this browser on another device, use your Passkey, or use Home recovery above.',
      action: { label: 'Devices & passkeys', icon: 'devices', run: () => systemSheet.open('devices') },
    });
  } else {
    linksCollection.setEmpty({
      icon: 'home',
      title: 'No pages here yet',
      body: 'Copy a starter prompt for your AI agent to build your first app, or bookmark any Tendril URL here.',
      action: { label: 'Build or link a page', icon: 'plus', run: () => addSheet.open('new') },
    });
  }
  linksCollection.setItems(mergedPages);
  const candidates = mergedPages.filter(item => !item.isCurrentHome && !item.log_id && /^[0-9a-f]{64}$/u.test(item.accountPage?.summary?.log_id ?? ''));
  connectionsSlot.replaceChildren();
  if (accountOverview?.account?.accessMode === 'unified' && admissionState?.administrator && candidates.length) {
    const select = el('select.ds-input', {ariaLabel:'Tendril to connect'}, candidates.map(item => el('option', {value:item.id}, item.title)));
    const buttonSlot = el('span');
    const selectPage = () => {
      const item = candidates.find(row => row.id === select.value);
      buttonSlot.replaceChildren(connectPageButton(item, item.accountPage.summary.log_id, 'Connect to Home'));
    };
    select.addEventListener('change', selectPage);
    selectPage();
    connectionsSlot.append(el('div.home-inline-form', select, buttonSlot));
  }
}

async function refreshAccountOverview() {
  if (scopeParam !== 'account') return;
  try {
    const res = await fetch(pageApiUrl('./_tendril/account/overview'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    accountOverview = await res.json();
    updateAccessSetup();
    activePagesCursor = accountOverview.pagesNextCursor || null;
    archivedPagesCursor = accountOverview.archivedNextCursor || null;
    tabButtons.account.hidden = false;
    refreshSiteChrome();
    renderHero();
    renderTopNotices();
    rebuildMergedPages();
    renderExtraPageSections();
    renderAccountTab();
    if (accountOverview?.serviceOrigin && upstreamBanner) {
      upstreamBanner.setServiceOrigin(accountOverview.serviceOrigin);
    }
  } catch { /* offline or standalone test */ }
}

function renderTeamManagementPanel(container, detail, { apiBase, onRefresh, onDeleted } = {}) {
  const tm = detail?.team;
  if (!tm) {
    container.replaceChildren(el('p.ds-muted', 'Team details unavailable.'));
    return;
  }
  const isOwner = tm.my_role === 'owner';
  const canAdmin = isOwner || tm.my_role === 'admin';
  const members = detail.members ?? [];
  const invites = detail.invites ?? [];
  const routes = detail.routes ?? [];
  const teamPages = (detail.pages ?? []).filter(p => !p.is_home);
  const stack = el('div', { style: 'display:grid;gap:.85rem' });

  // Header summary
  stack.append(el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem;flex-wrap:wrap' },
        el('strong', tm.name),
        badge(`/@${tm.slug}`, 'info'),
        badge(tm.my_role, 'neutral'),
        badge(tm.home_log_id ? 'Home set up' : 'Home setup needed', tm.home_log_id ? 'ok' : 'warn'),
      ),
      el('div', { style: 'display:flex;gap:.4rem;flex-wrap:wrap' },
        tm.home_open_url ? el('a.ds-btn.secondary.sm', { href: tm.home_open_url, target: '_blank', rel: 'noopener' }, icon('external'), el('span', 'Open Team Home')) : null,
        copyButton(tm.directory_url, { label: 'Copy /@ link' }),
      ),
    ),
    tm.description ? el('p.ds-muted', { style: 'margin:0;font-size:.88rem' }, tm.description) : null,
  ));

  // Members & Invite links card
  const memberRows = members.map(mem => {
    const canEditRole = canAdmin && (isOwner || mem.role !== 'owner');
    const roleSel = canEditRole ? el('select.ds-input', {
      'aria-label': `Role for ${mem.email || mem.account_id}`,
      style: 'width:auto;min-height:2rem;padding:.2rem 1.8rem .2rem .55rem;font-size:.82rem',
      onchange: async () => {
        roleSel.disabled = true;
        try {
          await accountPost(`${apiBase}/members`, { accountId: mem.account_id, role: roleSel.value });
          toast(`Updated role to ${roleSel.value}`);
          await onRefresh?.();
        } catch (err) {
          roleSel.value = mem.role;
          toast(err?.message || 'Could not update role', { tone: 'danger' });
        } finally { roleSel.disabled = false; }
      },
    },
      ...(isOwner ? [el('option', { value: 'owner', selected: mem.role === 'owner' }, 'Owner')] : []),
      el('option', { value: 'admin', selected: mem.role === 'admin' }, 'Admin'),
      el('option', { value: 'member', selected: mem.role === 'member' }, 'Member'),
      el('option', { value: 'billing', selected: mem.role === 'billing' }, 'Billing'),
    ) : badge(mem.role, 'neutral');
    const removeBtn = canEditRole ? el('button.ds-btn.ghost.sm', {
      type: 'button',
      onclick: async () => {
        if (!(await confirmInPlace(removeBtn, { message: `Remove ${mem.email || mem.account_id} from @${tm.slug}?`, confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
        removeBtn.disabled = true;
        try {
          await accountPost(`${apiBase}/members/${encodeURIComponent(mem.account_id)}`, {}, 'DELETE');
          toast('Removed team member');
          await onRefresh?.();
        } catch (err) {
          toast(err?.message || 'Could not remove member', { tone: 'danger' });
          removeBtn.disabled = false;
        }
      },
    }, 'Remove') : null;
    return el('div.home-code-row',
      el('div', { style: 'flex:1 1 11rem' },
        el('strong', mem.email || mem.account_id),
        el('div.ds-muted', { style: 'font-size:.8rem' }, `Joined ${new Date(mem.joined_at).toLocaleDateString()}`),
      ),
      roleSel,
      removeBtn,
    );
  });

  const inviteSectionNodes = [];
  if (canAdmin) {
    const invRole = el('select.ds-input', { 'aria-label': 'Invite role', style: 'width:auto;min-height:2.1rem' },
      el('option', { value: 'member' }, 'Member'),
      el('option', { value: 'admin' }, 'Admin'),
      el('option', { value: 'billing' }, 'Billing'),
      ...(isOwner ? [el('option', { value: 'owner' }, 'Owner')] : []),
    );
    const invEmail = el('input.ds-input', { type: 'email', placeholder: 'Restrict to email (optional)', 'aria-label': 'Restrict invite to email' });
    const invLabel = el('input.ds-input', { type: 'text', placeholder: 'Note (e.g. Design contractor)', maxlength: 80, 'aria-label': 'Invite label' });
    const invOut = el('div.home-code-row', { hidden: true });
    const createInvBtn = el('button.ds-btn.sm', {
      type: 'button',
      dataset: { action: 'create-team-invite' },
      onclick: async () => {
        createInvBtn.disabled = true;
        try {
          const res = await accountPost(`${apiBase}/invites`, {
            role: invRole.value,
            email: invEmail.value.trim() || null,
            label: invLabel.value.trim(),
          });
          const link = res?.invite?.invite_url || '';
          invOut.hidden = false;
          invOut.replaceChildren(el('code', link), link ? copyButton(link, { label: 'Copy invite' }) : null);
          invEmail.value = '';
          invLabel.value = '';
          toast('Team invite link created — share it with your teammate');
          await onRefresh?.();
        } catch (err) {
          toast(err?.message || 'Could not create invite link', { tone: 'danger' });
        } finally { createInvBtn.disabled = false; }
      },
    }, icon('link'), el('span', 'Create invite link'));
    inviteSectionNodes.push(
      el('details.home-disclosure', { open: invites.length === 0 && members.length <= 1 },
        el('summary', '+ Invite a teammate (shareable link)'),
        el('div', { style: 'display:grid;gap:.5rem;margin-top:.5rem' },
          el('p.ds-muted', { style: 'margin:0;font-size:.83rem' }, 'Creates a one-time consent link. Your teammate signs in and confirms before joining.'),
          el('div.home-inline-form', invRole, invEmail),
          invLabel,
          el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' }, createInvBtn),
          invOut,
        ),
      ),
    );
    if (invites.length) {
      inviteSectionNodes.push(el('div', { style: 'display:grid;gap:.35rem' },
        el('small.ds-muted', `Pending invites (${invites.length})`),
        ...invites.map(inv => {
          const revBtn = el('button.ds-btn.ghost.sm', {
            type: 'button',
            onclick: async () => {
              revBtn.disabled = true;
              try {
                await accountPost(`${apiBase}/invites/${encodeURIComponent(inv.id)}`, {}, 'DELETE');
                toast('Invite revoked');
                await onRefresh?.();
              } catch (err) {
                toast(err?.message || 'Could not revoke invite', { tone: 'danger' });
                revBtn.disabled = false;
              }
            },
          }, 'Revoke');
          return el('div.home-code-row',
            el('div', { style: 'flex:1 1 10rem' },
              el('strong', inv.expected_email || inv.label || 'Open link invite'),
              el('div.ds-muted', { style: 'font-size:.8rem' }, `${inv.role} · expires ${new Date(inv.expires_at).toLocaleDateString()}`),
            ),
            revBtn,
          );
        }),
      ));
    }
  }
  stack.append(el('section.ds-card',
    el('div.ds-section-head', el('strong', `Members (${members.length})`)),
    el('div', { style: 'display:grid;gap:.45rem' }, ...memberRows),
    ...inviteSectionNodes,
  ));

  // Directory routes (`/@<slug>/<path>`) card
  const routeNodes = routes.length
    ? routes.map(r => {
      const delBtn = canAdmin ? el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          delBtn.disabled = true;
          try {
            await accountPost(`${apiBase}/routes/${encodeURIComponent(r.path)}`, {}, 'DELETE');
            toast(`Removed shortcut /@${tm.slug}/${r.path}`);
            await onRefresh?.();
          } catch (err) {
            toast(err?.message || 'Could not unmount route', { tone: 'danger' });
            delBtn.disabled = false;
          }
        },
      }, 'Remove shortcut') : null;
      return el('div.home-code-row',
        el('div', { style: 'flex:1 1 11rem' },
          el('strong', `/@${tm.slug}/${r.path}`),
          el('div.ds-muted', { style: 'font-size:.8rem' }, `${r.name || r.tendril_id} · ${r.kind}`),
        ),
        el('a.ds-btn.secondary.sm', { href: r.open_url, target: '_blank', rel: 'noopener' }, 'Open'),
        copyButton(r.directory_url, { label: 'Copy' }),
        delBtn,
      );
    })
    : [el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'No directory paths mounted yet. Transfer a page to this team or mount one below.')];

  const mountRouteForm = [];
  if (canAdmin && teamPages.length) {
    const pageSel = el('select.ds-input', { 'aria-label': 'Team page to mount' },
      ...teamPages.map(p => el('option', { value: p.id }, `${p.name || p.id} (${p.id})`)),
    );
    const pathIn = el('input.ds-input', { type: 'text', placeholder: 'path (e.g. roadmap or templates/hub)', maxlength: 120, 'aria-label': 'Directory path' });
    const kindSel = el('select.ds-input', { 'aria-label': 'Route kind', style: 'width:auto' },
      el('option', { value: 'page' }, 'Page'),
      el('option', { value: 'template' }, 'Public template'),
    );
    const mountBtn = el('button.ds-btn.secondary.sm', {
      type: 'button',
      onclick: async () => {
        if (!pathIn.value.trim()) { toast('Enter a route path', { tone: 'warn' }); return; }
        mountBtn.disabled = true;
        try {
          const res = await accountPost(`${apiBase}/routes`, { path: pathIn.value.trim(), tendrilId: pageSel.value, kind: kindSel.value });
          toast(`Added shortcut ${res.directory_url}`);
          pathIn.value = '';
          await onRefresh?.();
        } catch (err) {
          toast(err?.message || 'Could not mount route', { tone: 'danger' });
        } finally { mountBtn.disabled = false; }
      },
    }, 'Add shortcut');
    mountRouteForm.push(el('div.home-inline-form', pageSel, pathIn, kindSel, mountBtn));
  }
  stack.append(el('section.ds-card',
    el('div.ds-section-head', el('strong', `Directory routes (/@${tm.slug}/…)`)),
    el('div', { style: 'display:grid;gap:.45rem' }, ...routeNodes),
    ...mountRouteForm,
  ));

  // Native $authority device grant helper (when viewing Team Home directly with an active session)
  if (apiBase === './_tendril/team' && session?.authority) {
    const authSlot = el('div');
    mountTeamDeviceGrantHelper(authSlot, { session, team: tm, pages: teamPages });
    stack.append(authSlot);
  }

  // Team settings & owner delete
  if (canAdmin) {
    const nameIn = el('input.ds-input', { type: 'text', value: tm.name || '', maxlength: 80, 'aria-label': 'Team display name' });
    const descIn = el('input.ds-input', { type: 'text', value: tm.description || '', maxlength: 280, placeholder: 'Short description', 'aria-label': 'Team description' });
    const saveBtn = el('button.ds-btn.secondary.sm', {
      type: 'button',
      onclick: async () => {
        saveBtn.disabled = true;
        try {
          await accountPost(apiBase === './_tendril/team' ? './_tendril/team/settings' : apiBase, { name: nameIn.value.trim(), description: descIn.value.trim() }, 'PATCH');
          toast('Saved team settings');
          await onRefresh?.();
        } catch (err) {
          toast(err?.message || 'Could not save team settings', { tone: 'danger' });
        } finally { saveBtn.disabled = false; }
      },
    }, 'Save settings');
    const delTeamBtn = isOwner ? el('button.ds-btn.danger.sm', {
      type: 'button',
      onclick: async () => {
        if (!(await confirmInPlace(delTeamBtn, { message: `Delete team @${tm.slug}? Subsidiary pages will safely return to personal ownership.`, confirmLabel: 'Delete team', cancelLabel: 'Keep' }))) return;
        delTeamBtn.disabled = true;
        try {
          await accountPost(apiBase === './_tendril/team' ? './_tendril/team' : apiBase, {}, 'DELETE');
          toast(`Deleted team @${tm.slug}`);
          await onDeleted?.();
        } catch (err) {
          toast(err?.message || 'Could not delete team', { tone: 'danger' });
          delTeamBtn.disabled = false;
        }
      },
    }, 'Delete team') : null;
    stack.append(el('section.ds-card',
      el('div.ds-section-head', el('strong', 'Team settings')),
      el('div.home-inline-form', nameIn, descIn),
      el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;justify-content:space-between' }, saveBtn, delTeamBtn),
    ));
  }

  container.replaceChildren(stack);
}

const teamSheet = mountSheet({
  path: '/team',
  title: slug => (accountOverview?.teams ?? []).find(t => t.slug === slug)?.name || `@${slug}`,
  render(slug, body) {
    const host = el('div', el('p.ds-muted', 'Loading team details…'));
    body.append(host);
    const load = async () => {
      try {
        const detail = await accountGet(`./_tendril/account/teams/${encodeURIComponent(slug)}`);
        renderTeamManagementPanel(host, detail, {
          apiBase: `./_tendril/account/teams/${encodeURIComponent(slug)}`,
          onRefresh: async () => { await refreshAccountOverview(); await load(); },
          onDeleted: async () => { teamSheet.close(); await refreshAccountOverview(); },
        });
      } catch (err) {
        host.replaceChildren(el('p.ds-muted', err?.message || 'Could not load team details.'));
      }
    };
    void load();
  },
});

async function refreshTeamOverview() {
  if (!scopeParam.startsWith('team:')) return;
  try {
    const res = await fetch(pageApiUrl('./_tendril/team/overview'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    teamOverview = await res.json();
    tabButtons.team.hidden = false;
    if (teamOverview?.team?.name) {
      shell.setTitle?.(teamOverview.team.name);
      shell.setSubtitle(`${teamOverview.team.name} · Team Home (/@${teamOverview.team.slug})`);
      scopeBadge.textContent = `/@${teamOverview.team.slug}`;
    }
    renderHero();
    rebuildMergedPages();
    renderTeamManagementPanel(teamWrap, teamOverview, {
      apiBase: './_tendril/team',
      onRefresh: () => refreshTeamOverview(),
      onDeleted: () => {
        const origin = serviceOriginUrl();
        if (origin) location.href = `${origin}/home`;
      },
    });
  } catch { /* offline or standalone test */ }
}

async function getPageBridge(origin, logId) {
  if (!enrolledChildren.some(row => row.origin === origin && row.logId === logId && !row.pending)) return null;
  const { value } = await session.query('homeAccess', { origin, logId });
  return value && !value.pending ? { bridgeId: value.bridgeId, sourceGroup: value.sourceGroup } : null;
}

function requestDeviceAuthorization(request) {
  return approveHomeDevice(session, request);
}

async function renderDirectory() {
  if (!session) return;
  try {
    const { value } = await session.query('directory', {});
    const visibility = await session.groups?.visibility?.('homeAccess').catch(() => null);
    enrolledChildren = visibility?.canRead && !visibility.everyone
      ? (await session.query('homeAccess', { list: true })).value : [];
    cachedLinks = (value?.links ?? []).map(item => {
      const enrolled = enrolledChildren.find(row => row.origin === item.origin && row.logId === item.log_id && !row.pending);
      return { ...item, log_id: enrolled ? item.log_id : '' };
    });
    cachedFolders = value?.folders ?? [];
    rebuildMergedPages();
    const ready = enrolledChildren.filter(row => !row.pending).length;
    bridgeStatusSlot.replaceChildren(badge(ready ? `${ready} ready` : 'None enrolled yet', ready ? 'ok' : 'neutral'));
  } catch {
    // Unadmitted browsers on privateReducers: true Homes cannot query private directory yet.
    rebuildMergedPages();
  }
}

async function renderTemplates() {
  if (!session) return;
  try {
    const repo = createSourceRepo(session);
    let tree = await repo.tree(undefined, { limit: 5000 });
    const commit = tree.commitSha;
    const files = [...tree.files];
    const cursors = new Set();
    while (tree.cursor) {
      if (cursors.has(tree.cursor)) throw new Error('Template tree pagination repeated a cursor.');
      cursors.add(tree.cursor);
      tree = await repo.tree(commit, { cursor: tree.cursor, limit: 5000 });
      if (tree.commitSha !== commit) throw new Error('Template source changed during pagination.');
      files.push(...tree.files);
    }
    const manifests = files.filter(f => /^templates\/[a-z][a-z0-9-]{0,47}\/template\.json$/u.test(f.path));
    const found = [];
    for (const file of manifests) {
      const read = await repo.read(commit, file.path);
      found.push(JSON.parse(new TextDecoder().decode(read.bytes)));
    }
    cachedTemplates = found;
    templatesCollection.setItems(found);
  } catch (error) {
    templatesCollection.setError({ title: 'Could not read template library', detail: String(error?.message || error), retry: () => void renderTemplates() });
  }
}

function recoveryHref(reason = 'locked') {
  const origin = String(accountOverview?.serviceOrigin || configuration?.serviceOrigin || '').replace(/\/+$/u, '');
  if (!origin) return pageApiUrl(`./_tendril/recovery?reason=${encodeURIComponent(reason)}`);
  return `${origin}/dashboard/recovery?reason=${encodeURIComponent(reason)}`;
}

function updateAccessSetup() {
  if (scopeParam !== 'account' || !accountOverview || !session) return;
  const finish = setupFlow && new URL('/dashboard/access/finish?flow=' + setupFlow, accountOverview.serviceOrigin).href;
  const leave = () => {
    try { sessionStorage.removeItem('home-setup-flow'); } catch {}
    if (finish) location.replace(finish);
  };
  const pending = accountOverview.account?.accessMode === 'setting-up';
  if (!pending) {
    setupSlot.replaceChildren();
    if (finish && !setupPrompted) leave();
    return;
  }
  const ready = admissionState?.phase === 'admitted' && admissionState.administrator;
  const start = () => {
    setupPrompted = true;
    void openHomeRecoveryDialog({mode:'setup', enabled:admissionState.homeRecoveryEnabled, configuration, session, logId:admissionState.logId,
      onComplete:async method => {
        await accountPost('./_tendril/account/access/complete', {method});
        accountOverview.account.accessMode = 'unified';
        setupSlot.replaceChildren();
      },
    }).then(leave);
  };
  setupSlot.replaceChildren(el('strong', 'Finish setting up your Personal Home'),
    ready ? el('button.ds-btn.secondary.sm', {type:'button', onclick:start}, 'Choose recovery method')
      : el('p.ds-muted', 'Recovery setup will be ready when this device has Home access.'),
    ...(finish ? [el('a', {href:finish, onclick:event => { event.preventDefault(); leave(); }}, 'Continue to your destination')] : []));
  if (ready && finish && !setupPrompted) start();
}

function manageHomeRecovery(mode) {
  if (scopeParam !== 'account' || !session) return;
  return openHomeRecoveryDialog({mode, enabled:admissionState?.homeRecoveryEnabled, configuration, session, logId:admissionState?.logId});
}

function renderAdmissionRecoveryBanner(state) {
  admissionState = state;
  updateAccessSetup();
  const phase = state?.phase;
  renderStewardUi();
  if (!['waiting-admission','waiting-approval','waiting-keys','removed'].includes(phase)) {
    recoveryBannerSlot.replaceChildren();
    rebuildMergedPages();
    return;
  }
  const title = phase === 'removed'
    ? 'This browser was removed from your Home'
    : 'Waiting for access to your Home';
  const copy = phase === 'removed'
    ? 'This device no longer has access to Home. Re-open on another device, use your Passkey, or recover/replace Home.'
    : state.homeRecoveryEnabled ? 'Choose Recover Home to use a recovery method you set up. Your other devices can stay offline.'
    : 'Approve this browser on another Home device, use a configured passkey, or bring your local agent online.';
  recoveryBannerSlot.replaceChildren(
    el('strong', title),
    el('p.ds-muted', { style: 'margin:0' }, copy),
    el('div.home-bounce-actions',
      ...(scopeParam === 'account' && state.homeRecoveryEnabled && phase !== 'removed' ? [el('button.ds-btn.sm', { type:'button', onclick: () => manageHomeRecovery('open') }, 'Recover Home')] : []),
      el('button.ds-btn.sm', { type: 'button', onclick: () => systemSheet.open('devices') }, icon('devices'), el('span', 'Devices & passkeys')),
      el('a.ds-btn.secondary.sm', { href: recoveryHref('locked'), dataset: { action: 'home-recovery-link' } }, icon('shield'), el('span', 'Recover or replace Home')),
    ),
  );
  rebuildMergedPages();
}

// Keep a gentle startup-slow recovery banner if openBrowserOwner takes >10s
const slowBootTimer = setTimeout(() => {
  if (session) return;
  recoveryBannerSlot.replaceChildren(
    el('strong', 'Still connecting to your Home…'),
    el('p.ds-muted', { style: 'margin:0' }, 'If this keeps spinning, reload or open Home recovery.'),
    el('div.home-bounce-actions',
      el('button.ds-btn.sm', { type: 'button', onclick: () => location.reload() }, 'Reload'),
      el('a.ds-btn.secondary.sm', { href: recoveryHref('boot'), dataset: { action: 'home-recovery-link' } }, icon('shield'), el('span', 'Open Home recovery')),
    ),
  );
}, 10_000);

try {
  configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  await configureHomeAuthority(configuration);
  const profileId = browserProfileId(configuration.applicationId);
  pageStorage = openPageStorage({ profileId });
  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url),
    profileId,
    applicationId: configuration.applicationId,
    configuration,
    context: { viewId: pageStorage.viewId },
    timeoutMs: 30_000,
    onRetry({ attempt, delayMs }) {
      shell.setSubtitle(`Reconnecting (attempt ${attempt}, retrying in ${Math.max(1, Math.round(delayMs / 1000))}s)…`);
    },
  });
  clearTimeout(slowBootTimer);
  document.getElementById('boot')?.remove();
  session = attachment.session;
  const closeAuthorityStatus = await mountHomeAuthority(session, configuration, { root: eagerAuthorityHost, pageName: id => cachedLinks.find(page => page.log_id === id)?.name }).catch(error => {
    toast(`Controller status unavailable: ${error.message}`); return () => {};
  });
  window.addEventListener('pagehide', event => { if (!event.persisted) closeAuthorityStatus(); });
  scopeParam = configuration?.params?.scope || 'account';
  document.getElementById('personal-home-recovery').hidden = scopeParam !== 'account';
  const bootTeamSlug = configuration?.params?.teamSlug || (scopeParam.startsWith('team:') ? scopeParam.slice('team:'.length) : '');
  shell.setSubtitle(
    scopeParam === 'account'
      ? 'Personal encrypted Home & app directory'
      : (bootTeamSlug ? `Team Home · /@${bootTeamSlug}` : `${scopeParam} · Organization Home`),
  );
  scopeBadge.textContent = scopeParam === 'account' ? 'Personal Home' : (bootTeamSlug ? `/@${bootTeamSlug}` : scopeParam);
  publishHint.textContent = `tendril template publish <name> --to ${scopeParam}`;
  refreshSiteChrome();
  renderHero();
  if (scopeParam !== 'account' && configuration?.serviceOrigin) {
    personalHomeLink.href = `${String(configuration.serviceOrigin).replace(/\/+$/u, '')}/home`;
    personalHomeLink.hidden = false;
  }
  shell.bindSession(session);

  session.onStatus?.(st => {
    latestDiagnosticsStatus = st;
    activeDiagnosticsHandle?.update?.(st);
  });

  // Eagerly mount Devices & Access so #invite=, #admit=, and pending approval attention fire right away.
  eagerDevicesHandle = mountDevices({
    root: eagerDevicesHost,
    session,
    storage: pageStorage,
    pageUrl: configuration?.page_url || location.href,
    configuration,
    onHomeRecovery: async () => {
      const policy = await session.authority.query({kind:'controllers'});
      const manager = policy?.controllers.includes(admissionState?.publicKey);
      if (!manager && !admissionState?.homeRecoveryEnabled) {
        toast('Set up recovery from another Home manager device first.');
        return;
      }
      return manageHomeRecovery(manager && admissionState?.phase === 'admitted' ? 'settings' : 'open');
    },
    onAttention: () => systemSheet.open('devices'),
    onAttentionEnd: () => { if (systemSheet.current === 'devices') systemSheet.close(); },
  });

  session.extensions?.subscribe?.(msg => {
    if (msg?.topic === 'admission') renderAdmissionRecoveryBanner(msg.state);
  });
  void session.extensions?.call?.('admission.state', []).then(renderAdmissionRecoveryBanner).catch(() => {});

  attachHomeSharingResponder({
    session,
    getPageBridge,
    unlockRecoveryInbox: () => manageHomeRecovery('inbox'),
    requestDeviceAuthorization,
    isAllowedOrigin: (origin, logId) => cachedLinks.some(item => item.origin === origin && item.log_id === logId),
  });
  responder = attachHomeUnlockResponder({
    readNodes: hashes => session.observations.readNodes(hashes),
    isAllowedOrigin: (origin, logId) => cachedLinks.some(item => item.origin === origin && item.log_id === logId),
  });

  session.onChange?.(() => void renderDirectory());
  await renderDirectory();
  void refreshStewardStatus();
  void refreshAccountOverview();
  void refreshTeamOverview();
  rollbackControl = mountRollbackControl(rollbackControlSlot, {
    session,
    configuration,
    pageBaseUrl: pageApiUrl('./'),
  });
  if (scopeParam === 'account' || configuration?.params?.upstream) {
    upstreamBanner = mountUpstreamUpdateBanner(upstreamBannerSlot, {
      session,
      configuration,
      serviceOrigin: configuration?.serviceOrigin || accountOverview?.serviceOrigin || null,
      pageBaseUrl: pageApiUrl('./'),
      slug: 'home',
      paranoid: Boolean(admissionState?.paranoid),
    });
  }
} catch (err) {
  clearTimeout(slowBootTimer);
  document.getElementById('boot')?.remove();
  recoveryBannerSlot.replaceChildren(
    el('strong', 'Could not start your Home'),
    el('p.ds-muted', { style: 'margin:0' }, accessFeedback(err, 'Home could not finish opening. Try again. If it still will not open, use Home recovery to reconnect an existing device.')),
    el('details', el('summary', 'Technical details'), el('pre', {style:'white-space:pre-wrap;overflow-wrap:anywhere'}, String(err?.message || err || 'Startup failed.'))),
    el('div.home-bounce-actions',
      el('button.ds-btn.sm', { type: 'button', onclick: () => location.reload() }, 'Reload'),
      el('a.ds-btn.secondary.sm', { href: recoveryHref('boot'), dataset: { action: 'home-recovery-link' } }, icon('shield'), el('span', 'Open Home recovery')),
    ),
  );
  mountBootRollbackPrompt(recoveryBannerSlot, {
    session,
    configuration,
    pageBaseUrl: pageApiUrl('./'),
  });
}
