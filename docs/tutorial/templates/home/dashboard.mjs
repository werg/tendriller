import { brandName, branded } from '@tendriller/kit/helpers/brand';
import {observeAdmission, waitingApprovalWords} from '@tendriller/kit/connection';
import {openHome} from './home-session.mjs';
import {accountGet, accountNameCall, accountPost, pageApiUrl} from './account-api.mjs';
import { mountNameLine } from '@tendriller/kit/helpers/name-line';
import { accessFeedback, onlyWayIn } from '@tendriller/kit/helpers/access-feedback';
import { approveHomeDevice } from '@tendriller/kit/helpers/home-setup';
import { mountAgentAsks, mountCentralAccess, mountConnectedPageAccess, mountGovernance, mountHomeListNote } from '@tendriller/kit/helpers/home-access';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { mountRecoveryRequest, mountTrustedContacts, recoveryRequestNotices } from '@tendriller/kit/ui/trusted-contacts';
import { pageApiBase } from '@tendriller/kit/helpers/page-api';
import {
  adoptDesign, mountAppShell, mountSheet, mountCollection, mountFieldEditor, localSuggestions,
  badge, copyButton, confirmInPlace, toast, whatsThis, el, icon,
} from '@tendriller/kit/ui/design';

const loadHomeRecovery = () => import('@tendriller/kit/helpers/home-recovery');
const loadDiagnosticsPanel = () => import('@tendriller/kit/helpers/diagnostics-panel');
const loadUpstreamUpgrade = () => import('@tendriller/kit/helpers/upstream-upgrade');

// What the account and team APIs answer (server/src/home-account-api.ts), as far as Home reads it.
/**
 * @typedef {object} PageSummary A page's own summary; missing when the page was unreachable.
 * @property {string} [name]
 * @property {string} [subdomain]
 * @property {boolean} [subdomain_paused]
 * @property {boolean} [subdomain_semantic]
 * @property {string} [bare_url]
 * @property {string} [page_url]
 * @property {string} [open_url]
 * @property {string} [fallback_bare_url]
 * @property {string} [fallback_page_url]
 * @property {string} [icon_url]
 * @property {string} [visibility]
 * @property {boolean} [open_writers]
 * @property {boolean} [open_readers]
 * @property {number} [version]
 * @property {number} [agents]
 * @property {number} [bytes]
 * @property {boolean} [paranoid]
 * @property {{ hasUpdate?: boolean, paranoid?: boolean, latestVersion?: string, latestRev?: number | null }} [upstream]
 * @property {boolean} [held]
 * @property {number} [guests_waiting]
 * @property {string} [log_id]
 * @property {{ id?: string }} [application]
 * @property {{ summary?: string }} [last_activity]
 */
/**
 * @typedef {object} AccountPage
 * @property {string} id
 * @property {string} [name]
 * @property {string} [slug]
 * @property {PageSummary | null} [summary]
 * @property {boolean | number} [pinned]
 * @property {string} [lifetime]
 * @property {number} [expires_at]
 * @property {string} [lifecycle]
 * @property {string} [state]
 * @property {number} [bytes]
 * @property {string[]} [grants]
 * @property {number} [last_active_at]
 * @property {number} [created_at]
 */
/** @typedef {{ slug: string, name: string, role?: string, my_role?: string, description?: string | null, home_log_id?: string | null, home_tendril_id?: string | null, home_open_url?: string | null, directory_url: string, member_count?: number }} Team */
/** @typedef {{ account_id: string, email?: string | null, name?: string | null, role: string, joined_at: number }} Member */
/** @typedef {{ id: string, expected_email?: string | null, label?: string | null, role: string, expires_at: number }} Invite */
/** @typedef {{ path: string, tendril_id: string, name?: string | null, kind: string, open_url: string, directory_url: string }} Route A `/@team/path` shortcut. */
/** @typedef {{ id: string, name?: string | null, bare_url?: string, open_url?: string, is_home?: boolean, last_active_at?: number }} TeamPage */
/** @typedef {{ team?: Team, members?: Member[], invites?: Invite[], routes?: Route[], pages?: TeamPage[] }} TeamDetail */
/** @typedef {{ id: string, handle: string, bio?: string | null, delegation?: string | null, grants: number, created_at?: number }} Agent */
/** @typedef {{ activePages?: number | null, storageBytes?: number | null, agents?: number | null, mcpCallsPerMonth?: number | null }} Limits */
/** @typedef {{ activePages?: { used: number }, storageBytes?: number, activeStorageBytes?: number, archivedStorageBytes?: number, agents?: number, mcpCalls?: number }} Usage */
/**
 * @typedef {object} Account
 * @property {string} id
 * @property {string | null} [accessMode]
 * @property {'kept' | 'leaving' | 'none'} [hostKeys] Whether the host may keep keys to Home and the private pages.
 * @property {string | null} [email]
 * @property {string | null} [name]
 * @property {string} planName
 * @property {string} [planId]
 * @property {boolean} [unlimitedHost]
 * @property {boolean} [inGracePeriod]
 * @property {number | null} [graceUntil]
 * @property {boolean} [defaultParanoid]
 * @property {boolean} [autoDeleteArchived]
 * @property {boolean} [subdomainAllowed]
 * @property {number} [subdomainUsed]
 * @property {number | null} [subdomainLimit]
 * @property {string[]} [linkedProviders]
 * @property {{ github?: boolean, google?: boolean, namlu?: boolean }} [providersConfigured]
 * @property {Limits} [limits]
 * @property {Usage} [usage]
 */
/**
 * @typedef {object} Billing
 * @property {boolean} [checkoutLive]
 * @property {boolean} [portalLive]
 * @property {boolean} [unlimitedHost]
 * @property {boolean} [serviceUnlimited]
 * @property {string} [billingPlan]
 * @property {{ allowed?: boolean, enabled?: boolean, spendCapCents?: number | null, overageCents?: number }} [payg]
 */
/**
 * @typedef {object} AccountOverview `account/overview`.
 * @property {string} [serviceOrigin]
 * @property {string} [pageBaseDomain]
 * @property {Account} account
 * @property {Billing | null} [billing]
 * @property {{ severity?: string, title?: string, summary?: string, body?: string, docs_url?: string }[]} [broadcasts]
 * @property {{ kind: string, tendril_id?: string | null, reason?: string, created_at: number }[]} [notices]
 * @property {{ page_id: string, name?: string | null, url: string, kind: string, count: number, updated_at: number }[]} [attention]
 * @property {{ label: string, action: string, description?: string, reviewUrl: string }[]} [pendingActions]
 * @property {{ account?: { id: string } | null, orgs?: { scope: string, display_name?: string, bare_url: string }[] }} [homes]
 * @property {Team[]} [teams]
 * @property {{ scope: string, display_name?: string, can_manage?: boolean }[]} [verifiedOrgs]
 * @property {AccountPage[]} [pages]
 * @property {number} [pagesTotal]
 * @property {string | null} [pagesNextCursor]
 * @property {AccountPage[]} [archived]
 * @property {number} [archivedTotal]
 * @property {string | null} [archivedNextCursor]
 * @property {(AccountPage & { open_url?: string })[]} [shared]
 * @property {Agent[]} [agents]
 * @property {Record<string, string[]>} [grants]
 * @property {string} [starterPrompt]
 */
/**
 * @typedef {object} DomainsData `account/domains`.
 * @property {{ subdomain: string, tendril_id: string, bare_url: string }[]} [subdomains]
 * @property {{ limit?: number | null }} [subdomain_quota]
 * @property {{ hostname: string, tendril_id: string, status: string, verification_txt_name: string, verification_txt_value: string }[]} [domains]
 * @property {boolean} [custom_domain_allowed]
 * @property {string} [fallback_origin]
 */
/**
 * @typedef {object} ConnectionsData `account/connections`.
 * @property {{ label?: string, page_id: string, handle: string, client_id: string }[]} [mcpPages]
 * @property {{ connections?: { id: string, provider?: string, label?: string }[] }} [external]
 * @property {{ id: string, clientId: string, scope?: string, delegation?: string, active?: boolean }[]} [oauthClients]
 */

/** A link as Home's `directory` query answers it (./domain.mjs). @typedef {{ id: string, slug: string, title: string, url: string, origin: string, log_id: string, folder: string, notes: string, pinned: number, updated_at: number }} DirectoryLink */
/** One card of the page list: a directory link, an account or team page, or both. @typedef {DirectoryLink & { openUrl: string, encryptedLink: DirectoryLink | null, accountPage: AccountPage | null, isCurrentHome: boolean }} MergedPage */
/** A template's `template.json`, with its name as the collection's `id`. @typedef {{ id: string, name: string, title?: string, description?: string, icon?: string, tags?: string[], version?: string | number, choose?: string[] }} Template */
/** @typedef {Awaited<ReturnType<typeof openHome>>} OpenHome */
/** @typedef {Parameters<Parameters<typeof observeAdmission>[1]>[0]} AdmissionState */
/** @typedef {typeof import('@tendriller/kit/helpers/diagnostics-panel')} DiagnosticsModule */

/** @param {unknown} error */
const messageOf = error => /** @type {{ message?: string } | null | undefined} */ (error)?.message;
/** @param {unknown} error */
const codeOf = error => /** @type {{ code?: string } | null | undefined} */ (error)?.code;

adoptDesign(document);

let session = /** @type {OpenHome['session'] | null} */ (null);
let responder = null;
let configuration = /** @type {OpenHome['configuration'] | null} */ (null);
let pageStorage = /** @type {OpenHome['pageStorage'] | null} */ (null);
let scopeParam = 'account';
let admissionState = /** @type {AdmissionState | null} */ (null);
let cachedLinks = /** @type {DirectoryLink[]} */ ([]);
let cachedFolders = /** @type {string[]} */ ([]);
let cachedTemplates = /** @type {Template[]} */ ([]);
let enrolledChildren = /** @type {{ logId: string, pageId: string, origin: string }[]} */ ([]);
let accountOverview = /** @type {AccountOverview | null} */ (null);
let teamOverview = /** @type {TeamDetail | null} */ (null);
let billingData = /** @type {Billing | null} */ (null);
let domainsData = /** @type {DomainsData | null} */ (null);
let connectionsData = /** @type {ConnectionsData | null} */ (null);
let mergedPages = /** @type {MergedPage[]} */ ([]);
let activeTab = 'pages';
let activePagesCursor = /** @type {string | null} */ (null);
let archivedPagesCursor = /** @type {string | null} */ (null);
let upstreamBanner = /** @type {ReturnType<typeof import('@tendriller/kit/helpers/upstream-upgrade').mountUpstreamUpdateBanner> | null} */ (null);

// Eagerly mounted Devices & Access and Native Authority hosts so #invite=, #admit=, and
// controller governance stay neatly inside systemSheet instead of appending raw cards to body.
const eagerDevicesHost = el('div');
let latestDiagnosticsStatus = /** @type {import('@tendriller/core/page-session').PageStatus | null} */ (null);
let activeDiagnosticsHandle = /** @type {ReturnType<DiagnosticsModule['mountDiagnosticsPanel']> | null} */ (null);
/** @param {import('@tendriller/core/page-session').PageStatus} status */
const diagnosticsPatch = ({ phase, canAuthor, connectedPeers }) => ({ localOwnerStatus: 'open', sessionStatus: { phase, canAuthor, connectedPeers } });

/** @param {unknown} n */
function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1073741824) return `${(v / 1048576).toFixed(1)} MB`;
  return `${(v / 1073741824).toFixed(2)} GB`;
}

/** @param {unknown} cents */
function fmtDollars(cents) {
  return `$${((Number(cents) || 0) / 100).toFixed(2)}`;
}

/** @param {unknown} subdomain @param {unknown} tendrilId */
function isSemanticPageSubdomain(subdomain, tendrilId) {
  if (typeof subdomain !== 'string' || typeof tendrilId !== 'string' || !/^[a-z2-7]{12}$/u.test(tendrilId)) return false;
  const suffix = `-${tendrilId.slice(0, 4)}`;
  return subdomain.endsWith(suffix) && subdomain.length >= suffix.length + 2;
}

/** @param {AccountPage | null | undefined} accountPage */
function isSubdomainPaused(accountPage) {
  const s = accountPage?.summary;
  if (!s?.subdomain) return false;
  if (typeof s.subdomain_paused === 'boolean') return s.subdomain_paused;
  if (s.subdomain_semantic === true || isSemanticPageSubdomain(s.subdomain, accountPage?.id)) return false;
  return accountOverview?.account?.subdomainAllowed === false;
}

/** @param {AccountPage | null | undefined} accountPage @param {string} [fallbackUrl] */
function effectivePageUrl(accountPage, fallbackUrl = '') {
  const s = accountPage?.summary;
  if (!s) return fallbackUrl;
  if (isSubdomainPaused(accountPage)) {
    return s.fallback_bare_url || s.fallback_page_url || s.bare_url || s.page_url || fallbackUrl;
  }
  return s.bare_url || s.page_url || fallbackUrl;
}

/** @param {AccountPage | null | undefined} accountPage @param {string} [fallbackUrl] */
function effectiveOpenUrl(accountPage, fallbackUrl = '') {
  const s = accountPage?.summary;
  if (!s) return fallbackUrl;
  if (isSubdomainPaused(accountPage)) {
    return s.fallback_page_url || s.fallback_bare_url || s.open_url || s.bare_url || fallbackUrl;
  }
  return s.open_url || s.bare_url || s.page_url || fallbackUrl;
}

/** @param {MergedPage} item */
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

/** @param {string | null} [value] */
function serviceOriginUrl(value = accountOverview?.serviceOrigin || configuration?.serviceOrigin) {
  const raw = String(value || '').trim().replace(/\/+$/u, '');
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
/** @param {MergedPage} item @returns {HTMLElement | SVGSVGElement} */
function pageCardFallback(item) {
  if (item.isCurrentHome) return icon('home');
  const seed = String(item.id || item.title || 'T');
  let h = 0;
  for (const ch of seed) h = (h * 31 + /** @type {number} */ (ch.codePointAt(0))) >>> 0;
  const [a, b] = AVATAR_PALETTE[h % AVATAR_PALETTE.length];
  const letter = ([...String(item.title || 'T').trim()][0] || 'T').toUpperCase();
  return el('span.home-avatar', { style: `--av1:${a};--av2:${b}` }, letter);
}
// Account icon URLs are service-root capabilities. Resolve them against the service,
// since Home runs on its own page origin; never interpret an image URL as an emoji.
/** @param {MergedPage} item */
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
    onerror: event => /** @type {HTMLElement} */ (event.currentTarget).replaceWith(pageCardFallback(item)),
  });
}

/** @param {Parameters<typeof icon>[0]} [fallback] @param {number} [size] */
function brandIconNode(fallback = 'home', size = 34) {
  const src = document.querySelector('link[rel="icon"]')?.getAttribute('href');
  if (!src) return icon(fallback);
  return el('img.home-brand-img', {
    src,
    alt: '',
    width: size,
    height: size,
    onerror: event => /** @type {HTMLElement} */ (event.currentTarget).replaceWith(icon(fallback)),
  });
}

const addButton = el('button.ds-btn.sm', {
  type: 'button',
  onclick: () => addSheet.open('new'),
}, icon('plus'), el('span.home-add-full', 'Build or link'), el('span.home-add-short', 'New'));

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
}, el('span', brandName() === 'Tendriller' ? 'Tendriller.dev' : brandName()), icon('external'));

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

/** @param {string} origin */
function buildShellMenu(origin) {
  /** @type {import('@tendriller/kit/ui/design').MenuItem[]} */
  const items = [
    { section: 'This Home' },
    { label: 'Devices & access', hint: 'Invite people, add your phone, passkeys', icon: 'devices', run: () => systemSheet.open('devices') },
    { label: 'Access to connected pages', hint: 'Who can open each page, requests, central access', icon: 'shield', run: () => systemSheet.open('access') },
    { label: 'Approvals for access changes', hint: 'Roles, or require several approvers', icon: 'shield', run: () => systemSheet.open('governance') },
    { label: 'Page forks & lineage', hint: 'Fork or inspect fork history', icon: 'branch', run: () => systemSheet.open('forks') },
  ];
  if (origin) {
    items.push(
      '-',
      { section: branded('Tendriller') },
      { label: branded('Tendriller homepage'), hint: branded('About Tendriller & overview'), icon: 'external', href: `${origin}/` },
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
  icon: brandIconNode('home', 36),
  title: document.title || 'My Home',
  subtitle: 'Connecting…',
  actions: [siteHomeLink, personalHomeLink, themeToggleBtn, addButton],
  menu: buildShellMenu(''),
});
// The live Home shell renders its own header and loading skeletons; drop the
// pre-JS #boot placeholder immediately so the two never stack on screen.
document.getElementById('boot')?.remove();

const systemTitles = /** @type {Record<string, string>} */ ({ devices: 'Devices & access', access: 'Access to connected pages', governance: 'Approvals for access changes', forks: 'Page forks & lineage', diagnostics: 'Diagnostics' });
/** What the open sheet was shown without: it shows itself again once that is there. */
let systemSheetWaits = /** @type {'session' | 'pages' | null} */ (null);
function showWaitingSheet() {
  if (systemSheetWaits && (systemSheetWaits === 'session' ? session : connectedPages().length)) systemSheet.refresh();
}
const systemSheet = mountSheet({
  path: '/system',
  title: id => systemTitles[id] || 'Home settings',
  render(id, body) {
    systemSheetWaits = !session ? 'session' : id === 'access' && !connectedPages().length ? 'pages' : null;
    if (!session) {
      body.append(el('p.ds-muted', 'Connecting to your Home…'));
      return;
    }
    if (id === 'devices') {
      body.append(eagerDevicesHost);
      return () => {
        if (eagerDevicesHost.parentNode === body) body.removeChild(eagerDevicesHost);
      };
    }
    if (id === 'access') {
      // Each of the account's pages, managed as the page's Home keyring (homePages.*)
      const opened = session;
      const handle = mountConnectedPageAccess(opened, { root: body, pages: connectedPages, agentName: agentHandle, onApprove: (/** @type {Parameters<typeof approveHomeDevice>[1]} */ request) => approveHomeDevice(opened, request) });
      return () => handle.close();
    }
    if (id === 'governance') {
      const handle = mountGovernance(session, { root: body, organization: configuration?.homeSetup?.kind === 'organization' });
      return () => handle.close();
    }
    if (id === 'forks') {
      const handle = mountPageForks({ root: body, session, configuration: /** @type {Parameters<typeof mountPageForks>[0]['configuration']} */ (configuration) });
      return () => handle?.close?.();
    }
    if (id === 'diagnostics') {
      let closed = false;
      let handle = /** @type {typeof activeDiagnosticsHandle} */ (null);
      body.append(el('p.ds-muted', 'Loading diagnostics…'));
      void loadDiagnosticsPanel().then(({ mountDiagnosticsPanel }) => {
        if (closed) return;
        body.replaceChildren();
        handle = mountDiagnosticsPanel(body);
        activeDiagnosticsHandle = handle;
        if (latestDiagnosticsStatus) handle.update(diagnosticsPatch(latestDiagnosticsStatus));
      }).catch(() => {});
      return () => {
        closed = true;
        if (activeDiagnosticsHandle === handle) activeDiagnosticsHandle = null;
        handle?.close?.();
      };
    }
  },
});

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

    // Host copy deleted and no device has given the page its log back: the owner may start over
    if (item.accountPage?.lifecycle === 'restoring' && !item.isCurrentHome) {
      const startOverBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        dataset: { action: 'start-over' },
        onclick: async () => {
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (startOverBtn), {
            message: `Start “${item.title}” over with a new, empty log? Its old data is gone unless a device or agent that kept this page comes back, and once you start over it can no longer be put back as this page's log (such a device keeps its own copy).`,
            confirmLabel: 'Start over', cancelLabel: 'Keep waiting',
          }))) return;
          startOverBtn.disabled = true;
          try {
            const { results } = await accountPost('./_tendril/account/pages/bulk', { action: 'start_over', ids: [/** @type {AccountPage} */ (item.accountPage).id] });
            if (results?.[0]?.ok === false) throw new Error(results[0].error?.message || 'Could not start the page over');
            toast(`“${item.title}” starts over with a new log the next time you open it`);
            await refreshAccountOverview();
            pageSheet.close();
          } catch (err) {
            toast(messageOf(err) || 'Could not start the page over', { tone: 'danger' });
            startOverBtn.disabled = false;
          }
        },
      }, el('span', 'Start over with a new log'));
      stack.append(el('div.sheet-kv',
        el('small', 'Waiting for a device'),
        el('p', { style: 'margin:0;font-size:.9rem' }, 'The host copy of this page was deleted. Open it on a device (or run the agent) that kept it, and it gets its log back. If none did, you can start over: the old data is gone unless such a device returns.'),
        startOverBtn,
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
        value: {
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
          await /** @type {OpenHome['session']} */ (session).command('upsertLink', {
            id: linkId,
            slug: item.slug || '',
            title: String(values.title).trim(),
            url: item.url,
            origin: item.origin,
            ...(item.log_id ? { logId: item.log_id } : {}),
            folder: String(values.folder || 'General').trim() || 'General',
            notes: String(values.notes || '').trim(),
            pinned: Boolean(item.encryptedLink?.pinned),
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
      const vis = s?.visibility ?? (s?.open_writers ? 'public-write' : s?.open_readers ? 'public-read' : 'private');
      const visLabel = vis === 'public-write' ? 'Public · Open write'
        : vis === 'public-read' ? 'Public · Read-only'
        : 'Private · Encrypted';
      const metaBits = [
        visLabel,
        s?.version ? `v${s.version}` : 'Not published yet',
        s ? `${s.agents ?? 0} ${s.agents === 1 ? 'agent' : 'agents'}` : null,
        s?.bytes ? fmtBytes(s.bytes) : null,
        item.accountPage.pinned ? 'Pinned' : null,
      ].filter(Boolean);
      stack.append(el('div.sheet-kv', el('small', 'Page status'), el('strong', metaBits.join(' · ') || 'Active')));
      if (s?.guests_waiting && s.guests_waiting > 0) {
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
      const canBrowserEnroll = Boolean(admissionState?.administrator) && /^[0-9a-f]{64}$/u.test(candidateLogId);
      if (canBrowserEnroll) {
        const enrollLabel = item.log_id ? 'Renew instant unlock' : 'Enable instant unlock';
        const enrollBtn = connectPageButton(item, enrollLabel);
        stack.append(el('div.sheet-kv',
          el('small', 'Unlock from your devices'),
          el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'Opens this page. Choose “Connect to Home” there; Home can then open it on your other devices.'),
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
                toast(messageOf(err) || 'Could not update agent access', { tone: 'danger' });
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
            subStatus.textContent = messageOf(err) || 'Could not update subdomain';
          } finally { saveSubBtn.disabled = false; }
        },
      }, 'Save');
      const clearSubBtn = curSub ? el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          /** @type {HTMLButtonElement} */ (clearSubBtn).disabled = true;
          try {
            await accountPost(`./_tendril/account/t/${pid}/subdomain`, { subdomain: null });
            toast('Named subdomain removed');
            await refreshAccountOverview();
            pageSheet.close();
          } catch (err) {
            toast(messageOf(err) || 'Could not remove subdomain', { tone: 'danger' });
            /** @type {HTMLButtonElement} */ (clearSubBtn).disabled = false;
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
          const action = item.accountPage?.pinned ? 'unpin' : 'pin';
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
            toast(messageOf(err) || 'Could not fork page', { tone: 'danger' });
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
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (inlineDelBtn), { message: `Delete “${item.title}” permanently from the host? Your devices keep their local copy.`, confirmLabel: 'Delete permanently', cancelLabel: 'Keep' }))) return;
          inlineDelBtn.disabled = true;
          try {
            await accountPost(`./_tendril/account/t/${pid}/delete`, {});
            if (item.encryptedLink) {
              await /** @type {OpenHome['session']} */ (session).command('removeLink', { id: item.encryptedLink.id }).catch(() => {});
            }
            pageSheet.close();
            toast(`Deleted “${item.title}”`);
            await Promise.all([refreshAccountOverview(), renderDirectory()]);
          } catch (err) {
            toast(messageOf(err) || 'Could not delete page', { tone: 'danger' });
            inlineDelBtn.disabled = false;
          }
        },
      }, icon('trash'), el('span', 'Delete page'));
      manageRow.append(pinBtn, forkBtn, archiveBtn, ...(settingsLink ? [settingsLink] : []), ...(appealLink ? [appealLink] : []), inlineDelBtn);
      stack.append(el('div.sheet-kv', el('small', 'Manage page'), manageRow));

      // Share & create guest/display invite link directly from Home
      const inviteLabelIn = el('input.ds-input', { type: 'text', placeholder: 'Label (e.g. Alex, Kitchen tablet)', 'aria-label': 'Invite label' });
      const inviteEmailIn = el('input.ds-input', { type: 'email', placeholder: 'Restrict to email (optional)', 'aria-label': 'Restrict invite to email' });
      const inviteRoleSel = el('select.ds-input', { 'aria-label': 'Invite role' },
        el('option', { value: 'writer' }, 'Can edit'),
        el('option', { value: 'reader' }, 'Can read'),
      );
      const inviteOut = el('div.home-code-row', { hidden: true });
      const inviteBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        dataset: { action: 'create-page-invite' },
        onclick: async () => {
          inviteBtn.disabled = true;
          try {
            // A page with a log: an invite on its log, made by Home as the page's keyring, that
            // carries the page keys (email-bound through the host when an address is given)
            const res = item.accountPage?.summary?.log_id && session
              ? await pageLogInvite(item, pid, { role: inviteRoleSel.value, email: inviteEmailIn.value.trim() || null })
              : await accountPost(`./_tendril/account/t/${pid}/invite`, {
                role: inviteRoleSel.value === 'reader' ? 'display' : 'guest',
                ...(inviteLabelIn.value.trim() ? { label: inviteLabelIn.value.trim() } : {}),
                ...(inviteEmailIn.value.trim() ? { email: inviteEmailIn.value.trim() } : {}),
              });
            const link = res.open_url || res.url || '';
            inviteOut.hidden = false;
            inviteOut.replaceChildren(
              el('code', link || 'Invite created'),
              ...(link ? [copyButton(link, { label: 'Copy invite' })] : []),
            );
            inviteLabelIn.value = '';
            inviteEmailIn.value = '';
            toast('Share invite link created');
          } catch (err) {
            toast(messageOf(err) || 'Could not create invite link', { tone: 'danger' });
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
              toast(messageOf(err) || 'Could not transfer page', { tone: 'danger' });
            } finally { transferBtn.disabled = false; }
          },
        }, 'Transfer to team');
        stack.append(el('div.sheet-kv',
          el('details.home-disclosure',
            el('summary', 'Move to team'),
            el('div', { style: 'display:grid;gap:.55rem;margin-top:.5rem' },
              el('p.ds-muted', { style: 'margin:0;font-size:.84rem' }, 'Transfer governance from your personal email to a team so all team admins can manage this page and mount it under /@team/path.'),
              el('p.ds-muted', { dataset: { teamKey: '' }, style: 'margin:0;font-size:.84rem' }, branded('If the page is private, Tendriller keeps a key to it from then on, so that members’ new devices open it, and could read it. That holds also if you chose “Only I hold the key”: your choice is for your own pages. If you turned central access off for this very page, it stays off. You can turn it off after the move too.')),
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
            actBody.replaceChildren(...events.slice(0, 15).map((/** @type {{ summary?: string, kind: string, ts: number }} */ ev) =>
              el('div', { style: 'padding:.35rem 0;border-bottom:1px solid var(--ds-line)' },
                el('strong', { style: 'display:block;font-size:.85rem' }, ev.summary || ev.kind),
                el('small.ds-muted', new Date(ev.ts).toLocaleString()),
              ),
            ));
          } catch (err) {
            actBody.textContent = messageOf(err) || 'Could not load activity.';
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
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (removeBtn), { message: `Remove “${item.title}” from your Home directory?`, confirmLabel: 'Unlink', cancelLabel: 'Keep' }))) return;
          await /** @type {OpenHome['session']} */ (session).command('removeLink', { id: /** @type {DirectoryLink} */ (item.encryptedLink).id });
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
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (delBtn), { message: `Delete “${item.title}” permanently from the host? Your devices keep their local copy.`, confirmLabel: 'Delete', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/t/${item.accountPage?.id}/delete`, {});
          if (item.encryptedLink) {
            await /** @type {OpenHome['session']} */ (session).command('removeLink', { id: item.encryptedLink.id }).catch(() => {});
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
      || `Read ${origin || 'https://tendriller.dev'}/agent.md and build me an app on ${brandName()}.`;
    const stack = el('div.sheet-stack');

    // 1. Starter prompt for an AI agent
    const joinOut = el('div.home-code-row', { hidden: true });
    const inviteAgentBtn = scopeParam === 'account' ? el('button.ds-btn.secondary.sm', {
      type: 'button',
      onclick: async () => {
        /** @type {HTMLButtonElement} */ (inviteAgentBtn).disabled = true;
        try {
          const issued = await accountPost('./_tendril/account/agents/join', {});
          joinOut.hidden = false;
          joinOut.replaceChildren(el('pre', issued.blurb || issued.code || ''), copyButton(issued.blurb || issued.code || '', { label: 'Copy invite' }));
          toast('Agent invitation ready');
        } catch (err) {
          toast(messageOf(err) || 'Could not create agent invite', { tone: 'danger' });
        } finally { /** @type {HTMLButtonElement} */ (inviteAgentBtn).disabled = false; }
      },
    }, icon('plus'), el('span', 'Create agent join code')) : null;

    stack.append(el('div.sheet-kv',
      el('small', 'Build a new app with an AI agent'),
      el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, branded('Paste this starter prompt into Claude Code, Codex, Antigravity, or any coding agent to create a new Tendril app.')),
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
        if (!session) throw new Error('Your Home is still opening.');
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


    body.append(stack);
    return () => editor?.destroy?.();
  },
});

// Pill sub-navigation bar matching Tendriller Dashboard (.subnav)
const navBar = el('nav.home-nav', { 'aria-label': 'Home sections' });
const tabList = el('div.home-tablist', { role: 'tablist', 'aria-label': 'Home sections' });
const tabButtons = /** @type {Record<string, HTMLElement>} */ ({});
const pagesTabCount = el('span.home-tab-count', { hidden: true }, '0');
for (const [id, label, ic] of [
  ['pages', 'Pages', 'home'],
  ['templates', 'Templates', 'layers'],
  ['repositories', 'Repositories', 'branch'],
  ['releases', 'Releases', 'layers'],
  ['unlock', 'Device access', 'devices'],
  ['facets', 'Facets & Sign-in', 'shield'],
  ['team', 'Team & members', 'users'],
  ['account', 'Account & billing', 'sliders'],
  ['feedback', 'Agent feedback', 'activity'],
]) {
  const btn = el('button.home-tab', {
    type: 'button',
    role: 'tab',
    'aria-selected': String(id === activeTab),
    hidden: id === 'account' || id === 'team' || id === 'releases' || id === 'feedback',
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
}, el('span', brandName() === 'Tendriller' ? 'Tendriller.dev' : brandName()), icon('external'));
const scopeBadge = badge('Personal Home', 'accent');
const navEnd = el('div.home-nav-end', navHomeLink, scopeBadge);
navBar.append(tabList, navEnd);

const setupSlot = el('div.home-bounce-card');
const homeListSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Home’s list of people', hidden: true });
const recoveryBannerSlot = el('div.home-bounce-card', { role: 'region', 'aria-label': 'Admission and recovery status' });
// Recovery requests on Home's log that are not this device's: any live device can cancel one
const contactsRequestSlot = el('div.home-card-stack', { role: 'region', 'aria-label': 'Recovery requests' });
const upstreamBannerSlot = el('div');
const noticesBannerSlot = el('div.home-card-stack');
// Agents asking to publish and read one of the account's pages (homePages.asks)
const agentAsksSlot = el('div.home-card-stack', { role: 'region', 'aria-label': 'Requests from your agents' });
const heroSlot = el('div');
const pagesWrap = el('div.home-card-stack');
const extraPagesSlot = el('div.home-card-stack');
const releasesWrap = el('div.home-card-stack', { hidden: true });
const repositoriesWrap = el('div.home-card-stack', { hidden: true });
const templatesWrap = el('div.home-card-stack', { hidden: true });
const unlockWrap = el('div.home-card-stack', { hidden: true });
const facetsWrap = el('div.home-card-stack', { hidden: true });
const teamWrap = el('div.home-card-stack', { hidden: true });
const accountWrap = el('div.home-card-stack', { hidden: true });
const feedbackWrap = el('div.home-card-stack', { hidden: true });
let feedbackPanel = /** @type {ReturnType<typeof import('./feedback-triage.mjs').createFeedbackTriagePanel> | null} */ (null);
let feedbackChecked = false;
const homeFooter = el('footer.home-footer');
pagesWrap.append(heroSlot);
shell.main.append(navBar, setupSlot, contactsRequestSlot, recoveryBannerSlot, homeListSlot, upstreamBannerSlot, agentAsksSlot, noticesBannerSlot, pagesWrap, templatesWrap, repositoriesWrap, releasesWrap, unlockWrap, facetsWrap, teamWrap, accountWrap, feedbackWrap, homeFooter);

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
      el('a.home-footer-brand', { href: homeHref, target: '_blank', rel: 'noopener' }, ...(brandName() === 'Tendriller' ? [brandIconNode('leaf', 22)] : []), el('span', brandName())),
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
      el('span.home-footer-brand', ...(brandName() === 'Tendriller' ? [brandIconNode('leaf', 22)] : []), el('span', brandName())),
      el('span.home-footer-links',
        el('span', 'Encrypted Home'),
      ),
    );
  }
}

function renderHero() {
  const acct = accountOverview?.account ?? null;
  const limits = acct?.limits ?? {};
  const usage = acct?.usage ?? {};

  const rawEmail = String(acct?.email || '').trim();
  const firstRaw = rawEmail ? rawEmail.split('@')[0].split(/[._+-]/)[0] : String(acct?.name || '').trim().split(/\s+/)[0];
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
      : (scopeParam === 'account' ? 'Personal Home · Encrypted' : `${scopeParam} · Organization Home`);
  const leadText = acct
    ? 'Your private app directory, templates, verified device sharing, and account controls — synced across your devices.'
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

  /** @param {{ value: string, cap?: string, label: string, hint?: string, ratio?: number | null, onClick?: (() => void) | null }} tile */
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
    const activeUsed = usage.activePages?.used ?? accountOverview?.pagesTotal ?? mergedPages.length;
    const activeCap = limits.activePages ?? null;
    const storageUsed = usage.storageBytes ?? 0;
    const archivedStorageBytes = usage.archivedStorageBytes ?? (accountOverview?.archived ?? []).reduce((sum, p) => sum + (p.bytes ?? 0), 0);
    const activeStorageBytes = usage.activeStorageBytes ?? Math.max(0, storageUsed - archivedStorageBytes);
    const storageCap = limits.storageBytes ?? null;
    const agentsUsed = usage.agents ?? accountOverview?.agents?.length ?? 0;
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
        value: fmtBytes(activeStorageBytes),
        cap: storageCap != null ? `/ ${fmtBytes(storageCap)}` : '',
        label: archivedStorageBytes > 0 ? 'Active storage' : 'Host storage',
        hint: archivedStorageBytes > 0 ? `+ ${fmtBytes(archivedStorageBytes)} archived` : '',
        ratio: storageCap ? storageUsed / storageCap : null,
        onClick: () => {
          if (archivedStorageBytes > 0) {
            const panel = /** @type {HTMLElement | null} */ (extraPagesSlot.querySelector('.home-archived-disclosure'));
            if (panel) {
              panel.dataset.open = 'true';
              const body = /** @type {HTMLElement | null} */ (panel.querySelector('.home-archived-body'));
              const btn = panel.querySelector('.home-archived-toggle');
              if (body) body.hidden = false;
              if (btn) btn.setAttribute('aria-expanded', 'true');
              panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              return;
            }
          }
          switchTab('account');
        },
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
        value: acct.planName || (acct.unlimitedHost ? 'Unlimited' : 'Free'),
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

/** @param {string} next */
function switchTab(next) {
  activeTab = next;
  for (const [id, btn] of Object.entries(tabButtons)) btn.setAttribute('aria-selected', String(id === next));
  pagesWrap.hidden = next !== 'pages';
  releasesWrap.hidden = next !== 'releases';
  if (next === 'releases' && scopeParam.startsWith('team:') && !releasesWrap.childNodes.length) {
    releasesWrap.textContent = 'Opening release dashboard…';
    void import('./release-report.mjs')
      .then(({ mountTeamReleases }) => mountTeamReleases(releasesWrap, scopeParam.slice(5), pageApiUrl('./_tendril/team/releases')))
      .catch(error => { releasesWrap.textContent = messageOf(error) ?? ''; });
  }
  repositoriesWrap.hidden = next !== 'repositories';
  const opened = session;
  if (next === 'repositories' && opened) void import('./repositories.mjs')
    .then(({ renderRepositories }) => renderRepositories(repositoriesWrap, opened))
    .catch(error => { repositoriesWrap.textContent = messageOf(error) ?? ''; });
  templatesWrap.hidden = next !== 'templates';
  unlockWrap.hidden = next !== 'unlock';
  facetsWrap.hidden = next !== 'facets';
  teamWrap.hidden = next !== 'team';
  accountWrap.hidden = next !== 'account';
  feedbackWrap.hidden = next !== 'feedback';
  if (next === 'feedback') {
    const origin = serviceOriginUrl();
    if (!feedbackPanel && origin) {
      feedbackWrap.textContent = 'Opening Agent Feedback Triage…';
      void import('./feedback-triage.mjs')
        .then(({ createFeedbackTriagePanel }) => {
          feedbackPanel = createFeedbackTriagePanel({
            basePath: `${origin}/api/admin/feedback`,
            fetchJson: async (/** @type {string} */ url) => {
              const r = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            },
            patchJson: async (/** @type {string} */ url, /** @type {unknown} */ body) => {
              const r = await fetch(url, { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            },
            toast,
          });
          feedbackWrap.replaceChildren(feedbackPanel.element);
          void feedbackPanel.refresh();
        })
        .catch(error => { feedbackWrap.textContent = messageOf(error) ?? ''; });
    } else if (feedbackPanel) {
      void feedbackPanel.refresh();
    }
  }
  if (next === 'templates') void renderTemplates();
  if (next === 'unlock') void refreshTrustedContacts();
  if (next === 'facets') void refreshFacetsPanel();
  if (next === 'team' && scopeParam.startsWith('team:')) void refreshTeamOverview();
  if (next === 'account') {
    if (!billingData) void refreshBillingData();
    if (!domainsData) void refreshDomainsData();
    if (!connectionsData) void refreshConnectionsData();
  }
}

/** @param {MergedPage} item */
function pageCardBadge(item) {
  const s = item.accountPage?.summary;
  if (item.isCurrentHome) return { text: 'This Home', tone: 'accent' };
  if (s?.held) return { text: 'Held', tone: 'danger' };
  if (s?.guests_waiting && s.guests_waiting > 0) return { text: `${s.guests_waiting} waiting`, tone: 'warn' };
  if (item.log_id) return { text: 'Instant unlock', tone: 'ok' };
  if (item.accountPage && !s) return { text: 'Unavailable', tone: 'warn' };
  const vis = s?.visibility ?? (s?.open_writers ? 'public-write' : s?.open_readers ? 'public-read' : null);
  if (vis === 'public-write') return { text: 'Public · Open write', tone: 'info' };
  if (vis === 'public-read') return { text: 'Public · Read-only', tone: 'info' };
  if (item.accountPage) return { text: 'Private', tone: 'neutral' };
  return null;
}

/** @param {MergedPage} item */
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

let bulkSelectMode = false;
const selectedPageIds = /** @type {Set<string>} */ (new Set());

function manageableAccountPages() {
  return /** @type {(MergedPage & { accountPage: AccountPage })[]} */ (mergedPages.filter(p => p.accountPage && !p.isCurrentHome));
}

const selectModeBtn = el('button.ds-btn.secondary.sm.home-select-btn', {
  type: 'button',
  hidden: true,
  'aria-pressed': 'false',
  onclick: () => toggleBulkSelectMode(!bulkSelectMode),
}, 'Select');

const bulkBar = el('div.home-bulk-bar', { hidden: true, role: 'region', 'aria-label': 'Bulk page actions' });

function syncCardSelectionAttrs() {
  for (const a of /** @type {NodeListOf<HTMLElement>} */ (pagesWrap.querySelectorAll('.ds-item[data-ds-item]'))) {
    const id = a.dataset.dsItem;
    const item = mergedPages.find(p => p.id === id);
    const selectable = Boolean(item?.accountPage && !item?.isCurrentHome);
    a.dataset.selectable = String(selectable);
    a.dataset.selected = String(bulkSelectMode && selectable && selectedPageIds.has(/** @type {AccountPage} */ (item?.accountPage).id));
  }
}

function syncSelectionDom() {
  pagesWrap.classList.toggle('home-selecting', bulkSelectMode);
  const manageable = manageableAccountPages();
  selectModeBtn.hidden = manageable.length === 0;
  selectModeBtn.setAttribute('aria-pressed', String(bulkSelectMode));
  selectModeBtn.textContent = bulkSelectMode ? 'Cancel' : 'Select';
  const validIds = new Set(manageable.map(p => p.accountPage.id));
  for (const id of [...selectedPageIds]) {
    if (!validIds.has(id)) selectedPageIds.delete(id);
  }
  syncCardSelectionAttrs();
  if (!bulkSelectMode) {
    bulkBar.hidden = true;
    bulkBar.replaceChildren();
    return;
  }
  bulkBar.hidden = false;
  const count = selectedPageIds.size;
  const allSelected = manageable.length > 0 && count === manageable.length;
  const runBulk = async (/** @type {string} */ action, /** @type {HTMLButtonElement} */ btn) => {
    const ids = [...selectedPageIds];
    if (!ids.length) return;
    if (action === 'delete') {
      const ok = await confirmInPlace(btn, {
        message: `Delete ${ids.length} ${ids.length === 1 ? 'page' : 'pages'} permanently from the host? Devices keep their local copy.`,
        confirmLabel: `Delete ${ids.length}`,
        cancelLabel: 'Cancel',
      });
      if (!ok) return;
    }
    btn.disabled = true;
    try {
      await accountPost('./_tendril/account/pages/bulk', { action, ids, ...(action === 'delete' ? { confirm: 'DELETE' } : {}) });
      toast(`Applied “${action}” to ${ids.length} ${ids.length === 1 ? 'page' : 'pages'}`);
      selectedPageIds.clear();
      bulkSelectMode = false;
      await Promise.all([refreshAccountOverview(), renderDirectory()]);
    } catch (err) {
      toast(messageOf(err) || 'Bulk action failed', { tone: 'danger' });
      btn.disabled = false;
    }
  };
  const mkAction = (/** @type {string} */ label, /** @type {string} */ action, tone = 'secondary') => {
    const b = el(`button.ds-btn.${tone}.sm`, {
      type: 'button',
      disabled: count === 0,
      onclick: () => void runBulk(action, b),
    }, label);
    return b;
  };
  bulkBar.replaceChildren(
    el('div.home-bulk-left',
      el('span.home-bulk-count', `${count} selected`),
      el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: () => {
          if (allSelected) selectedPageIds.clear();
          else for (const p of manageable) selectedPageIds.add(p.accountPage.id);
          linksCollection.setItems(mergedPages);
          syncSelectionDom();
        },
      }, allSelected ? 'Clear' : `Select all (${manageable.length})`),
    ),
    el('div.home-bulk-actions',
      mkAction('Pin', 'pin'),
      mkAction('Unpin', 'unpin'),
      mkAction('Archive', 'archive'),
      mkAction('Delete', 'delete', 'danger'),
      el('button.ds-btn.ghost.sm', { type: 'button', onclick: () => toggleBulkSelectMode(false) }, 'Done'),
    ),
  );
}

/** @param {MergedPage} item */
function togglePageSelection(item) {
  if (!item?.accountPage || item.isCurrentHome) return;
  const id = item.accountPage.id;
  if (selectedPageIds.has(id)) selectedPageIds.delete(id);
  else selectedPageIds.add(id);
  linksCollection.setItems(mergedPages);
  syncSelectionDom();
}

/** @param {boolean} next */
function toggleBulkSelectMode(next) {
  bulkSelectMode = Boolean(next);
  if (!bulkSelectMode) selectedPageIds.clear();
  linksCollection.setItems(mergedPages);
  syncSelectionDom();
}

document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && bulkSelectMode) toggleBulkSelectMode(false);
});

const linksCollection = mountCollection(pagesWrap, {
  items: /** @type {MergedPage[] | null} */ (null),
  href: item => item.openUrl || item.url || pageSheet.href(item.id),
  onOpen: (item, ev) => {
    ev.preventDefault();
    if (bulkSelectMode) {
      togglePageSelection(item);
      return;
    }
    if (item.isCurrentHome) {
      pageSheet.open(item.id);
      return;
    }
    openPageDirect(item);
  },
  toCard: item => {
    const selectable = Boolean(item.accountPage && !item.isCurrentHome);
    const isSelected = bulkSelectMode && selectable && selectedPageIds.has(/** @type {AccountPage} */ (item.accountPage).id);
    return {
      title: item.title,
      subtitle: item.notes || (item.url ? item.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : '') || 'Temporarily unreachable',
      icon: pageCardIcon(item),
      tags: pageCardTags(item),
      at: item.updated_at ? new Date(item.updated_at) : null,
      badge: pageCardBadge(item),
      action: bulkSelectMode
        ? (selectable ? {
            icon: isSelected ? 'check' : 'plus',
            label: isSelected ? `Deselect ${item.title}` : `Select ${item.title}`,
            ariaLabel: isSelected ? `Deselect ${item.title}` : `Select ${item.title}`,
            dataset: { action: 'toggle-select-page' },
            run: () => togglePageSelection(item),
          } : undefined)
        : {
            icon: 'more',
            label: `Manage ${item.title}`,
            ariaLabel: `Manage ${item.title}`,
            dataset: { action: 'manage-page' },
            run: () => pageSheet.open(item.id),
          },
    };
  },
  filters: [
    { id: 'all', label: 'All' },
    { id: 'pinned', label: 'Pinned', test: item => Boolean(item.accountPage?.pinned) },
    { id: 'updates', label: 'Updates', test: item => Boolean(item.accountPage?.summary?.upstream?.hasUpdate && !item.accountPage?.summary?.upstream?.paranoid) },
    { id: 'unlock', label: 'Instant unlock', test: item => Boolean(item.log_id) },
  ],
  search: { placeholder: 'Search pages, folders, or notes…', fields: item => [item.title, item.folder, item.notes, item.url, item.accountPage?.summary?.subdomain ?? ''].filter(Boolean) },
  sorts: [
    { id: 'recent', label: 'Recently updated', compare: (a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0) },
    { id: 'title', label: 'Title A–Z', compare: (a, b) => String(a.title).localeCompare(String(b.title)) },
    { id: 'largest', label: 'Largest', compare: (a, b) => (b.accountPage?.summary?.bytes ?? 0) - (a.accountPage?.summary?.bytes ?? 0) },
  ],
  noun: ['page', 'pages'],
  empty: {
    icon: 'home',
    title: 'No pages here yet',
    body: branded('Copy a starter prompt for your AI agent to build your first app, or bookmark any Tendril URL here.'),
    action: { label: 'Build or link a page', icon: 'plus', run: () => addSheet.open('new') },
  },
});
// Place the Select button right in the collection toolbar and the bulk action bar right above the cards.
pagesWrap.querySelector('.ds-toolbar')?.append(selectModeBtn);
const pagesListEl = pagesWrap.querySelector('.ds-items');
pagesListEl?.before(bulkBar);
if (pagesListEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => syncCardSelectionAttrs()).observe(pagesListEl, { childList: true });
}
pagesWrap.append(extraPagesSlot);

const publishHint = el('code', 'tendril template publish <name> --to account');
const copyPublishBtn = copyButton(() => publishHint.textContent ?? '', { label: 'Copy command' });
const templatesCollection = mountCollection(templatesWrap, {
  items: /** @type {Template[] | null} */ (null),
  href: tpl => templateSheet.href(tpl.name),
  toCard: tpl => ({
    title: tpl.title || tpl.name,
    subtitle: tpl.description || 'Self-hosted template',
    icon: tpl.icon || '🧩',
    tags: tpl.tags ?? [],
    badge: { text: `v${tpl.version}`, tone: 'accent' },
  }),
  search: { placeholder: 'Search templates in this library…', fields: tpl => [tpl.name, tpl.title ?? '', tpl.description ?? ''].filter(Boolean) },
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

const bridgeStatusSlot = el('span', badge('Checking…', 'neutral'));
const rollbackControlSlot = el('div');
const trustedContactsSlot = el('section.ds-card', { id: 'trusted-contacts' }, el('div.ds-section-head', el('strong', 'Trusted contacts')));
/** Home's owner methods (session/log-home.mjs, session/log-recovery.mjs). */
const homeCall = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => {
  if (!session?.extensions) throw new Error('Your Home is still opening.');
  return session.extensions.call(name, args);
};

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
// Central access (the host as a key courier on Home's log), mounted once Home's session is open
const centralAccessSlot = el('div');
unlockWrap.append(
  centralAccessSlot,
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
  if (!session || scopeParam !== 'account' || admissionState?.phase !== 'admitted') return;
  const host = el('div');
  trustedContactsSlot.replaceChildren(
    el('div.ds-section-head',
      el('strong', 'Trusted contacts'),
      whatsThis(branded('People you trust who use Tendriller. If you lose every device and passkey, enough of them together can let a new device of yours in, after a day any of your devices can use to cancel. They never see your data.')),
    ),
    host,
  );
  await mountTrustedContacts(host, homeCall, { onChange: () => void refreshAccountOverview() });
}

/** @typedef {Awaited<ReturnType<ReturnType<typeof import('@tendriller/core/log-home-facets').homeFacetsExtensions>['methods']['homeFacets.status']>>} HomeFacetsStatus */

const FACET_CAP_KEYS = /** @type {const} */ ([
  ['read', 'Read'],
  ['write', 'Write'],
  ['share', 'Share'],
  ['actFor', 'Agents'],
  ['cas', 'Files'],
  ['push', 'Push'],
]);

async function refreshFacetsPanel() {
  if (!session || admissionState?.phase !== 'admitted') {
    facetsWrap.replaceChildren(
      el('section.ds-card',
        el('div.ds-section-head', el('strong', 'Facets & Sign-in')),
        el('p.ds-muted', { style: 'margin:0' }, 'Open your Personal Home on an admitted device to view your Membership Roll standing, pseudonyms, and device capabilities.'),
      ),
    );
    return;
  }

  let st = /** @type {HomeFacetsStatus | null} */ (null);
  try {
    st = /** @type {HomeFacetsStatus} */ (await homeCall('homeFacets.status'));
  } catch (error) {
    facetsWrap.replaceChildren(
      el('section.ds-card',
        el('div.ds-section-head', el('strong', 'Facets & Sign-in')),
        el('p.ds-muted', { style: 'margin:0' }, messageOf(error) || 'Facets status is not available yet.'),
      ),
    );
    return;
  }

  const current = st;
  const isVaultProver = current.tier === 'vault_prover' && current.holdsVault;
  const activeDevices = current.devices.filter(d => !d.revokedAtMs);

  // 1. Membership Roll standing & guardian vault-backup badge card
  const rollOriginInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
    type: 'url',
    placeholder: 'https://namlu.org',
    value: current.roll?.origin ?? '',
  }));
  const rollLogIdInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
    type: 'text',
    placeholder: 'Membership Roll log ID',
    value: current.vault?.rollLogId ?? current.roll?.rollLogId ?? '',
  }));
  const seatInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
    type: 'number',
    min: '0',
    placeholder: 'Seat #',
    value: current.vault ? String(current.vault.seat) : '0',
  }));
  const handleInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
    type: 'text',
    placeholder: 'Optional handle (without @)',
    value: current.vault?.handle ?? '',
  }));
  const syncPlaceInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
    type: 'text',
    placeholder: 'Place to refresh passes for (optional, e.g. space:...)',
  }));

  /** @param {{ deviceId: string, facetId: string, place: string }} request */
  const requestKey = request => JSON.stringify([request.deviceId, request.facetId, request.place]);
  const shownRequests = new Set(current.passRequests.map(requestKey));

  const syncBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.sm', {
    type: 'button',
    onclick: async () => {
      syncBtn.disabled = true;
      try {
        const origin = rollOriginInput.value.trim();
        await homeCall('homeFacets.syncRoll', origin ? { rollOrigin: origin } : {});
        const place = syncPlaceInput.value.trim();
        let made = 0;
        if (isVaultProver && current.vaultInitialized) {
          const { season, passRequests } = /** @type {HomeFacetsStatus} */ (await homeCall('homeFacets.status'));
          const seasonEndMs = Date.now() + 7 * 86_400_000;
          /** @type {Map<string, { facetId: string, place: string, targetDeviceIds?: string[] }>} */
          const wanted = new Map();
          // Only what stood on this card when the button was pressed; a request that came since waits for the next press.
          for (const { facetId, place: at, deviceId } of passRequests.filter(r => shownRequests.has(requestKey(r)))) {
            const key = JSON.stringify([facetId, at]);
            const one = wanted.get(key) ?? { facetId, place: at, targetDeviceIds: [] };
            one.targetDeviceIds?.push(deviceId);
            wanted.set(key, one);
          }
          if (place) for (const { facetId } of current.facets.filter(f => f.kind === 'zk_pseudonym')) wanted.set(JSON.stringify([facetId, place]), { facetId, place });
          for (const one of wanted.values()) {
            const { minted } = /** @type {{ minted: unknown[] }} */ (await homeCall('homeFacets.mintSeasonalDelegations', { ...one, season, seasonEndMs }));
            made += minted.length;
          }
        }
        toast(made ? `Membership Roll synced. ${made === 1 ? '1 pass' : `${made} passes`} made.` : 'Membership Roll synced.');
        await refreshFacetsPanel();
      } catch (error) {
        toast(messageOf(error) || 'Could not sync Membership Roll.', { tone: 'danger' });
      } finally {
        syncBtn.disabled = false;
      }
    },
  }, icon('sparkles'), el('span', 'Sync Roll & Refresh Seasonal Passes')));

  const standingCard = el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem;flex-wrap:wrap' },
        el('strong', 'Membership Roll & Vault Standing'),
        isVaultProver
          ? badge('Holds the vault', 'ok')
          : current.canInitVault
            ? badge('No vault yet', 'warn')
            : badge('Daily device', 'info'),
        current.guardianRecoveryCoversVault
          ? badge('Guardian vault backup active', 'ok')
          : badge('No guardian vault backup yet', 'warn'),
      ),
    ),
    el('p.ds-muted', { style: 'margin:0' },
      current.vault
        ? `Seat #${current.vault.seat}${current.vault.handle ? ` · @${current.vault.handle}` : ''} · Lasting generation #${current.vault.lastingGeneration}${current.roll?.epoch !== null && current.roll?.epoch !== undefined ? ` · Roll epoch ${current.roll.epoch} (${current.roll.seatsCount ?? 0} seats)` : ''}`
        : current.canInitVault
          ? 'Initialize your encrypted Membership Roll vault to mint zero-knowledge pseudonym passes for your daily devices.'
          : 'This device never gets the secrets behind your pseudonyms. A device that holds the vault gives it passes, or lets it hold the vault too.'),
    ...(current.canInitVault
      ? [el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:.5rem' },
          rollOriginInput, rollLogIdInput, seatInput, handleInput),
        el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap' },
          el('button.ds-btn.cta.sm', {
            type: 'button',
            onclick: async () => {
              try {
                await homeCall('homeFacets.initVault', {
                  rollOrigin: rollOriginInput.value.trim() || undefined,
                  rollLogId: rollLogIdInput.value.trim(),
                  seat: Number(seatInput.value) || 0,
                  accountId: accountOverview?.account?.id || 'acct_home',
                  handle: handleInput.value.trim() || null,
                });
                toast('Encrypted Home vault initialized.');
                await refreshFacetsPanel();
              } catch (error) {
                toast(messageOf(error) || 'Could not initialize vault.', { tone: 'danger' });
              }
            },
          }, icon('shield'), el('span', 'Initialize Vault')))]
      : [el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' },
          rollOriginInput,
          syncPlaceInput,
          syncBtn),
        ...(isVaultProver && current.passRequests.length
          ? [el('ul', { 'aria-label': 'Devices that ask for a pass', style: 'margin:0;padding-left:1.1rem;font-size:.86rem' },
              ...current.passRequests.map(r => el('li',
                el('strong', current.devices.find(d => d.deviceId === r.deviceId)?.label ?? r.deviceId),
                ` asks for a pass to ${r.place} as “${current.facets.find(f => f.facetId === r.facetId)?.label ?? r.facetId}”.`)))]
          : [])]),
  );

  // 2. Device × Facet capability matrix card
  const grantMap = new Map(current.grants.map(g => [`${g.deviceId}:${g.facetId}`, g]));
  const newFacetLabel = /** @type {HTMLInputElement} */ (el('input.ds-input', {
    type: 'text',
    maxLength: 64,
    placeholder: 'New private pseudonym label',
  }));
  const addFacetRow = isVaultProver
    ? el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' },
        newFacetLabel,
        el('button.ds-btn.secondary.sm', {
          type: 'button',
          onclick: async () => {
            const label = newFacetLabel.value.trim();
            if (!label) return;
            try {
              await homeCall('homeFacets.createFacet', {
                facetId: `private-${Date.now().toString(36)}`,
                label,
                kind: 'zk_pseudonym',
              });
              toast(`Created pseudonym “${label}”.`);
              await refreshFacetsPanel();
            } catch (error) {
              toast(messageOf(error) || 'Could not create pseudonym.', { tone: 'danger' });
            }
          },
        }, icon('plus'), el('span', 'Add private pseudonym')))
    : null;

  // A device lists itself; one that holds the vault then decides what it may do, and whether it holds the vault too
  const ownEntry = current.devices.find(d => d.deviceId === current.deviceId);
  const deviceNameInput = /** @type {HTMLInputElement} */ (el('input.ds-input', { type: 'text', maxLength: 64, placeholder: 'Name of this device, e.g. Phone', 'aria-label': 'Name of this device' }));
  const listDeviceBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.secondary.sm', {
    type: 'button',
    dataset: { action: 'list-device' },
    onclick: async () => {
      const label = deviceNameInput.value.trim();
      if (!label) { deviceNameInput.focus(); return; }
      listDeviceBtn.disabled = true;
      try {
        await homeCall('homeFacets.registerDevice', { tier: 'daily_delegated', label });
        toast(`“${label}” is on the list. Give it access from a device that holds the vault.`);
        await refreshFacetsPanel();
      } catch (error) {
        toast(messageOf(error) || 'Could not list this device.', { tone: 'danger' });
      } finally {
        listDeviceBtn.disabled = false;
      }
    },
  }, icon('plus'), el('span', 'List this device')));
  const listDeviceRow = ownEntry || current.canInitVault
    ? null
    : el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' }, deviceNameInput, listDeviceBtn);

  /** @param {HomeFacetsStatus['devices'][number]} dev */
  const vaultHolderButton = dev => {
    const holds = dev.tier === 'vault_prover';
    const button = /** @type {HTMLButtonElement} */ (el('button.ds-btn.secondary.sm', {
      type: 'button',
      dataset: { action: holds ? 'take-vault' : 'give-vault', device: dev.deviceId },
      onclick: async () => {
        if (!(await confirmInPlace(button, holds
          ? { message: `“${dev.label}” can no longer open the vault. If you no longer trust it, use the emergency rotation below instead: it may have kept the secrets.`, confirmLabel: 'Take vault away', cancelLabel: 'Keep' }
          : { message: `Open this tab on “${dev.label}”. Is “Code of this device” there ${dev.checkCode}? It will hold all your pseudonyms’ secrets.`, confirmLabel: 'Same code, give it the vault', cancelLabel: 'Cancel', tone: 'neutral' }))) return;
        try {
          await homeCall('homeFacets.setVaultHolder', { deviceId: dev.deviceId, holdsVault: !holds, checkCode: dev.checkCode });
          toast(holds ? `“${dev.label}” no longer holds the vault.` : `“${dev.label}” holds the vault too.`);
        } catch (error) {
          toast(messageOf(error) || 'Could not change who holds the vault.', { tone: 'danger' });
        }
        await refreshFacetsPanel();
      },
    }, icon('key'), el('span', holds ? 'Take vault away' : 'Let it hold the vault')));
    return button;
  };
  const vaultHolderCount = activeDevices.filter(d => d.tier === 'vault_prover').length;

  const matrixRows = el('div', { style: 'display:flex;flex-direction:column;gap:.75rem' });
  if (activeDevices.length === 0) {
    matrixRows.append(el('p.ds-muted', { style: 'margin:0' }, 'No devices listed yet.'));
  } else {
    for (const dev of activeDevices) {
      const facetCards = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:.6rem' });
      for (const facet of current.facets) {
        const grant = grantMap.get(`${dev.deviceId}:${facet.facetId}`);
        const caps = /** @type {Record<string, boolean>} */ (/** @type {unknown} */ (grant?.caps ?? facet.defaultCaps));
        const activeRole = grant && !grant.revokedAtMs ? grant.role : null;

        const roleSelect = /** @type {HTMLSelectElement} */ (el('select.ds-input', {
          style: 'width:auto;padding:.2rem 1.7rem .2rem .45rem;font-size:.8rem',
          disabled: !isVaultProver,
          onchange: async () => {
            const val = roleSelect.value;
            try {
              if (val === 'none') {
                await homeCall('homeFacets.setDeviceFacet', {
                  deviceId: dev.deviceId,
                  facetId: facet.facetId,
                  role: activeRole ?? 'delegated',
                  caps,
                  revokedAtMs: Date.now(),
                });
              } else {
                await homeCall('homeFacets.setDeviceFacet', {
                  deviceId: dev.deviceId,
                  facetId: facet.facetId,
                  role: val,
                  caps,
                });
              }
              await refreshFacetsPanel();
            } catch (error) {
              toast(messageOf(error) || 'Could not update role.', { tone: 'danger' });
              await refreshFacetsPanel();
            }
          },
        },
        el('option', { value: 'none', selected: activeRole === null }, 'No access'),
        el('option', { value: 'delegated', selected: activeRole === 'delegated' }, 'Delegated'),
        el('option', { value: 'prover', selected: activeRole === 'prover', disabled: dev.tier === 'daily_delegated' }, 'Prover'),
        ));

        const capToggles = el('div', { style: 'display:flex;flex-wrap:wrap;gap:.3rem' },
          ...FACET_CAP_KEYS.map(([key, label]) => {
            const on = Boolean(caps[key]);
            return el('button', {
              type: 'button',
              disabled: !isVaultProver || !activeRole,
              style: `font-size:.74rem;padding:.18rem .45rem;border-radius:999px;border:1px solid var(--ds-border,#d1d5db);cursor:${isVaultProver && activeRole ? 'pointer' : 'default'};background:${on && activeRole ? 'var(--ds-accent,#2563eb)' : 'transparent'};color:${on && activeRole ? '#fff' : 'inherit'}`,
              onclick: async () => {
                if (!activeRole) return;
                const nextCaps = { ...caps, [key]: !on };
                try {
                  await homeCall('homeFacets.setDeviceFacet', {
                    deviceId: dev.deviceId,
                    facetId: facet.facetId,
                    role: activeRole,
                    caps: nextCaps,
                  });
                  await refreshFacetsPanel();
                } catch (error) {
                  toast(messageOf(error) || 'Could not update capability.', { tone: 'danger' });
                }
              },
            }, label);
          }),
        );

        facetCards.append(
          el('div', { style: 'padding:.65rem;border:1px solid var(--ds-border,#e5e7eb);border-radius:10px;display:flex;flex-direction:column;gap:.45rem' },
            el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:.4rem' },
              el('strong', { style: 'font-size:.88rem' }, facet.kind === 'named' ? facet.label : `${facet.label} (#${facet.slot})`),
              roleSelect,
            ),
            capToggles,
          ),
        );
      }

      matrixRows.append(
        el('div', { style: 'display:flex;flex-direction:column;gap:.45rem;padding-top:.4rem;border-top:1px solid var(--ds-border,#e5e7eb)' },
          el('div', { style: 'display:flex;align-items:center;gap:.45rem;flex-wrap:wrap' },
            el('strong', dev.label),
            dev.deviceId === current.deviceId ? badge('This device', 'accent') : null,
            dev.tier === 'vault_prover' ? badge('Holds the vault', 'ok') : badge('Daily device', 'info'),
            el('span.ds-muted', { style: 'font-size:.78rem' }, dev.deviceId === current.deviceId ? 'Code of this device: ' : 'Code: ',
              el('code', { dataset: { checkCode: dev.deviceId } }, dev.checkCode)),
            isVaultProver && (dev.tier !== 'vault_prover' || vaultHolderCount > 1) ? vaultHolderButton(dev) : null,
          ),
          facetCards,
        ),
      );
    }
  }

  const matrixCard = el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
        el('strong', 'What each device may sign in as'),
        whatsThis('Which of your names and pseudonyms each device can use, and what it may do with them. A daily device works with passes and never has the secrets.'),
      ),
    ),
    ...(ownEntry?.revokedAtMs ? [el('p.ds-muted', { style: 'margin:0' }, 'This device was removed from the list.')] : []),
    ...(listDeviceRow ? [listDeviceRow] : []),
    ...(addFacetRow ? [addFacetRow] : []),
    matrixRows,
  );

  // 3. Two-Path Recovery Controls card
  const targetDeviceSelect = /** @type {HTMLSelectElement} */ (el('select.ds-input', { style: 'max-width:260px' },
    el('option', { value: '' }, 'Which device? (optional)'),
    ...activeDevices.map(d => el('option', { value: d.deviceId }, `${d.label} (${d.tier === 'vault_prover' ? 'Vault' : 'Daily'})`)),
  ));

  const lostDailyBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.secondary.sm', {
    type: 'button',
    disabled: !isVaultProver || !current.vaultInitialized,
    onclick: async () => {
      const removeDeviceId = targetDeviceSelect.value || undefined;
      if (!(await confirmInPlace(lostDailyBtn, {
        message: 'Make a new secret, so that the lost device’s passes end? Your pseudonyms stay the same.',
        confirmLabel: 'New secret, same pseudonyms',
        cancelLabel: 'Cancel',
      }))) return;
      try {
        await homeCall('homeFacets.rotateChangingSecret', { ...(removeDeviceId ? { removeDeviceId } : {}) });
        toast('The lost device is out. Your pseudonyms are the same.');
        await refreshFacetsPanel();
      } catch (error) {
        toast(messageOf(error) || 'Could not make a new secret.', { tone: 'danger' });
      }
    },
  }, icon('key'), el('span', 'I lost a daily device')));

  const emergencyVaultBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.danger.sm', {
    type: 'button',
    disabled: !isVaultProver || !current.vaultInitialized,
    onclick: async () => {
      const removeDeviceId = targetDeviceSelect.value || undefined;
      if (!(await confirmInPlace(emergencyVaultBtn, {
        message: 'Make both secrets new? All passes end, and from now on places see you under new pseudonyms.',
        confirmLabel: 'New secrets, new pseudonyms',
        cancelLabel: 'Cancel',
      }))) return;
      try {
        await homeCall('homeFacets.rotateLastingSecret', { ...(removeDeviceId ? { removeDeviceId } : {}) });
        toast('Both secrets are new. Give your daily devices new passes.');
        await refreshFacetsPanel();
      } catch (error) {
        toast(messageOf(error) || 'Could not make new secrets.', { tone: 'danger' });
      }
    },
  }, icon('shield'), el('span', 'I lost a device that held the vault')));

  const recoveryCard = el('section.ds-card',
    el('div.ds-section-head', el('strong', 'If you lost a device')),
    el('p.ds-muted', { style: 'margin:0' },
      'A lost daily device costs you only its passes, and your pseudonyms stay. After losing a device that held the vault, you need new secrets, and with them come new pseudonyms.'),
    el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center' }, targetDeviceSelect),
    el('div', { style: 'display:flex;gap:.6rem;flex-wrap:wrap' }, lostDailyBtn, emergencyVaultBtn),
  );

  facetsWrap.replaceChildren(standingCard, matrixCard, recoveryCard);
}

/** @param {MergedPage} item @param {string} label */
function connectPageButton(item, label) {
  // A page connects itself: its administrator's tab offers "Connect to Home" and asks this Home
  const button = el('button.ds-btn.secondary.sm', {type:'button', dataset:{action:'enroll-home-unlock'}, onclick:() => {
    const page = window.open(item.url, '_blank');
    if (!page) return toast(branded('Allow pop-ups to open this Tendril.'), {tone:'danger'});
    toast(`Choose “Connect to Home” on ${item.title}.`);
    pageSheet.close();
  }}, icon('key'), el('span', label));
  return button;
}

const ATTENTION_TEXT = /** @type {Record<string, string>} */ ({ ask: 'A decision waits for you', mention: 'You were mentioned', reply: 'You have a reply' });

function renderTopNotices() {
  if (!accountOverview) { noticesBannerSlot.replaceChildren(); return; }
  const cards = [];
  // Needs you: asks, mentions and replies across pages; opening the page's chat clears its entry
  const attention = accountOverview.attention ?? [];
  if (attention.length) {
    cards.push(el('div.home-bounce-card', { dataset: { notice: 'needs-you' } },
      el('strong', attention.length === 1 ? 'One page needs you' : `${attention.length} pages need you`),
      el('ul.home-needs-you', ...attention.map(a => el('li',
        el('a', { href: a.url, target: '_blank', rel: 'noopener', style: 'font-weight:650' }, a.name || a.page_id),
        el('span.ds-muted', `${ATTENTION_TEXT[a.kind] ?? 'Something waits for you'}${a.count > 1 ? ` (${a.count})` : ''} · ${new Date(a.updated_at).toLocaleString()}`),
      ))),
    ));
  }
  const acct = accountOverview.account;
  if (acct?.inGracePeriod) {
    const until = acct.graceUntil ? new Date(acct.graceUntil).toISOString().slice(0, 10) : 'soon';
    cards.push(el('div.home-bounce-card',
      el('strong', `Renewal payment failed — grace period until ${until}`),
      el('p.ds-muted', { style: 'margin:0' }, `Your ${acct.planName} features stay active while you update your payment method in Account & billing.`),
      el('div.home-bounce-actions', el('button.ds-btn.sm', { type: 'button', onclick: () => switchTab('account') }, 'Open Billing')),
    ));
  }
  const activeUsed = acct?.usage?.activePages?.used ?? accountOverview.pagesTotal ?? 0;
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
    if (n.kind === 'guardian_request') {
      cards.push(el('div.home-bounce-card', { dataset: { notice: 'guardian-request' } },
        el('strong', 'Someone you help needs you'),
        el('p.ds-muted', { style: 'margin:0' }, `${n.reason || ''} · ${new Date(n.created_at).toLocaleDateString()}`),
        el('div.home-bounce-actions', el('button.ds-btn.sm', { type: 'button', onclick: () => { switchTab('unlock'); document.getElementById('trusted-contacts')?.scrollIntoView({ behavior: 'smooth' }); } }, icon('shield'), el('span', 'Review the request'))),
      ));
      continue;
    }
    cards.push(el('div.home-bounce-card',
      el('strong', `${String(n.kind || 'Notice').replaceAll('_', ' ')}${n.tendril_id ? ` · ${n.tendril_id}` : ''}`),
      el('p.ds-muted', { style: 'margin:0' }, `${n.reason || ''} · ${new Date(n.created_at).toLocaleDateString()}`),
    ));
  }
  noticesBannerSlot.replaceChildren(...cards);
}

/** @param {string} label @param {string} usedText @param {string} capText @param {number | null} ratio */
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

/** @param {string} accountId @param {string} origin */
function accountDeletionPanel(accountId, origin) {
  const confirmation = el('input.ds-input', { type: 'text', placeholder: 'Type DELETE to confirm', 'aria-label': 'Type DELETE to confirm account deletion' });
  const submit = el('button.ds-btn.danger.sm', {
    type: 'button',
    onclick: async () => {
      if (confirmation.value.trim() !== 'DELETE') {
        toast('Type DELETE in all caps to confirm.', { tone: 'danger' });
        return;
      }
      submit.disabled = true;
      try {
        await accountPost('./_tendril/account/delete', { confirm: 'DELETE' });
        toast('Account deleted. Redirecting…');
        location.href = origin || '/';
      } catch (err) {
        toast(messageOf(err) || 'Could not delete account', { tone: 'danger' });
        submit.disabled = false;
      }
    },
  }, 'Delete account permanently');
  const panel = el('details.home-disclosure', { dataset: { deleteAccount: accountId, deleteAccountOrigin: origin } },
    el('summary', 'Danger zone · Delete account'),
    el('div', { style: 'display:grid;gap:.55rem;margin-top:.5rem' },
      el('p.ds-muted', { style: 'margin:0;font-size:.85rem' }, branded('Permanently removes your Tendriller account and all hosted copies of your pages. Cancel any active subscription in Billing first.')),
      el('div.home-inline-form', confirmation, submit),
    ),
  );
  panel.addEventListener('toggle', () => { if (!panel.open) confirmation.value = ''; });
  return panel;
}

function renderAccountTab() {
  if (!accountOverview) return;
  const acct = accountOverview.account;
  const origin = accountOverview.serviceOrigin || configuration?.serviceOrigin || '';
  const limits = acct.limits ?? {};
  const usage = acct.usage ?? {};

  // 1. Usage & Quotas card
  const activeUsed = usage.activePages?.used ?? accountOverview.pagesTotal ?? accountOverview.pages?.length ?? 0;
  const storageUsed = usage.storageBytes ?? 0;
  const archivedStorageBytes = usage.archivedStorageBytes ?? (accountOverview?.archived ?? []).reduce((sum, p) => sum + (p.bytes ?? 0), 0);
  const activeStorageBytes = usage.activeStorageBytes ?? Math.max(0, storageUsed - archivedStorageBytes);
  const agentsUsed = usage.agents ?? accountOverview?.agents?.length ?? 0;
  const ratio = (/** @type {number} */ u, /** @type {number | null | undefined} */ c) => (c == null || c === 0 ? null : u / c);
  const freeAllArchivedBtnAccount = archivedStorageBytes > 0 ? (() => {
    const b = el('button.ds-btn.secondary.sm', {
      type: 'button',
      dataset: { action: 'free-archived-host-data' },
      onclick: async () => {
        if (!(await confirmInPlace(b, {
          message: `Free ${fmtBytes(archivedStorageBytes)} of archived host copies? Devices keep their local copies and can re-seed if restored.`,
          confirmLabel: `Free ${fmtBytes(archivedStorageBytes)}`,
          cancelLabel: 'Keep',
        }))) return;
        b.disabled = true;
        try {
          const res = await accountPost('./_tendril/account/pages/bulk', { action: 'free_archived_host_data' });
          toast(`Freed ${fmtBytes(res.freedBytes ?? archivedStorageBytes)} across ${res.freedCount ?? 'archived'} ${res.freedCount === 1 ? 'page' : 'pages'}`);
          await refreshAccountOverview();
        } catch (err) {
          toast(messageOf(err) || 'Could not free archived host copies', { tone: 'danger' });
          b.disabled = false;
        }
      },
    }, `Free archived host copies (${fmtBytes(archivedStorageBytes)})`);
    return b;
  })() : null;
  const metersCard = el('section.ds-card',
    el('div.ds-section-head',
      el('strong', `Usage & Quotas · ${acct.planName}`),
      badge(acct.planName || (acct.unlimitedHost ? 'Unlimited' : 'Free'), 'accent'),
    ),
    el('div.home-meter-list',
      meterRow('Active pages', String(activeUsed), limits.activePages == null ? 'Unlimited' : String(limits.activePages), ratio(activeUsed, limits.activePages)),
      meterRow(archivedStorageBytes > 0 ? 'Active storage' : 'Storage', fmtBytes(activeStorageBytes), limits.storageBytes == null ? 'Unlimited' : fmtBytes(limits.storageBytes), ratio(storageUsed, limits.storageBytes)),
      archivedStorageBytes > 0
        ? el('div.home-code-row',
          el('div', { style: 'flex:1 1 12rem' },
            el('strong', `Archived host copies · ${fmtBytes(archivedStorageBytes)}`),
            el('div.ds-muted', { style: 'font-size:.82rem' }, 'Held in R2 until freed; devices always keep their local copies.'),
          ),
          freeAllArchivedBtnAccount,
        )
        : null,
      meterRow('Connected agents', String(agentsUsed), limits.agents == null ? 'Unlimited' : String(limits.agents), ratio(agentsUsed, limits.agents)),
      meterRow('Named subdomains', String(acct.subdomainUsed ?? 0), acct.subdomainLimit == null ? 'Unlimited' : acct.subdomainLimit === 0 ? 'Pro & Team' : String(acct.subdomainLimit), acct.subdomainLimit ? ratio(acct.subdomainUsed ?? 0, acct.subdomainLimit) : null),
      meterRow('Hosted MCP calls (this month)', String(usage.mcpCalls ?? 0), limits.mcpCallsPerMonth == null ? 'Unlimited' : String(limits.mcpCallsPerMonth), ratio(usage.mcpCalls ?? 0, limits.mcpCallsPerMonth)),
    ),
  );

  // 2. Billing & Plan card (live checkout, portal, PAYG right inside Home!)
  const bInfo = billingData ?? accountOverview.billing;
  const startCheckout = async (/** @type {string} */ plan, /** @type {string} */ interval, /** @type {HTMLButtonElement} */ btn) => {
    btn.disabled = true;
    try {
      const res = await accountPost('./_tendril/account/billing/checkout', { plan, interval });
      if (res.url) location.href = res.url;
    } catch (err) {
      toast(messageOf(err) || 'Could not start checkout', { tone: 'danger' });
      btn.disabled = false;
    }
  };
  const openPortal = async (/** @type {HTMLButtonElement} */ btn) => {
    btn.disabled = true;
    try {
      const res = await accountPost('./_tendril/account/billing/portal', {});
      if (res.url) location.href = res.url;
    } catch (err) {
      toast(messageOf(err) || 'Could not open billing portal', { tone: 'danger' });
      btn.disabled = false;
    }
  };
  const billingBody = /** @type {HTMLElement[]} */ ([]);
  if (bInfo?.unlimitedHost) {
    billingBody.push(el('p.ds-muted', { style: 'margin:0' },
      bInfo.serviceUnlimited && !bInfo.checkoutLive
        ? 'This deployment runs with unlimited self-hosted quotas.'
        : 'This account has unlimited host quotas.',
    ));
  } else {
    if (bInfo?.checkoutLive) {
      const curPlan = bInfo.billingPlan || acct.planId;
      const planBtn = (/** @type {string} */ plan, /** @type {string} */ interval, /** @type {string} */ text) => {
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
            toast(messageOf(err) || 'Could not save pay-as-you-go settings', { tone: 'danger' });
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
  const domNodes = /** @type {HTMLElement[]} */ ([]);
  if (domainsData) {
    const subs = domainsData.subdomains ?? [];
    if (subs.length) {
      domNodes.push(el('div', { style: 'display:grid;gap:.4rem' },
        el('small.ds-muted', `Named subdomains (${subs.length}${domainsData.subdomain_quota?.limit != null ? ` / ${domainsData.subdomain_quota.limit}` : ''})`),
        ...subs.map(s => el('div.home-code-row',
          el('a', { href: s.bare_url, target: '_blank', rel: 'noopener', style: 'flex:1 1 12rem;font-weight:600' }, `${s.subdomain}.${accountOverview?.pageBaseDomain}`),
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
                toast(messageOf(err) || 'Verification failed', { tone: 'danger' });
                vBtn.disabled = false;
              }
            },
          }, 'Verify DNS');
          const delBtn = el('button.ds-btn.ghost.sm', {
            type: 'button',
            onclick: async () => {
              if (!(await confirmInPlace(/** @type {HTMLElement} */ (delBtn), { message: `Remove custom domain ${d.hostname}?`, confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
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
                  : `CNAME → ${domainsData?.fallback_origin} · TXT ${d.verification_txt_name} = ${d.verification_txt_value}`,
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
            toast(messageOf(err) || 'Could not add custom domain', { tone: 'danger' });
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
        toast(messageOf(err) || 'Could not create join code', { tone: 'danger' });
      } finally { addAgentBtn.disabled = false; }
    },
  }, icon('plus'), el('span', 'Add agent'));

  const delegationSelect = (/** @type {string} */ current, /** @type {(value: string) => Promise<unknown>} */ onChange) => {
    const sel = el('select.ds-input', {
      style: 'width:auto;padding:.2rem .45rem;font-size:.82rem',
      'aria-label': 'Delegation mode',
      onchange: async () => {
        sel.disabled = true;
        try { await onChange(sel.value); }
        catch (err) {
          sel.value = current || 'scoped';
          toast(messageOf(err) || 'Could not update delegation', { tone: 'danger' });
        } finally { sel.disabled = false; }
      },
    },
      el('option', { value: 'scoped' }, 'Scoped'),
      el('option', { value: 'review' }, 'Ask me (review)'),
      el('option', { value: 'trusted' }, 'Trusted (approval-free)'),
    );
    sel.value = current || 'scoped';
    return sel;
  };

  const agentList = (accountOverview.agents ?? []).length
    ? el('div', { style: 'display:grid;gap:.55rem' }, (accountOverview.agents ?? []).map(ag => {
      const delSel = delegationSelect(ag.delegation || 'scoped', async value => {
        await accountPost(`./_tendril/account/agents/${ag.id}/delegation`, { delegation: value });
        toast(`@${ag.handle} delegation set to ${value}`);
        await refreshAccountOverview();
      });
      const revBtn = el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (revBtn), { message: `Revoke @${ag.handle}? To also rotate page encryption keys, remove it inside each page’s Devices & access.`, confirmLabel: 'Revoke', cancelLabel: 'Keep' }))) return;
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
        delSel,
        revBtn,
      );
    }))
    : el('p.ds-muted', { style: 'margin:0' }, 'No agents connected yet.');

  const pendingActions = accountOverview.pendingActions ?? [];
  const pendingList = pendingActions.length
    ? el('div', { style: 'display:grid;gap:.4rem' },
      el('small.ds-muted', `Pending approvals (${pendingActions.length})`),
      ...pendingActions.map(item => el('div.home-code-row',
        el('div', { style: 'flex:1' }, el('strong', `${item.label} · ${item.action}`), el('div.ds-muted', { style: 'font-size:.82rem' }, item.description || '')),
        el('a.ds-btn.sm', { href: item.reviewUrl, target: '_blank', rel: 'noopener' }, 'Review'),
      )),
    )
    : null;

  const agentsCard = el('section.ds-card',
    el('div.ds-section-head',
      el('div', { style: 'display:flex;align-items:center;gap:.45rem' },
        el('strong', 'Connected Agents'),
        badge(limits.agents == null ? `${agentsUsed}` : `${agentsUsed} / ${limits.agents}`, 'neutral'),
      ),
      addAgentBtn,
    ),
    pendingList,
    agentList,
    origin ? el('a.ds-btn.ghost.sm', { href: `${origin}/review-agent/delegation`, target: '_blank', rel: 'noopener' }, 'Manage agent delegation') : null,
    joinOut,
  );

  // 5. Connections (Hosted MCP, External OAuth, OAuth Clients)
  const connNodes = /** @type {HTMLElement[]} */ ([]);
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
              if (!(await confirmInPlace(/** @type {HTMLElement} */ (rBtn), { message: `Disconnect ${c.provider || c.id}?`, confirmLabel: 'Disconnect', cancelLabel: 'Keep' }))) return;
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
          const delSel = delegationSelect(g.delegation || 'scoped', async value => {
            await accountPost(`./_tendril/account/oauth-clients/${encodeURIComponent(g.id)}/delegation`, { delegation: value });
            toast(`${g.clientId} delegation set to ${value}`);
            await refreshConnectionsData();
          });
          const rBtn = el('button.ds-btn.ghost.sm', {
            type: 'button',
            onclick: async () => {
              if (!(await confirmInPlace(/** @type {HTMLElement} */ (rBtn), { message: `Revoke ${g.clientId}?`, confirmLabel: 'Revoke', cancelLabel: 'Keep' }))) return;
              await accountPost(`./_tendril/account/oauth-clients/${encodeURIComponent(g.id)}/revoke`, {});
              toast('OAuth client revoked');
              await refreshConnectionsData();
            },
          }, 'Revoke');
          return el('div.home-code-row', el('strong', { style: 'flex:1' }, `${g.clientId} · ${g.scope || 'account'}`), delSel, rBtn);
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
        toast(messageOf(err) || 'Could not create team', { tone: 'danger' });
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
                  toast(messageOf(err) || 'Could not create Org Home', { tone: 'danger' });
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
                  badge(/** @type {string} */ (tm.role), 'neutral'),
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
        toast(messageOf(err) || 'Could not save setting', { tone: 'danger' });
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
        toast(messageOf(err) || 'Could not save setting', { tone: 'danger' });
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

  if (configured.namlu && origin) {
    identityLinks.append(
      linked.has('namlu')
        ? badge('Namlu linked ✓', 'ok')
        : el('a.ds-btn.secondary.sm', { href: `${origin}/auth/link/namlu?return_to=/` }, 'Link Namlu'),
    );
  }

  // Account sign-out is confirmed on the service origin before its POST: the service refuses a
  // logout whose Origin is this page's, so a form posted from here would never sign anyone out.
  const signOutLink = origin
    ? el('a.ds-btn.secondary.sm', { href: `${origin}/auth/logout`, dataset: { action: 'account-sign-out' } }, branded('Sign out of Tendriller account'))
    : null;

  // Billing, domains and connections can refresh while the confirmation is being typed.
  const previousDeletion = accountWrap.querySelector('details[data-delete-account]');
  const deletion = previousDeletion && previousDeletion.dataset.deleteAccount === acct.id && previousDeletion.dataset.deleteAccountOrigin === origin
    ? previousDeletion : accountDeletionPanel(acct.id, origin);
  const deletionFocus = deletion.contains(document.activeElement) ? document.activeElement : null;

  // Profile: the name pages you join show (each page also offers "Stay anonymous"). Kept across
  // refreshes so an edit in progress survives them
  const previousProfile = accountWrap.querySelector('[data-profile-row]');
  const profileRow = previousProfile ?? el('div', { style: 'display:grid;gap:.1rem', dataset: { profileRow: '' } },
    el('span', el('strong', { style: 'display:block' }, 'Profile'), el('small.ds-muted', 'Your name on pages you join. Each page also lets you stay anonymous.')));
  if (!previousProfile) mountNameLine(profileRow, { call: accountNameCall, account: true });

  const accountCard = el('section.ds-card',
    el('div.ds-section-head',
      el('strong', `Account · ${acct.planName}`),
      badge(acct.email || acct.name || acct.id, 'neutral'),
    ),
    profileRow,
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
      signOutLink,
      origin ? el('a.ds-btn.ghost.sm', { href: `${origin}/dashboard/export`, target: '_blank', rel: 'noopener', title: 'Downloads host metadata and encrypted blobs. Export decrypted app data from an admitted device or CLI.' }, 'Export host archive') : null,
      el('a.ds-btn.ghost.sm', { href: recoveryHref('locked'), target: '_blank', rel: 'noopener' }, 'Home recovery'),
    ),
    deletion,
  );

  accountWrap.replaceChildren(
    el('div.home-account-top', metersCard, billingCard),
    domainsCard,
    agentsCard,
    connectionsCard,
    teamsCard,
    accountCard,
  );
  /** @type {HTMLElement | null} */ (deletionFocus)?.focus({ preventScroll: true });
}

function renderExtraPageSections() {
  syncSelectionDom();
  if (!accountOverview) { extraPagesSlot.replaceChildren(); return; }
  const nodes = /** @type {HTMLElement[]} */ ([]);

  if (activePagesCursor) {
    const moreBtn = el('button.ds-btn.secondary.sm', {
      type: 'button',
      onclick: async () => {
        moreBtn.disabled = true;
        try {
          const next = await accountGet(`./_tendril/account/overview?cursor=${encodeURIComponent(/** @type {string} */ (activePagesCursor))}`);
          /** @type {AccountOverview} */ (accountOverview).pages = [...(accountOverview?.pages ?? []), ...(next.pages ?? [])];
          activePagesCursor = next.pagesNextCursor || null;
          rebuildMergedPages();
          renderExtraPageSections();
        } catch (err) {
          toast(messageOf(err) || 'Could not load more pages', { tone: 'danger' });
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
    const archivedStorageBytes = accountOverview.account?.usage?.archivedStorageBytes
      ?? archived.reduce((sum, p) => sum + (p.bytes ?? 0), 0);
    const archRows = archived.map(p => {
      const hostDeleted = p.lifecycle === 'host_data_deleted' || p.state === 'host_data_deleted';
      const pageBytes = p.bytes ?? 0;
      const restoreBtn = el('button.ds-btn.secondary.sm', {
        type: 'button',
        onclick: async () => {
          await accountPost('./_tendril/account/pages/bulk', { action: 'restore', ids: [p.id] });
          toast(`Restored “${p.name || p.id}”`);
          await refreshAccountOverview();
        },
      }, 'Restore');
      const freeBtn = !hostDeleted && pageBytes > 0 ? el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (freeBtn), { message: `Free ${fmtBytes(pageBytes)} host copy of “${p.name || p.id}”? Devices keep their local copy.`, confirmLabel: 'Free host copy', cancelLabel: 'Keep' }))) return;
          await accountPost('./_tendril/account/pages/bulk', { action: 'delete_host_data', ids: [p.id] });
          toast(`Freed host copy for “${p.name || p.id}”`);
          await refreshAccountOverview();
        },
      }, `Free (${fmtBytes(pageBytes)})`) : null;
      const delBtn = el('button.ds-btn.ghost.sm', {
        type: 'button',
        onclick: async () => {
          if (!(await confirmInPlace(/** @type {HTMLElement} */ (delBtn), { message: `Delete “${p.name || p.id}” permanently?`, confirmLabel: 'Delete', cancelLabel: 'Keep' }))) return;
          await accountPost(`./_tendril/account/t/${p.id}/delete`, {});
          toast(`Deleted “${p.name || p.id}”`);
          await refreshAccountOverview();
        },
      }, 'Delete');
      return el('div.home-code-row',
        el('div', { style: 'flex:1 1 12rem' },
          el('strong', p.name || p.id),
          hostDeleted
            ? el('div', badge('Host copy deleted · devices keep data', 'neutral'))
            : (pageBytes > 0 ? el('small.ds-muted', { style: 'display:block' }, `${fmtBytes(pageBytes)} on host`) : null),
        ),
        restoreBtn,
        freeBtn,
        delBtn,
      );
    });
    const moreArchBtn = archivedPagesCursor ? el('button.ds-btn.ghost.sm', {
      type: 'button',
      onclick: async () => {
        /** @type {HTMLButtonElement} */ (moreArchBtn).disabled = true;
        try {
          const next = await accountGet(`./_tendril/account/overview?acursor=${encodeURIComponent(/** @type {string} */ (archivedPagesCursor))}`);
          /** @type {AccountOverview} */ (accountOverview).archived = [...(accountOverview?.archived ?? []), ...(next.archived ?? [])];
          archivedPagesCursor = next.archivedNextCursor || null;
          renderExtraPageSections();
        } catch (err) {
          toast(messageOf(err) || 'Could not load more archived pages', { tone: 'danger' });
          /** @type {HTMLButtonElement} */ (moreArchBtn).disabled = false;
        }
      },
    }, 'Load more archived') : null;
    const archivedCount = accountOverview.archivedTotal ?? archived.length;
    const archBody = el('div.home-archived-body', { hidden: true }, ...archRows, moreArchBtn);
    const archToggle = el('button.home-archived-toggle', {
      type: 'button',
      'aria-expanded': 'false',
      onclick: () => {
        const nextOpen = archBody.hidden;
        archBody.hidden = !nextOpen;
        archToggle.setAttribute('aria-expanded', String(nextOpen));
        archPanel.dataset.open = String(nextOpen);
      },
    },
      el('span.home-archived-chevron', { 'aria-hidden': 'true' }, icon('chevron')),
      el('span', 'Archived pages'),
      badge(`${archivedCount}`, 'neutral'),
      archivedStorageBytes > 0 ? el('span.home-archived-size', fmtBytes(archivedStorageBytes)) : null,
    );
    const freeAllBtn = archivedStorageBytes > 0 ? el('button.ds-btn.ghost.sm', {
      type: 'button',
      dataset: { action: 'free-archived-host-data' },
      onclick: async () => {
        if (!(await confirmInPlace(/** @type {HTMLElement} */ (freeAllBtn), {
          message: `Free ${fmtBytes(archivedStorageBytes)} of archived host copies? Devices keep their local copies.`,
          confirmLabel: `Free ${fmtBytes(archivedStorageBytes)}`,
          cancelLabel: 'Keep',
        }))) return;
        /** @type {HTMLButtonElement} */ (freeAllBtn).disabled = true;
        try {
          const res = await accountPost('./_tendril/account/pages/bulk', { action: 'free_archived_host_data' });
          toast(`Freed ${fmtBytes(res.freedBytes ?? archivedStorageBytes)} from archived pages — devices keep their copies`);
          await refreshAccountOverview();
        } catch (err) {
          toast(messageOf(err) || 'Could not free archived host copies', { tone: 'danger' });
          /** @type {HTMLButtonElement} */ (freeAllBtn).disabled = false;
        }
      },
    }, `Free archived host copies (${fmtBytes(archivedStorageBytes)})`) : null;
    const archPanel = el('section.home-archived-disclosure', { dataset: { open: 'false' } },
      el('div.home-archived-head',
        archToggle,
        freeAllBtn ? el('div.home-archived-head-actions', freeAllBtn) : null,
      ),
      archBody,
    );
    nodes.push(archPanel);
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
      if (route && !existing.notes) existing.notes = `/@${/** @type {Team} */ (teamOverview?.team).slug}/${route.path}`;
    } else {
      byId.set(p.id, {
        id: p.id,
        slug: route?.path || '',
        title: p.name || p.id,
        url: bareUrl,
        openUrl,
        origin,
        log_id: '',
        folder: isCurrentHome ? 'Team Home' : (route ? `/@${/** @type {Team} */ (teamOverview?.team).slug}/${route.path}` : 'Team'),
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
  showWaitingSheet();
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
      body: branded('Copy a starter prompt for your AI agent to build your first app, or bookmark any Tendril URL here.'),
      action: { label: 'Build or link a page', icon: 'plus', run: () => addSheet.open('new') },
    });
  }
  linksCollection.setItems(mergedPages);
  syncSelectionDom();
  const candidates = mergedPages.filter(item => !item.isCurrentHome && !item.log_id && /^[0-9a-f]{64}$/u.test(item.accountPage?.summary?.log_id ?? ''));
  connectionsSlot.replaceChildren();
  if (accountOverview?.account?.accessMode === 'unified' && admissionState?.administrator && candidates.length) {
    const select = el('select.ds-input', {ariaLabel:branded('Tendril to connect')}, candidates.map(item => el('option', {value:item.id}, item.title)));
    const buttonSlot = el('span');
    const selectPage = () => {
      const item = candidates.find(row => row.id === select.value);
      buttonSlot.replaceChildren(connectPageButton(/** @type {MergedPage} */ (item), 'Connect to Home'));
    };
    select.addEventListener('change', selectPage);
    selectPage();
    connectionsSlot.append(el('div.home-inline-form', select, buttonSlot));
  }
}

let hostKeysResumed = false;
/** "Only I hold the key" stopped half way (the window was closed): this device goes on with it. */
function finishHostKeys() {
  if (hostKeysResumed || accountOverview?.account?.hostKeys !== 'leaving' || !session || !admissionState?.administrator) return;
  hostKeysResumed = true;
  void session.extensions.call('hostKeys.leave', []).catch((/** @type {unknown} */ error) => { hostKeysResumed = false; console.warn('Replacing Home keys', error); });
}

async function refreshAccountOverview() {
  if (scopeParam !== 'account') return;
  try {
    const res = await fetch(pageApiUrl('./_tendril/account/overview'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    accountOverview = await res.json();
    updateAccessSetup();
    finishHostKeys();
    activePagesCursor = accountOverview?.pagesNextCursor || null;
    archivedPagesCursor = accountOverview?.archivedNextCursor || null;
    tabButtons.account.hidden = false;
    if (!feedbackChecked) {
      feedbackChecked = true;
      const origin = serviceOriginUrl();
      if (origin && origin === location.origin) {
        fetch(`${origin}/api/admin/feedback?limit=1`, { method: 'HEAD', credentials: 'include' })
          .then(r => { if (r.ok) tabButtons.feedback.hidden = false; })
          .catch(() => {});
      }
    }
    refreshSiteChrome();
    renderHero();
    renderTopNotices();
    rebuildMergedPages();
    renderAgentAsks();
    renderExtraPageSections();
    renderAccountTab();
    if (accountOverview?.serviceOrigin && upstreamBanner) {
      upstreamBanner.setServiceOrigin(accountOverview.serviceOrigin);
    }
  } catch (error) { console.warn('Home account overview did not render', error); }
}

/**
 * @param {HTMLElement} container
 * @param {TeamDetail | null | undefined} detail
 * @param {{ apiBase: string, onRefresh?: () => unknown, onDeleted?: () => unknown }} options
 */
function renderTeamManagementPanel(container, detail, { apiBase, onRefresh, onDeleted }) {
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
        badge(/** @type {string} */ (tm.my_role), 'neutral'),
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
      'aria-label': `Role for ${mem.email || mem.name || mem.account_id}`,
      style: 'width:auto;min-height:2rem;padding:.2rem 1.8rem .2rem .55rem;font-size:.82rem',
      onchange: async () => {
        const select = /** @type {HTMLSelectElement} */ (roleSel);
        select.disabled = true;
        try {
          await accountPost(`${apiBase}/members`, { accountId: mem.account_id, role: select.value });
          toast(`Updated role to ${select.value}`);
          await onRefresh?.();
        } catch (err) {
          select.value = mem.role;
          toast(messageOf(err) || 'Could not update role', { tone: 'danger' });
        } finally { select.disabled = false; }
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
        if (!(await confirmInPlace(/** @type {HTMLElement} */ (removeBtn), { message: `Remove ${mem.email || mem.name || mem.account_id} from @${tm.slug}?`, confirmLabel: 'Remove', cancelLabel: 'Keep' }))) return;
        /** @type {HTMLButtonElement} */ (removeBtn).disabled = true;
        try {
          await accountPost(`${apiBase}/members/${encodeURIComponent(mem.account_id)}`, {}, 'DELETE');
          toast('Removed team member');
          await onRefresh?.();
        } catch (err) {
          toast(messageOf(err) || 'Could not remove member', { tone: 'danger' });
          /** @type {HTMLButtonElement} */ (removeBtn).disabled = false;
        }
      },
    }, 'Remove') : null;
    return el('div.home-code-row',
      el('div', { style: 'flex:1 1 11rem' },
        el('strong', mem.email || mem.name || mem.account_id),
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
          invOut.replaceChildren(el('code', link), ...(link ? [copyButton(link, { label: 'Copy invite' })] : []));
          invEmail.value = '';
          invLabel.value = '';
          toast('Team invite link created — share it with your teammate');
          await onRefresh?.();
        } catch (err) {
          toast(messageOf(err) || 'Could not create invite link', { tone: 'danger' });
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
                toast(messageOf(err) || 'Could not revoke invite', { tone: 'danger' });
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
          /** @type {HTMLButtonElement} */ (delBtn).disabled = true;
          try {
            await accountPost(`${apiBase}/routes/${encodeURIComponent(r.path)}`, {}, 'DELETE');
            toast(`Removed shortcut /@${tm.slug}/${r.path}`);
            await onRefresh?.();
          } catch (err) {
            toast(messageOf(err) || 'Could not unmount route', { tone: 'danger' });
            /** @type {HTMLButtonElement} */ (delBtn).disabled = false;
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
          toast(messageOf(err) || 'Could not mount route', { tone: 'danger' });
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
          toast(messageOf(err) || 'Could not save team settings', { tone: 'danger' });
        } finally { saveBtn.disabled = false; }
      },
    }, 'Save settings');
    const delTeamBtn = isOwner ? el('button.ds-btn.danger.sm', {
      type: 'button',
      onclick: async () => {
        if (!(await confirmInPlace(/** @type {HTMLElement} */ (delTeamBtn), { message: `Delete team @${tm.slug}? Subsidiary pages will safely return to personal ownership.`, confirmLabel: 'Delete team', cancelLabel: 'Keep' }))) return;
        /** @type {HTMLButtonElement} */ (delTeamBtn).disabled = true;
        try {
          await accountPost(apiBase === './_tendril/team' ? './_tendril/team' : apiBase, {}, 'DELETE');
          toast(`Deleted team @${tm.slug}`);
          await onDeleted?.();
        } catch (err) {
          toast(messageOf(err) || 'Could not delete team', { tone: 'danger' });
          /** @type {HTMLButtonElement} */ (delTeamBtn).disabled = false;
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
        host.replaceChildren(el('p.ds-muted', messageOf(err) || 'Could not load team details.'));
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

/** The account's pages Home lists in its access sheet (its own pages with a log, Home aside). */
function connectedPages() {
  return mergedPages.filter(p => p.accountPage?.id && !p.isCurrentHome && p.accountPage.summary?.log_id)
    .map(p => ({ id: /** @type {AccountPage} */ (p.accountPage).id, title: p.title, url: p.url }));
}

/** An agent's handle as the account knows it (the agent does not choose what Home calls it). */
const agentHandle = (/** @type {string} */ accountId) => (accountOverview?.agents ?? []).find(ag => `agent:${ag.id}` === accountId)?.handle ?? null;

/** Each page that needs a decision, and its view of what agents ask there. */
const agentAskViews = new Map();
/**
 * Show what agents ask on the pages that wait for a decision (`accountOverview.attention`), read from
 * each page's log as its Home keyring. The page's own conversation may be what waits: then nothing shows.
 */
function renderAgentAsks() {
  if (!session || !accountOverview) return;
  const waiting = new Set((accountOverview.attention ?? []).filter(a => a.kind === 'ask').map(a => a.page_id));
  for (const page of connectedPages()) {
    if (!waiting.has(page.id)) continue;
    let view = agentAskViews.get(page.id);
    if (!view) {
      view = mountAgentAsks({ root: agentAsksSlot, title: page.title, agentName: agentHandle, showDeclined: false,
        list: () => /** @type {OpenHome['session']} */ (session).extensions.call('homePages.asks', [page.id]),
        answer: (ask, allow) => /** @type {OpenHome['session']} */ (session).extensions.call('homePages.answerAsk', [page.id, ask.group, ask.member, allow]) });
      agentAskViews.set(page.id, view);
    }
    void view.refresh();
  }
}

/** An invite on a page's log from Home: its link carries the page keys; a page Home does not manage says how to invite. */
/** @param {MergedPage} item @param {string} pid @param {{ role: string, email: string | null }} invitee */
async function pageLogInvite(item, pid, { role, email }) {
  if (!session?.extensions) throw new Error('Your Home is still opening.');
  try {
    const invite = /** @type {{ link?: string, fragment: string, carriesKeys?: boolean }} */ (await session.extensions.call('homePages.invite', [pid, { role, ...(email ? { email } : {}) }]));
    const link = invite.link ?? Object.assign(new URL(item.url || /** @type {string} */ (item.accountPage?.summary?.page_url)), { hash: invite.fragment }).href;
    return { url: link, carriesKeys: invite.carriesKeys };
  } catch (error) {
    if (['HOME_PAGE_UNLINKED', 'HOME_PAGE_PARANOID', 'HOME_ACCESS_REQUIRED'].includes(codeOf(error) ?? '')) {
      throw Object.assign(Error(`${messageOf(error)} Or invite from the page itself: Devices & access.`), { code: codeOf(error) });
    }
    throw error;
  }
}

let inboxEnsured = false;
let directoryRead = /** @type {Promise<void> | undefined} */ (undefined);
let directoryChanged = false;
function renderDirectory() {
  directoryChanged = true;
  if (!directoryRead) directoryRead = (async () => {
    try {
      do {
        directoryChanged = false;
        await readDirectory();
      } while (directoryChanged);
    } finally { directoryRead = undefined; }
  })();
  return directoryRead;
}

async function readDirectory() {
  const opened = session;
  if (!opened) return;
  try {
    let holdsAccess = false;
    const [{value}, entries] = await Promise.all([
      /** @type {Promise<{ value?: unknown }>} */ (opened.query('directory', {})),
      (async () => {
        const visibility = /** @type {{ canRead?: boolean, everyone?: boolean } | null | undefined} */ (await opened.groups?.visibility?.('homeAccess').catch(() => null));
        holdsAccess = Boolean(visibility?.canRead && !visibility.everyone);
        // No access rows yet (the group's topic has no state) is an empty list
        const answer = holdsAccess ? await opened.query('homeAccess', {query:'list',arguments:{}}) : null;
        return /** @type {typeof enrolledChildren} */ (/** @type {{ value?: unknown } | null} */ (answer)?.value ?? []);
      })(),
    ]);
    // Home's own keys (its inbox, its trusted-contact key) are kept in the same directory; they are not pages
    enrolledChildren = entries.filter(row => row.pageId !== 'home-inbox' && row.pageId !== 'home-guardian');
    finishHostKeys();
    if (holdsAccess && !inboxEnsured && opened.extensions?.call) {
      // Publish Home's inbox key, so the account's private pages link to Home on their own
      inboxEnsured = true;
      void opened.extensions.call('homeInbox.ensure', []).catch((/** @type {unknown} */ error) => { inboxEnsured = false; console.warn('Home inbox key', error); });
    }
    const active = new Set(entries.map(row => row.origin + '/' + row.logId));
    cachedLinks = (/** @type {{ links?: DirectoryLink[] } | null} */ (value)?.links ?? []).map(item => ({...item,
      log_id:active.has(item.origin + '/' + item.log_id) ? item.log_id : '',
    }));
    cachedFolders = /** @type {{ folders?: string[] } | null} */ (value)?.folders ?? [];
    rebuildMergedPages();
    const ready = active.size;
    bridgeStatusSlot.replaceChildren(badge(ready ? `${ready} ready` : 'None enrolled yet', ready ? 'ok' : 'neutral'));
  } catch {
    // A browser Home has not admitted yet cannot read Home's private directory.
    rebuildMergedPages();
  }
}

let templateRead = /** @type {Promise<void> | undefined} */ (undefined);
function renderTemplates() {
  if (!session) return Promise.resolve();
  templateRead ??= readTemplates().finally(() => { templateRead = undefined; });
  return templateRead;
}

async function readTemplates() {
  if (!session) return;
  try {
    // The source reader loads with the Templates tab, not for every visit
    const { createSourceRepo } = await import('@tendriller/core/source');
    const repo = createSourceRepo(session);
    let tree = await repo.tree(undefined, { limit: 5000 });
    // An empty library has no commit, and then no file to read
    const commit = /** @type {string} */ (tree.commitSha);
    const files = [...tree.files];
    const cursors = /** @type {Set<string>} */ (new Set());
    while (tree.cursor) {
      if (cursors.has(tree.cursor)) throw new Error('Template tree pagination repeated a cursor.');
      cursors.add(tree.cursor);
      tree = await repo.tree(commit, { cursor: tree.cursor, limit: 5000 });
      if (tree.commitSha !== commit) throw new Error('Template source changed during pagination.');
      files.push(...tree.files);
    }
    const manifests = files.filter(f => /^templates\/[a-z][a-z0-9-]{0,47}\/template\.json$/u.test(f.path));
    const found = /** @type {Omit<Template, 'id'>[]} */ ([]);
    // Keep requests bounded, pinned to one commit and in tree order even if reads
    // complete out of order. Reopening the tab shares this pending load.
    for (let offset = 0; offset < manifests.length; offset += 4) {
      found.push(...await Promise.all(manifests.slice(offset, offset + 4).map(async file => {
        const read = await repo.read(commit, file.path);
        return JSON.parse(new TextDecoder().decode(read.bytes));
      })));
    }
    // Each card needs its own `id`: without one the collection draws every card as the current one
    cachedTemplates = found.map(template => ({ ...template, id: template.name }));
    templatesCollection.setItems(cachedTemplates);
  } catch (error) {
    templatesCollection.setError({ title: 'Could not read template library', detail: String(messageOf(error) || error), retry: () => void renderTemplates() });
  }
}

/** @param {string} [reason] */
function recoveryHref(reason = 'locked') {
  const origin = String(accountOverview?.serviceOrigin || configuration?.serviceOrigin || '').replace(/\/+$/u, '');
  if (!origin) return pageApiUrl(`./_tendril/recovery?reason=${encodeURIComponent(reason)}`);
  return `${origin}/dashboard/recovery?reason=${encodeURIComponent(reason)}`;
}

/**
 * An organization Home governs by roles (each manager acts alone). Once, after setup, offer to
 * require several managers' approval instead (an M-of-N quorum on Home's log).
 */
function offerOrganizationApprovals() {
  if (configuration?.homeSetup?.kind !== 'organization') return;
  const key = `tendril:home-approvals-offer:${configuration?.page_url ?? ''}`;
  try { if (localStorage.getItem(key)) return; } catch {}
  const dismiss = (/** @type {string} */ value) => { try { localStorage.setItem(key, value); } catch {} setupSlot.replaceChildren(); };
  setupSlot.replaceChildren(el('strong', 'Who approves access changes?'),
    el('p.ds-muted', { style: 'margin:0' }, 'Each manager can change who has access on their own. You can require several managers to approve instead, for example 2 of 3. You can change this later in Home settings.'),
    el('div.home-bounce-actions',
      el('button.ds-btn.sm', { type: 'button', dataset: { action: 'setup-approvals' }, onclick: () => { dismiss('opened'); systemSheet.open('governance'); } }, 'Require several approvers'),
      el('button.ds-btn.ghost.sm', { type: 'button', onclick: () => dismiss('roles') }, 'Keep: each manager acts alone')));
}

/** Nothing but this device opens the person's pages: said until that is no longer so. */
const onlyDeviceWarning = () => [
  el('strong', 'If you lose this device, you lose your pages'),
  el('p', { style: 'margin:0', dataset: { kind: 'only-device' } }, branded('No other device of yours is in Home, there is no recovery code, and Tendriller keeps no key.')),
  el('div.home-bounce-actions', el('button.ds-btn.sm', { type: 'button', dataset: { action: 'only-device-code' }, onclick: () => manageHomeRecovery('renew') }, 'Make a recovery code')),
];
function updateAccessSetup() {
  if (scopeParam !== 'account' || !accountOverview || !session) return;
  if (accountOverview.account?.accessMode !== 'setting-up') {
    setupSlot.replaceChildren(...(onlyWayIn(admissionState) ? onlyDeviceWarning() : []));
    return;
  }
  const ready = admissionState?.phase === 'admitted' && admissionState.administrator;
  const start = () => {
    void loadHomeRecovery().then(({ openHomeRecoveryDialog }) => openHomeRecoveryDialog({mode:'setup', enabled:admissionState?.homeRecoveryEnabled, configuration: /** @type {OpenHome['configuration']} */ (configuration), session: /** @type {OpenHome['session']} */ (session), logId:admissionState?.logId,
      onComplete:async (/** @type {string} */ method) => {
        await accountPost('./_tendril/account/access/complete', {method});
        /** @type {AccountOverview} */ (accountOverview).account.accessMode = 'unified';
        setupSlot.replaceChildren();
      },
    }));
  };
  setupSlot.replaceChildren(el('strong', 'Finish setting up your Personal Home'),
    ready ? el('button.ds-btn.secondary.sm', {type:'button', onclick:start}, 'Choose recovery method')
      : el('p.ds-muted', 'Recovery setup will be ready when this device has Home access.'));
}

/** @param {'setup' | 'renew' | 'settings' | 'open'} mode */
function manageHomeRecovery(mode) {
  if (scopeParam !== 'account' || !session) return;
  return loadHomeRecovery().then(({ openHomeRecoveryDialog }) =>
    openHomeRecoveryDialog({mode, enabled:admissionState?.homeRecoveryEnabled,
      // Who keeps the keys to themselves is not asked again whether the service should
      ...(mode === 'renew' && ['leaving', 'none'].includes(accountOverview?.account?.hostKeys ?? 'kept') ? {initialMethod:/** @type {const} */ ('private')} : {}), configuration: /** @type {OpenHome['configuration']} */ (configuration), session: /** @type {OpenHome['session']} */ (session), logId:admissionState?.logId}));
}

/** Whether this device is in Home but has lacked a key for some of it for a while. @param {AdmissionState | null | undefined} state */
const waitsForKeys = state => state?.phase === 'admitted' && state.keysLate;
/** A device that lost access asks Home's trusted contacts (resumes a request already on the log). */
let contactsRecovery = /** @type {ReturnType<typeof mountRecoveryRequest> | null} */ (null);
const contactsRecoveryHost = el('div');
/** @param {AdmissionState} state */
function renderContactsRecovery(state) {
  contactsRequestSlot.replaceChildren(...(scopeParam === 'account' ? recoveryRequestNotices(state?.recovery, homeCall) : []));
  const waiting = scopeParam === 'account' && state?.recovery && (state.phase === 'waiting-admission' || waitsForKeys(state));
  if (!waiting) { contactsRecovery?.stop(); contactsRecovery = null; return null; }
  contactsRecovery ??= mountRecoveryRequest(contactsRecoveryHost, homeCall, { onRecovered: () => void renderDirectory() });
  return contactsRecoveryHost;
}
/** A `#guardian-invite=<token>` link: accept it once this device holds Home's keys. */
let guardianInviteToken = /(?:^#|&)guardian-invite=([A-Za-z0-9_-]{16,96})/u.exec(location.hash)?.[1] ?? null;
/** @param {AdmissionState} state */
function acceptGuardianInvite(state) {
  if (!guardianInviteToken || scopeParam !== 'account' || state?.phase !== 'admitted') return;
  const token = guardianInviteToken;
  guardianInviteToken = null;
  history.replaceState(null, '', location.pathname + location.search);
  void homeCall('homeGuardian.accept', { token })
    .then(() => { toast('You are now a trusted contact: you can help them get back into their Home.'); switchTab('unlock'); })
    .catch((/** @type {unknown} */ error) => toast(`Couldn’t accept the invitation: ${messageOf(error) ?? error}`, { tone: 'danger' }));
}

/** @param {AdmissionState} state */
function renderAdmissionRecoveryBanner(state) {
  const reads = (/** @type {AdmissionState | null} */ at) => at?.phase === 'admitted' && !waitsForKeys(at);
  const changed = reads(admissionState) !== reads(state);
  admissionState = state;
  // Whoever opened this tab before the device was let in sees it fill once it is
  if (changed && activeTab === 'facets') void refreshFacetsPanel();
  updateAccessSetup();
  acceptGuardianInvite(state);
  const contacts = renderContactsRecovery(state);
  const phase = state?.phase;
  if (!['waiting-admission','waiting-approval','removed'].includes(phase) && !waitsForKeys(state)) {
    recoveryBannerSlot.replaceChildren();
    rebuildMergedPages();
    return;
  }
  const title = phase === 'removed'
    ? 'This browser was removed from your Home'
    : phase === 'waiting-approval' ? waitingApprovalWords(state.approval).title : 'Waiting for access to your Home';
  const copy = phase === 'removed'
    ? 'This device no longer has access to Home. Re-open on another device, use your Passkey, or recover/replace Home.'
    : phase === 'waiting-approval' && !state.recovery ? waitingApprovalWords(state.approval, { code: state.homeRecoveryEnabled }).detail
    : state.recovery && scopeParam === 'account' ? 'Ask your trusted contacts below, use a recovery method you set up, or approve this browser on another Home device.'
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
    ...(contacts ? [contacts] : []),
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

// Fetch account overview immediately in parallel with Worker startup so Personal Home paints
// real page cards right away instead of sitting on a blank skeleton while the Worker opens.
const earlyOverviewPromise = refreshAccountOverview();

try {
  ({configuration, pageStorage, session} = await openHome((/** @type {{ attempt: number, delayMs: number }} */ {attempt, delayMs}) => {
    shell.setSubtitle(`Reconnecting (attempt ${attempt}, retrying in ${Math.max(1, Math.round(delayMs / 1000))}s)…`);
  }));
  clearTimeout(slowBootTimer);
  document.getElementById('boot')?.remove();
  scopeParam = configuration?.params?.scope || 'account';
  tabButtons.releases.hidden = !scopeParam.startsWith('team:');
  /** @type {HTMLElement} */ (document.getElementById('personal-home-recovery')).hidden = scopeParam !== 'account';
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
    activeDiagnosticsHandle?.update(diagnosticsPatch(st));
  });

  // Eagerly mount Devices & Access so #invite=, #admit=, and pending approval attention fire right away.
  mountDevices({
    root: eagerDevicesHost,
    session,
    storage: pageStorage.storage,
    pageUrl: configuration?.page_url ? pageApiBase(configuration) : location.href,
    configuration,
    onHomeRecovery: async ({ newCode = false } = {}) => {
      const manager = admissionState?.administrator === true;
      if (!manager && !admissionState?.homeRecoveryEnabled) {
        toast('Set up recovery from another Home manager device first.');
        return;
      }
      return manageHomeRecovery(newCode ? 'renew' : manager && admissionState?.phase === 'admitted' ? 'settings' : 'open');
    },
    onAttention: () => systemSheet.open('devices'),
    onAttentionEnd: () => { if (systemSheet.current === 'devices') systemSheet.close(); },
  });

  showWaitingSheet();
  observeAdmission(session, renderAdmissionRecoveryBanner);

  // The directory feeds every tab's counts, so it follows changes while the page is shown; a
  // background tab reads it once when shown again
  let directoryStale = false;
  session.onChange?.(() => {
    if (document.hidden) directoryStale = true;
    else void renderDirectory();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !directoryStale) return;
    directoryStale = false;
    void renderDirectory();
  });
  void renderDirectory();
  if (scopeParam === 'account') void earlyOverviewPromise.then(renderAgentAsks);
  else void refreshAccountOverview();
  void refreshTeamOverview();
  // Central access for Home itself (the host keeps Home's keys for new devices; on by default unless paranoid)
  mountCentralAccess(session, { root: centralAccessSlot });
  mountHomeListNote(session, { root: homeListSlot, pages: connectedPages, onRecover: scopeParam === 'account' ? () => manageHomeRecovery('open') : null });
  offerOrganizationApprovals();
  // Load update-check & rollback controls lazily after Home is interactive so the 3 MB
  // release-channel verifier never blocks first paint.
  void loadUpstreamUpgrade().then(({ mountRollbackControl, mountUpstreamUpdateBanner }) => {
    mountRollbackControl(rollbackControlSlot, {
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
  }).catch(() => {});
} catch (err) {
  clearTimeout(slowBootTimer);
  document.getElementById('boot')?.remove();
  const missing = codeOf(err) === 'boot_resource_missing';
  const unreserved = codeOf(err) === 'HOME_NATIVE_ROOT_REQUIRED';
  const origin = unreserved && serviceOriginUrl(document.querySelector('meta[name="tendriller-service-origin"]')?.getAttribute('content'));
  const detail = unreserved ? /** @type {string} */ (messageOf(err)) : missing
    ? 'This version of Home is missing a required file. Reload to check for an update. If this continues, share the technical details with the service operator.'
    : accessFeedback(err, 'Home could not finish opening. Try again or reconnect an existing device through Home recovery.');
  shell.setSubtitle('Could not connect');
  shell.setSync({ kind: 'attention', label: 'Unavailable', detail, pending: 0 });
  addButton.disabled = true;
  // No directory query can finish without a session. Remove the skeleton,
  // placeholder counts and controls that would act on an unopened directory.
  shell.main.replaceChildren(recoveryBannerSlot);
  recoveryBannerSlot.setAttribute('role', 'alert');
  recoveryBannerSlot.replaceChildren(
    el('strong', 'Could not start your Home'),
    el('p.ds-muted', { style: 'margin:0' }, detail),
    el('details', el('summary', 'Technical details'), el('pre', {style:'white-space:pre-wrap;overflow-wrap:anywhere'}, String(messageOf(err) || err || 'Startup failed.'))),
    el('div.home-bounce-actions',
      el('button.ds-btn.sm', { type: 'button', onclick: () => location.reload() }, 'Reload'),
      ...(origin ? [el('a.ds-btn.sm', {href: new URL('/home', origin).href}, 'Open Personal Home')] : []),
      ...(missing || unreserved ? [] : [el('a.ds-btn.secondary.sm', { href: recoveryHref('boot'), dataset: { action: 'home-recovery-link' } }, icon('shield'), el('span', 'Open Home recovery'))]),
    ),
  );
  void loadUpstreamUpgrade().then(({ mountBootRollbackPrompt }) => mountBootRollbackPrompt(recoveryBannerSlot, {
    session,
    configuration,
    pageBaseUrl: pageApiUrl('./'),
  })).catch(() => {});
}
